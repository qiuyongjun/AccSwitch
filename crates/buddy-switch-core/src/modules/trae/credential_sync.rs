//! 登录凭据与账号库的**代次对照**（切换前预检 / 自动同步采纳）。
//!
//! ## 为什么需要这一层（2026-12-05 真机事故）
//!
//! Trae 的登录凭据在这台机器上有三份、且**各改各的**：
//!
//! ```text
//! 账号库（checkin_accounts.json）  ← OAuth 重登 / JWT 续期 / 导入
//! 客户端实时登录态（%APPDATA%/Trae CN）← 客户端自己刷新时写的那一份
//! 登录态快照（profiles_<variant>/）← 客户端登录后「保存登录态」整份复制
//! ```
//!
//! 重登只更新账号库、不碰另外两份；保存快照也不更新账号库。于是出现
//! 「账号库已换成 12-03 的新令牌，快照还是 11-28 的旧令牌」⇒ 切换把旧令牌写回
//! 客户端 ⇒ 客户端刷新失败，弹「登录已失效」；而账号页只看账号库，显示正常。
//! 反过来，客户端自己刷新后写的是**实时目录**，只采纳快照会永远慢一代
//! （请求前自动同步因此同时看两份来源）。
//!
//! ## 判据
//!
//! 代次判定以**凭据谱系**为准（[`credential_lineage`]：令牌指纹 + 前驱链）：
//! - 指纹相同 ⇒ **Current**；
//! - 谱系里快照是账号库的祖先 ⇒ **Stale**（切换会把旧令牌写回客户端，不等于已过期）；
//! - 反之 ⇒ **Newer**（可采纳进账号库）；
//! - 两侧都登记过却互不为祖先 ⇒ **Divergent**（两条独立会话，**不得按 `exp` 排序**）；
//! - 谱系未登记（升级前的历史数据）⇒ 回落 JWT `exp` 比较（优先解 JWT，其次信封
//!   `expiredAt`），即改造前行为；缺一侧 / 解不开 ⇒ **Unverifiable**。
//!
//! ## 边界
//!
//! - **只读本地文件，不发网络**；预检与同步都不会消费任何 refresh token。
//! - **采纳只写账号库**，绝不写客户端文件 —— 「用令牌合成客户端登录态」在
//!   2026-09-29 实测中已被否定（客户端还要求 `iCubeServerData` 等富对象）。
//!   账号库 → 快照/实时目录的回写走 [`super::snapshot_update`]（留档 + 复核 + 回滚）。
//! - `Debug` 不打印令牌：本模块只暴露到期时间与状态。
use serde_json::{json, Value};

use crate::modules::trae::account;
use crate::modules::trae::credential_lineage;
use crate::modules::trae::icube;
use crate::modules::trae::jwt;
use crate::modules::trae::paths;
use crate::modules::trae::store;
use crate::modules::trae::variant::TraeVariant;

/// 快照凭据相对账号库的新旧。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotCredentialState {
    /// 两侧到期时间相同：同一代凭据。
    Current,
    /// 快照比账号库旧：直接切换会恢复较旧凭据，可能需要重新登录。
    Stale { snapshot_exp: i64, account_exp: i64 },
    /// 快照比账号库新：客户端自己刷新过，可采纳进账号库。
    Newer { snapshot_exp: i64, account_exp: i64 },
    /// 两侧各属**不同的登录会话**（指纹不同、谱系互不继承）：
    /// 不得按到期时间判断新旧，切换前必须人工确认。
    Divergent,
    /// 快照或账号记录不存在。
    Missing,
    /// 快照解不开 / 缺少可比较的 JWT 到期时间。
    Unverifiable,
}

impl SnapshotCredentialState {
    /// 线上状态字符串（前端类型与门禁共用同一套取值）。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Stale { .. } => "stale",
            Self::Newer { .. } => "newer",
            Self::Divergent => "divergent",
            Self::Missing => "missing",
            Self::Unverifiable => "unverifiable",
        }
    }
}

/// 一次对照的完整结果（不含任何令牌原文）。
#[derive(Debug, Clone)]
pub struct SnapshotCredentialInfo {
    pub state: SnapshotCredentialState,
    pub snapshot_exp: Option<i64>,
    pub account_exp: Option<i64>,
    /// 快照里 `storage.json` 的修改时间（≈ 快照采集时刻）。
    pub snapshot_saved_at: Option<String>,
    /// 账号库记录的最后更新时间（`updated_at`）。
    pub account_updated_at: Option<String>,
}

impl SnapshotCredentialInfo {
    /// 线上形态（预检命令返回）。
    pub fn to_json(&self) -> Value {
        json!({
            "state": self.state.as_str(),
            "snapshotExpiredAt": self.snapshot_exp,
            "accountExpiredAt": self.account_exp,
            "snapshotSavedAt": self.snapshot_saved_at,
            "accountUpdatedAt": self.account_updated_at,
        })
    }
}

/// 纯判据：两侧到期时间 → 代次关系。**可单测**，不做任何 I/O。
///
/// 只作为**谱系未知时**的回落（升级前没有登记记录的历史数据）；
/// 谱系已知时一律走 [`classify_with_lineage`]。
fn classify(snapshot_exp: Option<i64>, account_exp: Option<i64>) -> SnapshotCredentialState {
    match (snapshot_exp, account_exp) {
        (Some(snapshot), Some(account)) if snapshot < account => SnapshotCredentialState::Stale {
            snapshot_exp: snapshot,
            account_exp: account,
        },
        (Some(snapshot), Some(account)) if snapshot > account => SnapshotCredentialState::Newer {
            snapshot_exp: snapshot,
            account_exp: account,
        },
        (Some(_), Some(_)) => SnapshotCredentialState::Current,
        _ => SnapshotCredentialState::Unverifiable,
    }
}

/// 谱系感知的代次判据：指纹优先，`exp` 只在谱系未知时兜底。
///
/// 判定顺序由 [`credential_lineage::LineageSnapshot::order_source`] 统一给出
/// （分类、采纳选择、事务内复核共用同一套规则）：
/// 1. 指纹相同 ⇒ 同一代；
/// 2. 谱系里存在祖先关系 ⇒ `Stale` / `Newer`（**不看 `exp`**）；
/// 3. 两条**硬会话边界**不同的链 ⇒ `Divergent`（不按 `exp` 排序）；
/// 4. 其余未知 ⇒ 回落 [`classify`]（`exp` 比较，即改造前行为）。
fn classify_with_lineage(
    lineage: &credential_lineage::LineageSnapshot,
    user_id: &str,
    snapshot_fp: &str,
    snapshot_exp: Option<i64>,
    account_fp: &str,
    account_exp: Option<i64>,
) -> SnapshotCredentialState {
    use credential_lineage::SourceOrder;
    match lineage.order_source(user_id, snapshot_fp, snapshot_exp, account_fp, account_exp) {
        SourceOrder::Same => SnapshotCredentialState::Current,
        SourceOrder::Older => match (snapshot_exp, account_exp) {
            (Some(snapshot_exp), Some(account_exp)) => SnapshotCredentialState::Stale {
                snapshot_exp,
                account_exp,
            },
            _ => SnapshotCredentialState::Unverifiable,
        },
        SourceOrder::Newer => match (snapshot_exp, account_exp) {
            (Some(snapshot_exp), Some(account_exp)) => SnapshotCredentialState::Newer {
                snapshot_exp,
                account_exp,
            },
            _ => SnapshotCredentialState::Unverifiable,
        },
        SourceOrder::Divergent => SnapshotCredentialState::Divergent,
        SourceOrder::Unknown => classify(snapshot_exp, account_exp),
    }
}

/// 客户端 `expiredAt` 可能以毫秒写入；统一归一到 Unix 秒。
fn normalize_epoch_seconds(value: Option<i64>) -> Option<i64> {
    value.map(|raw| {
        if raw > 10_000_000_000 {
            raw / 1000
        } else {
            raw
        }
    })
}

/// 快照里 `storage.json` 的采集时刻（复制保留源文件 mtime，能代表「哪一天保存的」）。
fn snapshot_saved_at(dir: &std::path::Path) -> Option<String> {
    let modified = std::fs::metadata(icube::storage_path_in_dir(dir))
        .ok()?
        .modified()
        .ok()?;
    let local: chrono::DateTime<chrono::Local> = modified.into();
    Some(local.format("%Y-%m-%d %H:%M").to_string())
}

/// 对照某账号的快照与账号库（只读）。
pub fn inspect_for(variant: TraeVariant, user_id: &str) -> SnapshotCredentialInfo {
    let account = account::find_for(variant, user_id);
    inspect_with_account(variant, user_id, account.as_ref())
}

/// 对照**客户端实时登录态**与账号库（只读；不校验客户端是否在运行）。
///
/// 区分于快照：实时目录是客户端下次启动直接读取的那一份。工具在客户端
/// 关闭期间推进了凭据后，需要按同一套口径判断它是否也该更新。
pub(crate) fn inspect_live_for(variant: TraeVariant, user_id: &str) -> SnapshotCredentialInfo {
    let account = account::find_for(variant, user_id);
    match icube::login_state_dir_for(variant).filter(|dir| dir.is_dir()) {
        Some(dir) => inspect_dir_with_account(&dir, variant, user_id, account.as_ref()),
        None => missing_info(account.as_ref()),
    }
}

/// [`inspect_for`] 的**免重复读账号库**版本（列表渲染时已经拿到了记录）。
pub fn inspect_with_account(
    variant: TraeVariant,
    user_id: &str,
    account: Option<&account::RawAccount>,
) -> SnapshotCredentialInfo {
    match paths::profile_dir_for(variant, user_id).filter(|dir| dir.is_dir()) {
        Some(dir) => inspect_dir_with_account(&dir, variant, user_id, account),
        None => missing_info(account),
    }
}

/// 客户端**此刻登录着**的那份凭据（实时目录，不是快照）。
///
/// 与快照的区别：快照是「上一次保存时的副本」，实时目录才是客户端自己一直在用的那一份。
/// 客户端自己刷新令牌后写的是实时目录 —— 只采纳快照会永远慢一代（12-05 事故的另一半）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LiveCredential {
    pub user_id: String,
    /// 实时目录里 JWT 的到期时间。
    pub exp: Option<i64>,
}

/// 读客户端实时登录态（`None` = 没装 / 没登录 / 解不开）。
pub(crate) fn live_credential_for(variant: TraeVariant) -> Option<LiveCredential> {
    let dir = icube::login_state_dir_for(variant)?;
    let info = icube::cloudide_auth_info_from_dir(&dir, variant).ok()?;
    let user_id = info
        .user_id
        .clone()
        .filter(|user_id| !user_id.is_empty())
        .or_else(|| jwt::parse(&info.token).user_id)?;
    let exp = jwt::parse(&info.token)
        .exp_timestamp
        .or_else(|| normalize_epoch_seconds(info.expired_at));
    Some(LiveCredential { user_id, exp })
}

fn missing_info(account: Option<&account::RawAccount>) -> SnapshotCredentialInfo {
    SnapshotCredentialInfo {
        state: SnapshotCredentialState::Missing,
        snapshot_exp: None,
        account_exp: account.and_then(|record| jwt::parse(&record.jwt).exp_timestamp),
        snapshot_saved_at: None,
        account_updated_at: account.and_then(|record| record.updated_at.clone()),
    }
}

/// 对照**指定目录**（快照或客户端实时目录）与账号库。
fn inspect_dir_with_account(
    dir: &std::path::Path,
    variant: TraeVariant,
    user_id: &str,
    account: Option<&account::RawAccount>,
) -> SnapshotCredentialInfo {
    let account_exp = account.and_then(|record| jwt::parse(&record.jwt).exp_timestamp);
    let account_updated_at = account.and_then(|record| record.updated_at.clone());

    let empty = |state: SnapshotCredentialState| SnapshotCredentialInfo {
        state,
        snapshot_exp: None,
        account_exp,
        snapshot_saved_at: None,
        account_updated_at: account_updated_at.clone(),
    };

    let Ok(info) = icube::cloudide_auth_info_from_dir(dir, variant) else {
        return empty(SnapshotCredentialState::Unverifiable);
    };

    // 防串号：目录里的 uid 必须就是目标账号，否则「代次比较」没有意义。
    let snapshot_uid = info
        .user_id
        .clone()
        .filter(|uid| !uid.is_empty())
        .or_else(|| jwt::parse(&info.token).user_id);
    if snapshot_uid.as_deref().is_some_and(|uid| uid != user_id) {
        return empty(SnapshotCredentialState::Unverifiable);
    }

    // JWT 的 `exp` 最可靠；信封里的 `expiredAt` 只作兜底（可能是毫秒）。
    let snapshot_exp = jwt::parse(&info.token)
        .exp_timestamp
        .or_else(|| normalize_epoch_seconds(info.expired_at));
    // 代次判定优先走谱系（完整凭据组指纹 + 前驱链），`exp` 只作谱系未知时的回落。
    let state = match account.filter(|record| !record.jwt.trim().is_empty()) {
        Some(record) => classify_with_lineage(
            &credential_lineage::LineageSnapshot::load_for(variant),
            user_id,
            &credential_lineage::fingerprint(&info.token, Some(&info.refresh_token)),
            snapshot_exp,
            &credential_lineage::fingerprint(&record.jwt, record.refresh_token.as_deref()),
            account_exp,
        ),
        None => classify(snapshot_exp, account_exp),
    };

    SnapshotCredentialInfo {
        state,
        snapshot_exp,
        account_exp,
        snapshot_saved_at: snapshot_saved_at(dir),
        account_updated_at,
    }
}

/// 目录里登录凭据的完整材料（**不校验目录归属**；解不出 ⇒ `None`）。
///
/// 返回 `(Authorization 头值, 到期时间, 令牌归属 uid)`。自动反向恢复要用它做
/// 上游有效性探针与账号归属核对：只有探针通过且 uid 匹配，才能证明「客户端登出
/// 不是用户主动作废会话」且「快照没有被别的账号污染」。
pub(crate) fn credential_material_in_dir_any(
    dir: &std::path::Path,
    variant: TraeVariant,
) -> Option<(String, Option<i64>, Option<String>)> {
    let info = icube::cloudide_auth_info_from_dir(dir, variant).ok()?;
    let authorization = jwt::authorization_header(&info.token);
    let exp = jwt::parse(&info.token)
        .exp_timestamp
        .or_else(|| normalize_epoch_seconds(info.expired_at));
    let uid = info
        .user_id
        .clone()
        .filter(|uid| !uid.is_empty())
        .or_else(|| jwt::user_id_of(&authorization));
    Some((authorization, exp, uid))
}

/// 目录里登录凭据的 JWT 到期时间（**不校验 uid**；解不出 ⇒ `None`）。
///
/// 自动补存要用它比较「客户端实时状态」与「已有快照」的新旧；
/// 需要确认归属时用 [`credential_material_in_dir_any`]。
pub(crate) fn credential_exp_in_dir_any(
    dir: &std::path::Path,
    variant: TraeVariant,
) -> Option<i64> {
    credential_material_in_dir_any(dir, variant).and_then(|(_, exp, _)| exp)
}

/// 采纳来源（日志 / 诊断用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CredentialSource {
    Snapshot,
    LiveClient,
}

impl CredentialSource {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Snapshot => "snapshot",
            Self::LiveClient => "live",
        }
    }
}

/// 把快照里**更新的一代**令牌采纳进账号库（只写账号库，不碰客户端）。
///
/// 返回 `Ok(true)` = 真的写了；`Ok(false)` = 不满足采纳条件（快照不更新 / 账号不存在 /
/// 判据与落盘之间账号库被后台续期抢先推进到更新的一代）。
/// 设备绑定对不上时拒绝采纳：refresh token 绑定签发它的那把设备钥匙，写错会让
/// 后续续期用错私钥。
pub(crate) fn adopt_newer_tokens_for(variant: TraeVariant, user_id: &str) -> Result<bool, String> {
    if !matches!(
        inspect_for(variant, user_id).state,
        SnapshotCredentialState::Newer { .. }
    ) {
        return Ok(false);
    }
    let dir = paths::profile_dir_for(variant, user_id).ok_or("快照目录不存在")?;
    adopt_from_dir(variant, user_id, &dir, CredentialSource::Snapshot)
}

/// **自动同步入口**：在「快照」与「客户端实时登录态」里取比账号库更新、
/// 且到期时间最晚的一份采纳。返回采纳来源（`None` = 没有更新的可采纳）。
///
/// 只写账号库；不碰客户端文件。并发下账号库可能已被后台续期推进，
/// 此时事务内复核会放弃写入（返回 `None`），不会把新令牌换回旧令牌。
pub(crate) fn adopt_newest_available_for(
    variant: TraeVariant,
    user_id: &str,
) -> Result<Option<CredentialSource>, String> {
    let Some(account) = account::find_for(variant, user_id) else {
        return Ok(None);
    };
    if account.jwt.trim().is_empty() {
        return Ok(None);
    }
    let account_exp = jwt::parse(&account.jwt).exp_timestamp;
    let account_fp =
        credential_lineage::fingerprint(&account.jwt, account.refresh_token.as_deref());
    let lineage = credential_lineage::LineageSnapshot::load_for(variant);
    let sources = [
        (
            CredentialSource::Snapshot,
            paths::profile_dir_for(variant, user_id).filter(|dir| dir.is_dir()),
        ),
        (
            CredentialSource::LiveClient,
            icube::login_state_dir_for(variant),
        ),
    ];
    // ★ 候选选择与分类共用同一套代次规则（`order_source`）：后代即使 `exp`
    //   相等/更早也属「更新」（评审 P2，2026-12-08）；不同登录会话单独留给
    //   `adopt_from_dir` 的守卫响亮拒绝。
    let mut candidates: Vec<(CredentialSource, Option<i64>)> = Vec::new();
    for (source, dir) in sources.iter() {
        let Some(dir) = dir.as_ref() else { continue };
        let Some((token, refresh_token, exp)) =
            credential_material_with_refresh(dir, variant, user_id)
        else {
            continue;
        };
        let fp = credential_lineage::fingerprint(&token, Some(&refresh_token));
        match lineage.order_source(user_id, &fp, exp, &account_fp, account_exp) {
            credential_lineage::SourceOrder::Newer | credential_lineage::SourceOrder::Divergent => {
                candidates.push((*source, exp));
            }
            _ => {}
        }
    }
    // 到期时间降序：先试「最可能有效」的一份；`None` 排最后。
    candidates.sort_by(|left, right| right.1.cmp(&left.1));
    // ★ 逐个尝试，而不是只选一个：某个来源可能因设备绑定 / 账号不符而**不可采纳**，
    //   但另一来源（例如客户端实时目录）仍然有效。只挑「到期最晚」再校验，会让
    //   一个不可采纳的快照挡住可用的实时凭据（评审 P2，2026-12-07）。
    let mut last_error: Option<String> = None;
    for (source, _) in candidates {
        let dir = match source {
            CredentialSource::Snapshot => sources[0].1.as_deref(),
            CredentialSource::LiveClient => sources[1].1.as_deref(),
        };
        let Some(dir) = dir else { continue };
        match adopt_from_dir(variant, user_id, dir, source) {
            Ok(true) => return Ok(Some(source)),
            // 事务内复核发现账号库已被推进到更新一代：另一来源更旧，不再尝试。
            Ok(false) => return Ok(None),
            Err(error) => last_error = Some(error),
        }
    }
    match last_error {
        Some(error) => Err(error),
        None => Ok(None),
    }
}

/// 读取某目录里属于目标账号的完整凭据材料 `(裸 token, refresh token, exp)`。
///
/// 目录里的 uid 必须与目标一致；缺 refresh token 的来源仍返回（空串），
/// 由采纳守卫按代次规则处理。
fn credential_material_with_refresh(
    dir: &std::path::Path,
    variant: TraeVariant,
    user_id: &str,
) -> Option<(String, String, Option<i64>)> {
    let info = icube::cloudide_auth_info_from_dir(dir, variant).ok()?;
    let uid = info
        .user_id
        .clone()
        .filter(|uid| !uid.is_empty())
        .or_else(|| jwt::parse(&info.token).user_id);
    if uid.as_deref() != Some(user_id) {
        return None;
    }
    let exp = jwt::parse(&info.token)
        .exp_timestamp
        .or_else(|| normalize_epoch_seconds(info.expired_at));
    Some((info.token, info.refresh_token, exp))
}

/// 从指定目录采纳更新一代（仅写账号库）。目录既可以是快照槽位，也可以是客户端实时目录。
fn adopt_from_dir(
    variant: TraeVariant,
    user_id: &str,
    dir: &std::path::Path,
    source: CredentialSource,
) -> Result<bool, String> {
    let info = icube::cloudide_auth_info_from_dir(dir, variant)
        .map_err(|error| format!("读取登录态凭据失败: {error:?}"))?;
    let snapshot_uid = info
        .user_id
        .clone()
        .filter(|uid| !uid.is_empty())
        .or_else(|| jwt::parse(&info.token).user_id);
    if snapshot_uid.as_deref().is_some_and(|uid| uid != user_id) {
        return Err("登录态里的账号与目标不一致，拒绝采纳".into());
    }

    let accounts = account::load_accounts_for(variant);
    if let Some(bound) = accounts.device_bindings.get(user_id) {
        let identity = icube::device_identity_from_dir(dir, variant)
            .map_err(|error| format!("读取登录态设备凭证失败: {error:?}"))?;
        if !identity.device_id.is_empty() && &identity.device_id != bound {
            return Err("登录态设备与账号库绑定不一致，拒绝采纳".into());
        }
    }

    // 与 `inspect_with_account` 同一套取值口径：JWT exp 优先，信封 expiredAt 兜底。
    let snapshot_exp = jwt::parse(&info.token)
        .exp_timestamp
        .or_else(|| normalize_epoch_seconds(info.expired_at));

    // ★ 不同登录会话不得自动采纳：按统一代次规则（`order_source`）判定为
    //   `Divergent` 时拒绝（两条硬会话边界不同的链互不继承，评审 P1，2026-12-08）。
    //   新链的起点（OAuth 重登 / 导入 / 手动）会以硬根登记，因此不会被误放行。
    let source_fp = credential_lineage::fingerprint(&info.token, Some(&info.refresh_token));
    if let Some(record) = accounts
        .accounts
        .iter()
        .find(|record| account::resolve_user_id(record) == user_id)
        .filter(|record| !record.jwt.trim().is_empty())
    {
        let account_fp =
            credential_lineage::fingerprint(&record.jwt, record.refresh_token.as_deref());
        if source_fp != account_fp {
            let lineage = credential_lineage::LineageSnapshot::load_for(variant);
            let account_exp = jwt::parse(&record.jwt).exp_timestamp;
            if lineage.order_source(user_id, &source_fp, snapshot_exp, &account_fp, account_exp)
                == credential_lineage::SourceOrder::Divergent
            {
                return Err("登录态与账号库不是同一条登录会话，拒绝自动采纳".into());
            }
        }
    }

    // ★ 代次判据在上面算过一次，**落盘事务内还会复核**（见
    //   `account::adopt_snapshot_tokens_for`）：两步之间后台续期可能写入更新的一代，
    //   无条件覆盖会把新令牌换回旧令牌 —— 事务内复核不过即放弃（`Ok(false)`）。
    let wrote = account::adopt_snapshot_tokens_for(
        variant,
        user_id,
        &info.token,
        &info.refresh_token,
        snapshot_exp,
        source.as_str(),
    )?;
    if wrote {
        // 采纳成功 ⇒ 账号库已领先于快照，顺手收敛（非阻塞、失败只留日志）。
        converge_snapshot_after_advance(variant, user_id);
    }
    Ok(wrote)
}

/// 切换被「不同登录会话」的旧快照拦住时的**整句原因**（后端守卫与前端提示同源）。
pub fn divergent_switch_message(user_id: &str) -> String {
    format!(
        "账号 {user_id} 的客户端登录快照与账号库不是同一条登录会话（各自来自不同的登录/续期链），\
         无法按代次判断新旧；切换可能恢复一条已作废的会话。\
         请先在 Trae 客户端确认该账号的登录状态并「保存登录态」，或确认后强制切换。"
    )
}

/// 账号库被推进后，**尽力**把快照收敛到同一代（快照槽位 + 必要时实时目录）。
///
/// 非阻塞：切换 / 保存 / 自动补存正在跑时直接跳过 —— 它们自己会处理快照，
/// 这里等锁只会把后台续期拖慢。失败只留日志（下一轮续期 / 切换还会再试），
/// 绝不影响已经成功的账号库写入。
///
/// 「无快照 / 账号无 refresh token」属于**无事可做**（JWT-only 账号的回写会被
/// 成套性守卫拒绝），直接静默返回，避免每轮续期都记一条失败日志。
pub(crate) fn converge_snapshot_after_advance(variant: TraeVariant, user_id: &str) {
    if paths::profile_dir_for(variant, user_id)
        .filter(|dir| dir.is_dir())
        .is_none()
    {
        return;
    }
    let Some(record) = account::find_for(variant, user_id) else {
        return;
    };
    if record
        .refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .is_none()
    {
        return;
    }
    let Some(_guard) = crate::modules::trae::profile::try_profile_op_lock() else {
        return;
    };
    // 跨进程租约：拿不到（另一进程正在写登录态）就跳过，下一轮再试。
    // 同进程可重入（保存流程内部触发的采纳会嵌套到这里）。
    let Ok(Some(_lease)) = crate::modules::trae::profile_lease::try_acquire(variant, "converge")
    else {
        return;
    };
    match crate::modules::trae::snapshot_update::update_snapshot_credentials_locked(
        variant, user_id,
    ) {
        Ok(outcome) if outcome.updated => store::append_log(
            &paths::switcher_log_file_for(variant),
            &format!(
                "已用账号库凭据自动更新快照: user={user_id}（{}）",
                outcome.message
            ),
        ),
        Ok(_) => {}
        Err(error) => store::append_log(
            &paths::switcher_log_file_for(variant),
            &format!("自动更新快照失败: user={user_id} 原因={error}"),
        ),
    }
}

/// 切换被旧快照拦住时的**整句原因**（后端守卫与前端提示同源）。
pub fn stale_switch_message(user_id: &str, snapshot_exp: i64, account_exp: i64) -> String {
    format!(
        "账号 {user_id} 的客户端登录快照较旧：快照凭据到期 {}，账号库凭据到期 {}。\
         快照较旧不代表当前客户端登录已失效；切换会恢复较旧的凭据，可能需要重新登录。\
         请先在 Trae 客户端确认该账号的登录状态并「保存登录态」，或确认后强制切换。",
        format_ts(snapshot_exp),
        format_ts(account_exp)
    )
}

/// 切换守卫的提示文案共用同一种时间格式（本地时区、到分钟）。
pub(crate) fn format_ts(epoch_seconds: i64) -> String {
    chrono::TimeZone::timestamp_opt(&chrono::Local, epoch_seconds, 0)
        .single()
        .map(|time| time.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| epoch_seconds.to_string())
}

/// 供切换流程记录日志用（不打印令牌）。
pub(crate) fn log_adoption_error(variant: TraeVariant, user_id: &str, error: &str) {
    store::append_log(
        &paths::switcher_log_file_for(variant),
        &format!("采纳快照凭据失败: user={user_id} 原因={error}"),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::trae::test_support::TempEnv;
    use serde_json::json;

    /// 判据本身：旧 / 新 / 同代 / 缺一侧。
    #[test]
    fn classify_compares_expiry_and_never_guesses() {
        assert_eq!(
            classify(Some(100), Some(200)),
            SnapshotCredentialState::Stale {
                snapshot_exp: 100,
                account_exp: 200
            }
        );
        assert_eq!(
            classify(Some(300), Some(200)),
            SnapshotCredentialState::Newer {
                snapshot_exp: 300,
                account_exp: 200
            }
        );
        assert_eq!(
            classify(Some(200), Some(200)),
            SnapshotCredentialState::Current
        );
        assert_eq!(
            classify(None, Some(200)),
            SnapshotCredentialState::Unverifiable
        );
        assert_eq!(
            classify(Some(100), None),
            SnapshotCredentialState::Unverifiable
        );
    }

    fn fp(token: &str) -> String {
        credential_lineage::fingerprint(token, None)
    }

    /// 谱系已知时，方向由前驱链决定，**而不是 `exp` 大小**。
    #[test]
    fn lineage_direction_overrides_exp_order() {
        let uid = "u-lineage-order";
        let lineage = credential_lineage::LineageSnapshot::from_records(vec![
            generation(uid, "old", None, "exchange"),
            generation(uid, "new", Some("old"), "exchange"),
        ]);
        // 快照=旧代但 exp 更晚（400 > 200）：exp 会误判「快照更新」，谱系判定为 Stale。
        assert_eq!(
            classify_with_lineage(&lineage, uid, &fp("old"), Some(400), &fp("new"), Some(200)),
            SnapshotCredentialState::Stale {
                snapshot_exp: 400,
                account_exp: 200
            }
        );
        // 反向：快照是后代 ⇒ Newer，同样不看 exp。
        assert_eq!(
            classify_with_lineage(&lineage, uid, &fp("new"), Some(200), &fp("old"), Some(400)),
            SnapshotCredentialState::Newer {
                snapshot_exp: 200,
                account_exp: 400
            }
        );
        // 后代 exp 相等/更早也是 Newer（P2-8：分类与采纳共用同一套规则）。
        assert_eq!(
            classify_with_lineage(&lineage, uid, &fp("new"), Some(200), &fp("old"), Some(200)),
            SnapshotCredentialState::Newer {
                snapshot_exp: 200,
                account_exp: 200
            }
        );
        // 同指纹 ⇒ Current（不看 exp）。
        assert_eq!(
            classify_with_lineage(&lineage, uid, &fp("new"), Some(200), &fp("new"), Some(999)),
            SnapshotCredentialState::Current
        );
    }

    /// 两条硬会话边界（OAuth / 导入）的链 ⇒ Divergent，**不得按 exp 排序**；
    /// 客户端观测链（adopt）在谱系未知时按 exp 回落。
    #[test]
    fn divergent_sessions_are_reported_instead_of_exp_ordered() {
        let uid = "u-divergent";
        let lineage = credential_lineage::LineageSnapshot::from_records(vec![
            generation(uid, "chain-a", None, "oauth"),
            generation(uid, "chain-b", None, "import"),
        ]);
        assert_eq!(
            classify_with_lineage(
                &lineage,
                uid,
                &fp("chain-a"),
                Some(100),
                &fp("chain-b"),
                Some(300)
            ),
            SnapshotCredentialState::Divergent
        );
        // 任一侧未登记（升级前的历史数据）⇒ 回落 exp 比较，保持改造前行为。
        assert_eq!(
            classify_with_lineage(
                &lineage,
                uid,
                &fp("never-seen"),
                Some(100),
                &fp("chain-b"),
                Some(300)
            ),
            SnapshotCredentialState::Stale {
                snapshot_exp: 100,
                account_exp: 300
            }
        );
        // 两条客户端观测（adopt）根：不构成硬会话边界，按 exp 回落。
        let observed = credential_lineage::LineageSnapshot::from_records(vec![
            generation(uid, "g1", None, "adopt:snapshot"),
            generation(uid, "g2", None, "adopt:live"),
        ]);
        assert_eq!(
            classify_with_lineage(&observed, uid, &fp("g2"), Some(300), &fp("g1"), Some(100)),
            SnapshotCredentialState::Newer {
                snapshot_exp: 300,
                account_exp: 100
            }
        );
    }

    fn generation(
        uid: &str,
        token: &str,
        predecessor: Option<&str>,
        source: &str,
    ) -> credential_lineage::CredentialGeneration {
        credential_lineage::CredentialGeneration {
            user_id: uid.to_string(),
            fingerprint: fp(token),
            predecessor: predecessor.map(fp),
            source: source.to_string(),
            token_exp: None,
            refresh_exp: None,
            refresh_fp: None,
            recorded_at: "2026-12-08T00:00:00".to_string(),
        }
    }

    /// 毫秒形态的 `expiredAt` 必须归一成秒，否则「毫秒 vs 秒」会把所有快照判成更新。
    #[test]
    fn epoch_normalization_accepts_seconds_and_milliseconds() {
        assert_eq!(
            normalize_epoch_seconds(Some(1_797_668_487)),
            Some(1_797_668_487)
        );
        assert_eq!(
            normalize_epoch_seconds(Some(1_797_668_487_808)),
            Some(1_797_668_487)
        );
        assert_eq!(normalize_epoch_seconds(None), None);
    }

    /// 真机事故的回放：快照比账号库旧 ⇒ Stale；反过来 ⇒ Newer。
    #[test]
    fn inspect_reports_stale_and_newer_from_a_real_snapshot_layout() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        let uid = "1000000000000001";
        let account_jwt = icube::test_support::bare_jwt(uid, 2000);
        account::save_accounts_for(
            variant,
            &account::AccountsFile {
                accounts: vec![account::RawAccount {
                    name: "QYJ".into(),
                    user_id: Some(uid.into()),
                    jwt: account_jwt,
                    refresh_token: Some("rt-new".into()),
                    added_at: None,
                    updated_at: Some("2026-12-03T22:48:49".into()),
                    remark: None,
                }],
                device_bindings: Default::default(),
            },
        )
        .expect("账号库应能写入");

        let dir = paths::profile_dir_for(variant, uid).expect("安全 uid 应有快照目录");
        std::fs::create_dir_all(dir.join("User").join("globalStorage")).expect("目录应能创建");
        let storage = json!({
            icube::CLOUDIDE_KEY: icube::test_support::synthetic_cloudide_envelope(uid, 1000),
        });
        std::fs::write(
            icube::storage_path_in_dir(&dir),
            serde_json::to_vec(&storage).unwrap(),
        )
        .expect("快照应能写入");

        let info = inspect_for(variant, uid);
        assert_eq!(
            info.state,
            SnapshotCredentialState::Stale {
                snapshot_exp: 1000,
                account_exp: 2000
            },
            "快照 11-28 / 账号库 12-03 的现场必须判成 stale"
        );
        assert!(info.snapshot_saved_at.is_some());
    }

    /// 采纳只发生在「快照更新」时，并把 jwt / refresh_token / updated_at 一起写回。
    #[test]
    fn adopt_newer_tokens_updates_the_account_library() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        let uid = "u-adopt";
        account::save_accounts_for(
            variant,
            &account::AccountsFile {
                accounts: vec![account::RawAccount {
                    name: "old".into(),
                    user_id: Some(uid.into()),
                    jwt: icube::test_support::bare_jwt(uid, 1000),
                    refresh_token: Some("rt-old".into()),
                    added_at: None,
                    updated_at: Some("2026-11-28T11:43:10".into()),
                    remark: None,
                }],
                device_bindings: Default::default(),
            },
        )
        .expect("账号库应能写入");

        let dir = paths::profile_dir_for(variant, uid).expect("安全 uid 应有快照目录");
        std::fs::create_dir_all(dir.join("User").join("globalStorage")).expect("目录应能创建");
        let storage = json!({
            icube::CLOUDIDE_KEY: icube::test_support::synthetic_cloudide_envelope(uid, 2000),
        });
        std::fs::write(
            icube::storage_path_in_dir(&dir),
            serde_json::to_vec(&storage).unwrap(),
        )
        .expect("快照应能写入");

        assert!(adopt_newer_tokens_for(variant, uid).expect("采纳应成功"));
        let saved = account::find_for(variant, uid).expect("账号仍在");
        assert_eq!(jwt::parse(&saved.jwt).exp_timestamp, Some(2000));
        assert_eq!(saved.refresh_token.as_deref(), Some("rt-u-adopt"));
        assert_ne!(saved.updated_at.as_deref(), Some("2026-11-28T11:43:10"));
    }

    /// 缺快照 ⇒ Missing，不猜代次。
    #[test]
    fn inspect_reports_missing_when_snapshot_absent() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        accounts_for_tests::seed(variant, "u-none", 1000);
        assert_eq!(
            inspect_for(variant, "u-none").state,
            SnapshotCredentialState::Missing
        );
    }

    /// 仅在测试里用：铺一条最小账号记录。
    mod accounts_for_tests {
        use super::*;
        pub(super) fn seed(variant: TraeVariant, uid: &str, exp: i64) {
            account::save_accounts_for(
                variant,
                &account::AccountsFile {
                    accounts: vec![account::RawAccount {
                        name: uid.into(),
                        user_id: Some(uid.into()),
                        jwt: icube::test_support::bare_jwt(uid, exp),
                        refresh_token: Some("rt".into()),
                        added_at: None,
                        updated_at: None,
                        remark: None,
                    }],
                    device_bindings: Default::default(),
                },
            )
            .expect("账号库应能写入");
        }
    }
}
