//! Qoder 账号**令牌刷新**：按凭据形态选路由 → 调上游 → **只回写令牌字段**。
//!
//! ## 三条路由（按**令牌前缀**，不是按区域）
//!
//! | 凭据 | 路由 |
//! |:--|:--|
//! | `drt-`（device refresh） | `POST /api/v1/deviceToken/refresh` |
//! | `jrt-`（job refresh） | `POST /api/v1/jobToken/refresh` |
//! | 只有 `pt-`（PAT） | `POST /api/v1/jobToken/exchange`（PAT 换 jobToken） |
//!
//! 认不出的刷新令牌**不猜**：有 PAT 就落到兑换兜底，两样都没有 ⇒ 可读错误
//! （「需要重新登录/重新导入」），绝不打到一个碰运气的端点上。
//!
//! ## 为什么不走 `upsert_account_for`
//!
//! 那是导入路径，会**整条替换**账号对象 —— 刷新时用它，会把本地备注、昵称等
//! 一切上游不知道的字段清掉。刷新只动令牌字段（[`account::set_tokens_for`]）。

use serde_json::{json, Value};

use super::account::{self, RawAccount};
use super::api::{self, RefreshKind};
use super::region::QoderRegion;
use super::store;
use super::token::{self, TokenKind};

/// 刷新路由（由凭据形态选出，见模块头）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshPlan {
    Device,
    Job,
    PatExchange,
}

impl RefreshPlan {
    pub fn as_str(self) -> &'static str {
        match self {
            RefreshPlan::Device => "device",
            RefreshPlan::Job => "job",
            RefreshPlan::PatExchange => "pat-exchange",
        }
    }
}

/// 由账号凭据选出刷新路由。**纯函数**（可测）：不发起任何调用。
pub fn plan_refresh(account: &RawAccount) -> Result<RefreshPlan, String> {
    if let Some(refresh) = account
        .refresh_token
        .as_deref()
        .filter(|token| !token.is_empty())
    {
        match token::kind_of(refresh) {
            Some(TokenKind::DeviceRefresh) => return Ok(RefreshPlan::Device),
            Some(TokenKind::JobRefresh) => return Ok(RefreshPlan::Job),
            // 认不出的刷新令牌**不猜**：落到 PAT 兜底（若有）。
            _ => {}
        }
    }
    if account
        .personal_token
        .as_deref()
        .map(|token| !token.is_empty())
        .unwrap_or(false)
    {
        return Ok(RefreshPlan::PatExchange);
    }
    Err("这条账号既没有可用的刷新令牌也没有 PAT —— 需要重新登录或重新导入".to_string())
}

/// 续期闸门表（键 `region:uid`）。
///
/// 表本身是进程级静态量：闸门必须跨请求存活，否则「两个并发调用各拿一把新锁」，
/// 串行化就等于没做。条目由 [`release_refresh_lock`] 在无人持有时摘掉。
fn refresh_locks() -> &'static std::sync::Mutex<
    std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>,
> {
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    > = std::sync::OnceLock::new();
    LOCKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn refresh_lock_key(region: QoderRegion, uid: &str) -> String {
    format!("{}:{uid}", region.as_str())
}

/// 同一条账号的续期**串行闸门**（键 `region:uid`）。
///
/// 菜单 / 详情 / 批量三个入口可能同时发起同一条账号的续期：并发会重复消耗
/// `refresh_token`，两次回写还会互相覆盖（后写的把前一次的新令牌顶掉）。
/// 闸门放在 **core**，HTTP 与 Tauri 两条通道都受约束 —— 前端去重只挡 UI 重复点击，
/// 挡不住两个客户端同时调用。
fn refresh_lock_for(region: QoderRegion, uid: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    let mut guard = refresh_locks()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    guard
        .entry(refresh_lock_key(region, uid))
        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

/// 调用方用完闸门后，若除表本身已无人持有，就摘掉该条目。
///
/// 不摘会让表随「历史上出现过的每个 `region:uid`」永久增长 —— 被删除的账号
/// 也留着一条，且这些条目再也不会被任何人取用。
fn release_refresh_lock(
    region: QoderRegion,
    uid: &str,
    gate: &std::sync::Arc<tokio::sync::Mutex<()>>,
) {
    /// 表里那一份 + 当前调用方手上这一份。
    const EXPECTED: usize = 2;
    if std::sync::Arc::strong_count(gate) > EXPECTED {
        return;
    }
    let key = refresh_lock_key(region, uid);
    let mut guard = refresh_locks()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    /* 拿到表锁之前可能又有线程 clone 走了这一份 —— 对表里那一份再确认一次，
    否则会摘掉别人正在持有的闸门（那人释放时用的还是旧 Arc，串行化就漏了）。 */
    if guard
        .get(&key)
        .is_some_and(|entry| std::sync::Arc::strong_count(entry) <= EXPECTED)
    {
        guard.remove(&key);
    }
}

/// 刷新一条账号的令牌并回写账号库。返回面向命令面的视图（**不含令牌明文**）。
///
/// ⚠️ 同 `(region, uid)` 的并发调用在**这里**被串行化（见 [`refresh_lock_for`]）。
pub async fn refresh_for(region: QoderRegion, uid: &str) -> Result<Value, String> {
    let gate = refresh_lock_for(region, uid);
    let outcome = {
        let _permit = gate.lock().await;
        refresh_for_inner(region, uid).await
    };
    release_refresh_lock(region, uid, &gate);
    outcome
}

async fn refresh_for_inner(region: QoderRegion, uid: &str) -> Result<Value, String> {
    let account =
        account::find_account_for(region, uid).ok_or_else(|| format!("账号不存在: {uid}"))?;

    /* ★ 单方续期（对齐 WorkBuddy D57）：客户端（桌面版 / CLI）登录着该账号时，
    续期权归客户端 —— 本工具只**采纳**它手里的新一代，绝不联网轮换。
    两边同时轮换 refresh token 会让后手被判「已轮换」，整条会话一起掉。
    ⚠️ 客户端登录态**读不出来**时同样停下：无法确认，就不能赌。 */
    match super::profile::client_credential_probe(region, uid) {
        super::profile::ClientProbe::Found(client) => {
            return adopt_client_owned(region, uid, &account, &client);
        }
        super::profile::ClientProbe::Unknown(reason) => {
            return Err(format!(
                "无法确认客户端登录态（{reason}），为避免与客户端互相作废续期令牌，\
                 已跳过联网刷新；请关闭占用后重试，或重新导入该账号"
            ));
        }
        super::profile::ClientProbe::Absent => {}
    }

    let plan = plan_refresh(&account)?;
    // 发起兑时的账号库一代：网络等待期间被客户端同步 / 另一进程推进 ⇒ 旧响应作废。
    let expected = (account.access_token.clone(), account.refresh_token.clone());

    let refreshed = match plan {
        RefreshPlan::Device => {
            let refresh = account.refresh_token.as_deref().unwrap_or("");
            api::refresh_token(region, RefreshKind::Device, refresh).await?
        }
        RefreshPlan::Job => {
            let refresh = account.refresh_token.as_deref().unwrap_or("");
            api::refresh_token(region, RefreshKind::Job, refresh).await?
        }
        RefreshPlan::PatExchange => {
            let pat = account.personal_token.as_deref().unwrap_or("");
            api::exchange_pat(region, pat).await?
        }
    };

    // 空令牌一律拒绝回写 —— 写进去等于把账号静默打死。
    if refreshed.access_token.trim().is_empty() {
        return Err("刷新响应没有携带新 access token —— 已拒绝回写（不写空令牌）".to_string());
    }

    let outcome = account::set_tokens_expected_for(
        region,
        uid,
        Some(&refreshed.access_token),
        refreshed.refresh_token.as_deref(),
        Some(refreshed.expires_at * 1000),
        Some((expected.0.as_deref(), expected.1.as_deref())),
    )?;
    match outcome {
        account::TokenWriteOutcome::Applied => {}
        account::TokenWriteOutcome::Missing => {
            return Err("刷新成功但账号已不在库里（可能被并发删除）—— 未回写".to_string());
        }
        account::TokenWriteOutcome::Conflict => {
            // 等待期间账号库已被推进到新一代（客户端刷新 / 另一进程）⇒
            // 以库内当前一代为准，绝不拿旧响应覆盖（评审 P1，2026-12-08）。
            let latest = account::find_account_for(region, uid).ok_or_else(|| {
                "续期写回放弃：账号库在等待期间被推进，且当前记录已不存在".to_string()
            })?;
            let Some(token) = latest
                .access_token
                .as_deref()
                .filter(|token| !token.is_empty())
            else {
                return Err(
                    "续期写回放弃：账号库在等待期间被并发推进，且当前记录没有可用 access token"
                        .to_string(),
                );
            };
            return Ok(refresh_view(
                uid,
                "adopted",
                token,
                account::normalize_expiry_ms(latest.expires_at),
            ));
        }
    }

    Ok(refresh_view(
        uid,
        plan.as_str(),
        &refreshed.access_token,
        Some(refreshed.expires_at * 1000),
    ))
}

/// 客户端这一代是否**比账号库新**（到期时间均未知时不采纳，保持现状）。
fn client_generation_newer(client_exp: Option<i64>, account_exp: Option<i64>) -> bool {
    match (client_exp, account_exp) {
        (Some(client_exp), Some(account_exp)) => client_exp > account_exp,
        (Some(_), None) => true,
        _ => false,
    }
}

/// 客户端登录着该账号：采纳它手里的新一代（只写账号库），绝不联网轮换。
fn adopt_client_owned(
    region: QoderRegion,
    uid: &str,
    account: &RawAccount,
    client: &super::profile::ClientCredential,
) -> Result<Value, String> {
    // 两侧都先归一成毫秒再比较（导入来源可能是秒值 —— 评审 P1，2026-12-08）。
    let client_exp = account::normalize_expiry_ms(client.expires_at);
    let account_exp = account::normalize_expiry_ms(account.expires_at);
    if client_generation_newer(client_exp, account_exp) {
        let outcome = account::set_tokens_expected_for(
            region,
            uid,
            Some(&client.access_token),
            client.refresh_token.as_deref(),
            client_exp,
            Some((
                account.access_token.as_deref(),
                account.refresh_token.as_deref(),
            )),
        )?;
        match outcome {
            account::TokenWriteOutcome::Applied => {}
            account::TokenWriteOutcome::Missing => {
                return Err("客户端持有的账号已不在账号库（可能被并发删除）".to_string());
            }
            // 账号库已被别人推进：按最新记录继续判定可用性。
            account::TokenWriteOutcome::Conflict => {}
        }
    }

    let latest =
        account::find_account_for(region, uid).ok_or_else(|| format!("账号不存在: {uid}"))?;
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(token) = usable_access(&latest, now) {
        return Ok(refresh_view(
            uid,
            "client-owned",
            &token,
            account::normalize_expiry_ms(latest.expires_at),
        ));
    }
    Err(format!(
        "客户端（{}）正登录着该账号，已按单方续期纪律跳过联网刷新，避免互相作废续期令牌；\
         请在客户端内完成一次续期，或重新导入该账号",
        client.program
    ))
}

/// 续期命令面的统一视图（**不含令牌明文**）。
fn refresh_view(uid: &str, plan: &str, access_token: &str, expires_at: Option<i64>) -> Value {
    json!({
        "ok": true,
        "uid": uid,
        "plan": plan,
        "accessTokenMasked": store::mask(access_token),
        "expiresAt": expires_at,
    })
}

/// 请求前判定 access token 是否「快过期」的余量：5 分钟。
///
/// 只用于**预检**。没有余量时，一个还剩几秒的令牌会在请求途中过期，
/// 用户看到的是「刚才还能用、现在突然失效」。
pub const ACCESS_EXPIRY_SKEW_MS: i64 = 5 * 60 * 1000;

/// 当前 access token 是否**尚未过期**（到期未知按可用处理）。
///
/// 「临近过期」仍算可用 —— 刷新失败时它还能撑完最后几分钟。
/// 是否**提前**刷新由 [`near_expiry`] 决定。
pub fn usable_access(account: &RawAccount, now_ms: i64) -> Option<String> {
    let token = account
        .access_token
        .as_deref()
        .filter(|token| !token.is_empty())?;
    match expiry_ms(account) {
        Some(at) if at <= now_ms => None,
        _ => Some(token.to_string()),
    }
}

/// 是否「临近过期」（未过期，但剩余寿命 ≤ 刷新余量）。
fn near_expiry(account: &RawAccount, now_ms: i64) -> bool {
    matches!(expiry_ms(account), Some(at) if at > now_ms && at <= now_ms + ACCESS_EXPIRY_SKEW_MS)
}

/// 取一份**当前可用**的 access token；不可用时自动续期一次。
///
/// ## 为什么需要它
///
/// 本机导入的账号可能带着已过期的 access token，而签到 / 额度查询原先只检查
/// 「token 非空」就直接发上游 ⇒ 必然 401。用户看到的是「本地导入的号签到失败，
/// 网页登录的号却成功」。网页登录每次都是新令牌，所以看起来像「入口不同」。
///
/// ## 失败语义
///
/// - 没有任何可续期材料（无刷新令牌、无 PAT）⇒ 可读的「需要重新登录/重新导入」；
/// - 有材料但刷新被拒 / 网络失败 ⇒ `自动续期失败：<上游原因>`；
/// - **旧 token 只是临近过期（还没过期）时，刷新失败会回退旧 token** ——
///   不让「续期材料坏了」连带把最后几分钟的可用性也丢掉；
/// - 两者都**不**把账号写死：调用方仍可重试，用户也可以手动续期。
///
/// ⚠️ 同 `(region, uid)` 的并发续期仍由 [`refresh_for`] 的闸门串行化。
pub async fn ensure_access_for(region: QoderRegion, uid: &str) -> Result<String, String> {
    let now = chrono::Utc::now().timestamp_millis();
    let account =
        account::find_account_for(region, uid).ok_or_else(|| format!("账号不存在: {uid}"))?;
    let current = usable_access(&account, now);
    // 离到期还远 ⇒ 直接用；临近过期 / 已过期 / 没有 token ⇒ 尝试刷新。
    if let Some(token) = &current {
        if !near_expiry(&account, now) {
            return Ok(token.clone());
        }
    }

    let refresh_result = async {
        // 先确认「能不能续期」，不能就给可读的重新登录提示。
        // 客户端登录着该账号时不走这条路（只采纳客户端的新一代，见 `refresh_for_inner`），
        // 因此也不要求账号库里有续期材料。
        if matches!(
            super::profile::client_credential_probe(region, uid),
            super::profile::ClientProbe::Absent
        ) {
            plan_refresh(&account).map_err(|error| format!("无法自动续期：{error}"))?;
        }
        refresh_for(region, uid)
            .await
            .map_err(|error| format!("自动续期失败：{error}"))?;
        let refreshed = account::find_account_for(region, uid)
            .ok_or_else(|| "自动续期后账号已不存在".to_string())?;
        usable_access(&refreshed, now).ok_or_else(|| {
            "自动续期成功但没有取得可用的 access token，请重新登录或重新导入".to_string()
        })
    }
    .await;

    match refresh_result {
        Ok(token) => Ok(token),
        // 刷新失败但旧 token **尚未过期**（只是临近过期）⇒ 继续用它，别提前报死。
        Err(error) => match current {
            Some(token) => Ok(token),
            None => Err(error),
        },
    }
}

// ---------------------------------------------------------------------------
// 令牌保活（后台排程 `ScheduleTask::QoderKeepalive` 的唯一实现）
// ---------------------------------------------------------------------------

/// 「剩余寿命不足」阈值：进入该窗口的账号在巡检中被**提前**刷新。
///
/// ## ★★ 为什么是 48 小时（issue #130）
///
/// 判据只有一条，三个渠道共用：**巡检间隔必须严格小于触发窗口**。
/// 不满足时，每一轮巡检都会落在窗口之外、判为「还不需要刷新」，账号在两轮之间到期
/// —— 看起来任务在跑，实际上一个号都没刷到。
///
/// 改造前这里是 **4 小时**，而 `qoder_keepalive_times` 默认**每天 1 次**（22:00）：
/// `4h < 24h` ⇒ 每个令牌生命周期里只有约 `4/24 ≈ 17%` 的概率被抓住，其余情况账号
/// 到期后**最长约 24 小时**处于过期态，而且 Qoder 侧不会自愈（401 ⇒ `auth_dead`，
/// 只有刷新成功才清）。
///
/// 现在取 48：`24h（间隔） < 48h（窗口）` ⇒ 每轮巡检必然覆盖所有「48 小时内到期」的账号。
/// 为什么不取 26（刚好大于 24）：`jt-` 寿命只有约 24 小时，刚刷出来的号在下一轮巡检时
/// 剩余约 0 小时 —— 数学上够，但**没有任何余量**，巡检被抖动或进程重启推迟几小时就破窗。
/// 48 小时给了一整天余量。
///
/// 代价：每天全量刷一次上游（与 WorkBuddy 的 `keepalive_days = 0` 语义一致）。
/// 保活是**逐账号顺序执行**的（并发刷新同一批账号更容易触发上游风控），个人号池量级
/// 下这个代价可接受；换成「加密巡检到 < 4h」会多 11 个排程时点，设置页交互与
/// 「抖动」语义都要跟着改，收益却更小。
pub const KEEPALIVE_WINDOW_HOURS: i64 = 48;

/// `expires_at` 归一成**毫秒**。
///
/// ⚠️ 判据与 `account::normalize_expiry_ms` **同一份**（那边同时服务账号视图与切换写回）：
/// 两处各写一遍就会在「导入的秒值」上分叉 —— 保活判断正确、界面却渲染 1970。
fn expiry_ms(account: &RawAccount) -> Option<i64> {
    super::account::normalize_expiry_ms(account.expires_at)
}

/// 这条账号是否需要保活刷新（**纯函数**，可测）。
///
/// - 没有可用 `access token` ⇒ `true`（必须换一个；PAT 会走兑换路由）；
/// - 有过期信息且距今不足 [`KEEPALIVE_WINDOW_HOURS`] 小时 ⇒ `true`；
/// - **没有过期信息 ⇒ 按「最近更新时刻」判**（issue #130 §6.2-2）。
///
/// ## 为什么「没有过期信息」不能无条件跳过（改造前的 `None => false`）
///
/// 本机导入路径把上游 `expiresAt` 原样抄下来，但**不是每个账号都有这个字段**
/// （PAT 兑换、老版本导入、上游改字段都可能缺）。改造前这类账号 `needs_keepalive`
/// 恒为 `false` ⇒ **永远不会被保活**，只能等 401 —— 而 Qoder 的 401 会判 `AuthDead`，
/// 只有刷新成功才清，等于要用户手动「恢复」。
///
/// 现在退化为「距上次写盘超过一个窗口就刷一次」：`updated_at` 在每次令牌回写时都会更新
/// （`account::write_back_tokens_for`），所以「刷过一次的号」在 48 小时内不会重复刷。
/// 两个字段都缺（`updated_at` 也没）时按「该刷」处理 —— 保守方向与 WorkBuddy 的
/// `keepalive_days = 0`（每天无条件全刷）一致：宁可多刷一次，也不要让号静默到期。
pub fn needs_keepalive(account: &RawAccount, now_ms: i64) -> bool {
    let has_access = account
        .access_token
        .as_deref()
        .map(|token| !token.is_empty())
        .unwrap_or(false);
    if !has_access {
        return true;
    }
    match expiry_ms(account) {
        Some(at) => at - now_ms <= KEEPALIVE_WINDOW_HOURS * 3_600_000,
        None => stale_since_update(account, now_ms),
    }
}

/// 没有过期信息时的退化判据：**距上次写盘是否已超过一个保活窗口**。
///
/// `updated_at` 是 [`store::now_iso`] 写的本地时区 RFC3339（`2026-10-30T09:00:00+08:00`），
/// 解析失败或缺失一律按「已过期」处理（理由见 [`needs_keepalive`] 的文档）。
fn stale_since_update(account: &RawAccount, now_ms: i64) -> bool {
    let window_ms = KEEPALIVE_WINDOW_HOURS * 3_600_000;
    match account
        .updated_at
        .as_deref()
        .and_then(|text| chrono::DateTime::parse_from_rfc3339(text.trim()).ok())
    {
        Some(updated) => now_ms.saturating_sub(updated.timestamp_millis()) >= window_ms,
        None => true,
    }
}

/// 区域令牌保活：逐账号刷新「即将到期 / 已无可用 access token」的那些。
///
/// 返回逐账号结果 + 汇总（**部分失败如实报**，不伪装成全量成功）。
/// 顺序执行：并发刷新同一批账号只会更容易触发上游风控。
pub async fn run_keepalive_cycle_for(region: QoderRegion) -> Value {
    let file = account::load_accounts_for(region);
    let now = chrono::Utc::now().timestamp_millis();
    let mut refreshed: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut skipped = 0usize;

    for account in &file.accounts {
        // 没有可用的刷新路由（既无刷新令牌也无 PAT）⇒ 跳过：刷也刷不动，
        // 报了只是噪音（用户该做的是重新登录 / 重新导入）。
        if plan_refresh(account).is_err() {
            skipped += 1;
            continue;
        }
        if !needs_keepalive(account, now) {
            skipped += 1;
            continue;
        }
        match refresh_for(region, &account.uid).await {
            Ok(_) => refreshed.push(account.uid.clone()),
            Err(error) => failed.push(json!({ "uid": account.uid, "error": error })),
        }
    }

    json!({
        "region": region.as_str(),
        "total": file.accounts.len(),
        "refreshed": refreshed.len(),
        "skipped": skipped,
        "failed": failed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account_with(refresh: Option<&str>, pat: Option<&str>) -> RawAccount {
        RawAccount {
            uid: "q1".into(),
            nickname: None,
            domain: "qoder.com.cn".into(),
            access_token: Some("dt-old".into()),
            refresh_token: refresh.map(str::to_string),
            personal_token: pat.map(str::to_string),
            expires_at: None,
            source: None,
            remark: None,
            group: None,
            ..Default::default()
        }
    }

    /// 变异：把 `drt-` 也允许走 job 路由 / 去掉 PAT 兜底 ⇒ 断言红。
    #[test]
    fn plan_refresh_routes_by_token_prefix() {
        assert_eq!(
            plan_refresh(&account_with(Some("drt-abc"), None)),
            Ok(RefreshPlan::Device)
        );
        assert_eq!(
            plan_refresh(&account_with(Some("jrt-abc"), None)),
            Ok(RefreshPlan::Job)
        );
        // 认不出的刷新令牌 + PAT ⇒ 兑换兜底。
        assert_eq!(
            plan_refresh(&account_with(Some("xx-abc"), Some("pt-abc"))),
            Ok(RefreshPlan::PatExchange)
        );
        // 只有 PAT ⇒ 兑换。
        assert_eq!(
            plan_refresh(&account_with(None, Some("pt-abc"))),
            Ok(RefreshPlan::PatExchange)
        );
        // 认不出的刷新令牌且无 PAT ⇒ 可读错误（不猜端点）。
        assert!(plan_refresh(&account_with(Some("xx-abc"), None)).is_err());
        // 什么都没有 ⇒ 可读错误。
        let err = plan_refresh(&account_with(None, None)).unwrap_err();
        assert!(err.contains("重新登录"), "{err}");
    }

    /// ★ 保活判据：**没有 access token ⇒ 必刷**；**没有过期信息 ⇒ 按 `updated_at` 退化判**。
    ///
    /// 可证伪：把 `None => stale_since_update(...)` 改回 `None => false` ⇒ 最后两条断言红
    /// （这类账号**永远不会被保活**，只能等 401 —— 而 Qoder 的 401 会判 `AuthDead`）。
    #[test]
    fn keepalive_only_touches_expiring_or_credential_less_accounts() {
        let now = 1_800_000_000_000i64; // 毫秒
                                        // 无 access token ⇒ 必须刷。
        let mut account = account_with(Some("drt-abc"), None);
        account.access_token = None;
        assert!(needs_keepalive(&account, now));
        // 还有很久才过期（5 天后，远在 48h 窗口之外）⇒ 不刷。
        let mut far = account_with(Some("drt-abc"), None);
        far.expires_at = Some(now + 5 * 24 * 3_600_000);
        assert!(!needs_keepalive(&far, now));
        // 进入 48 小时窗口 ⇒ 刷。
        let mut soon = account_with(Some("drt-abc"), None);
        soon.expires_at = Some(now + 3 * 3_600_000);
        assert!(needs_keepalive(&soon, now));
        // 已过期 ⇒ 刷。
        let mut expired = account_with(Some("drt-abc"), None);
        expired.expires_at = Some(now - 1000);
        assert!(needs_keepalive(&expired, now));
        // ★ 没有过期信息、且刚更新过 ⇒ 不刷（不重复打上游）。
        let mut fresh_unknown = account_with(Some("drt-abc"), None);
        fresh_unknown.updated_at = Some(iso_of(now - 3_600_000));
        assert_eq!(fresh_unknown.expires_at, None);
        assert!(
            !needs_keepalive(&fresh_unknown, now),
            "刚写盘一小时 ⇒ 一个窗口内不重复刷"
        );
        // ★ 没有过期信息、且久未更新 ⇒ **必须刷**（改造前这里是永久跳过）。
        let mut stale_unknown = account_with(Some("drt-abc"), None);
        stale_unknown.updated_at = Some(iso_of(now - 49 * 3_600_000));
        assert!(
            needs_keepalive(&stale_unknown, now),
            "超过一个窗口没更新过 ⇒ 必须刷一次，否则这个号永远等 401"
        );
        // ★ 两个字段都缺 ⇒ 按「该刷」处理（保守方向与 WB 的每天全刷一致）。
        let unknown = account_with(Some("drt-abc"), None);
        assert_eq!(unknown.expires_at, None);
        assert!(needs_keepalive(&unknown, now));
    }

    /// ★ 预检两个判据：`usable_access` 只看「是否已过期」，
    /// `near_expiry` 决定「要不要提前刷新」。临近过期的 token 仍可用 ——
    /// 刷新失败时它还能撑完最后几分钟。
    ///
    /// 可证伪：把 `usable_access` 改回 `at <= now + skew` ⇒ 临近过期那条红；
    /// 把 `near_expiry` 的 `at > now` 去掉 ⇒ 已过期账号也被当成「可回退」。
    #[test]
    fn usable_access_and_near_expiry_are_separate_predicates() {
        let now = 1_800_000_000_000i64;
        let mut account = account_with(Some("drt-abc"), None);

        // 还有很久才过期 ⇒ 可用，且不在提前刷新窗口。
        account.expires_at = Some(now + 60 * 60_000);
        assert_eq!(usable_access(&account, now).as_deref(), Some("dt-old"));
        assert!(!near_expiry(&account, now));

        // 已过期 ⇒ 不可用，也不属于「临近过期」。
        account.expires_at = Some(now - 1);
        assert_eq!(usable_access(&account, now), None);
        assert!(!near_expiry(&account, now));

        // 剩余 5 分钟内 ⇒ **仍可用**，但需要提前刷新。
        account.expires_at = Some(now + ACCESS_EXPIRY_SKEW_MS - 1);
        assert!(usable_access(&account, now).is_some());
        assert!(near_expiry(&account, now));

        // 正好等于余量 ⇒ 仍在窗口（边界取「小于等于」）。
        account.expires_at = Some(now + ACCESS_EXPIRY_SKEW_MS);
        assert!(near_expiry(&account, now));
        account.expires_at = Some(now + ACCESS_EXPIRY_SKEW_MS + 1);
        assert!(!near_expiry(&account, now));

        // 到期未知 ⇒ 可用、不提前刷新（交给 401 兜底）。
        account.expires_at = None;
        assert_eq!(usable_access(&account, now).as_deref(), Some("dt-old"));
        assert!(!near_expiry(&account, now));

        // 没有 access token ⇒ 不可用。
        account.access_token = None;
        assert_eq!(usable_access(&account, now), None);
    }

    /// 隔离 home 与 APPDATA：续期链路会同时看账号库（home）与客户端登录态（APPDATA）。
    struct TempClientEnv {
        root: std::path::PathBuf,
        prev_home: Option<std::ffi::OsString>,
        prev_appdata: Option<std::ffi::OsString>,
        _lock: std::sync::MutexGuard<'static, ()>,
    }

    impl TempClientEnv {
        fn new() -> Self {
            let lock = crate::modules::config::env_lock();
            let root = std::env::temp_dir().join(format!(
                "buddy-switch-qoder-refresh-{}",
                uuid::Uuid::new_v4().simple()
            ));
            let home = root.join("home");
            let appdata = root.join("appdata");
            std::fs::create_dir_all(&home).expect("临时 home");
            std::fs::create_dir_all(&appdata).expect("临时 appdata");
            let prev_home = std::env::var_os(crate::modules::config::BUDDY_SWITCH_HOME_ENV);
            let prev_appdata = std::env::var_os("APPDATA");
            std::env::set_var(crate::modules::config::BUDDY_SWITCH_HOME_ENV, &home);
            std::env::set_var("APPDATA", &appdata);
            Self {
                root,
                prev_home,
                prev_appdata,
                _lock: lock,
            }
        }
    }

    impl Drop for TempClientEnv {
        fn drop(&mut self) {
            match self.prev_home.take() {
                Some(value) => {
                    std::env::set_var(crate::modules::config::BUDDY_SWITCH_HOME_ENV, value)
                }
                None => std::env::remove_var(crate::modules::config::BUDDY_SWITCH_HOME_ENV),
            }
            match self.prev_appdata.take() {
                Some(value) => std::env::set_var("APPDATA", value),
                None => std::env::remove_var("APPDATA"),
            }
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// 采纳判据只认「客户端更新」，未知到期不作为采纳依据。
    #[test]
    fn client_generation_is_adopted_only_when_newer() {
        assert!(client_generation_newer(Some(2), Some(1)));
        assert!(!client_generation_newer(Some(1), Some(2)));
        assert!(client_generation_newer(Some(1), None));
        assert!(!client_generation_newer(None, Some(1)));
        assert!(!client_generation_newer(None, None));
        assert!(!client_generation_newer(Some(2), Some(2)));
    }

    /// 秒/毫秒混用：比较前必须归一，否则「更新的客户端凭据」会被误拒。
    #[test]
    fn expiry_units_are_normalized_before_comparison() {
        let seconds = 1_790_000_000i64; // 客户端导入的秒值
        let ms = seconds * 1000; // 账号库续期写入的毫秒值
        let client = account::normalize_expiry_ms(Some(seconds + 60));
        let stored = account::normalize_expiry_ms(Some(ms));
        assert!(
            client_generation_newer(client, stored),
            "客户端（秒）比账号库（毫秒）晚 60s ⇒ 必须判为更新"
        );
        let older_client = account::normalize_expiry_ms(Some(seconds - 60));
        assert!(
            !client_generation_newer(older_client, stored),
            "客户端（秒）比账号库（毫秒）早 60s ⇒ 不得采纳"
        );
    }

    /// 客户端登录态**读不出来** ⇒ 停止轮换并给出明确错误（评审 P2）。
    #[tokio::test]
    async fn unreadable_client_state_stops_rotation() {
        let _env = TempClientEnv::new();
        let region = QoderRegion::Cn;
        let now = chrono::Utc::now().timestamp_millis();

        // 账号库：有可用令牌与 RT（若守卫失效就会真的联网轮换）。
        let mut file = account::load_accounts_checked_for(region).expect("读库");
        let mut raw = account_with(Some("drt-old"), None);
        raw.expires_at = Some(now + 3_600_000);
        file.accounts.push(raw);
        account::save_accounts_for(region, &file).expect("造账号");

        // CLI 登录态存在但解不开（非 JSON、且没有 machine_id ⇒ Unreadable）。
        let cli_path = crate::modules::qoder::paths::cli_auth_file(region);
        std::fs::create_dir_all(cli_path.parent().expect("auth 目录")).unwrap();
        std::fs::write(&cli_path, b"not-a-json-and-not-decryptable").unwrap();

        let error = refresh_for(region, "q1")
            .await
            .expect_err("读不出客户端登录态时必须停下");
        assert!(error.contains("无法确认客户端登录态"), "{error}");
    }

    /// ★ D57 单方续期：客户端登录着该账号 ⇒ 采纳它的新一代写进账号库，
    /// **绝不**走联网轮换（否则两边互相把对方的 refresh token 作废）。
    #[tokio::test]
    async fn client_owned_account_is_adopted_without_rotation() {
        let _env = TempClientEnv::new();
        let region = QoderRegion::Cn;
        let now = chrono::Utc::now().timestamp_millis();

        // 账号库：旧一代（已过期）。
        let mut file = account::load_accounts_checked_for(region).expect("读库");
        let mut raw = account_with(Some("drt-old"), None);
        raw.expires_at = Some(now - 60_000);
        raw.access_token = Some("dt-old".into());
        file.accounts.push(raw);
        account::save_accounts_for(region, &file).expect("造账号");

        // 客户端（CLI 明文形态）登录着同一账号，且是更新的一代。
        let cli_path = crate::modules::qoder::paths::cli_auth_file(region);
        std::fs::create_dir_all(cli_path.parent().expect("auth 目录")).unwrap();
        std::fs::write(
            &cli_path,
            serde_json::to_vec(&json!({
                "token": "dt-client-new",
                "refreshToken": "drt-client-new",
                "expiresAt": now + 3_600_000,
                "user": {"id": "q1"},
            }))
            .unwrap(),
        )
        .unwrap();

        let view = refresh_for(region, "q1").await.expect("D57 路径不应失败");
        assert_eq!(view["plan"], "client-owned");
        let stored = account::find_account_for(region, "q1").expect("账号应还在");
        assert_eq!(
            stored.access_token.as_deref(),
            Some("dt-client-new"),
            "必须采纳客户端手里更新的一代"
        );
        assert_eq!(stored.refresh_token.as_deref(), Some("drt-client-new"));
    }

    /// 毫秒时间戳 → RFC3339（`store::now_iso` 写的也是这个形态）。
    fn iso_of(ms: i64) -> String {
        chrono::DateTime::from_timestamp_millis(ms)
            .expect("合法时间戳")
            .to_rfc3339()
    }

    /// ★★ issue #130 的核心不变量：**巡检间隔必须严格小于触发窗口**。
    ///
    /// 改造前是 `4h 窗口 / 24h 巡检` ⇒ 每个令牌生命周期只有约 17% 的概率被抓住。
    /// 这条断言把「窗口 ≥ 一天的巡检间隔」钉住：谁把窗口改回小于 24 小时，本用例红。
    #[test]
    fn keepalive_window_covers_the_daily_sweep() {
        let day_ms = 24 * 3_600_000;
        assert!(
            KEEPALIVE_WINDOW_HOURS * 3_600_000 > day_ms,
            "窗口（{KEEPALIVE_WINDOW_HOURS}h）必须**严格大于**默认巡检间隔（24h），\
             否则每一轮巡检都会落在窗口外、判为「不需要刷」"
        );
        // 反证：23 小时后到期的号，必须在**当天那一轮**巡检里被刷到。
        let now = 1_800_000_000_000i64;
        let mut soon = account_with(Some("jrt-abc"), None);
        soon.expires_at = Some(now + 23 * 3_600_000);
        assert!(needs_keepalive(&soon, now), "23h 后到期 ⇒ 本轮必须命中");
    }

    /// ★ `expires_at` 的**两种单位**都要判对（导入路径抄的是秒，刷新路径写的是毫秒）。
    ///
    /// 可证伪：删掉 `expiry_ms` 的量级归一 ⇒ 秒形态（本机导入的账号）会被当成
    /// 「1970 年就过期了」或「还有 50000 年」⇒ 要么全量乱刷、要么永不保活。
    #[test]
    fn expiry_units_are_normalized_by_magnitude() {
        let now = 1_800_000_000_000i64;
        // 毫秒形态：3 小时后过期 ⇒ 需刷。
        let mut ms = account_with(Some("drt-abc"), None);
        ms.expires_at = Some((now + 3 * 3_600_000) / 1000 * 1000);
        assert!(needs_keepalive(&ms, now));
        // 秒形态：同一天稍后过期（秒值 ≈ 1.8e9）⇒ 同样需刷（而不是被判成 1970 年）。
        let mut seconds = account_with(Some("drt-abc"), None);
        seconds.expires_at = Some((now + 3 * 3_600_000) / 1000);
        assert!(needs_keepalive(&seconds, now));
        // 秒形态且还很久（5 天后）⇒ 不刷。
        let mut seconds_far = account_with(Some("drt-abc"), None);
        seconds_far.expires_at = Some((now + 5 * 24 * 3_600_000) / 1000);
        assert!(!needs_keepalive(&seconds_far, now));
    }
}
