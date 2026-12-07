//! Token 刷新与保活。
//!
//! 对照 server.py `refresh_account_token` / `ensure_fresh_token` /
//! `run_keepalive_cycle`。
//!
//! **region 化**：新增 `*_for(region, …)` 变体；旧 CN 签名保留为薄包装。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::AtomicBool;

use crate::modules::account::{
    self, envelope_refresh_error, find_account_for, get_str, load_accounts_for,
};
use crate::modules::config::{
    http_request, load_checkin_config, norm_ts, now_ms, RunFlagGuard, WORKBUDDY_API_PREFIX,
};
use crate::modules::refresh_gate::with_refresh_lock;
use crate::modules::region::{domain_matches, region_spec, Region};
use crate::modules::runtime_log;
use crate::modules::{at_rest, auth_file};

// 保活运行标志按 region 独立：CN / Global 都会真正执行保活，若共用一个全局标志，
// 一版的保活周期会把另一版误报为 skipped/already_running（违反 PRD G1「两版互不污染」）。
static KEEPALIVE_RUNNING_CN: AtomicBool = AtomicBool::new(false);
static KEEPALIVE_RUNNING_GLOBAL: AtomicBool = AtomicBool::new(false);

/// 取该 region 独立的保活运行标志。
fn keepalive_running_flag(region: Region) -> &'static AtomicBool {
    match region {
        Region::Cn => &KEEPALIVE_RUNNING_CN,
        Region::Global => &KEEPALIVE_RUNNING_GLOBAL,
    }
}

/// `expiresIn` / `refreshExpiresIn`（相对秒）的合理上界：10 年。
///
/// 官方接口在正常情况下回一个正数秒数；但**缺字段与脏值是两种不同的情况**，
/// 且都必须与「合法值」区分开：
///
/// · **缺字段** ⇒ 调用方保留旧到期时间（不臆测）；
/// · **越界值**（负数、0、荒谬的大数）⇒ 同样保留旧值。
///
/// 若不设上界就照写，一个脏值会把 `expiresAt` 写成过去或几百年后 ——
/// 面板上的有效期进度条与倒计时会跟着显示误导信息，而刷新本身是成功的，
/// 用户完全看不出问题出在哪个字段。
///
/// 依据：上游参照实现与 `ithtelab/workbuddy-manager` 的刷新实现都做同一件事
/// （后者注释写明「expiresIn 缺省时**保留旧到期时间** —— 拿不到就不要乱写」，
/// 并显式排除了 `bool` 与越界值）。
const MAX_RELATIVE_EXPIRY_SECONDS: i64 = 10 * 365 * 86400;

/// 从响应字段里取一个**可信**的相对秒数；缺失或越界一律返回 `None`。
///
/// `serde_json` 里 `true` 不是 number，故 `as_i64()` 对布尔已自然返回 `None`，
/// 不需要额外判 `is_boolean`。
fn sane_relative_seconds(value: Option<&Value>) -> Option<i64> {
    let seconds = value?.as_i64()?;
    (0 < seconds && seconds < MAX_RELATIVE_EXPIRY_SECONDS).then_some(seconds)
}

/// 刷新失败的归类。
///
/// 只有「凭据本身不可用」才写 `needs_relogin`；网络 / 限流 / 上游 5xx 属瞬时故障，
/// 写死标记会让卡片一直挂着「需重新登录」，而下一轮重试往往就能成功。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefreshFailureClass {
    /// 凭据失效：必须重新登录（refresh token 被吊销 / 过期 / 缺失）。
    Auth,
    /// 瞬时故障：网络错误、限流、上游网关错误 —— 只记录，不改凭据状态。
    Transient,
}

fn classify_refresh_failure(code: i64) -> RefreshFailureClass {
    // `code` 取自刷新响应：网络层失败恒为 `-1`（`config::http_request`），
    // 非 2xx 时是 HTTP 状态码或上游业务码。
    let transient =
        code == -1 || code == 408 || code == 425 || code == 429 || (500..=599).contains(&code);
    if transient {
        RefreshFailureClass::Transient
    } else {
        RefreshFailureClass::Auth
    }
}

/// 账号稳定标识（`id` 优先，旧数据回落 `uid`）：闸门键与闸门内重读都用它。
fn account_identity(account: &Value) -> Option<String> {
    ["id", "uid"]
        .iter()
        .filter_map(|key| account.get(*key).and_then(Value::as_str))
        .find(|value| !value.is_empty())
        .map(str::to_string)
}

fn refresh_lock_key(region: Region, identity: &str) -> String {
    format!("wb:{}:{identity}", region.as_str())
}

/// 跳过原因：该账号由客户端自己保活（写在**返回值**上，不落盘）。
///
/// ⚠️ 它挂在账号对象上，**任何把刷新结果写回账号库的调用方都必须先去掉它**；
/// 一旦被 upsert 进库，它就成了永远不会被清掉的陈旧陈述。
const SKIP_REASON_CLIENT_OWNED: &str = "client_owned";

/// 会话 id 只取前 8 位进日志：够区分两条会话，又不至于把整串标识抄进日志。
fn short_session(value: Option<&str>) -> String {
    match value {
        Some(value) => value.chars().take(8).collect(),
        None => "-".to_string(),
    }
}

fn mark_transient_failure(account: &mut Value, reason: String) {
    account["last_refresh_error"] = json!(reason);
    account["last_refresh_error_at"] = json!(now_ms());
}

fn mark_auth_failure(account: &mut Value, reason: String) {
    account["needs_relogin"] = json!(true);
    account["needs_relogin_reason"] = json!(reason);
}

/// 成功刷新后清掉所有失败标记，卡片才会从红标回到正常。
fn clear_refresh_failure(account: &mut Value) {
    let map = account.as_object_mut().unwrap();
    map.remove("needs_relogin");
    map.remove("needs_relogin_reason");
    map.remove("last_refresh_error");
    map.remove("last_refresh_error_at");
}

/// 刷新链路**会改**的令牌字段。落盘时只列这些，禁止整条回写（见
/// [`persist_refresh_fields`]）。
const REFRESH_TOKEN_FIELDS: [&str; 5] = [
    "access_token",
    "refresh_token",
    "expiresAt",
    "refreshExpiresAt",
    "refreshedAt",
];

/// 刷新失败标记字段（成功时删除，失败时只写这几个）。
const REFRESH_FAILURE_FIELDS: [&str; 4] = [
    "needs_relogin",
    "needs_relogin_reason",
    "last_refresh_error",
    "last_refresh_error_at",
];

/// 解锁信封凭据时可能被替换的字段（`at_rest::unlock_account_for` 的同一组）。
const UNLOCK_FIELDS: [&str; 3] = ["access_token", "refresh_token", "nickname"];

/// 从账号上摘出指定字段，作为字段级补丁。
fn fields_patch(account: &Value, fields: &[&str]) -> Value {
    let mut patch = serde_json::Map::new();
    for key in fields {
        if let Some(value) = account.get(*key) {
            patch.insert((*key).to_string(), value.clone());
        }
    }
    Value::Object(patch)
}

/// 只收集**值确实变了**的字段（解锁 / adoption 前后对比）。
fn changed_fields_patch(before: &Value, after: &Value, fields: &[&str]) -> Value {
    let mut patch = serde_json::Map::new();
    for key in fields {
        if before.get(*key) != after.get(*key) {
            if let Some(value) = after.get(*key) {
                patch.insert((*key).to_string(), value.clone());
            }
        }
    }
    Value::Object(patch)
}

/// 合并两个字段补丁（后者覆盖前者）。
fn merged_patch(base: &Value, extra: &Value) -> Value {
    let mut patch = base.as_object().cloned().unwrap_or_default();
    if let Some(extra) = extra.as_object() {
        for (key, value) in extra {
            patch.insert(key.clone(), value.clone());
        }
    }
    Value::Object(patch)
}

/// 把刷新结果**按字段**写入账号库；返回是否真的落盘。
///
/// # 为什么不再整条 `upsert`（2026-12-05 安全审计 P1）
///
/// 网络请求期间用户可能删除账号或修改备注。整条回写会复活已删账号、覆盖新备注；
/// 写盘失败又只被 `let _ =` 吞掉，随后仍记录 `refresh=ok`。
///
/// - 账号已不在库中 ⇒ `Ok(None)`，**不新增**，返回对象带 `refresh_save_error`；
/// - 写盘失败 ⇒ 新令牌仍留在返回对象里（本次请求可用），但同样带 `refresh_save_error`
///   —— 调用方与界面不得把它当成「已保存的成功刷新」。
fn persist_refresh_fields(
    region: Region,
    account: &mut Value,
    set: &Value,
    remove: &[&str],
) -> bool {
    let Some(identity) = account_identity(account) else {
        account["refresh_save_error"] = json!("账号缺少 id / uid，刷新结果未写回");
        runtime_log::error("refresh", "刷新结果缺少账号标识，已跳过写回");
        return false;
    };
    // 账号已被删除 ⇒ 不新增；这里只改**仍在库中**的记录。
    match crate::modules::account::patch_account_for(region, &identity, set, remove) {
        Ok(Some(_)) => true,
        Ok(None) => {
            account["refresh_save_error"] = json!("账号已被删除，刷新结果未写回");
            runtime_log::warn(
                "refresh",
                format!("refresh_save_skipped=deleted identity={identity}"),
            );
            false
        }
        Err(error) => {
            account["refresh_save_error"] = json!(format!("刷新结果保存失败：{error}"));
            runtime_log::error("refresh", format!("刷新结果保存失败：{error}"));
            false
        }
    }
}

/// 官方 auth 文件（`workbuddy-desktop.info`）里当前登录态的快照。
///
/// # 为什么刷新链路必须看它
///
/// 官方客户端（桌面主进程 / CLI Host）每次启动都会立即刷新，并把轮换后的新令牌
/// **写回该文件**；而 AccSwitch 此前只在「切换账号」时写这个文件，刷新后只更新自己的
/// `accounts.json`。两边各刷各的 ⇒ 同一账号出现两代 refresh token，后刷新的一方会被
/// 服务端按「轮换令牌重用」处理，整条会话被吊销
/// （`12153 invalid_grant: refresh token revoked (http 401)`）。
///
/// 因此刷新前先采用文件里更新的一代、刷新后把新一代写回，才能消除这条分叉。
struct AuthFileSession {
    uid: String,
    domain: String,
    /// 文件里的 `lastRefreshTime`（毫秒）：判断「谁更新」，并作为写回前的并发护栏。
    last_refresh: i64,
    /// 文件里的 `sessionState`（它在认证文件里是**明文**）。只用于日志：排「两边为什么
    /// 会各持一条会话」时，`sid` 前缀比任何时间戳都直观。
    session_state: Option<String>,
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_at: Option<i64>,
    refresh_expires_at: Option<i64>,
}

impl AuthFileSession {
    /// 文件里的会话是否就是 `account` 这一条登录态。
    ///
    /// **uid 与 domain 必须同时匹配**：同一 uid 在 codebuddy.cn / workbuddy.cn 下是
    /// 两份不同的凭据，只按 uid 认会把另一域名的令牌写进账号，反而毁掉登录态。
    fn matches_account(&self, region: Region, account: &Value) -> bool {
        let Some(uid) = get_str(account, "uid") else {
            return false;
        };
        if uid != self.uid || self.domain.is_empty() {
            return false;
        }
        // ★ 2026-12-04：**按 region 判，不按域名字符串判**。
        //
        //   账号库里的 `account.domain` 是 **API 域**（CN 实测 `www.codebuddy.cn`，
        //   取自 `region_spec(..).billing_base`），而认证文件里的 `auth.domain` 是
        //   **凭据域**（CN 实测 `www.workbuddy.cn`）。两者本来就不是同一个字符串 ——
        //   按 `eq_ignore_ascii_case` 比，所有真实 CN 账号都判成「不是同一个账号」，
        //   于是 `adopt_newer_auth_file_session` 与 `sync_refreshed_account_to_auth_file`
        //   **双双静默 return**：v2026.12.21124 的「双向同步」在真实数据上从未生效，
        //   客户端与本工具照样各持一代 RT（2026-12-04 20:35 会话被撤销的直接原因）。
        //
        //   真正要守的安全属性是「别把 Global 的凭据写进 CN」（安全红线 F），
        //   那一条 `domain_matches` 就够；uid + region 才是身份，域名只是它的写法之一。
        if !domain_matches(region, &self.domain) {
            return false;
        }
        // 账号记录那边只要求「不是另一个 region 的域」：缺省 / 空域按「没写」放过
        // （历史数据里确实存在没有 `domain` 的老账号），有值就必须落在同一个 region。
        match get_str(account, "domain") {
            Some(domain) if !domain.is_empty() => domain_matches(region, &domain),
            _ => true,
        }
    }
}

/// 取令牌字段：兼容官方驼峰与旧版下划线命名；空串视为缺失。
fn session_secret(obj: &Value, camel: &str, snake: &str) -> Option<String> {
    obj.get(camel)
        .or_else(|| obj.get(snake))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// 把官方 auth 文档解析成账号级快照（纯函数，不做 IO / 不启子进程）。
fn auth_file_session(doc: &Value) -> Option<AuthFileSession> {
    let auth = doc.get("auth").filter(|value| value.is_object());
    let auth = auth.unwrap_or(doc);
    let uid = doc
        .get("account")
        .and_then(|account| get_str(account, "uid"))
        .or_else(|| get_str(auth, "uid"))?;
    Some(AuthFileSession {
        uid,
        domain: get_str(auth, "domain")
            .or_else(|| get_str(doc, "domain"))
            .unwrap_or_default(),
        last_refresh: norm_ts(auth.get("lastRefreshTime"))
            .or_else(|| norm_ts(auth.get("refreshedAt")))
            .unwrap_or(0),
        session_state: get_str(auth, "sessionState").filter(|value| !value.is_empty()),
        access_token: session_secret(auth, "accessToken", "access_token"),
        refresh_token: session_secret(auth, "refreshToken", "refresh_token"),
        expires_at: norm_ts(auth.get("expiresAt")),
        refresh_expires_at: norm_ts(auth.get("refreshExpiresAt")),
    })
}

/// 尽力解开文件里的加密信封令牌（仅在「同账号且比本地新」时才会走到）。
///
/// 解不开**不报错、不阻断**：此时 `refresh_token` 仍为 `None`，调用方会退回使用
/// 账号库里的令牌（与改造前行为一致）。
fn unlock_auth_file_session(region: Region, doc: &Value, session: &mut AuthFileSession) {
    let auth = doc.get("auth").filter(|value| value.is_object());
    let auth = auth.unwrap_or(doc);
    let probe = json!({
        "access_token": auth
            .get("accessToken")
            .or_else(|| auth.get("access_token"))
            .cloned()
            .unwrap_or(Value::Null),
        "refresh_token": auth
            .get("refreshToken")
            .or_else(|| auth.get("refresh_token"))
            .cloned()
            .unwrap_or(Value::Null),
    });
    if !at_rest::is_unlockable(&probe) {
        return;
    }
    match at_rest::unlock_account_for(region, &probe) {
        Ok(Some(unlocked)) => {
            session.access_token =
                get_str(&unlocked, "access_token").filter(|value| !value.is_empty());
            session.refresh_token =
                get_str(&unlocked, "refresh_token").filter(|value| !value.is_empty());
        }
        Ok(None) => {}
        Err(error) => eprintln!("[refresh] 官方认证文件令牌未解锁（{}）", error.code()),
    }
}

/// 「跟官方认证文件打交道」这一步的结果 —— 唯一目的是让运行日志能归因。
///
/// 2026-12-04 那次事故排查只能靠时间戳反推，根因就是这里**全程静默**：
/// 判定不匹配、文件更旧、信封解不开、写回被并发护栏拦下 —— 四种完全不同的原因，
/// 表现一模一样（都是「什么都没发生」）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuthFileStep {
    /// 读不到认证文件（没装客户端 / 路径不对）。
    NoFile,
    /// 文件结构对，但取不出账号会话。
    NoSession,
    /// 文件里是**另一个**账号（uid 不同，或跨 region）。
    NotSameAccount,
    /// 是同一账号，但文件那份不比本地新。
    FileNotNewer,
    /// 是同一账号且更新，但令牌是加密信封、这次没解开。
    EnvelopeLocked,
    /// 已采用文件里更新的一代。
    Adopted,
    /// 刷新期间文件被官方客户端推进过 ⇒ 放弃写回。
    StaleWriteBlocked,
    /// 已写回。
    Written,
    /// 写回失败（磁盘 / 域校验）。
    WriteFailed,
}

impl AuthFileStep {
    fn code(self) -> &'static str {
        match self {
            Self::NoFile => "no_file",
            Self::NoSession => "no_session",
            Self::NotSameAccount => "other_account",
            Self::FileNotNewer => "file_not_newer",
            Self::EnvelopeLocked => "envelope_locked",
            Self::Adopted => "adopted",
            Self::StaleWriteBlocked => "stale_blocked",
            Self::Written => "written",
            Self::WriteFailed => "write_failed",
        }
    }

    /// 文件里的账号就是**客户端当前登录的那个**。
    ///
    /// `Adopted` / `FileNotNewer` / `EnvelopeLocked` 都属于「匹配上了，只是抄没抄成」——
    /// 它们的共同含义是「这份文件归客户端管」。「当前账号只读不写」按它分叉。
    fn is_same_account(self) -> bool {
        matches!(
            self,
            Self::Adopted | Self::FileNotNewer | Self::EnvelopeLocked
        )
    }
}

/// 收养这一步的完整结果：判定 + 并发基线 + 日志用的会话 id。
#[derive(Debug, Clone)]
struct AdoptOutcome {
    step: AuthFileStep,
    /// 刷新前观察到的文件 `lastRefreshTime`，作为写回的并发护栏。
    baseline: i64,
    /// 文件里的会话 id（明文），只用于日志。
    file_session: Option<String>,
    /// 确实把文件里的令牌抄进了账号。
    adopted: bool,
}

/// 刷新前：若官方 auth 文件里是**同一账号**且**更新**的一代会话，采用它。
///
/// 返回「刷新前观察到的文件 `lastRefreshTime`」，作为刷新后写回的并发护栏：
/// 写回前若发现文件又被官方客户端推进过，就放弃写回，绝不用旧一代覆盖新会话。
fn adopt_newer_auth_file_session(region: Region, account: &mut Value) -> AdoptOutcome {
    let Some(doc) = auth_file::read_auth_file_for(region) else {
        return AdoptOutcome {
            step: AuthFileStep::NoFile,
            baseline: 0,
            file_session: None,
            adopted: false,
        };
    };
    let Some(mut session) = auth_file_session(&doc) else {
        return AdoptOutcome {
            step: AuthFileStep::NoSession,
            baseline: 0,
            file_session: None,
            adopted: false,
        };
    };
    let observed = session.last_refresh;
    let mut outcome = AdoptOutcome {
        step: AuthFileStep::NotSameAccount,
        baseline: observed,
        file_session: session.session_state.clone(),
        adopted: false,
    };
    if !session.matches_account(region, account) {
        return outcome;
    }
    outcome.step = AuthFileStep::FileNotNewer;
    let local = norm_ts(account.get("refreshedAt")).unwrap_or(0);
    if observed <= local {
        return outcome;
    }
    if session.access_token.is_none() || session.refresh_token.is_none() {
        unlock_auth_file_session(region, &doc, &mut session);
    }
    let (Some(access_token), Some(refresh_token)) = (session.access_token, session.refresh_token)
    else {
        outcome.step = AuthFileStep::EnvelopeLocked;
        return outcome;
    };
    account["access_token"] = json!(access_token);
    account["refresh_token"] = json!(refresh_token);
    if let Some(value) = session.expires_at {
        account["expiresAt"] = json!(value);
    }
    if let Some(value) = session.refresh_expires_at {
        account["refreshExpiresAt"] = json!(value);
    }
    account["refreshedAt"] = json!(observed);
    outcome.step = AuthFileStep::Adopted;
    outcome.adopted = true;
    outcome
}

/// 覆盖认证文件**之前**（切换等动作），把文件里当前登录态的更新一代抄回账号库。
///
/// 切换会整体覆盖认证文件：不先抄回，客户端手里最新的一代（尤其 refresh token）
/// 就只剩备份文件；下一次切回该账号时只能用账号库里的旧一代去刷新，被上游判
/// 「已轮换」并登出（2026-12-07 真机验证现场）。只读文件 + 写账号库，**不联网**；
/// 失败只留日志，不阻断调用方。
///
/// 返回当前文件里的账号 uid（`None` = 文件不存在 / 读不出），供调用方做后续校验。
pub fn capture_current_auth_file(region: Region) -> Option<String> {
    let doc = auth_file::read_auth_file_for(region)?;
    let session = auth_file_session(&doc)?;
    let mut account = crate::modules::account::find_account_for(region, &session.uid)?;
    let adopt = adopt_newer_auth_file_session(region, &mut account);
    if adopt.adopted {
        clear_refresh_failure(&mut account);
        let set = fields_patch(&account, &REFRESH_TOKEN_FIELDS);
        persist_refresh_fields(region, &mut account, &set, &REFRESH_FAILURE_FIELDS);
        runtime_log::info(
            "switch",
            format!(
                "captured auth file: uid={} adopt={} file_session={}",
                short_session(Some(&session.uid)),
                adopt.step.code(),
                short_session(adopt.file_session.as_deref()),
            ),
        );
    }
    Some(session.uid)
}

/// 把认证文件里**当前会话**的凭据强制采纳进账号库（401 / 刷新失败的兜底）。
///
/// 与 [`capture_current_auth_file`] 的区别：**不看代次** —— 调用方通常已经用一次
/// 真实请求证明文件里的令牌可用；`force=false` 时只会在文件令牌与账号库**不同**的
/// 时候采纳（避免和账号库同一份死令牌来回覆盖）。
///
/// 返回是否真的写入。
pub fn adopt_auth_file_credentials_for(region: Region, expected_uid: &str, force: bool) -> bool {
    let Some(doc) = auth_file::read_auth_file_for(region) else {
        return false;
    };
    let Some(mut session) = auth_file_session(&doc) else {
        return false;
    };
    if session.uid != expected_uid {
        return false;
    }
    if session.access_token.is_none() || session.refresh_token.is_none() {
        unlock_auth_file_session(region, &doc, &mut session);
    }
    let (Some(access_token), Some(refresh_token)) = (session.access_token, session.refresh_token)
    else {
        return false;
    };
    let Some(current) = crate::modules::account::find_account_for(region, expected_uid) else {
        return false;
    };
    let same = current.get("access_token") == Some(&json!(access_token))
        && current.get("refresh_token") == Some(&json!(refresh_token));
    if same && !force {
        return false;
    }
    let mut set = serde_json::Map::new();
    set.insert("access_token".into(), json!(access_token));
    set.insert("refresh_token".into(), json!(refresh_token));
    if let Some(value) = session.expires_at {
        set.insert("expiresAt".into(), json!(value));
    }
    if let Some(value) = session.refresh_expires_at {
        set.insert("refreshExpiresAt".into(), json!(value));
    }
    if !session.domain.trim().is_empty() {
        set.insert("domain".into(), json!(session.domain));
    }
    set.insert("refreshedAt".into(), json!(now_ms()));
    let saved = crate::modules::account::patch_account_for(
        region,
        expected_uid,
        &Value::Object(set),
        &REFRESH_FAILURE_FIELDS,
    )
    .ok()
    .flatten()
    .is_some();
    if saved {
        runtime_log::info(
            "refresh",
            format!(
                "adopted auth file credentials: uid={}",
                short_session(Some(expected_uid))
            ),
        );
    }
    saved
}

/// 采纳**已用真实请求验证过**的认证文件材料（401 兜底专用）。
///
/// 与 [`adopt_auth_file_credentials_for`] 的差别（评审 P2，2026-12-07）：
/// - **不重新读认证文件**：写回的就是刚才向上游证明可用的那一份。等待请求期间
///   文件可能已换代，重读会采纳一份**没被验证过**的材料；
/// - **检查原凭据指纹**：账号库在等待期间若已被并发刷新推进到另一代，放弃写入 ——
///   否则会拿一份旧/未验证材料覆盖掉刚落地的新令牌。
///
/// `expected_access_token` 是发起兜底时账号库里的那一代（`None` = 账号记录当时没有
/// 可用的 access_token）。整个「比对 + 写入」在**同一个账号库事务**内完成。
///
/// 返回是否真的写入。
pub fn adopt_verified_credentials_for(
    region: Region,
    expected_uid: &str,
    verified: &Value,
    expected_access_token: Option<&Value>,
) -> bool {
    if verified.get("uid").and_then(Value::as_str) != Some(expected_uid) {
        return false;
    }
    // 请求能成功，说明 access_token 是可用的明文；refresh_token 拿不到就不能采纳
    // （只换 access 会让账号库里的「access/refresh 配对」错代）。
    let (Some(access_token), Some(refresh_token)) = (
        verified
            .get("access_token")
            .and_then(Value::as_str)
            .filter(|token| !token.trim().is_empty()),
        verified
            .get("refresh_token")
            .and_then(Value::as_str)
            .filter(|token| !token.trim().is_empty()),
    ) else {
        return false;
    };
    let mut set = serde_json::Map::new();
    set.insert("access_token".into(), json!(access_token));
    set.insert("refresh_token".into(), json!(refresh_token));
    if let Some(value) = verified.get("expiresAt").and_then(Value::as_i64) {
        set.insert("expiresAt".into(), json!(value));
    }
    if let Some(value) = verified.get("refreshExpiresAt").and_then(Value::as_i64) {
        set.insert("refreshExpiresAt".into(), json!(value));
    }
    if let Some(domain) = verified
        .get("domain")
        .and_then(Value::as_str)
        .filter(|domain| !domain.trim().is_empty())
    {
        set.insert("domain".into(), json!(domain));
    }
    set.insert("refreshedAt".into(), json!(now_ms()));

    let result = account::with_accounts_txn(region, || {
        let mut accounts = account::load_accounts_checked_for(region)?;
        let Some(target) = accounts
            .iter_mut()
            .find(|record| account::resolve_account_key(record, expected_uid))
        else {
            return Ok(false);
        };
        // ★ 指纹比对：账号库必须仍是发起兜底时的那一代。被并发刷新推进过 ⇒ 不覆盖。
        if target.get("access_token") != expected_access_token {
            return Ok(false);
        }
        let Some(object) = target.as_object_mut() else {
            return Ok(false);
        };
        for (key, value) in set.iter() {
            object.insert(key.clone(), value.clone());
        }
        for field in REFRESH_FAILURE_FIELDS {
            object.remove(field);
        }
        account::save_accounts_for(region, &accounts).map_err(|error| error.to_string())?;
        Ok(true)
    });
    match &result {
        Ok(true) => runtime_log::info(
            "refresh",
            format!("adopted verified auth-file credentials: uid={expected_uid}"),
        ),
        Ok(false) => runtime_log::info(
            "refresh",
            format!("skip adopt verified: uid={expected_uid} store changed or missing"),
        ),
        Err(error) => runtime_log::warn(
            "refresh",
            format!("adopt verified failed: uid={expected_uid} error={error}"),
        ),
    }
    matches!(result, Ok(true))
}

/// 刷新成功后：把新一代令牌写回官方 auth 文件。
///
/// 只允许两种情况写回：
/// 1. 文件里当前就是**同一账号**（uid + domain 都匹配）；
/// 2. 刷新期间文件没有被官方客户端推进过（`lastRefreshTime` 未变）。
///
/// 第 2 条是防「我们刷新期间官方客户端也刷新了」的竞态：那时文件里的代次更新，
/// 写回旧一代会把对方刚写好的登录态打坏。
fn sync_refreshed_account_to_auth_file(
    region: Region,
    account: &Value,
    baseline: i64,
) -> AuthFileStep {
    let Some(doc) = auth_file::read_auth_file_for(region) else {
        return AuthFileStep::NoFile;
    };
    let Some(session) = auth_file_session(&doc) else {
        return AuthFileStep::NoSession;
    };
    if !session.matches_account(region, account) {
        return AuthFileStep::NotSameAccount;
    }
    if session.last_refresh > baseline {
        return AuthFileStep::StaleWriteBlocked;
    }
    match auth_file::write_account_to_auth_file_for(region, account) {
        Ok(()) => AuthFileStep::Written,
        Err(error) => {
            runtime_log::error("refresh", format!("回写官方认证文件失败：{error}"));
            AuthFileStep::WriteFailed
        }
    }
}

/// 惰性刷新的判据：到期时间缺失 / 已过期 / 剩余不足 `lazy_hours`，且有 refresh token。
fn is_refresh_due(account: &Value, lazy_hours: i64) -> bool {
    let stale = match account.get("expiresAt").and_then(Value::as_i64) {
        Some(expires_at) => {
            now_ms() >= expires_at || expires_at - now_ms() < lazy_hours * 3_600_000
        }
        None => true,
    };
    let has_refresh_token = !account
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .is_empty();
    stale && has_refresh_token
}

/// 官方刷新端点 origin：与官方客户端一致，取**账号自身的凭据域**。
///
/// 只认白名单里的官方主机，绝不拿账号数据拼任意 URL；域与 region 不匹配或未知域
/// 一律回落到该 region 的默认 billing 基址（fail-closed，与 `region_of` 口径一致）。
fn refresh_origin_for(region: Region, account: &Value) -> &'static str {
    let domain = get_str(account, "domain")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match (region, domain.as_str()) {
        (Region::Cn, "codebuddy.cn" | "www.codebuddy.cn") => "https://www.codebuddy.cn",
        (Region::Cn, "workbuddy.cn" | "www.workbuddy.cn") => "https://www.workbuddy.cn",
        (Region::Global, "workbuddy.ai" | "www.workbuddy.ai") => "https://www.workbuddy.ai",
        _ => region_spec(region).billing_base,
    }
}

/// 刷新请求头：逐字对齐官方客户端 `refreshSession()`（`app.asar`，2026-12-02 核实）。
///
/// 官方只带 `X-Domain` + `X-Refresh-Token` + `X-Auth-Refresh-Source: plugin`。
/// **不带 `Authorization`**：拿旧 access token 去换新令牌不是官方形态，也容易被
/// 上游当成异常来源；刷新只认 `X-Refresh-Token`。
fn build_refresh_headers(account: &Value, refresh_token: &str) -> HashMap<String, String> {
    let mut headers = HashMap::new();
    headers.insert("X-Refresh-Token".to_string(), refresh_token.to_string());
    // ★ 官方客户端的刷新渠道标识，实测值就是 `plugin`；缺失可能被风控当异常来源。
    headers.insert("X-Auth-Refresh-Source".to_string(), "plugin".to_string());
    if let Some(domain) = get_str(account, "domain").filter(|value| !value.trim().is_empty()) {
        headers.insert("X-Domain".to_string(), domain);
    }
    headers
}

/// 刷新单账号 token（CN）。
pub async fn refresh_account_token(account: Value) -> Value {
    refresh_account_token_for(Region::Cn, account).await
}

/// 尽力解开 at-rest 信封凭据（`access_token` / `refresh_token` / `nickname`）。
///
/// 失败**只打日志、原样返回**：解锁是「锦上添花」，不该让刷新这个动作整体失败。
/// 没装客户端 / 客户端换了加密实现 / 取钥超时，都会退回「信封态」的老行为。
fn try_unlock(region: Region, account: Value) -> Value {
    if !crate::modules::at_rest::is_unlockable(&account) {
        return account;
    }
    match crate::modules::at_rest::unlock_account_for(region, &account) {
        Ok(Some(unlocked)) => unlocked,
        Ok(None) => account,
        Err(error) => {
            eprintln!("[at-rest] 信封凭据未解锁（{}）：{error}", error.code());
            account
        }
    }
}

/// 刷新单账号 token（POST `{billing_base}/v2/plugin/auth/token/refresh`），成功则落盘并返回新账号。
///
/// 同一 `(region, 账号)` 的并发调用在这里**串行化**：refresh token 是轮换凭证，
/// 并发刷新会让后到的请求拿到 invalid_grant，账号被误标成「需重新登录」。
pub async fn refresh_account_token_for(region: Region, account: Value) -> Value {
    let Some(identity) = account_identity(&account) else {
        return refresh_account_token_inner(region, account).await;
    };
    let key = refresh_lock_key(region, &identity);
    with_refresh_lock(&key, move || async move {
        // 闸门内以账号库为准：并发方可能刚轮换过 refresh token，拿调用方手里的
        // 旧快照再刷一次会换回 invalid_grant，把正常的账号误标成「需重登」。
        let current = find_account_for(region, &identity).unwrap_or(account);
        refresh_account_token_inner(region, current).await
    })
    .await
}

/// 刷新实现本体。**不得**再获取闸门（公共入口已持有），否则自锁。
async fn refresh_account_token_inner(region: Region, mut account: Value) -> Value {
    // ★ 先解锁再判空：信封是**对象**，`as_str()` 取不到值。不先解锁就会把
    //   「已加密」当成「缺少 refresh token」——用户照着「去补导入」查也查不出东西
    //   （东西一直都在，只是解不开）。
    //
    //   解锁本身**不落盘**（见 `at_rest::unlock_account_for`）；明文能保住，是因为
    //   每条返回路径都会把「解锁前后变了的字段」随刷新结果按字段补丁写回 ——
    //   所以网络刷新失败也不会把解出来的明文丢掉。
    let before_unlock = account.clone();
    account = try_unlock(region, account);
    let unlock_patch = changed_fields_patch(&before_unlock, &account, &UNLOCK_FIELDS);
    // ★ 先记下「刷新前的 access token」再做 auth 文件对齐：
    //   `sync_windows_env_for_account` 用它判断 settings env 是否仍是我们上次写入的值。
    //   若放到 adoption 之后再取，settings 里还是旧 token，新旧都对不上 ⇒ 同步被跳过，
    //   Windows CLI 认证配置反而更容易「脱节」。
    let previous_access_token = account
        .get("access_token")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    // 刷新前先对齐官方 auth 文件：官方客户端刚刷新过时，用它的新一代令牌，
    // 不要拿本地旧一代去撞服务端的轮换重用检测。
    let adopt = adopt_newer_auth_file_session(region, &mut account);

    // ★ 客户端当前登录的账号：**只读不写**（docs/specs/DECISIONS.md D57）。
    //
    //   只读 = 把客户端手里更新的一代抄回来；不写 = 不联网刷新、也不回写认证文件。
    //
    //   为什么连刷新都不做：refresh token 是一次性轮换凭证，客户端在跑时它也在刷。
    //   我们刷完之后只有两条路，两条都坏：
    //     · 不写回 ⇒ 文件里是旧一代，客户端下次刷新被判「已轮换」→ 整条会话撤销
    //       （2026-12-04 20:35 就是这么掉的）；
    //     · 写回   ⇒ 客户端被换成**我们这条会话**，等于替用户换了一次登录态。
    //   所以对这个账号，刷新权只归客户端一处 —— 我们只负责「读」。
    if adopt.step.is_same_account() {
        if adopt.adopted {
            // 抄到了更新的一代就字段级落盘；抄不到（信封解不开 / 文件更旧）就什么都不改，
            // 也**不**标 needs_relogin：这条链路上的失效不归本工具判。
            //
            // ★ 采纳到更新的一代 = 凭据已经换新，旧的失败标记必须一起清掉。否则
            //   客户端重新登录、我们成功采纳之后，卡片仍会停在「需重新登录」
            //   （2026-12-07 现场：采纳日志已 `adopt=adopted`，红标却一直不消）。
            clear_refresh_failure(&mut account);
            let set = merged_patch(
                &unlock_patch,
                &fields_patch(&account, &REFRESH_TOKEN_FIELDS),
            );
            persist_refresh_fields(region, &mut account, &set, &REFRESH_FAILURE_FIELDS);
        }
        account["refresh_skipped"] = json!(SKIP_REASON_CLIENT_OWNED);
        // 供 UI 选措辞：抄到了客户端那一代 / 只是没联网刷新。两者都不算失败。
        account["refresh_adopted"] = json!(adopt.adopted);
        runtime_log::info(
            "refresh",
            format!(
                "skip=client_owned uid={} adopt={} file_session={} file_at={} now={}",
                short_session(account.get("uid").and_then(Value::as_str)),
                adopt.step.code(),
                short_session(adopt.file_session.as_deref()),
                adopt.baseline,
                now_ms(),
            ),
        );
        return account;
    }
    let rt = account
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default();
    if rt.is_empty() {
        // ★ 先问「是不是加密信封」，再问「是不是真的没有」：信封是**对象**，
        //   `as_str()` 取不到值，不先判就会把「已加密」报成「**缺少** refresh token」
        //   （2026-09-24 用户截图）。两类原因的可读文案与修法都不同，
        //   见 `account::envelope_refresh_error`。
        let reason = envelope_refresh_error(&account)
            .unwrap_or_else(|| "缺少 refresh token，无法刷新，需重新登录".to_string());
        mark_auth_failure(&mut account, reason);
        let set = merged_patch(
            &unlock_patch,
            &fields_patch(&account, &REFRESH_FAILURE_FIELDS),
        );
        persist_refresh_fields(region, &mut account, &set, &[]);
        return account;
    }

    // ★ 请求形态逐字对齐官方客户端（`app.asar` 的 `refreshSession()`，2026-12-02 核实）：
    //   POST `/v2/plugin/auth/token/refresh`，头只有
    //   `X-Domain` + `X-Refresh-Token` + `X-Auth-Refresh-Source: plugin`，body `{}`。
    //   官方**不带** `Authorization`，也不带 `X-User-Id` / `X-Enterprise-Id` 等身份头。
    let headers = build_refresh_headers(&account, &rt);
    let url = format!(
        "{}{WORKBUDDY_API_PREFIX}/auth/token/refresh",
        refresh_origin_for(region, &account)
    );
    let resp = http_request(&url, "POST", Some(json!({})), Some(&headers)).await;
    let code = resp.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
    if code != 0 && code != 200 {
        let reason = format!(
            "刷新失败(code={code}): {}",
            resp.get("message")
                .or_else(|| resp.get("msg"))
                .and_then(|v| v.as_str())
                .unwrap_or("未知错误")
        );
        match classify_refresh_failure(code) {
            // 网络 / 限流 / 上游 5xx：保留旧凭据状态，下一轮自动重试。
            RefreshFailureClass::Transient => mark_transient_failure(&mut account, reason.clone()),
            RefreshFailureClass::Auth => {
                // ★ 穷尽来源：认证文件里若还有同一账号的**另一代会话**，先采纳它再判定
                //   「需重新登录」。只有文件里也没有可用材料时才落 needs_relogin。
                let uid = account
                    .get("uid")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if !uid.is_empty() && adopt_auth_file_credentials_for(region, &uid, false) {
                    if let Some(updated) = crate::modules::account::find_account_for(region, &uid) {
                        return updated;
                    }
                }
                mark_auth_failure(&mut account, reason.clone());
            }
        }
        // 失败也要留痕：否则下次只能靠 `needs_relogin_reason` 事后反推，
        // 而瞬时失败连那个字段都不会写。
        runtime_log::warn(
            "refresh",
            format!(
                "refresh=failed uid={} code={code} adopt={} file_session={} reason={reason}",
                short_session(account.get("uid").and_then(Value::as_str)),
                adopt.step.code(),
                short_session(adopt.file_session.as_deref()),
            ),
        );
        let set = merged_patch(
            &unlock_patch,
            &fields_patch(&account, &REFRESH_FAILURE_FIELDS),
        );
        persist_refresh_fields(region, &mut account, &set, &[]);
        return account;
    }

    let data = resp.get("data").cloned().unwrap_or_else(|| json!({}));
    let new_at = data
        .get("accessToken")
        .and_then(|v| v.as_str())
        .or_else(|| data.get("access_token").and_then(|v| v.as_str()))
        .map(|s| s.to_string());
    let Some(new_at) = new_at else {
        mark_auth_failure(&mut account, "刷新响应缺少 accessToken".to_string());
        let set = merged_patch(
            &unlock_patch,
            &fields_patch(&account, &REFRESH_FAILURE_FIELDS),
        );
        persist_refresh_fields(region, &mut account, &set, &[]);
        return account;
    };

    account["access_token"] = json!(new_at);
    if let Some(new_rt) = data
        .get("refreshToken")
        .and_then(|v| v.as_str())
        .or_else(|| data.get("refresh_token").and_then(|v| v.as_str()))
    {
        account["refresh_token"] = json!(new_rt);
    }
    // 官方接口只返回相对 expiresIn（秒），需换算为绝对时间戳。
    // 缺字段或越界值都**不动** `expiresAt`（保留旧值），见 `sane_relative_seconds`。
    let new_exp = norm_ts(data.get("expiresAt").or_else(|| data.get("expires_at")));
    let new_exp = match new_exp {
        Some(v) => Some(v),
        None => sane_relative_seconds(data.get("expiresIn")).map(|e| now_ms() + e * 1000),
    };
    if let Some(v) = new_exp {
        account["expiresAt"] = json!(v);
    }
    let fallback_rt_exp = norm_ts(
        account
            .get("auth_raw")
            .and_then(|a| a.get("refreshExpiresAt")),
    );
    let mut new_rt_exp = norm_ts(
        data.get("refreshExpiresAt")
            .or_else(|| data.get("refresh_expires_at")),
    );
    if new_rt_exp.is_none() {
        new_rt_exp = fallback_rt_exp;
    }
    let new_rt_exp = match new_rt_exp {
        Some(v) => Some(v),
        None => sane_relative_seconds(data.get("refreshExpiresIn")).map(|e| now_ms() + e * 1000),
    };
    if let Some(v) = new_rt_exp {
        account["refreshExpiresAt"] = json!(v);
    }
    account["refreshedAt"] = json!(now_ms());
    clear_refresh_failure(&mut account);
    // ★ 字段级落盘：账号在此期间被删除 ⇒ 不复活；备注等本地标注不被旧对象覆盖。
    //   写盘失败会在返回对象上留下 `refresh_save_error`，日志也不再记 `refresh=ok`。
    let set = merged_patch(
        &unlock_patch,
        &fields_patch(&account, &REFRESH_TOKEN_FIELDS),
    );
    let saved = persist_refresh_fields(region, &mut account, &set, &REFRESH_FAILURE_FIELDS);
    // Windows 不执行 apiKeyHelper；当前 CLI 账号刷新后同步 settings env。
    // 同步失败不阻断 WorkBuddy 保活；状态接口会根据 settings 与账号库是否
    // 一致显示“待同步”，避免把认证配置错误混入账号数据。
    if cfg!(windows) {
        let _ = crate::modules::codebuddy_cli::sync_windows_env_for_account(
            &account,
            previous_access_token.as_deref(),
        );
    }
    // 把新一代令牌写回官方 auth 文件（仅限同一账号、且期间没被官方客户端推进）。
    // 不写回的话，官方客户端仍持有旧一代 refresh token，下次刷新会再次触发
    // reuse 吊销 —— 本次「WorkBuddy 需要重新登录」就是这样来的。
    let writeback = sync_refreshed_account_to_auth_file(region, &account, adopt.baseline);
    runtime_log::info(
        "refresh",
        format!(
            "refresh={} uid={} adopt={} writeback={} file_session={}",
            if saved { "ok" } else { "save_failed" },
            short_session(account.get("uid").and_then(Value::as_str)),
            adopt.step.code(),
            writeback.code(),
            short_session(adopt.file_session.as_deref()),
        ),
    );
    account
}

/// 惰性刷新（CN）：expiresAt 缺失或剩余 < lazy_refresh_hours 则刷新。返回最新账号。
pub async fn ensure_fresh_token(account: Value, cfg: &Value) -> Value {
    ensure_fresh_token_for(Region::Cn, account, cfg).await
}

/// 按 region 惰性刷新：expiresAt 缺失或剩余 < lazy_refresh_hours 则刷新。
///
/// 进入闸门后**重读账号库再判一次**：并发调用方可能刚刷完，用新令牌即可，
/// 不能拿手里这份旧 refresh token 再打一次上游（会拿到 invalid_grant）。
pub async fn ensure_fresh_token_for(region: Region, account: Value, cfg: &Value) -> Value {
    let lazy_h = cfg
        .get("lazy_refresh_hours")
        .and_then(|v| v.as_i64())
        .unwrap_or(24);
    if !is_refresh_due(&account, lazy_h) {
        return account;
    }
    let Some(identity) = account_identity(&account) else {
        return refresh_account_token_inner(region, account).await;
    };
    let key = refresh_lock_key(region, &identity);
    with_refresh_lock(&key, move || async move {
        let current = find_account_for(region, &identity).unwrap_or(account);
        if !is_refresh_due(&current, lazy_h) {
            return current;
        }
        refresh_account_token_inner(region, current).await
    })
    .await
}

/// 保活检查（CN）：每天由后台循环调用一次。
pub async fn run_keepalive_cycle() -> Value {
    run_keepalive_cycle_for(Region::Cn).await
}

/// 按 region 保活检查：每天由后台循环调用一次，默认（keepalive_days <= 0）无条件刷新
/// 全部带 refresh token 的账号；keepalive_days > 0 时仅刷新剩余不足该天数的账号。
///
/// 高频保活是为了避免官方服务端清理闲置的 refresh 会话——曾出现闲置数天后
/// 刷新返回 12153 invalid_grant（Session doesn't have required client）导致
/// 账号被迫重新登录。
pub async fn run_keepalive_cycle_for(region: Region) -> Value {
    let Some(_guard) = RunFlagGuard::try_acquire(keepalive_running_flag(region)) else {
        return json!({"skipped": "already_running"});
    };
    let cfg = load_checkin_config();
    let keep_days = cfg
        .get("keepalive_days")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let accounts = load_accounts_for(region);
    let total = accounts.len();
    let mut results: Vec<Value> = Vec::new();
    for mut acc in accounts {
        let exp = acc.get("expiresAt").and_then(|v| v.as_i64());
        let stale = keep_days <= 0
            || match exp {
                Some(e) => now_ms() >= e || e - now_ms() < keep_days * 24 * 3600 * 1000,
                None => true,
            };
        if !stale {
            continue;
        }
        // 同 `refresh_account_token_for`：先解锁，再判「有没有 refresh token」。
        let before_unlock = acc.clone();
        acc = try_unlock(region, acc);
        let unlock_patch = changed_fields_patch(&before_unlock, &acc, &UNLOCK_FIELDS);
        if acc
            .get("refresh_token")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .is_empty()
        {
            // 与 `refresh_account_token_for` 同一条判据：**信封 ≠ 缺失**。
            // 保活结果里的 `status` 也跟着分家 —— 它会被排程日志记下来，
            // 把信封记成 `missing_rt` 会让排障顺着「没导入进来」查错方向。
            let envelope = envelope_refresh_error(&acc);
            let reason = envelope
                .clone()
                .unwrap_or_else(|| "缺少 refresh token，无法保活，需重新登录".to_string());
            mark_auth_failure(&mut acc, reason.clone());
            // 快照可能已过期（用户并发删除）：字段级写回，不复活账号。
            let set = merged_patch(&unlock_patch, &fields_patch(&acc, &REFRESH_FAILURE_FIELDS));
            persist_refresh_fields(region, &mut acc, &set, &[]);
            results.push(json!({
                "email": crate::modules::account::account_display_name(&acc),
                "status": if envelope.is_some() { "envelope_rt" } else { "missing_rt" },
                // 带上原因：排程日志里只看到 `envelope_rt` 是没法排障的，
                // 且这条与上面 `failed` 分支的字段形状保持一致。
                "error": reason,
            }));
            continue;
        }
        let fresh = refresh_account_token_for(region, acc).await;
        // 客户端当前登录的账号：本轮**没有联网刷新**（只读不写，见 D57）。
        // 不能算进 `ok` —— 那会把「什么都没做」报成「保活成功」。
        if fresh.get("refresh_skipped").and_then(Value::as_str) == Some(SKIP_REASON_CLIENT_OWNED) {
            results.push(json!({
                "email": crate::modules::account::account_display_name(&fresh),
                "status": "skipped_client",
                "error": null,
            }));
            continue;
        }
        let needs_relogin = fresh.get("needs_relogin").and_then(|v| v.as_bool()) == Some(true);
        // 瞬时失败不改凭据状态，但排程日志仍要如实记下本轮没刷新成功。
        let transient_error = fresh
            .get("last_refresh_error")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        // ★ 上游轮换成功但落盘失败：不能算保活成功（2026-12-05 安全审计 P1）。
        let save_error = fresh
            .get("refresh_save_error")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let (status, error) = if needs_relogin {
            (
                "failed",
                fresh
                    .get("needs_relogin_reason")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        } else if save_error.is_some() {
            ("failed", save_error)
        } else if transient_error.is_some() {
            ("transient", transient_error)
        } else {
            ("ok", None)
        };
        results.push(json!({
            "email": crate::modules::account::account_display_name(&fresh),
            "status": status,
            "error": error,
        }));
    }
    json!({"checked": total, "refreshed": results})
}

#[cfg(test)]
mod tests {
    // 测试串行锁（`lock_*()`）会被**故意**持有到用例结束：它防的是多个用例同时抢占
    // 同一个回调端口 / 全局状态。`#[tokio::test]` 默认是 current-thread 运行时，
    // 不存在「持锁跨线程唤醒」的风险；clippy 的 await_holding_lock 在这里是误报。
    #![allow(clippy::await_holding_lock)]
    use super::*;

    /// 触及保活全局状态的用例必须**串行**：`KEEPALIVE_RUNNING_CN` 是**进程级**全局标志，
    /// cargo test 默认并行时，一个用例持有它会让另一个拿到 `skipped/already_running`
    /// ——「单独跑必绿、全量随机红」的假失败（同 `checkin` 的既有处置）。
    static KEEPALIVE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn keepalive_lock() -> std::sync::MutexGuard<'static, ()> {
        // 吞掉中毒：单个用例 panic 不该连带其它用例全红。
        KEEPALIVE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// `expiresIn` 只接受「正数且不超过 10 年」；缺失、0、负数、荒谬大数一律拒绝。
    ///
    /// 拒绝的语义是**保留旧到期时间**（调用方只在 `Some` 时才写 `expiresAt`），
    /// 所以「拒绝」与「缺失」必须走同一条路 —— 若这里放行一个脏值，
    /// 面板上的有效期与倒计时会显示误导信息，而刷新本身是成功的，很难归因。
    #[test]
    fn relative_expiry_seconds_rejects_missing_and_out_of_range() {
        // 合法：正常时长
        assert_eq!(sane_relative_seconds(Some(&json!(3600))), Some(3600));
        assert_eq!(
            sane_relative_seconds(Some(&json!(60 * 86400))),
            Some(60 * 86400)
        );
        // 缺失 / 非数值形态
        assert_eq!(sane_relative_seconds(None), None);
        assert_eq!(
            sane_relative_seconds(Some(&json!("3600"))),
            None,
            "字符串不是合法秒数"
        );
        assert_eq!(
            sane_relative_seconds(Some(&json!(true))),
            None,
            "布尔不得当 1 用"
        );
        assert_eq!(sane_relative_seconds(Some(&json!(null))), None);
        // 越界：0 与负数会把 expiresAt 写到「此刻或过去」
        assert_eq!(sane_relative_seconds(Some(&json!(0))), None);
        assert_eq!(sane_relative_seconds(Some(&json!(-1))), None);
        assert_eq!(sane_relative_seconds(Some(&json!(-86400))), None);
        // 越界：荒谬大数会把有效期推到几百年后
        assert_eq!(
            sane_relative_seconds(Some(&json!(MAX_RELATIVE_EXPIRY_SECONDS))),
            None,
            "上界是开区间"
        );
        assert_eq!(sane_relative_seconds(Some(&json!(i64::MAX))), None);
        assert_eq!(
            sane_relative_seconds(Some(&json!(MAX_RELATIVE_EXPIRY_SECONDS - 1))),
            Some(MAX_RELATIVE_EXPIRY_SECONDS - 1)
        );
    }

    /// 保活运行标志必须按 region 独立（PRD G1）。
    ///
    /// 只断言「两个 `KEEPALIVE_RUNNING_*` 常量不同」是不够的——常量不同 ≠
    /// `keepalive_running_flag` 用对了常量。这里从两个角度钉住契约：
    /// ① 指针身份（纯断言，不碰状态）；② 获取语义（CN 持有时 Global 仍可获取）。
    ///
    /// 两版若共用一把标志，一版的保活周期会把另一版误报为 `skipped/already_running`。
    #[test]
    fn keepalive_running_flag_is_region_scoped() {
        let _lock = keepalive_lock();
        // ① 指针身份：同一 region 稳定返回同一把标志，跨 region 必须是不同对象。
        assert!(std::ptr::eq(
            keepalive_running_flag(Region::Cn),
            keepalive_running_flag(Region::Cn)
        ));
        assert!(std::ptr::eq(
            keepalive_running_flag(Region::Global),
            keepalive_running_flag(Region::Global)
        ));
        assert!(
            !std::ptr::eq(
                keepalive_running_flag(Region::Cn),
                keepalive_running_flag(Region::Global)
            ),
            "CN / Global 保活标志不得共用同一把锁"
        );

        // ② 获取语义：持有 CN 时 Global 仍能独立获取（跨版不互相阻塞）。
        // 守卫是 RAII 的，panic 展开时也会释放，不会给后续用例留下脏状态。
        let cn = RunFlagGuard::try_acquire(keepalive_running_flag(Region::Cn))
            .expect("CN 保活标志初始应为空闲");
        // CN 已持有：再取 CN 必须失败（同版互斥仍然有效）……
        assert!(RunFlagGuard::try_acquire(keepalive_running_flag(Region::Cn)).is_none());
        // ……但取 Global 必须成功（跨版不互相阻塞）。
        let global = RunFlagGuard::try_acquire(keepalive_running_flag(Region::Global));
        assert!(global.is_some(), "CN 保活进行中不应阻塞 Global 保活");

        drop(global);
        drop(cn);
        // 释放后应可重新获取。
        assert!(RunFlagGuard::try_acquire(keepalive_running_flag(Region::Cn)).is_some());
    }

    /// ★ 现场（2026-09-24 用户截图）：账号库里 `refresh_token` 是**加密信封对象**时，
    /// 刷新链路必须报「加密信封」，**不得**报「缺少 refresh token」。
    ///
    /// 该账号（Andev）库里 `refresh_token` / `refreshExpiresAt` 都在，`as_str()` 却取不到
    /// 值 ⇒ 旧实现走「取不到字符串 = 缺少」这条短路，用户看到
    /// 「Andev：需重新登录（缺少 refresh token，无法刷新）」—— 与事实相反，
    /// 用户照着「去补导入」查也查不出东西（东西一直都在，只是解不开）。
    ///
    /// 可证伪：把 `needs_relogin_reason` 改回字面量
    /// 「缺少 refresh token，无法刷新，需重新登录」，第 1、2 条断言立刻红。
    #[tokio::test]
    async fn envelope_refresh_token_reports_encrypted_not_missing() {
        // 本分支会按字段补丁落盘 ⇒ 必须隔离 home，否则写真实账号库。
        let dir = std::env::temp_dir().join(format!(
            "buddy-switch-refresh-envelope-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let guard = crate::modules::config::HomeOverrideGuard::set(&dir);

        // 1) 信封 refresh_token（与用户账号库实测形态一致：access / refresh 都是信封）。
        let encrypted = json!({
            "id": "a1",
            "uid": "u1",
            "access_token": {"$wbEncrypted": 1, "envelope": "a"},
            "refresh_token": {"$wbEncrypted": 1, "envelope": "r"},
            "refreshExpiresAt": 1_795_431_563_919_i64,
        });
        // 阳性对照：**真缺失**（无 refresh_token 字段）。
        let without_rt = json!({"id": "a2", "uid": "u2", "access_token": "AT"});
        // ★ 刷新链路的落盘是字段级补丁（不新增账号），故先入库真实记录。
        crate::modules::account::save_accounts_for(
            Region::Cn,
            &[encrypted.clone(), without_rt.clone()],
        )
        .expect("seed accounts");

        let fresh = refresh_account_token_for(Region::Cn, encrypted).await;
        assert_eq!(
            fresh["needs_relogin"],
            json!(true),
            "信封凭据不可用，仍须标记需重新登录"
        );
        let reason = fresh["needs_relogin_reason"].as_str().unwrap_or_default();
        assert!(reason.contains("加密信封"), "文案应可读：{reason}");
        assert!(
            !reason.contains("缺少"),
            "★ 不得把「已加密」报成「缺少」——这正是本次修复的缺陷形态：{reason}"
        );

        // 2) 真缺失只报「缺少」，不得串到信封文案上 —— 两类原因的修法不同，必须能分开。
        let missing = refresh_account_token_for(Region::Cn, without_rt).await;
        let reason2 = missing["needs_relogin_reason"].as_str().unwrap_or_default();
        assert!(
            reason2.contains("缺少 refresh token"),
            "真缺失应报「缺少」：{reason2}"
        );
        assert!(!reason2.contains("加密信封"), "真缺失不得报信封：{reason2}");

        // 3) 落盘的是**同一条**原因：界面读的是账号库，不是本次返回值。
        let saved = load_accounts_for(Region::Cn);
        let saved_a1 = saved
            .iter()
            .find(|a| a["id"] == json!("a1"))
            .expect("a1 应已落盘");
        assert!(
            saved_a1["needs_relogin_reason"]
                .as_str()
                .unwrap_or_default()
                .contains("加密信封"),
            "账号库里存的原因也必须是信封文案，否则界面仍显示旧文案：{}",
            saved_a1["needs_relogin_reason"]
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 保活链路与刷新链路**同一条判据**：信封 refresh_token 报 `envelope_rt` + 信封文案，
    /// 不得报 `missing_rt` + 「缺少」。
    ///
    /// 可证伪：把保活分支里的 `envelope_refresh_error` 去掉（回到字面量），
    /// `status` 变回 `missing_rt`、`error` 变回「缺少 refresh token…」⇒ 三条断言全红。
    #[tokio::test]
    async fn keepalive_reports_envelope_rt_not_missing_rt() {
        let _lock = keepalive_lock();
        let dir = std::env::temp_dir().join(format!(
            "buddy-switch-keepalive-envelope-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let guard = crate::modules::config::HomeOverrideGuard::set(&dir);

        crate::modules::account::save_accounts_for(
            Region::Cn,
            &[json!({
                "id": "a1",
                "uid": "u1",
                // 信封本身是坏的（`-` 不在 base64 字母表里）⇒ 解锁会在**起子进程之前**
                // 就失败，于是这条用例既不依赖本机装没装客户端，也不发网络请求。
                "access_token": {"$wbEncrypted": 1, "envelope": "not-base64"},
                "refresh_token": {"$wbEncrypted": 1, "envelope": "not-base64"},
            })],
        )
        .expect("seed accounts");

        let out = run_keepalive_cycle_for(Region::Cn).await;
        let entry = out["refreshed"]
            .as_array()
            .and_then(|list| list.first())
            .cloned()
            .expect("应有保活结果");
        assert_eq!(
            entry["status"],
            json!("envelope_rt"),
            "信封必须与「真的没有」分档：{entry}"
        );
        let error = entry["error"].as_str().unwrap_or_default();
        assert!(error.contains("加密信封"), "文案应可读：{error}");
        assert!(
            !error.contains("缺少"),
            "★ 不得把「已加密」报成「缺少」：{error}"
        );

        // 落盘的原因也必须是信封文案（界面读的是账号库，不是本次返回值）。
        let saved = load_accounts_for(Region::Cn);
        let saved_reason = saved[0]["needs_relogin_reason"]
            .as_str()
            .unwrap_or_default();
        assert!(saved_reason.contains("加密信封"), "{saved_reason}");

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 失败分类口径：网络 / 限流 / 上游 5xx 属瞬时故障，不得把账号钉成「需重新登录」；
    /// 认证类业务码仍要标红。
    #[test]
    fn refresh_failure_classification() {
        for code in [-1, 408, 425, 429, 500, 502, 599] {
            assert_eq!(
                classify_refresh_failure(code),
                RefreshFailureClass::Transient,
                "code={code} 应为瞬时"
            );
        }
        for code in [0, 200, 400, 401, 403, 404, 12153] {
            assert_eq!(
                classify_refresh_failure(code),
                RefreshFailureClass::Auth,
                "code={code} 应为凭据失效"
            );
        }
    }

    /// 瞬时失败只记录错误、不改凭据状态；成功刷新要清掉两类标记。
    #[test]
    fn transient_failure_keeps_credential_state() {
        let mut account = json!({"id": "a1", "needs_relogin": true});
        mark_transient_failure(
            &mut account,
            "刷新失败(code=-1): connection reset".to_string(),
        );
        assert_eq!(
            account["needs_relogin"],
            json!(true),
            "瞬时失败不得清掉既有的需重登标记"
        );
        assert!(account["last_refresh_error_at"].is_number());

        mark_auth_failure(&mut account, "刷新失败(code=12153)".to_string());
        clear_refresh_failure(&mut account);
        assert!(account.get("needs_relogin").is_none());
        assert!(account.get("needs_relogin_reason").is_none());
        assert!(account.get("last_refresh_error").is_none());
        assert!(account.get("last_refresh_error_at").is_none());
    }

    /// 惰性刷新判据：必须同时满足「已到期 / 临近到期」与「有 refresh token」。
    #[test]
    fn refresh_due_requires_stale_token_and_refresh_token() {
        let now = now_ms();
        assert!(is_refresh_due(
            &json!({"refresh_token": "rt", "expiresAt": now - 1_000}),
            24
        ));
        assert!(!is_refresh_due(
            &json!({"refresh_token": "rt", "expiresAt": now + 48 * 3_600_000}),
            24
        ));
        // 没有 refresh token ⇒ 刷不动，保持原样（与旧实现一致）。
        assert!(!is_refresh_due(&json!({"expiresAt": now - 1_000}), 24));
        // 到期时间缺失 ⇒ 视作待刷新。
        assert!(is_refresh_due(&json!({"refresh_token": "rt"}), 24));
    }

    // ------------------------------------------------------------------
    // 官方刷新请求形态（2026-12-02 从 `app.asar` 的 `refreshSession()` 定案）
    // ------------------------------------------------------------------

    /// 刷新只带 `X-Domain` / `X-Refresh-Token` / `X-Auth-Refresh-Source: plugin`；
    /// **不得**带 `Authorization` 或身份头 —— 官方客户端就是不带。
    ///
    /// 可证伪：把 `build_auth_headers` 换回来 ⇒ 后三条断言变红。
    #[test]
    fn refresh_headers_match_official_client_shape() {
        let headers = build_refresh_headers(
            &json!({"domain": "www.workbuddy.cn", "access_token": "AT"}),
            "RT",
        );
        assert_eq!(
            headers.get("X-Auth-Refresh-Source").map(String::as_str),
            Some("plugin")
        );
        assert_eq!(
            headers.get("X-Refresh-Token").map(String::as_str),
            Some("RT")
        );
        assert_eq!(
            headers.get("X-Domain").map(String::as_str),
            Some("www.workbuddy.cn")
        );
        assert!(
            !headers.contains_key("Authorization"),
            "刷新不得带旧 access token"
        );
        assert!(!headers.contains_key("X-User-Id"));
        assert!(!headers.contains_key("X-Enterprise-Id"));
        assert!(!headers.contains_key("X-Tenant-Id"));
    }

    /// Host 取账号凭据域，但只认白名单；未知域 / 跨 region 一律回落默认基址。
    ///
    /// 可证伪：删掉 match 里任一白名单分支或把 `_` 改成拼 domain ⇒ 断言变红。
    #[test]
    fn refresh_origin_uses_account_domain_only_for_known_hosts() {
        for (region, domain, expected) in [
            (Region::Cn, "www.workbuddy.cn", "https://www.workbuddy.cn"),
            (Region::Cn, "www.codebuddy.cn", "https://www.codebuddy.cn"),
            (
                Region::Global,
                "www.workbuddy.ai",
                "https://www.workbuddy.ai",
            ),
        ] {
            assert_eq!(
                refresh_origin_for(region, &json!({ "domain": domain })),
                expected,
                "region={region:?} domain={domain}"
            );
        }
        for (region, domain) in [
            (Region::Cn, "evil.example.com"),
            (Region::Cn, "www.workbuddy.ai"),
            (Region::Global, "www.codebuddy.cn"),
        ] {
            assert_eq!(
                refresh_origin_for(region, &json!({ "domain": domain })),
                region_spec(region).billing_base,
                "未知或跨 region 的域不得拼进 URL：{domain}"
            );
        }
    }

    // ------------------------------------------------------------------
    // 官方 auth 文件双向同步（2026-12-02「WorkBuddy 需要重新登录」修复）
    // ------------------------------------------------------------------

    /// 毫秒级时间戳基准（`norm_ts` 会把小于 1e12 的值当「秒」换算成毫秒，
    /// 所以用例必须用真实的毫秒量级，不能用 2000 这种小数字）。
    const T0: i64 = 1_790_000_000_000;

    fn official_doc(uid: &str, domain: &str, last_refresh: i64, at: &str, rt: &str) -> Value {
        json!({
            "auth": {
                "accessToken": at,
                "refreshToken": rt,
                "domain": domain,
                "lastRefreshTime": last_refresh,
                "expiresAt": last_refresh + 60_000,
                "refreshExpiresAt": last_refresh + 120_000,
            },
            "account": {"uid": uid},
        })
    }

    fn write_official_doc(region: Region, doc: &Value) {
        let path = auth_file::auth_file_path_for(region);
        std::fs::create_dir_all(path.parent().expect("认证文件应有父目录")).expect("创建认证目录");
        std::fs::write(&path, serde_json::to_string_pretty(doc).expect("序列化"))
            .expect("写入认证文件");
    }

    fn temp_home(
        tag: &str,
    ) -> (
        std::path::PathBuf,
        crate::modules::config::HomeOverrideGuard,
    ) {
        let dir = std::env::temp_dir().join(format!(
            "buddy-switch-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("创建临时 home");
        let guard = crate::modules::config::HomeOverrideGuard::set(&dir);
        (dir, guard)
    }

    /// ★ 401 兜底只能写回**验证过的那一份**材料，并在账号库被并发推进时放弃
    /// （评审 P2，2026-12-07）。
    #[test]
    fn adopt_verified_credentials_uses_verified_material_and_checks_fingerprint() {
        let (_dir, _guard) = temp_home("adopt-verified");
        let region = Region::Cn;
        account::save_accounts_for(
            region,
            &[json!({
                "id": "wb-1",
                "uid": "wb-u1",
                "nickname": "wb",
                "domain": "www.workbuddy.cn",
                "access_token": "old-at",
                "refresh_token": "old-rt",
                "expiresAt": 1,
                "refreshExpiresAt": 2,
                "needs_relogin": true,
                "last_refresh_error": "expired",
            })],
        )
        .expect("造账号");

        let verified = json!({
            "uid": "wb-u1",
            "access_token": "verified-at",
            "refresh_token": "verified-rt",
            "domain": "www.workbuddy.cn",
            "expiresAt": 100,
            "refreshExpiresAt": 200,
        });
        // 指纹匹配 ⇒ 写入**验证过**的那一份，并清掉失败标记。
        assert!(adopt_verified_credentials_for(
            region,
            "wb-u1",
            &verified,
            Some(&json!("old-at")),
        ));
        let stored = account::find_account_for(region, "wb-u1").expect("账号应还在");
        assert_eq!(stored["access_token"], "verified-at");
        assert_eq!(stored["refresh_token"], "verified-rt");
        assert_eq!(stored["domain"], "www.workbuddy.cn");
        assert!(stored.get("needs_relogin").is_none());
        assert!(stored.get("last_refresh_error").is_none());

        // 账号库已被并发推进到另一代 ⇒ 指纹不匹配，放弃覆盖。
        let newer = json!({
            "uid": "wb-u1",
            "access_token": "concurrent-at",
            "refresh_token": "concurrent-rt",
        });
        assert!(!adopt_verified_credentials_for(
            region,
            "wb-u1",
            &newer,
            Some(&json!("old-at")),
        ));
        let stored = account::find_account_for(region, "wb-u1").expect("账号应还在");
        assert_eq!(
            stored["access_token"], "verified-at",
            "指纹不匹配时不得覆盖账号库"
        );
    }

    #[test]
    fn auth_file_session_reads_official_shape() {
        let doc = official_doc("u1", "www.workbuddy.cn", T0 + 2_000, "AT2", "RT2");
        let session = auth_file_session(&doc).expect("应能解析官方文档");
        assert_eq!(session.uid, "u1");
        assert_eq!(session.domain, "www.workbuddy.cn");
        assert_eq!(session.last_refresh, T0 + 2_000);
        assert_eq!(session.access_token.as_deref(), Some("AT2"));
        assert_eq!(session.refresh_token.as_deref(), Some("RT2"));
    }

    /// 加密信封不是「缺失」：解析结果为 `None`，留给解锁步骤填；
    /// 绝不能把对象当字符串折成空串。
    #[test]
    fn auth_file_session_keeps_envelope_as_missing_token() {
        let doc = json!({
            "auth": {
                "accessToken": {"$wbEncrypted": 1, "envelope": "x"},
                "refreshToken": {"$wbEncrypted": 1, "envelope": "y"},
                "domain": "www.workbuddy.cn",
                "lastRefreshTime": 2_000,
            },
            "account": {"uid": "u1"},
        });
        let session = auth_file_session(&doc).expect("应能解析");
        assert!(session.access_token.is_none());
        assert!(session.refresh_token.is_none());
    }

    /// 会话归属**按 region + uid 判**，不按域名字符串判。
    ///
    /// 2026-12-04 的现场数据就是这条用例的第 1 段：账号库里 CN 账号的 `domain` 是
    /// `www.codebuddy.cn`（API 域），认证文件的 `auth.domain` 是 `www.workbuddy.cn`
    /// （凭据域）。旧实现按字符串相等比 ⇒ 恒不相等 ⇒ 双向同步对真实账号**从未生效**。
    ///
    /// 可证伪：把 `domain_matches(region, ..)` 换回 `eq_ignore_ascii_case` 比
    /// `account.domain` ⇒ 第 1 段立刻红。
    #[test]
    fn session_matching_is_region_scoped_not_domain_literal() {
        let doc = official_doc("u1", "www.workbuddy.cn", 2_000, "AT", "RT");
        let session = auth_file_session(&doc).expect("应能解析");

        assert!(
            session.matches_account(
                Region::Cn,
                &json!({"uid": "u1", "domain": "www.codebuddy.cn"})
            ),
            "★ 同一 region 的两个域（API 域 / 凭据域）必须认作同一账号"
        );
        assert!(session.matches_account(
            Region::Cn,
            &json!({"uid": "u1", "domain": "www.workbuddy.cn"})
        ));
        // 跨 region 必须拒绝：把 Global 的凭据写进 CN 账号是安全红线 F。
        assert!(!session.matches_account(
            Region::Global,
            &json!({"uid": "u1", "domain": "www.codebuddy.cn"})
        ));
        assert!(!session.matches_account(
            Region::Cn,
            &json!({"uid": "u2", "domain": "www.codebuddy.cn"})
        ));
        // 文件里没有凭据域 ⇒ 认不出是哪个 region，一律拒绝。
        let no_domain = auth_file_session(&json!({
            "account": {"uid": "u1"},
            "auth": {"accessToken": "AT", "refreshToken": "RT"}
        }))
        .expect("应能解析");
        assert!(!no_domain.matches_account(
            Region::Cn,
            &json!({"uid": "u1", "domain": "www.codebuddy.cn"})
        ));
    }

    /// 2026-12-05 的规则：**客户端当前登录的账号只读不写** —— 绝不联网刷新。
    ///
    /// 可证伪：把 `refresh_account_token_inner` 开头那段 `is_same_account()` 分支删掉 ⇒
    /// 这条账号的 `refresh_token` 是空串，会立刻走「缺少 refresh token」分支并把
    /// `needs_relogin` 置真 ⇒ 前两条断言红。**两条路径都不发网络请求**，
    /// 用例在任何机器上都是确定的。
    #[tokio::test]
    async fn client_owned_account_is_never_refreshed_upstream() {
        // HOME 是进程级全局：与其它覆盖 HOME 的用例串行。
        let _lock = keepalive_lock();
        let (dir, guard) = temp_home("client-owned");

        // 客户端登录态：同一个 uid，一代更新的令牌（`last_refresh` 更晚）
        write_official_doc(
            Region::Cn,
            &official_doc("u1", "www.workbuddy.cn", T0 + 5_000, "AT-file", "RT-file"),
        );
        crate::modules::account::save_accounts_for(
            Region::Cn,
            &[json!({
                "id": "a1",
                "uid": "u1",
                // 真实 CN 账号存的是 API 域，与文件的凭据域不同 —— 这正是根因现场
                "domain": "www.codebuddy.cn",
                "nickname": "本工具昵称",
                "access_token": "AT-local",
                // ★ 空 refresh token：一旦「只读不写」失效，必然走「缺少 refresh token」
                //   分支，不会真的发请求。
                "refresh_token": "",
                "expiresAt": T0 + 1_000,
                "refreshedAt": T0 + 1_000,
            })],
        )
        .expect("seed accounts");

        let acc = find_account_for(Region::Cn, "a1").expect("seeded account");
        let fresh = refresh_account_token_for(Region::Cn, acc).await;

        assert_eq!(fresh["refresh_skipped"], json!(SKIP_REASON_CLIENT_OWNED));
        assert_eq!(
            fresh["access_token"],
            json!("AT-file"),
            "只读：应抄客户端那一代"
        );
        assert_eq!(fresh["refresh_token"], json!("RT-file"));
        assert_eq!(fresh["refreshedAt"], json!(T0 + 5_000));
        assert!(
            fresh.get("needs_relogin").is_none(),
            "跳过不等于失败，不能标红：{fresh}"
        );
        assert_eq!(fresh["nickname"], json!("本工具昵称"), "昵称不被客户端冲掉");

        // 抄到的令牌要落盘，否则下一次又是从旧代开始。
        let saved = load_accounts_for(Region::Cn);
        assert_eq!(saved[0]["refresh_token"], json!("RT-file"));

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 刷新前采用文件里更新的一代；域不一致或文件更旧时不得改账号。
    ///
    /// 可证伪：去掉 `matches_account` 里任一条件 ⇒ 第 2/3 段断言变红。
    #[test]
    fn adopt_newer_auth_file_session_only_for_same_account() {
        let (dir, guard) = temp_home("auth-adopt");
        write_official_doc(
            Region::Cn,
            &official_doc("u1", "www.workbuddy.cn", T0 + 5_000, "AT-file", "RT-file"),
        );

        let mut account = json!({
            "id": "a1", "uid": "u1", "domain": "www.workbuddy.cn",
            "access_token": "AT-local", "refresh_token": "RT-local", "refreshedAt": T0 + 1_000
        });
        let outcome = adopt_newer_auth_file_session(Region::Cn, &mut account);
        assert_eq!(outcome.step, AuthFileStep::Adopted);
        assert_eq!(outcome.baseline, T0 + 5_000);
        assert!(outcome.adopted);
        assert_eq!(account["access_token"], json!("AT-file"));
        assert_eq!(account["refresh_token"], json!("RT-file"));
        assert_eq!(account["refreshedAt"], json!(T0 + 5_000));

        // 同 uid、**跨 region** 的域：不得采用（安全红线 F）。
        let mut cross_region = json!({
            "id": "a2", "uid": "u1", "domain": "www.workbuddy.ai",
            "access_token": "AT-local", "refresh_token": "RT-local", "refreshedAt": T0 + 1_000
        });
        let cross = adopt_newer_auth_file_session(Region::Cn, &mut cross_region);
        assert_eq!(cross.step, AuthFileStep::NotSameAccount);
        assert!(!cross.step.is_same_account(), "跨 region 不算同一个账号");
        assert_eq!(cross_region["refresh_token"], json!("RT-local"));

        // 同 uid、**同 region 的另一个域**（真实 CN 账号存的是 API 域 www.codebuddy.cn）：
        // 必须采用 —— 这一条就是 2026-12-04 那次「双向同步静默失效」的根因。
        let mut same_region = json!({
            "id": "a3", "uid": "u1", "domain": "www.codebuddy.cn",
            "access_token": "AT-local", "refresh_token": "RT-local", "refreshedAt": T0 + 1_000
        });
        let same = adopt_newer_auth_file_session(Region::Cn, &mut same_region);
        assert_eq!(same.step, AuthFileStep::Adopted);
        assert!(
            same.step.is_same_account(),
            "同 region 的另一种域写法必须算同一个账号"
        );
        assert_eq!(same_region["refresh_token"], json!("RT-file"));
        assert_eq!(same_region["refreshedAt"], json!(T0 + 5_000));

        // 文件更旧：不得回退本地更新的一代。
        let mut newer = json!({
            "id": "a1", "uid": "u1", "domain": "www.workbuddy.cn",
            "access_token": "AT-local", "refresh_token": "RT-local", "refreshedAt": T0 + 9_000
        });
        let stale = adopt_newer_auth_file_session(Region::Cn, &mut newer);
        assert_eq!(stale.step, AuthFileStep::FileNotNewer);
        assert!(
            stale.step.is_same_account(),
            "文件更旧仍然是「客户端持有的账号」"
        );
        assert_eq!(newer["refresh_token"], json!("RT-local"));

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 刷新后写回：只允许同一账号、且刷新期间文件未被官方客户端推进。
    ///
    /// 可证伪：去掉 `session.last_refresh > baseline` 护栏 ⇒ 第一段会写出 `RT-new`。
    #[test]
    fn sync_refreshed_account_respects_newer_auth_file() {
        let (dir, guard) = temp_home("auth-sync");
        write_official_doc(
            Region::Cn,
            &official_doc("u1", "www.workbuddy.cn", T0 + 9_000, "AT-old", "RT-old"),
        );
        let account = json!({
            "id": "a1", "uid": "u1", "domain": "www.workbuddy.cn",
            "access_token": "AT-new", "refresh_token": "RT-new",
            "token_type": "Bearer",
            "expiresAt": 4_000_000_000_000i64,
            "refreshExpiresAt": 4_000_000_000_000i64,
        });

        // baseline 比文件旧 ⇒ 官方客户端在本次刷新期间推进过，放弃写回。
        sync_refreshed_account_to_auth_file(Region::Cn, &account, T0 + 1_000);
        let doc = auth_file::read_auth_file_for(Region::Cn).expect("认证文件应存在");
        assert_eq!(
            doc["auth"]["refreshToken"],
            json!("RT-old"),
            "不得用旧一代覆盖官方刚写入的新一代"
        );

        // 基线一致 ⇒ 写回新一代。
        sync_refreshed_account_to_auth_file(Region::Cn, &account, T0 + 9_000);
        let doc = auth_file::read_auth_file_for(Region::Cn).expect("认证文件应存在");
        assert_eq!(doc["auth"]["refreshToken"], json!("RT-new"));
        assert_eq!(doc["auth"]["accessToken"], json!("AT-new"));
        assert_eq!(doc["auth"]["domain"], json!("www.workbuddy.cn"));

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
