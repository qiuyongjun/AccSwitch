//! 自动反向恢复（D59）：客户端登录态失效、而本机仍有有效材料时，自动把材料写回
//! 客户端文件（**不启动客户端**），下一次打开客户端即可直接使用。
//!
//! ## 触发
//!
//! 启动维护调用 [`maybe_run`]（5 分钟节流）并**等待**本轮完成；状态查询 / 账号列表
//! 这类**读路径**调用 [`spawn_background_restore`]，立即返回、恢复在后台跑 ——
//! 读路径不得等待 Trae 的上游探针（每变体 120s，慢网下本地查询会被拖住数分钟）。
//! 只有「客户端明确处于登出态」才会发生写入。
//!
//! ## 安全边界
//!
//! - 客户端**在运行时一律不做**：运行中改认证文件 / 用户态目录，daemon 会判定
//!   存储变化并自行登出（2026-12-07 真机现场）；
//! - WorkBuddy 只在归因文件 `reason == "session_expired"` 时恢复（不抢用户主动登出），
//!   且只恢复客户端上次登录的那个 uid（`identity.userId`）；
//! - 账号被标记 `needs_relogin` 或令牌剩余不足 30 分钟 ⇒ 不恢复（避免写入死材料）；
//! - Trae 只使用**完整快照**（源文件不带 `iCubeServerData` 的不恢复），且恢复前必须
//!   通过**上游有效性探针**：主动登出会吊销令牌（客户端 `Logout` 接口），探针被拒即
//!   视为「用户主动登出 / 会话已作废」，不恢复（评审 P2，2026-12-07）；
//! - Trae 的恢复目标优先取**实际观察到的客户端登录账号**，而不是本应用自己的
//!   `current_account` 记账 —— 用户在官方客户端里手动换号不会更新记账文件；
//! - Trae 恢复与切换 / 保存共用 [`trae_profile::profile_op_lock`]，拿不到锁就直接
//!   跳过本轮（绝不与正在进行中的切换交错写客户端目录），并在锁内复核客户端状态、
//!   **最新登出证据**（探针等待期间的显式登出同样会拦下写入）与**快照凭据指纹**
//!   （探针验证过的那一份才允许恢复）；快照的写入（保存 / 载体导入 / 遗留搬运）
//!   与删除也共用这把锁，探针等待期间「删槽位 + 导入同 UID 快照」会被指纹复核拦下。
//!
//! ## 未纳入
//!
//! 只有 Token、没有完整客户端材料的 Trae 恢复；官方是否允许桌面 / API 双会话并存。
use serde_json::{json, Value};
use std::io::BufRead;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::MutexGuard;

use crate::modules::account;
use crate::modules::auth_file;
use crate::modules::process;
use crate::modules::region::{region_of, Region};
use crate::modules::runtime_log;
use crate::modules::trae::credential_sync;
use crate::modules::trae::credits::{calc_remaining_credits_for, CalcCreditsError};
use crate::modules::trae::paths as trae_paths;
use crate::modules::trae::platform as trae_platform;
use crate::modules::trae::profile as trae_profile;
use crate::modules::trae::store as trae_store;
use crate::modules::trae::variant::TraeVariant;

/// 检查间隔：状态轮询是分钟级，恢复动作本身较重，5 分钟足够。
const CHECK_INTERVAL_SECS: i64 = 5 * 60;
/// 令牌剩余有效期低于这个值就不恢复（快过期交给客户端自己刷新 / 重登）。
const MIN_REMAINING_SECS: i64 = 30 * 60;
/// 读路径后台恢复的兜底超时：恢复本身在后台，超时只防任务长期驻留。
const BACKGROUND_TIMEOUT_SECS: u64 = 60;

static LAST_CHECK_SECS: AtomicI64 = AtomicI64::new(0);

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 原子抢占本轮检查名额（`true` = 由本次调用执行）。
///
/// 状态查询可能**并发**（顶栏按钮 + 后台轮询同时触发）：先 load 再 store 会让两个
/// 调用者都通过节流判断、各跑一轮（Trae 侧会多发一次上游探针）。CAS 保证同一轮
/// 只有一个调用者能占到名额，其余按 `throttled` 直接返回。
fn claim_check_slot(now: i64, last: &AtomicI64) -> bool {
    loop {
        let previous = last.load(Ordering::Relaxed);
        if previous != 0 && now - previous < CHECK_INTERVAL_SECS {
            return false;
        }
        if last
            .compare_exchange(previous, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return true;
        }
    }
}

/// 节流入口：启动维护**等待**本轮完成；读路径经 [`spawn_background_restore`] 触发。
pub async fn maybe_run() -> Value {
    if !claim_check_slot(now_secs(), &LAST_CHECK_SECS) {
        return json!({"skipped": "throttled"});
    }
    run().await
}

/// **读路径的统一后台入口**：立即返回，恢复在独立任务里跑。
///
/// 状态查询 / 账号列表这类**本地读取**不得等待 Trae 的上游探针（每变体一个
/// HTTP 超时，最坏数分钟）—— 否则网络不响应时连 WorkBuddy 的本地状态都被拖住
///（2026-12-07 评审 P2）。`maybe_run` 的 CAS 节流保证同一轮只有一个执行者；
/// 超时只是防任务长期驻留，取消时下一轮（5 分钟后）会再试。
pub fn spawn_background_restore() {
    tokio::spawn(async {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(BACKGROUND_TIMEOUT_SECS),
            maybe_run(),
        )
        .await;
    });
}

/// 立即执行一轮（手动入口 / 测试）。
pub async fn run() -> Value {
    let mut actions = Vec::new();
    for region in [Region::Cn, Region::Global] {
        if let Some(action) = restore_workbuddy(region) {
            actions.push(action);
        }
    }
    for variant in [TraeVariant::TraeMerged, TraeVariant::GlobalTraeMerged] {
        if let Some(action) = restore_trae(variant).await {
            actions.push(action);
        }
    }
    log_actions(&actions);
    json!({ "actions": actions })
}

/// 恢复动作落运行日志：失败 / 跳过在各自路径里已留痕，但**成功恢复**此前只体现在
/// 被调用方丢弃的返回值里 —— 排障时看不到「何时恢复过谁」。
fn log_actions(actions: &[Value]) {
    for action in actions {
        let platform = action
            .get("platform")
            .and_then(Value::as_str)
            .unwrap_or("?");
        let target = action
            .get("variant")
            .or_else(|| action.get("region"))
            .and_then(Value::as_str)
            .unwrap_or("?");
        let uid = action.get("uid").and_then(Value::as_str).unwrap_or("?");
        match action.get("action").and_then(Value::as_str) {
            Some("restored") => runtime_log::info(
                "auto_restore",
                format!("自动恢复成功: platform={platform} target={target} uid={uid}"),
            ),
            _ => runtime_log::warn(
                "auto_restore",
                format!(
                    "自动恢复失败: platform={platform} target={target} uid={uid} error={}",
                    action.get("error").and_then(Value::as_str).unwrap_or("?")
                ),
            ),
        }
    }
}

fn restore_workbuddy(region: Region) -> Option<Value> {
    restore_workbuddy_with(region, process::is_workbuddy_running_for(region))
}

fn restore_workbuddy_with(region: Region, client_running: bool) -> Option<Value> {
    // 客户端在跑：不碰（运行中改认证文件会触发 daemon 登出）。
    if client_running {
        return None;
    }
    let auth_path = auth_file::auth_file_path_for(region);
    if !auth_path
        .parent()
        .map(std::path::Path::exists)
        .unwrap_or(false)
    {
        return None; // 没装客户端
    }
    // 认证文件仍可读 ⇒ 客户端没有处于登出态。
    if auth_file::read_auth_file_for(region).is_some() {
        return None;
    }
    // 只处理「会话过期」这一类非用户主动登出。
    let logout: Value = std::fs::read_to_string(auth_file::logout_origin_path_for(region))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())?;
    if logout.get("reason").and_then(Value::as_str) != Some("session_expired") {
        return None;
    }
    let uid = logout
        .pointer("/identity/userId")
        .and_then(Value::as_str)
        .filter(|uid| !uid.is_empty())?;
    let account = pick_workbuddy_account(region, uid)?;
    match auth_file::write_account_to_auth_file_for(region, &account) {
        Ok(()) => Some(json!({
            "platform": "workbuddy",
            "region": region.as_str(),
            "uid": uid,
            "action": "restored",
        })),
        Err(error) => Some(json!({
            "platform": "workbuddy",
            "region": region.as_str(),
            "uid": uid,
            "action": "failed",
            "error": error,
        })),
    }
}

fn pick_workbuddy_account(region: Region, expected_uid: &str) -> Option<Value> {
    let now = now_ms();
    account::load_accounts_for(region)
        .into_iter()
        .filter(|record| {
            record.get("uid").and_then(Value::as_str) == Some(expected_uid)
                && record
                    .get("domain")
                    .and_then(Value::as_str)
                    .is_some_and(|domain| region_of(domain) == region)
                && record.get("needs_relogin").and_then(Value::as_bool) != Some(true)
                && record
                    .get("expiresAt")
                    .and_then(Value::as_i64)
                    .is_some_and(|expires| expires - now > MIN_REMAINING_SECS * 1000)
        })
        .max_by_key(|record| {
            record
                .get("lastUsedAt")
                .and_then(Value::as_i64)
                .unwrap_or(0)
        })
}

async fn restore_trae(variant: TraeVariant) -> Option<Value> {
    // 记录「客户端实际登录的是谁」：用户手动换号不会更新本应用的 current_account
    // 记账，恢复目标必须优先信这次观察（评审 P2，2026-12-07）。
    if let Some(uid) = trae_profile::client_login_uid_for(variant) {
        trae_profile::record_last_client_account_for(variant, &uid);
    }
    let client_running = trae_platform::is_running_for(variant);
    // 探针必须按**实际变体**取设备与端点：国际版凭据用默认（国内）端点会被发到
    // api.trae.cn，有效快照也可能无法恢复（评审 P2，2026-12-07）。
    let probe_variant = variant;
    restore_trae_with(
        variant,
        client_running,
        move |jwt| async move { probe_snapshot_credential(probe_variant, jwt).await },
        trae_profile::try_profile_op_lock,
    )
    .await
}

/// 上游有效性探针：能拿到积分即证明令牌仍被上游接受（设备与端点按变体取）。
async fn probe_snapshot_credential(
    variant: TraeVariant,
    jwt: String,
) -> Result<(), CalcCreditsError> {
    calc_remaining_credits_for(variant, &jwt).await.map(|_| ())
}

/// Trae 客户端 `logout()` 写入的日志标记（见 [`latest_client_logout_evidence`]）。
const TRAE_LOGOUT_MARKER: &str = "[MainICubeAuthManagementService] logout userId is";

/// 客户端日志里**观察时刻之后**最近一次显式登出的（时刻, 账号）。
///
/// Trae 客户端 `logout()` 会先写一行
/// `[MainICubeAuthManagementService] logout userId is <uid>`，再调用上游 `Logout`
/// 吊销令牌；而「本地状态被判坏」的强制登出只走 `setUserInfo(void 0, true)`，
/// **不会**产生这行日志。自动恢复据此确认「客户端是否在我们最后一次观察之后
/// 被用户主动登出 / 换号」—— 之后发生 ⇒ 观察记录已过期（评审 P2，2026-12-07）。
///
/// ## 扫描范围（不设会话数量上限）
///
/// 从最新会话往回扫，**不设数量上限**：用户退出 B 后又以登出态启动几次，证据会
/// 落到更早的会话里（评审 P2，2026-12-07）。停止条件不依赖目录名/时区：某个会话的
/// `main.log` **最后写入早于观察时刻** ⇒ 它和更早的会话都不可能包含观察之后的登出。
/// 元数据读不到时保守地继续扫描。
fn latest_client_logout_evidence(
    variant: TraeVariant,
    observed_at: Option<i64>,
) -> Option<(i64, Option<String>)> {
    let mut latest: Option<(i64, Option<String>)> = None;
    for dir in trae_platform::data_dirs_by_activity_for(variant) {
        let logs = dir.join("logs");
        let Ok(entries) = std::fs::read_dir(&logs) else {
            continue;
        };
        let mut sessions: Vec<std::path::PathBuf> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.join("main.log").is_file())
            .collect();
        // 目录名是 `YYYYMMDDTHHMMSS`，字典序即时间序。
        sessions.sort();
        for session in sessions.iter().rev() {
            let log_path = session.join("main.log");
            // 最后写入早于观察时刻 ⇒ 整份日志（以及更早的会话）都在观察之前。
            let ended_before_observation = observed_at
                .and_then(|observed_at| {
                    std::fs::metadata(&log_path)
                        .and_then(|metadata| metadata.modified())
                        .ok()
                        .and_then(|modified| {
                            modified
                                .duration_since(std::time::UNIX_EPOCH)
                                .ok()
                                .map(|elapsed| (elapsed.as_secs() as i64) < observed_at)
                        })
                })
                .unwrap_or(false);
            if ended_before_observation {
                break;
            }
            if let Some(evidence) = last_logout_in_session(&log_path) {
                if latest
                    .as_ref()
                    .map(|(at, _)| evidence.0 > *at)
                    .unwrap_or(true)
                {
                    latest = Some(evidence);
                }
                // 更早的会话不可能包含更晚的登出事件。
                break;
            }
        }
    }
    latest
}

/// 读一个会话的 `main.log`，返回**最后一条**显式登出记录。
fn last_logout_in_session(log_path: &std::path::Path) -> Option<(i64, Option<String>)> {
    let file = std::fs::File::open(log_path).ok()?;
    let mut found: Option<(i64, Option<String>)> = None;
    for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
        let Some(position) = line.find(TRAE_LOGOUT_MARKER) else {
            continue;
        };
        let Some(timestamp) = line
            .split_whitespace()
            .next()
            .and_then(|prefix| chrono::DateTime::parse_from_rfc3339(prefix).ok())
            .map(|time| time.timestamp())
        else {
            continue;
        };
        let uid = line[position + TRAE_LOGOUT_MARKER.len()..]
            .trim()
            .trim_matches(['"', '\''])
            .to_string();
        let uid = (!uid.is_empty() && uid != "undefined" && uid != "null").then_some(uid);
        found = Some((timestamp, uid));
    }
    found
}

/// Trae 自动恢复的判定与执行。
///
/// `probe` / `acquire_lock` 是测试接缝：生产路径分别用上游探针与
/// [`trae_profile::try_profile_op_lock`]；测试注入固定结果，避免发网络请求、
/// 也避免与并行用例争抢全局锁。
async fn restore_trae_with<F, Fut, L>(
    variant: TraeVariant,
    client_running: bool,
    probe: F,
    acquire_lock: L,
) -> Option<Value>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<(), CalcCreditsError>>,
    L: FnOnce() -> Option<MutexGuard<'static, ()>> + Send + 'static,
{
    if client_running {
        return None;
    }
    // 客户端仍登录着（能解出 uid）⇒ 无需恢复。
    if trae_profile::client_login_uid_for(variant).is_some() {
        return None;
    }
    // 恢复目标：实际观察到的客户端账号优先；没有观察记录才回落记账文件。
    let observation = trae_profile::last_client_account_observation_for(variant);
    let uid = observation
        .as_ref()
        .map(|observation| observation.uid.clone())
        .or_else(|| trae_profile::current_account_for(variant))?;
    /* ★ 退出原因 / 账号归属确认（评审 P2，2026-12-07）：维护检查受 5 分钟节流，
    观察记录可能在「用户手动登录 B 又退出 B」之后仍停在 A。客户端显式登出会写日志；
    只要登出事件发生在**最后一次观察之后**，这条记录就不再代表「客户端实际登录的
    账号」，无法确认归属 ⇒ 跳过本轮，等下一次真正观察到登录态再恢复。 */
    let observed_at = observation
        .as_ref()
        .map(|observation| observation.observed_at);
    if let Some((logout_at, logged_out_uid)) = latest_client_logout_evidence(variant, observed_at) {
        let stale = observed_at
            .map(|observed_at| logout_at >= observed_at)
            // 没有观察记录 ⇒ 无法证明归属，同样跳过。
            .unwrap_or(true);
        if stale {
            trae_store::append_log(
                &trae_paths::switcher_log_file_for(variant),
                &format!(
                    "自动恢复跳过: user={uid} 原因=客户端在 {logout_at} 之后显式登出过{}，观察记录已过期",
                    logged_out_uid
                        .map(|logged_out_uid| format!("（{logged_out_uid}）"))
                        .unwrap_or_default()
                ),
            );
            return None;
        }
    }
    let snapshot = trae_paths::profile_dir_for(variant, &uid).filter(|dir| dir.is_dir())?;
    if !trae_profile::client_state_looks_complete(&snapshot) {
        return None;
    }
    let (jwt, expires, snapshot_uid) =
        credential_sync::credential_material_in_dir_any(&snapshot, variant)?;
    // 快照必须确实属于目标账号：历史上有过「把当前登录态存进别人槽位」的污染，
    // 不核对归属就会把别人的登录态写回客户端（评审 P2，2026-12-07）。
    if snapshot_uid.as_deref() != Some(uid.as_str()) {
        trae_store::append_log(
            &trae_paths::switcher_log_file_for(variant),
            &format!("自动恢复跳过: 快照 {uid} 的凭据归属与槽位不一致"),
        );
        return None;
    }
    let expires = expires?;
    if expires - now_secs() < MIN_REMAINING_SECS {
        return None;
    }

    /* ★ 退出原因确认：客户端主动登出会调用上游 `Logout` 吊销当前令牌；会话过期 /
    客户端把本地状态判坏而强制登出时，令牌通常仍然有效。因此先做一次**不消费
    refresh token** 的探针：
    - 被上游明确拒绝 ⇒ 视为主动登出 / 已作废，**不恢复**；
    - 暂时失败（断网 / 限频 / 5xx）⇒ 无法确认，本轮跳过（下一轮再试）。
    探针只读 JWT，不碰 refresh 材料，符合「同一账号只有一个续期者」的纪律。 */
    let probed_jwt = jwt.clone();
    if let Err(error) = probe(jwt).await {
        let reason = match &error {
            CalcCreditsError::CredentialRejected(_) => {
                "上游拒绝该凭据（可能是用户主动登出或会话已作废）".to_string()
            }
            _ => format!("凭据有效性暂时无法确认（{error}）"),
        };
        trae_store::append_log(
            &trae_paths::switcher_log_file_for(variant),
            &format!("自动恢复跳过: user={uid} 原因={reason}"),
        );
        return None;
    }

    // 写入动作是阻塞 IO，且要与切换 / 保存排成队：放到 blocking 池，锁与复核都在池内，
    // 避免在异步 worker 上做整目录复制。
    let uid_for_log = uid.clone();
    let handle = tokio::task::spawn_blocking(move || {
        let Some(_guard) = acquire_lock() else {
            return None; // 有切换 / 保存在进行：本轮跳过，绝不交错写
        };
        // 跨进程租约：后台 server 与桌面端同时操作登录态时，后到者跳过本轮。
        let Some(_lease) =
            crate::modules::trae::profile_lease::try_acquire(variant, "auto_restore")
                .ok()
                .flatten()
        else {
            return None;
        };
        // ★ 锁内复核：等待探针期间客户端可能被启动、目标账号可能被切换。
        if trae_platform::is_running_for(variant) {
            return None;
        }
        if trae_profile::client_login_uid_for(variant).is_some() {
            return None;
        }
        /* ★ 锁内再次核对「退出证据」（评审 P2，2026-12-07）：探针等待可覆盖整个
        HTTP 超时窗口，期间用户可能打开客户端、登录并主动退出另一账号。锁前那次
        检查发生在探针**之前**，写入前必须用最新日志再确认观察记录仍然有效。 */
        if let Some((logout_at, _)) = latest_client_logout_evidence(variant, observed_at) {
            if observed_at.map(|at| logout_at >= at).unwrap_or(true) {
                return None;
            }
        }
        let target = trae_profile::last_client_account_for(variant)
            .or_else(|| trae_profile::current_account_for(variant));
        if target.as_deref() != Some(uid.as_str()) {
            return None;
        }
        if !snapshot.is_dir() || !trae_profile::client_state_looks_complete(&snapshot) {
            return None;
        }
        /* ★ 锁内复核快照仍是**探针验证的那一份**（评审 P2，2026-12-07）：探针等待
        期间用户可能删除槽位并导入同 UID 的另一份快照（不改变观察记录、也不产生
        登出日志）。凭据一变 ⇒ 这份材料没被上游验证过，本轮跳过。 */
        let still_probed = credential_sync::credential_material_in_dir_any(&snapshot, variant)
            .map(|(jwt_now, _, uid_now)| {
                jwt_now == probed_jwt && uid_now.as_deref() == Some(uid.as_str())
            })
            .unwrap_or(false);
        if !still_probed {
            trae_store::append_log(
                &trae_paths::switcher_log_file_for(variant),
                &format!("自动恢复跳过: user={uid} 快照在探针等待期间被替换"),
            );
            return None;
        }
        match trae_profile::restore_from_slot_for(variant, &uid) {
            Ok(files) => Some(json!({
                "platform": "trae",
                "variant": variant.as_str(),
                "uid": uid,
                "action": "restored",
                "fileCount": files,
            })),
            Err(error) => Some(json!({
                "platform": "trae",
                "variant": variant.as_str(),
                "uid": uid,
                "action": "failed",
                "error": error,
            })),
        }
    });
    match handle.await {
        Ok(action) => action,
        Err(error) => {
            trae_store::append_log(
                &trae_paths::switcher_log_file_for(variant),
                &format!("自动恢复任务异常: user={uid_for_log} 原因={error}"),
            );
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::trae::icube;

    /// ★ 节流名额必须**原子**：并发调用者里只能有一个执行本轮。
    ///
    /// 可证伪：把 `claim_check_slot` 改回 load→store ⇒ 多线程下 winner 会大于 1。
    #[test]
    fn check_slot_claim_allows_exactly_one_winner() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{Arc, Barrier};

        let slot = Arc::new(AtomicI64::new(0));
        let barrier = Arc::new(Barrier::new(8));
        let winners = Arc::new(AtomicUsize::new(0));
        let now = 1_700_000_000;
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let slot = slot.clone();
                let barrier = barrier.clone();
                let winners = winners.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    if claim_check_slot(now, &slot) {
                        winners.fetch_add(1, Ordering::SeqCst);
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("线程不应 panic");
        }
        assert_eq!(winners.load(Ordering::SeqCst), 1, "同一轮只能有一个执行者");
        // 窗口过后允许再次执行。
        assert!(claim_check_slot(now + CHECK_INTERVAL_SECS + 1, &slot));
    }

    /// WorkBuddy：客户端明确「会话过期」登出、客户端未运行、账号库有可用材料
    /// ⇒ 自动写回认证文件（不启动客户端）；用户主动登出（其他 reason）不抢。
    #[test]
    fn workbuddy_auto_restores_after_session_expired_logout() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let region = Region::Cn;
        let auth_path = auth_file::auth_file_path_for(region);
        std::fs::create_dir_all(auth_path.parent().unwrap()).unwrap();
        std::fs::write(
            auth_file::logout_origin_path_for(region),
            serde_json::to_vec(&json!({
                "reason": "session_expired",
                "identity": {"userId": "wb-u1"},
            }))
            .unwrap(),
        )
        .unwrap();
        let now = now_ms();
        account::save_accounts_for(
            region,
            &[json!({
                "id": "wb-1",
                "uid": "wb-u1",
                "nickname": "wb",
                "domain": "www.workbuddy.cn",
                "access_token": "plain-access",
                "refresh_token": "plain-refresh",
                "expiresAt": now + 3_600_000,
                "refreshExpiresAt": now + 7_200_000,
                "lastUsedAt": 1,
                "auth_raw": {
                    "accessToken": "plain-access",
                    "refreshToken": "plain-refresh",
                    "domain": "www.workbuddy.cn",
                },
                "profile_raw": {"uid": "wb-u1"},
            })],
        )
        .unwrap();

        let action = restore_workbuddy_with(region, false).expect("应自动恢复");
        assert_eq!(action["action"], "restored");
        let doc = auth_file::read_auth_file_for(region).expect("认证文件应已写回");
        assert_eq!(
            doc.pointer("/account/uid").and_then(Value::as_str),
            Some("wb-u1")
        );
        assert!(!auth_file::logout_marker_path_for(region).exists());

        // 用户主动登出（reason 不是会话过期）⇒ 不抢着登录。
        std::fs::write(
            auth_file::logout_origin_path_for(region),
            serde_json::to_vec(&json!({
                "reason": "user_logout",
                "identity": {"userId": "wb-u1"},
            }))
            .unwrap(),
        )
        .unwrap();
        let _ = std::fs::remove_file(&auth_path);
        assert!(restore_workbuddy_with(region, false).is_none());
    }

    /// 在**客户端数据目录**里铺一份「已启动但未登录」的状态。
    fn seed_logged_out_client(variant: TraeVariant) -> std::path::PathBuf {
        let client_dir = trae_platform::detect_data_dir_for(variant).expect("客户端目录");
        std::fs::create_dir_all(client_dir.join("User").join("globalStorage")).unwrap();
        client_dir
    }

    /// 铺一份**完整且未过期**的账号快照（含服务端数据键）。
    fn seed_complete_snapshot(variant: TraeVariant, uid: &str, exp: i64) {
        let snapshot = trae_paths::profile_dir_for(variant, uid).expect("快照目录");
        std::fs::create_dir_all(snapshot.join("User").join("globalStorage")).unwrap();
        std::fs::write(
            icube::storage_path_in_dir(&snapshot),
            serde_json::to_vec(&json!({
                icube::CLOUDIDE_KEY:
                    icube::test_support::synthetic_cloudide_envelope(uid, exp),
                icube::SERVER_DATA_KEY: "{}",
            }))
            .unwrap(),
        )
        .unwrap();
    }

    /// Trae：客户端未运行且没有登录态、实际客户端账号有完整且未过期的快照
    /// ⇒ 探针通过后把快照写回客户端目录（不启动客户端）。
    #[tokio::test]
    async fn trae_auto_restores_a_valid_snapshot_when_client_has_no_login() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let uid = "trae-u1";
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, uid, now_secs() + 3600);
        trae_profile::record_last_client_account_for(variant, uid);

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async { Ok(()) },
            || Some(trae_profile::profile_op_lock()),
        )
        .await
        .expect("应自动恢复");
        assert_eq!(action["action"], "restored");
        assert!(
            icube::storage_path_in_dir(&client_dir).is_file(),
            "快照必须已写回客户端目录"
        );
    }

    /// ★ 主动登出（令牌被上游吊销）⇒ 探针被拒，不得把用户重新登回去。
    #[tokio::test]
    async fn trae_auto_restore_skips_a_revoked_session() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let uid = "trae-u1";
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, uid, now_secs() + 3600);
        trae_profile::record_last_client_account_for(variant, uid);

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async {
                Err(CalcCreditsError::CredentialRejected(
                    "凭据已失效".to_string(),
                ))
            },
            || Some(trae_profile::profile_op_lock()),
        )
        .await;
        assert!(action.is_none(), "被上游拒绝的会话不得恢复");
        assert!(
            !icube::storage_path_in_dir(&client_dir).is_file(),
            "客户端目录不得被写入"
        );
    }

    /// ★ 暂时性探针失败（断网 / 限频）⇒ 无法确认退出原因，本轮不恢复。
    #[tokio::test]
    async fn trae_auto_restore_defers_on_transient_probe_failure() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let uid = "trae-u1";
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, uid, now_secs() + 3600);
        trae_profile::record_last_client_account_for(variant, uid);

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async { Err(CalcCreditsError::Transient("断网".to_string())) },
            || Some(trae_profile::profile_op_lock()),
        )
        .await;
        assert!(action.is_none(), "暂时性失败不得触发恢复");
        assert!(!icube::storage_path_in_dir(&client_dir).is_file());
    }

    /// ★ 官方手动换号后 `current_account.txt` 仍是旧账号：恢复目标必须取
    /// 「实际观察到的客户端账号」，而不是把更早的账号恢复回去。
    #[tokio::test]
    async fn trae_auto_restore_prefers_the_observed_client_account() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, "old-account", now_secs() + 3600);
        seed_complete_snapshot(variant, "observed-account", now_secs() + 3600);
        // 记账仍停在旧账号；观察记录是客户端实际登录过的账号。
        trae_profile::set_current_account_for(variant, "old-account").unwrap();
        trae_profile::record_last_client_account_for(variant, "observed-account");

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async { Ok(()) },
            || Some(trae_profile::profile_op_lock()),
        )
        .await
        .expect("应按实际观察到的账号恢复");
        assert_eq!(action["uid"], "observed-account");
        let info =
            icube::cloudide_auth_info_from_dir(&client_dir, variant).expect("应已恢复登录态");
        assert_eq!(info.user_id.as_deref(), Some("observed-account"));
    }

    /// 在客户端数据目录的**指定会话**里写一条「显式登出」日志。
    fn seed_client_logout_log_in_session(
        variant: TraeVariant,
        session_name: &str,
        logged_at: i64,
        uid: &str,
    ) {
        let client_dir = trae_platform::detect_data_dir_for(variant).expect("客户端目录");
        let session = client_dir.join("logs").join(session_name);
        std::fs::create_dir_all(&session).unwrap();
        let stamp = chrono::DateTime::from_timestamp(logged_at, 0)
            .expect("合法时间戳")
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        std::fs::write(
            session.join("main.log"),
            format!("{stamp} [info] [MainICubeAuthManagementService] logout userId is {uid}\n"),
        )
        .unwrap();
    }

    /// 在客户端数据目录里写一条「显式登出」日志（固定会话名）。
    fn seed_client_logout_log(variant: TraeVariant, logged_at: i64, uid: &str) {
        seed_client_logout_log_in_session(variant, "20261207T120000", logged_at, uid);
    }

    /// ★ 观察记录过期：用户在两次维护检查之间手动登录 B 又退出 B，记录仍停在 A ⇒
    /// 只要 A 的快照有效就会被恢复。客户端显式登出日志必须让它跳过（评审 P2）。
    #[tokio::test]
    async fn trae_auto_restore_skips_when_a_logout_happened_after_the_observation() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let now = now_secs();
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, "account-a", now + 3600);
        // 最后一次观察是 10 分钟前；之后客户端显式登出了**另一个账号 B**。
        trae_profile::record_last_client_account_at(variant, "account-a", now - 600);
        seed_client_logout_log(variant, now - 60, "account-b");

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async { Ok(()) },
            || Some(trae_profile::profile_op_lock()),
        )
        .await;
        assert!(action.is_none(), "显式登出之后的过期观察不得触发恢复");
        assert!(!icube::storage_path_in_dir(&client_dir).is_file());
    }

    /// ★ 探针等待期间用户登录 B 并主动退出：锁前的检查发生在探针**之前**，
    /// 写入前必须用最新日志再复核一次（评审 P2，2026-12-07）。
    ///
    /// 可证伪：删掉 `spawn_blocking` 闭包里的锁内登出复核 ⇒ 本用例红（恢复发生）。
    #[tokio::test]
    async fn trae_auto_restore_rechecks_logout_evidence_after_the_probe() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let now = now_secs();
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, "account-a", now + 3600);
        trae_profile::record_last_client_account_at(variant, "account-a", now - 60);

        let action = restore_trae_with(
            variant,
            false,
            move |_jwt| async move {
                // 模拟探针等待期间：用户登录 B 并主动退出（登出事件晚于观察记录）。
                seed_client_logout_log(variant, now_secs(), "account-b");
                Ok(())
            },
            || Some(trae_profile::profile_op_lock()),
        )
        .await;

        assert!(action.is_none(), "探针期间发生的显式登出必须在写入前被复核");
        assert!(!icube::storage_path_in_dir(&client_dir).is_file());
    }

    /// ★ 探针等待期间快照被另一份同 UID 的材料替换（删槽位 + 重新保存 / 导入）：
    /// 这份材料**没有**被上游验证过，写入前必须核对凭据指纹（评审 P2，2026-12-07）。
    ///
    /// 可证伪：删掉锁内的 `still_probed` 复核 ⇒ 恢复照样发生，本用例红。
    #[tokio::test]
    async fn trae_auto_restore_skips_when_the_snapshot_changed_during_the_probe() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let now = now_secs();
        let uid = "trae-u1";
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, uid, now + 3600);
        trae_profile::record_last_client_account_for(variant, uid);

        let action = restore_trae_with(
            variant,
            false,
            move |_jwt| async move {
                // 模拟探针等待期间：槽位被删除并写入同 UID 的另一份快照（不同令牌）。
                seed_complete_snapshot(variant, uid, now + 7200);
                Ok(())
            },
            || Some(trae_profile::profile_op_lock()),
        )
        .await;

        assert!(action.is_none(), "已被替换的快照不得恢复（未经验证的材料）");
        assert!(!icube::storage_path_in_dir(&client_dir).is_file());
    }

    /// 登出事件发生在观察**之前** ⇒ 属于历史，不影响恢复。
    #[tokio::test]
    async fn trae_auto_restore_ignores_a_logout_older_than_the_observation() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let now = now_secs();
        let uid = "trae-u1";
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, uid, now + 3600);
        seed_client_logout_log(variant, now - 1200, uid);
        trae_profile::record_last_client_account_at(variant, uid, now);

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async { Ok(()) },
            || Some(trae_profile::profile_op_lock()),
        )
        .await
        .expect("历史登出不影响恢复");
        assert_eq!(action["action"], "restored");
        assert!(icube::storage_path_in_dir(&client_dir).is_file());
    }

    /// ★ 登出后客户端又以登出态启动多次：登出证据落在第 4 个及更早的会话里，
    /// 不能只扫最近 3 个会话（评审 P2，2026-12-07）。
    #[tokio::test]
    async fn trae_auto_restore_scans_beyond_the_last_three_sessions() {
        let _env = crate::modules::trae::test_support::TempEnv::empty();
        let variant = TraeVariant::TraeMerged;
        let now = now_secs();
        let client_dir = seed_logged_out_client(variant);
        seed_complete_snapshot(variant, "account-a", now + 3600);
        let observed_at = now - 3600;
        trae_profile::record_last_client_account_at(variant, "account-a", observed_at);
        // 会话名 = 观察时刻的本地时间；登出发生在观察之后、落在**较早**的会话里。
        let base = chrono::TimeZone::timestamp_opt(&chrono::Local, observed_at, 0)
            .single()
            .expect("本地时间");
        let session_name = |hours: i64| {
            (base + chrono::Duration::hours(hours))
                .format("%Y%m%dT%H%M%S")
                .to_string()
        };
        seed_client_logout_log_in_session(variant, &session_name(0), now - 60, "account-b");
        // 之后客户端又在登出态启动了 3 次（更新的会话，没有登出记录）。
        for hours in 1..=3 {
            let session = client_dir.join("logs").join(session_name(hours));
            std::fs::create_dir_all(&session).unwrap();
            std::fs::write(
                session.join("main.log"),
                "2026-12-07T12:00:00.000Z [info] no logout in this session\n",
            )
            .unwrap();
        }

        let action = restore_trae_with(
            variant,
            false,
            |_jwt| async { Ok(()) },
            || Some(trae_profile::profile_op_lock()),
        )
        .await;
        assert!(action.is_none(), "登出证据在更早会话里时也必须阻止恢复");
        assert!(!icube::storage_path_in_dir(&client_dir).is_file());
    }

    /// 选账号：只看目标 uid、域匹配、未被判死、令牌剩余足够。
    #[test]
    fn workbuddy_pick_requires_a_live_matching_account() {
        let now = now_ms();
        let live = json!({
            "uid": "u1",
            "domain": "www.workbuddy.cn",
            "expiresAt": now + 3_600_000,
            "lastUsedAt": 1,
        });
        let dead = json!({
            "uid": "u1",
            "domain": "www.workbuddy.cn",
            "expiresAt": now + 3_600_000,
            "needs_relogin": true,
        });
        let expiring = json!({
            "uid": "u1",
            "domain": "www.workbuddy.cn",
            "expiresAt": now + 60_000,
        });
        let other_uid = json!({
            "uid": "u2",
            "domain": "www.workbuddy.cn",
            "expiresAt": now + 3_600_000,
        });
        let wrong_domain = json!({
            "uid": "u1",
            "domain": "www.workbuddy.ai",
            "expiresAt": now + 3_600_000,
        });
        let selected = |records: Vec<Value>| {
            records
                .into_iter()
                .filter(|record| {
                    record.get("uid").and_then(Value::as_str) == Some("u1")
                        && record
                            .get("domain")
                            .and_then(Value::as_str)
                            .is_some_and(|domain| region_of(domain) == Region::Cn)
                        && record.get("needs_relogin").and_then(Value::as_bool) != Some(true)
                        && record
                            .get("expiresAt")
                            .and_then(Value::as_i64)
                            .is_some_and(|expires| expires - now > MIN_REMAINING_SECS * 1000)
                })
                .max_by_key(|record| {
                    record
                        .get("lastUsedAt")
                        .and_then(Value::as_i64)
                        .unwrap_or(0)
                })
        };
        assert!(selected(vec![live.clone()]).is_some());
        assert!(selected(vec![dead]).is_none());
        assert!(selected(vec![expiring]).is_none());
        assert!(selected(vec![other_uid]).is_none());
        assert!(selected(vec![wrong_domain]).is_none());
    }
}
