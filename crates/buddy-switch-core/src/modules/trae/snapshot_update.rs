//! 账号库 → 登录态（快照槽位 / 客户端实时目录）的**凭据换代**（「快照更新器」）。
//!
//! ## 解决什么
//!
//! 账号库被续期 / 采纳推进后，快照仍停在旧一代 ⇒ 切换会恢复旧凭据
//! （12-05 事故）。本模块把账号库**当前一代**的凭据封回目标目录里的
//! `iCubeAuthInfo://icube.cloudide` 信封，并清掉 `state.vscdb` 的
//! UserInfoManager 缓存（不同源的缓存会让客户端判「缓存损坏」强制登出，
//! 见 `docs/history/trae-import-without-login-2026-11-13.md` §1.4）。
//!
//! ## 两个目标目录
//!
//! - **快照槽位**（`profiles[_<variant>]/<uid>`）：切换流程恢复的就是它。
//! - **客户端实时目录**：直接启动 Trae 读的是它。客户端**未运行**且实时目录
//!   仍属于该账号时，必须先同步它再更新快照，否则「只修快照」挡不住启动降级；
//!   客户端**运行中**则跳过实时目录（客户端是这一代的所有者），但快照槽位不受
//!   客户端锁影响，仍会用账号库当前一代收敛 —— 账号库这一代通常正是刚从实时
//!   目录采纳上来的。
//!
//! ## 边界（改之前先读）
//!
//! 1. **永不写运行中客户端的文件**：实时目录只在 `is_running_for == false` 时写，
//!    且提交前再确认一次；切换槽位则不受客户端锁影响。
//! 2. **只处理 `stale`（账号库是对方的后代）**。`divergent`（两条登录会话）
//!    必须人工处理：按指纹补一条链的凭据等于替用户选择会话。
//! 3. **调用方必须持有 `profile_op_lock`**（[`super::profile::profile_op_lock`]，
//!    非可重入）：本模块与切换 / 保存 / 自动补存排同一条队。
//! 4. 目标目录必须**完整**（`client_state_looks_complete`）：半份登录态不写。
//! 5. 写前留档（storage.json 与 state.vscdb 各一份，实时目录用 `-live` 标记）；
//!    提交后**读回复核**，复核失败回滚到留档。
//!
//! ## 已验证范围
//!
//! 封出来的信封在 2026-12-08 的客户端实测中被接受（未登出、真实请求正常）。
//! 该结论只覆盖单次写入：到期续期与跨机场景未验证，不作为保证。
//! 失败时本模块**响亮报错**，切换流程回落到原有的「人工确认后强制切换」。
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::modules::trae::account;
use crate::modules::trae::credential_lineage;
use crate::modules::trae::credential_sync::{self, SnapshotCredentialState};
use crate::modules::trae::icube;
use crate::modules::trae::jwt;
use crate::modules::trae::paths;
use crate::modules::trae::platform;
use crate::modules::trae::profile;
use crate::modules::trae::variant::TraeVariant;

/// 更新器的结果：`updated = false` 表示**无需或不宜**更新（原因在 `message`）。
#[derive(Debug, Clone)]
pub struct SnapshotUpdateOutcome {
    pub updated: bool,
    pub message: String,
}

fn outcome(updated: bool, message: impl Into<String>) -> SnapshotUpdateOutcome {
    SnapshotUpdateOutcome {
        updated,
        message: message.into(),
    }
}

/// 公开入口：在进程锁 + 跨进程租约内，把账号库当前一代封回快照槽位。
///
/// 切换预检内部走 [`update_snapshot_credentials_locked`]（已持锁）；
/// 本入口给实验工具与将来的「更新快照」动作使用。
pub fn patch_snapshot_credentials_for(
    variant: TraeVariant,
    user_id: &str,
) -> Result<SnapshotUpdateOutcome, String> {
    let _guard = profile::profile_op_lock();
    let _lease = match crate::modules::trae::profile_lease::try_acquire(variant, "patch_snapshot") {
        Ok(Some(lease)) => lease,
        Ok(None) => return Err("另一个进程正在操作 Trae 登录态，请稍后重试".into()),
        Err(error) => return Err(error),
    };
    update_snapshot_credentials_locked(variant, user_id)
}

/// 把账号库当前一代凭据封回快照槽位；客户端关闭且实时目录属于该账号时
/// **先同步实时目录**（**调用方必须已持有 `profile_op_lock`**）。
pub(crate) fn update_snapshot_credentials_locked(
    variant: TraeVariant,
    user_id: &str,
) -> Result<SnapshotUpdateOutcome, String> {
    update_snapshot_credentials_impl(variant, user_id, platform::is_running_for(variant))
}

/// 同 [`update_snapshot_credentials_locked`]，但由调用方提供「客户端是否运行中」的取证。
///
/// 自动补存已经持锁并做过 [`platform::is_running_for`]，不必重复探测进程表；
/// 单测也用它固定运行态。取证为 `true` 时只写快照槽位，**绝不写实时目录**。
pub(crate) fn update_snapshot_credentials_with_running(
    variant: TraeVariant,
    user_id: &str,
    client_running: bool,
) -> Result<SnapshotUpdateOutcome, String> {
    update_snapshot_credentials_impl(variant, user_id, client_running)
}

fn update_snapshot_credentials_impl(
    variant: TraeVariant,
    user_id: &str,
    client_running: bool,
) -> Result<SnapshotUpdateOutcome, String> {
    let account = account::find_for(variant, user_id).ok_or("账号不存在")?;
    if account.jwt.trim().is_empty() {
        return Err("账号库没有可用的 JWT，无法更新快照".into());
    }
    // 成套性前置：要写进快照的是「JWT + 它自己的 refresh token」。
    // 账号库没有 refresh token（JWT-only）时，写 token 会与快照里的旧 RT 拼成
    // 一套**从未存在过**的凭据 —— 宁可拒绝。
    if account
        .refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .is_none()
    {
        return Err("账号库没有 refresh token，无法把凭据成套写入快照".into());
    }
    let slot = paths::profile_dir_for(variant, user_id)
        .filter(|dir| dir.is_dir())
        .ok_or("该账号没有登录态快照（本机从未保存过）")?;

    let account_fp =
        credential_lineage::fingerprint(&account.jwt, account.refresh_token.as_deref());
    let lineage = credential_lineage::LineageSnapshot::load_for(variant);
    let refresh_exp = lineage.refresh_exp_for(user_id, &account_fp);

    /* 成套性防线（评审 P1，2026-12-08）：历史「只导入 JWT、保留旧 RT」会拼出
    一组从未存在过的凭据。当前这一对若**未登记**、且它的 RT 曾与别的 JWT
    成对登记过 ⇒ 拒绝写快照（写入只会把陈旧材料扩散到实时目录/快照）。
    已登记的一对不受影响 —— 上游续期不轮换 RT（同一 RT 跨代复用）是正常形态。 */
    if !lineage.knows(user_id, &account_fp) {
        if let Some(refresh_token) = account
            .refresh_token
            .as_deref()
            .map(str::trim)
            .filter(|token| !token.is_empty())
        {
            let refresh_fp = credential_lineage::refresh_fingerprint(refresh_token);
            if lineage.refresh_pair_conflict(user_id, &account_fp, &refresh_fp) {
                return Err(
                    "账号库的 JWT 与 refresh token 不是成套凭据（历史导入遗留），\
                     请重新登录或重新导入该账号后再更新快照"
                        .into(),
                );
            }
        }
    }

    // 客户端此刻登录着这个账号：
    // - 运行中 ⇒ **不写实时目录**（客户端是这一代的所有者，文件也被它持有），
    //   但快照槽位不属于运行中的客户端，仍继续用账号库当前一代收敛它 ——
    //   账号库这一代通常正是请求前同步刚从实时目录采纳上来的，否则「快照较旧」
    //   会一直挂到用户手动「保存登录态」；
    // - 已关闭 ⇒ 先把**实时目录**同步到同一代（用户直接启动客户端读的就是它，
    //   只更新快照挡不住启动降级），再继续更新快照。
    let mut live_synced = false;
    let mut live_dir_skipped_running = false;
    if let Some(live) = credential_sync::live_credential_for(variant) {
        if live.user_id == user_id {
            if client_running {
                live_dir_skipped_running = true;
            } else {
                live_synced =
                    sync_live_dir_locked(variant, user_id, &account, refresh_exp, &account_fp)?;
            }
        }
    }

    match credential_sync::inspect_for(variant, user_id).state {
        SnapshotCredentialState::Stale { .. } => {}
        SnapshotCredentialState::Current => {
            return Ok(outcome(
                live_synced,
                if live_synced {
                    "已同步客户端实时目录（快照与账号库已是同一代）"
                } else {
                    "快照与账号库已是同一代凭据"
                },
            ));
        }
        SnapshotCredentialState::Newer { .. } => {
            return Ok(outcome(false, "快照比账号库新，无需回写"));
        }
        SnapshotCredentialState::Divergent => {
            return Err("快照与账号库不是同一条登录会话，拒绝自动更新".into());
        }
        SnapshotCredentialState::Missing | SnapshotCredentialState::Unverifiable => {
            return Err("无法比对快照与账号库的代次（快照缺失或信封解不开）".into());
        }
    }

    if !profile::client_state_looks_complete(&slot) {
        return Err("快照不完整（缺服务端数据缓存），拒绝写入".into());
    }

    patch_state_dir(
        variant,
        user_id,
        &slot,
        &account,
        refresh_exp,
        &account_fp,
        "",
        false,
    )?;
    Ok(outcome(
        true,
        if live_synced {
            "已同步客户端实时目录，并用账号库最新凭据更新快照"
        } else if live_dir_skipped_running {
            "客户端运行中（未写实时目录），已用账号库最新凭据更新快照"
        } else {
            "已用账号库最新凭据更新快照"
        },
    ))
}

/// 客户端**已关闭**、实时目录仍属于该账号时：把实时目录同步到账号库这一代。
///
/// 直接启动 Trae 读的是实时目录（不是快照），只修快照挡不住启动降级。
/// 只处理 `stale`；不同登录会话 / 无法比对一律拒绝。返回是否真的写了。
fn sync_live_dir_locked(
    variant: TraeVariant,
    user_id: &str,
    account: &account::RawAccount,
    refresh_exp: Option<i64>,
    expected_account_fp: &str,
) -> Result<bool, String> {
    let dir = icube::login_state_dir_for(variant)
        .filter(|dir| dir.is_dir())
        .ok_or("客户端实时登录目录不存在")?;
    match credential_sync::inspect_live_for(variant, user_id).state {
        SnapshotCredentialState::Stale { .. } => {}
        SnapshotCredentialState::Current | SnapshotCredentialState::Newer { .. } => {
            return Ok(false)
        }
        SnapshotCredentialState::Divergent => {
            return Err("客户端实时登录态与账号库不是同一条登录会话，拒绝自动更新".into());
        }
        SnapshotCredentialState::Missing | SnapshotCredentialState::Unverifiable => {
            return Err("客户端实时登录态缺失或无法比对，拒绝自动更新".into());
        }
    }
    if !profile::client_state_looks_complete(&dir) {
        return Err("客户端实时登录态不完整（缺服务端数据缓存），拒绝写入".into());
    }
    // 提交前再确认客户端没有起来：写入期间它若启动，复制的文件会与它竞争。
    if platform::is_running_for(variant) {
        return Err("客户端在更新前启动了，已放弃写入实时目录".into());
    }
    patch_state_dir(
        variant,
        user_id,
        &dir,
        account,
        refresh_exp,
        expected_account_fp,
        "-live",
        true,
    )?;
    Ok(true)
}

/// 暂存产物（提交前一切改动都只落在 `dir` 里）。
struct StagedPatch {
    dir: PathBuf,
    storage: PathBuf,
}

impl StagedPatch {
    fn cleanup(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// 对目标目录（快照槽位或客户端实时目录）执行凭据换代补丁。
///
/// `expected_account_fp` 是进入更新器时账号库的**完整凭据组指纹**：
/// 暂存（可能包含整库复制）期间后台续期 / OAuth 可能推进账号库，
/// 提交前与复核时都必须再比对，绝不能用旧副本覆盖新一代。
///
/// `live_guard = true`（目标是客户端实时目录）时，提交前还会**重新检查**
/// 客户端进程与目标文件：用户可能在我们暂存期间启动 Trae，账号库指纹
/// 发现不了这种变化（评审 P2，2026-12-08）。
///
/// `backup_tag` 只影响留档目录名（快照为空串、实时目录为 `-live`），
/// 两处留档不会互相覆盖。
fn patch_state_dir(
    variant: TraeVariant,
    user_id: &str,
    target_dir: &Path,
    account: &account::RawAccount,
    refresh_exp: Option<i64>,
    expected_account_fp: &str,
    backup_tag: &str,
    live_guard: bool,
) -> Result<(), String> {
    // 凭据成套性：目标目录的设备身份必须与账号库绑定一致，否则写入后
    // 客户端续期会因设备不匹配失败（评审 P1，2026-12-08）。
    ensure_device_compat(variant, user_id, target_dir)?;
    // 记录暂存开始时的目标文件指纹（仅实时目录需要；快照槽位不受客户端影响）。
    let initial_fingerprint = live_guard.then(|| state_dir_fingerprint(target_dir));

    let storage_path = icube::storage_path_in_dir(target_dir);
    let storage_text = std::fs::read_to_string(&storage_path)
        .map_err(|error| format!("读取 storage.json 失败: {error}"))?;
    let storage: Value = serde_json::from_str(&storage_text)
        .map_err(|error| format!("解析 storage.json 失败: {error}"))?;
    let mut storage = storage
        .as_object()
        .cloned()
        .ok_or("storage.json 不是 JSON 对象")?;

    let re_sealed = reseal_cloudide(&storage, user_id, account, refresh_exp)?;
    storage.insert(icube::CLOUDIDE_KEY.to_string(), json!(re_sealed));
    let patched_storage = serde_json::to_string_pretty(&Value::Object(storage))
        .map_err(|error| format!("序列化补丁后的 storage.json 失败: {error}"))?;

    // ── 暂存：清理过 UserInfo 缓存的 state.vscdb 先写进 trae 数据目录 ──
    let staging_dir = paths::trae_dir()
        .join("staging")
        .join(format!("patch-{user_id}-{}", uuid::Uuid::new_v4().simple()));
    let _ = std::fs::remove_dir_all(&staging_dir);
    let staging = StagedPatch {
        storage: icube::storage_path_in_dir(&staging_dir),
        dir: staging_dir,
    };
    let _guard = StagingGuard(&staging);
    let staging_global = staging.dir.join("User").join("globalStorage");
    std::fs::create_dir_all(&staging_global)
        .map_err(|error| format!("创建暂存目录失败: {error}"))?;
    crate::modules::trae::store::atomic_write_text(&staging.storage, &patched_storage)?;

    let source_db = target_dir
        .join("User")
        .join("globalStorage")
        .join("state.vscdb");
    let staging_db = staging_global.join("state.vscdb");
    let has_db = source_db.is_file();
    if has_db {
        for suffix in ["", "-wal", "-shm"] {
            let from = target_dir
                .join("User")
                .join("globalStorage")
                .join(format!("state.vscdb{suffix}"));
            if from.is_file() {
                std::fs::copy(&from, staging_global.join(format!("state.vscdb{suffix}")))
                    .map_err(|error| format!("复制 state.vscdb{suffix} 到暂存目录失败: {error}"))?;
            }
        }
        purge_user_info_cache(&staging_db)?;
    }

    verify_storage(&staging.storage, user_id, account)?;
    if has_db {
        verify_vscdb_purged(&staging_db)?;
    }

    // ── 留档 + 提交 ──
    // storage.json 的留档走既有实现；DB **整套**（主库 + WAL + SHM）留档到独立目录，
    // 回滚时整组还原 —— 只备份主库会丢掉仅存在于 WAL 的已提交数据。
    let storage_backup = profile::backup_storage_before_write(target_dir, variant)?;
    let db_backup = if has_db {
        Some(backup_state_db(target_dir, variant, user_id, backup_tag)?)
    } else {
        None
    };

    // ★ 提交前复核（评审 P1/P2，2026-12-08）：
    // ① 账号库可能已推进到新一代；② 实时目录可能已被启动的客户端改写。
    // 两者都在**第一次修改目标文件之前**检查，发现变化就放弃。
    ensure_account_still_current(variant, user_id, expected_account_fp)?;
    if let Some(initial_fingerprint) = initial_fingerprint {
        if platform::is_running_for(variant) {
            return Err("客户端在更新期间启动了，已放弃写入实时目录".into());
        }
        if state_dir_fingerprint(target_dir) != initial_fingerprint {
            return Err("实时登录态在更新期间被客户端改写，已放弃写入".into());
        }
    }

    let commit = (|| -> Result<(), String> {
        if has_db {
            /* 先替换缓存库、最后替换凭据：中途崩溃的最坏状态是
            「旧凭据 + 已清缓存」——与起始状态等价（客户端会按旧 token 重建缓存），
            不会出现「新凭据 + 旧缓存」的最危险组合。DB 用同目录临时名 + rename
            原子替换，且旧 WAL/SHM/Journal 一并清掉（它们记录的是旧库事务）。 */
            let db_new = source_db
                .with_file_name(format!("state.vscdb.new-{}", uuid::Uuid::new_v4().simple()));
            // ★ 提交阶段任何提前返回都要删掉临时库：以前只在 rename 失败分支手写清理，
            //   而辅助文件清理失败（`?`）会直接跳出闭包、绕过清理，反复重试就积累
            //   整份数据库副本（审查 P3）。rename 成功后路径已不存在，Drop 是空操作。
            let _db_new_guard = TempFileGuard(db_new.clone());
            std::fs::copy(&staging_db, &db_new)
                .map_err(|error| format!("暂存 state.vscdb 到目标目录失败: {error}"))?;
            for suffix in ["-wal", "-shm", "-journal"] {
                remove_aux_file(
                    &target_dir
                        .join("User")
                        .join("globalStorage")
                        .join(format!("state.vscdb{suffix}")),
                )?;
            }
            std::fs::rename(&db_new, &source_db)
                .map_err(|error| format!("提交 state.vscdb 失败: {error}"))?;
        }
        // 凭据最后写，并且是原子替换（temp + rename）。
        crate::modules::trae::store::atomic_write_text(&storage_path, &patched_storage)
            .map_err(|error| format!("提交 storage.json 失败: {error}"))?;
        Ok(())
    })();

    let verify = commit
        .and_then(|_| verify_storage(&storage_path, user_id, account))
        .and_then(|_| {
            if has_db {
                verify_vscdb_purged(&source_db)
            } else {
                Ok(())
            }
        })
        .and_then(|_| ensure_account_still_current(variant, user_id, expected_account_fp));

    match verify {
        Ok(()) => Ok(()),
        Err(error) => {
            // 复核失败：整组还原留档；**还原结果必须如实报告**（评审 P1，2026-12-08）。
            let mut failures: Vec<String> = Vec::new();
            match std::fs::read_to_string(&storage_backup) {
                Ok(backup_text) => {
                    if let Err(restore_error) =
                        crate::modules::trae::store::atomic_write_text(&storage_path, &backup_text)
                    {
                        failures.push(format!("storage.json: {restore_error}"));
                    }
                }
                Err(read_error) => {
                    failures.push(format!("读取 storage 留档失败: {read_error}"));
                }
            }
            if let (Some(backup_dir), true) = (db_backup.as_deref(), has_db) {
                if let Err(restore_error) = restore_state_db(target_dir, backup_dir) {
                    failures.push(format!("state.vscdb: {restore_error}"));
                }
            }
            if failures.is_empty() {
                Err(format!("快照写入后复核失败（已回滚）: {error}"))
            } else {
                Err(format!(
                    "快照写入后复核失败，且回滚不完整（{}）—— 请重新保存该账号登录态",
                    failures.join("；")
                ))
            }
        }
    }
}

/// 目标目录的设备身份必须与账号库的绑定**成套且可确认**。
fn ensure_device_compat(
    variant: TraeVariant,
    user_id: &str,
    target_dir: &Path,
) -> Result<(), String> {
    let target_device = icube::device_identity_from_dir(target_dir, variant)
        .ok()
        .map(|identity| identity.device_id)
        .filter(|device_id| !device_id.trim().is_empty());
    let bound = account::load_accounts_for(variant)
        .device_bindings
        .get(user_id)
        .cloned()
        .map(|device_id| device_id.trim().to_string())
        .filter(|device_id| !device_id.is_empty());
    match (target_device, bound) {
        (Some(target), Some(bound)) if target == bound => Ok(()),
        (Some(_), Some(_)) => Err("目标目录的设备身份与账号库绑定不一致，拒绝写入".into()),
        (None, _) => Err("目标目录缺少设备身份（icube-dc），无法确认凭据配套，拒绝写入".into()),
        (_, None) => Err("账号库没有该账号的设备绑定，无法确认凭据配套，拒绝写入".into()),
    }
}

/// 账号库是否仍是进入更新器时的那一代（提交前 / 复核时各查一次）。
fn ensure_account_still_current(
    variant: TraeVariant,
    user_id: &str,
    expected_fingerprint: &str,
) -> Result<(), String> {
    let current = account::find_for(variant, user_id).ok_or("账号在更新期间被删除")?;
    let current_fp =
        credential_lineage::fingerprint(&current.jwt, current.refresh_token.as_deref());
    if current_fp != expected_fingerprint {
        return Err("账号库在更新期间又推进了一代，已放弃写入".into());
    }
    Ok(())
}

/// 登录态文件的轻量指纹（大小 + mtime）：用于发现「暂存期间文件被改写」。
///
/// 只用于实时目录的提交前复核：客户端启动会重写这些文件，而账号库指纹
/// 对客户端的动作一无所知（评审 P2，2026-12-08）。
fn state_dir_fingerprint(target_dir: &Path) -> String {
    use std::fmt::Write as _;
    let global = target_dir.join("User").join("globalStorage");
    let mut out = String::new();
    for name in [
        "storage.json",
        "state.vscdb",
        "state.vscdb-wal",
        "state.vscdb-shm",
    ] {
        match std::fs::metadata(global.join(name)) {
            Ok(metadata) => {
                let modified = metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| duration.as_nanos())
                    .unwrap_or(0);
                let _ = write!(out, "{name}:{}:{modified};", metadata.len());
            }
            Err(_) => {
                let _ = write!(out, "{name}:-;");
            }
        }
    }
    out
}

/// 暂存目录的 RAII 清理。
struct StagingGuard<'a>(&'a StagedPatch);

impl Drop for StagingGuard<'_> {
    fn drop(&mut self) {
        self.0.cleanup();
    }
}

/// 提交阶段的临时数据库文件：**任何提前返回都删掉**（Drop）。
///
/// 以前只在 `rename` 失败分支手写清理；辅助文件清理失败会直接跳出闭包、
/// 绕过清理，反复重试就积累整份数据库副本（审查 P3）。
/// `rename` 成功后路径已不存在，Drop 里的 `NotFound` 正是期望结果。
struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// 解出快照的 `cloudide` 明文，替换凭据字段并重新封装（返回新信封 base64）。
fn reseal_cloudide(
    storage: &Map<String, Value>,
    user_id: &str,
    account: &account::RawAccount,
    refresh_exp: Option<i64>,
) -> Result<String, String> {
    let envelope = storage
        .get(icube::CLOUDIDE_KEY)
        .and_then(Value::as_str)
        .ok_or("快照 storage.json 缺 cloudide 键")?;
    let plain = icube::tc_decrypt(envelope, icube::TcMode::Aes)
        .map_err(|error| format!("解密快照 cloudide 信封失败: {error:?}"))?;
    let mut cloudide: Value =
        serde_json::from_str(&plain).map_err(|error| format!("解析 cloudide 明文失败: {error}"))?;
    let object = cloudide
        .as_object_mut()
        .ok_or("cloudide 明文不是 JSON 对象")?;

    // 防串号：快照里的 uid 必须就是目标账号。
    let snapshot_uid = object
        .get("userId")
        .and_then(|value| match value {
            Value::String(text) => Some(text.clone()),
            Value::Number(number) => Some(number.to_string()),
            _ => None,
        })
        .or_else(|| {
            object
                .get("token")
                .and_then(Value::as_str)
                .and_then(|token| jwt::parse(token).user_id)
        });
    if snapshot_uid.as_deref().is_some_and(|uid| uid != user_id) {
        return Err("快照里的账号与目标不一致，拒绝更新".into());
    }

    let exp = jwt::parse(&account.jwt)
        .exp_timestamp
        .ok_or("账号库 JWT 缺少可解析的到期时间，拒绝更新")?;

    object.insert(
        "token".to_string(),
        json!(jwt::normalize(&account.jwt).to_string()),
    );
    if let Some(refresh_token) = account
        .refresh_token
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        object.insert("refreshToken".to_string(), json!(refresh_token));
    }
    set_time_field(object, "expiredAt", exp);
    if let Some(refresh_exp) = refresh_exp {
        set_time_field(object, "refreshExpiredAt", refresh_exp);
    }
    set_time_field(object, "tokenReleaseAt", chrono::Utc::now().timestamp());

    icube::tc_encrypt(
        &serde_json::to_string(&cloudide)
            .map_err(|error| format!("序列化 cloudide 失败: {error}"))?,
        icube::TcMode::Aes,
    )
}

/// 按**原值类型**写时间字段：字符串 ⇒ ISO-8601（客户端 `toISOString` 形态），
/// 数字 ⇒ epoch 秒（旧版客户端的形态）。字段缺失时按字符串写。
fn set_time_field(object: &mut Map<String, Value>, key: &str, epoch: i64) {
    let as_string = object.get(key).map(Value::is_string).unwrap_or(true);
    let value = if as_string {
        json!(iso_from_epoch(epoch))
    } else {
        json!(epoch)
    };
    object.insert(key.to_string(), value);
}

/// `2026-12-04T12:34:56.789Z`（与 JS `Date.toISOString()` 同形）。
fn iso_from_epoch(epoch: i64) -> String {
    chrono::TimeZone::timestamp_opt(&chrono::Utc, epoch, 0)
        .single()
        .map(|time| time.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_else(|| format!("{epoch}"))
}

/// 读回 `storage.json`，校验 `cloudide` 里的 uid / token 已经是账号库这一代。
fn verify_storage(
    storage_path: &Path,
    user_id: &str,
    account: &account::RawAccount,
) -> Result<(), String> {
    let text = std::fs::read_to_string(storage_path)
        .map_err(|error| format!("复核读取 storage.json 失败: {error}"))?;
    let storage: Value = serde_json::from_str(&text)
        .map_err(|error| format!("复核解析 storage.json 失败: {error}"))?;
    let envelope = storage
        .get(icube::CLOUDIDE_KEY)
        .and_then(Value::as_str)
        .ok_or("复核失败：storage.json 缺 cloudide 键")?;
    let plain = icube::tc_decrypt(envelope, icube::TcMode::Aes)
        .map_err(|error| format!("复核解密 cloudide 失败: {error:?}"))?;
    let cloudide: Value =
        serde_json::from_str(&plain).map_err(|error| format!("复核解析 cloudide 失败: {error}"))?;
    let token = cloudide
        .get("token")
        .and_then(Value::as_str)
        .ok_or("复核失败：cloudide 缺 token")?;
    if jwt::normalize(token) != jwt::normalize(&account.jwt) {
        return Err("复核失败：快照 token 与账号库不一致".into());
    }
    let uid = cloudide
        .get("userId")
        .and_then(|value| match value {
            Value::String(text) => Some(text.clone()),
            Value::Number(number) => Some(number.to_string()),
            _ => None,
        })
        .or_else(|| jwt::parse(token).user_id);
    if uid.as_deref() != Some(user_id) {
        return Err("复核失败：快照 uid 与目标账号不一致".into());
    }
    Ok(())
}

/// 删除 `state.vscdb` 里 UserInfoManager 的持久缓存（`iCubeAuthInfo://*`）。
///
/// 只删缓存键：客户端下次启动会用新 token 重新拉取。不重新构造缓存——
/// 缓存的信封格式与字段完整性依赖客户端版本，重写比删除风险高。
fn purge_user_info_cache(db_path: &Path) -> Result<usize, String> {
    let conn = rusqlite::Connection::open(db_path)
        .map_err(|error| format!("打开暂存 state.vscdb 失败: {error}"))?;
    let has_table: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='ItemTable'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| format!("读取 state.vscdb 表清单失败: {error}"))?;
    let deleted = if has_table == 0 {
        0
    } else {
        conn.execute(
            "DELETE FROM ItemTable WHERE key LIKE 'iCubeAuthInfo://%'",
            [],
        )
        .map_err(|error| format!("清理 UserInfoManager 缓存失败: {error}"))?
    };
    // 把事务合并进主库并把 WAL 截断为 0：提交阶段只带主库过去，
    // 旧 WAL 不会再把已清理的页回放回来。
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    drop(conn);
    Ok(deleted)
}

/// 对**已落盘**的 `state.vscdb` 执行「清 UserInfo 缓存 + 复核」。
///
/// 与快照更新路径共用同一份 SQL 与复核口径。恢复重建槽位时，目标机旧库里可能还存着
/// **上一账号**的 `iCubeAuthInfo://*` 缓存（见 `profile::restore_from_slot_in_dir`），
/// 必须先删掉：客户端启动时会用新 token 对旧缓存做同源校验，命不中即强制登出。
pub(crate) fn purge_user_info_cache_in(db_path: &Path) -> Result<usize, String> {
    let deleted = purge_user_info_cache(db_path)?;
    verify_vscdb_purged(db_path)?;
    Ok(deleted)
}

fn verify_vscdb_purged(db_path: &Path) -> Result<(), String> {
    let conn = rusqlite::Connection::open(db_path)
        .map_err(|error| format!("复核打开 state.vscdb 失败: {error}"))?;
    let has_table: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='ItemTable'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| format!("复核读取表清单失败: {error}"))?;
    if has_table == 0 {
        return Ok(());
    }
    let remaining: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM ItemTable WHERE key LIKE 'iCubeAuthInfo://%'",
            [],
            |row| row.get(0),
        )
        .map_err(|error| format!("复核 UserInfo 缓存条数失败: {error}"))?;
    if remaining > 0 {
        return Err(format!(
            "复核失败：state.vscdb 仍有 {remaining} 条登录态缓存"
        ));
    }
    Ok(())
}

/// 写前留档 `state.vscdb` **整套**（主库 + WAL + SHM），保留最近 10 份。
///
/// 只备份主库会在「仅存在于 WAL 的已提交数据」上丢内容：提交阶段会删旧 WAL，
/// 一旦复核失败回滚，缺 WAL 的主库不是原始状态。因此按目录整组留档。
///
/// `tag` 区分快照槽位与客户端实时目录（`""` / `"-live"`）。
fn backup_state_db(
    target_dir: &Path,
    variant: TraeVariant,
    user_id: &str,
    tag: &str,
) -> Result<PathBuf, String> {
    let global = target_dir.join("User").join("globalStorage");
    let root = paths::trae_dir()
        .join("backups")
        .join("vscdb")
        .join(variant.as_str());
    std::fs::create_dir_all(&root).map_err(|error| format!("创建 vscdb 留档目录失败: {error}"))?;
    let stamp = chrono::Utc::now()
        .format("%Y-%m-%dT%H-%M-%S-%3fZ")
        .to_string();
    let dest = root.join(format!("{user_id}{tag}-{stamp}"));
    std::fs::create_dir_all(&dest).map_err(|error| format!("创建 vscdb 留档失败: {error}"))?;
    for suffix in ["", "-wal", "-shm"] {
        let from = global.join(format!("state.vscdb{suffix}"));
        if from.is_file() {
            std::fs::copy(&from, dest.join(format!("state.vscdb{suffix}")))
                .map_err(|error| format!("留档 state.vscdb{suffix} 失败: {error}"))?;
        }
    }
    prune_backups(&root, 10, &dest)?;
    Ok(dest)
}

/// 复核失败时整组还原 DB 留档（备份里没有的 WAL/SHM 必须删掉，
/// 否则旧事务会回放到还原后的主库上）。返回第一个还原失败原因。
fn restore_state_db(target_dir: &Path, backup_dir: &Path) -> Result<(), String> {
    let global = target_dir.join("User").join("globalStorage");
    let mut first_error: Option<String> = None;
    // ★ 备份里没有的辅助文件必须确认已清掉（旧事务会回放到还原后的主库上）。
    //   只有「本来就不存在」可以忽略；访问拒绝等错误要如实上报（§12.2）。
    for suffix in ["-wal", "-shm", "-journal"] {
        if let Err(error) = remove_aux_file(&global.join(format!("state.vscdb{suffix}"))) {
            first_error.get_or_insert(error);
        }
    }
    for suffix in ["", "-wal", "-shm"] {
        let from = backup_dir.join(format!("state.vscdb{suffix}"));
        if from.is_file() {
            if let Err(error) = std::fs::copy(&from, global.join(format!("state.vscdb{suffix}"))) {
                first_error.get_or_insert(format!("还原 state.vscdb{suffix} 失败: {error}"));
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// 删除 SQLite 辅助文件（`-wal` / `-shm` / `-journal`）。
///
/// 只有**文件不存在**可以当成功：`remove_file` 的 `NotFound` 是幂等语义的一部分。
/// 访问拒绝 / 占用等错误必须传播 —— 静默失败会留下旧事务，客户端下次打开时把它
/// 回放到新主库上，症状是「换完凭据又被旧会话覆盖」（§12.2）。
fn remove_aux_file(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("清理 {} 失败: {error}", path.display())),
    }
}

/// 只保留最近 `keep` 份留档目录。
///
/// 排序用**目录 mtime** 而不是名字：目录名是「uid/tag + 时间戳」的组合，
/// 按完整名称排序不是按时间排序（评审 P1，2026-12-08）。`protect` 是本次
/// 刚创建的留档 —— 无论排序结果如何都不能删（否则回滚时静默跳过它）。
fn prune_backups(dir: &std::path::Path, keep: usize, protect: &Path) -> Result<(), String> {
    let mut entries: Vec<(std::time::SystemTime, std::path::PathBuf)> = std::fs::read_dir(dir)
        .map_err(|error| format!("读 vscdb 留档目录失败: {error}"))?
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .map(|entry| {
            let path = entry.path();
            let modified = entry
                .metadata()
                .and_then(|metadata| metadata.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (modified, path)
        })
        .collect();
    if entries.len() <= keep {
        return Ok(());
    }
    entries.sort_by_key(|(modified, _)| *modified);
    let mut remaining = entries.len();
    for (_, path) in entries {
        if remaining <= keep {
            break;
        }
        if path == protect {
            continue;
        }
        let _ = std::fs::remove_dir_all(&path);
        remaining -= 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::trae::account::AccountsFile;
    use crate::modules::trae::test_support::TempEnv;
    use serde_json::json;

    fn seed_account(uid: &str, exp: i64, refresh: Option<&str>) {
        let mut bindings = std::collections::HashMap::new();
        bindings.insert(uid.to_string(), "dev-test-1".to_string());
        account::save_accounts_for(
            TraeVariant::TraeWork,
            &AccountsFile {
                accounts: vec![account::RawAccount {
                    name: "QYJ".into(),
                    user_id: Some(uid.into()),
                    jwt: crate::modules::trae::icube::test_support::bare_jwt(uid, exp),
                    refresh_token: refresh.map(str::to_string),
                    added_at: None,
                    updated_at: None,
                    remark: None,
                }],
                device_bindings: bindings,
            },
        )
        .expect("账号库应能写入");
    }

    /// 铺一份**完整**快照：cloudide（旧代）+ serverData + 匹配设备绑定 + 带缓存的 state.vscdb。
    fn seed_complete_snapshot(uid: &str, exp: i64) -> std::path::PathBuf {
        let slot = paths::profile_dir_for(TraeVariant::TraeWork, uid).expect("快照目录");
        let global = slot.join("User").join("globalStorage");
        std::fs::create_dir_all(&global).expect("目录应能创建");
        let storage = json!({
            icube::CLOUDIDE_KEY: icube::test_support::synthetic_cloudide_envelope(uid, exp),
            icube::SERVER_DATA_KEY: json!({"account": {"username": "QYJ"}}).to_string(),
            format!("{}dev-test-1", icube::ICUBE_DC_PREFIX):
                icube::test_support::synthetic_device_envelope(),
            "telemetry.machineId": "mach-1",
        });
        std::fs::write(
            icube::storage_path_in_dir(&slot),
            serde_json::to_vec(&storage).unwrap(),
        )
        .expect("storage.json 应能写入");

        let db = global.join("state.vscdb");
        let conn = rusqlite::Connection::open(&db).expect("建 state.vscdb");
        conn.execute_batch(
            "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
             INSERT INTO ItemTable (key, value) VALUES ('iCubeAuthInfo://trae', x'00');
             INSERT INTO ItemTable (key, value) VALUES ('workbench.example', x'01');",
        )
        .expect("造缓存");
        drop(conn);
        slot
    }

    fn decrypt_cloudide(slot: &Path) -> Value {
        let text = std::fs::read_to_string(icube::storage_path_in_dir(slot)).expect("读 storage");
        let storage: Value = serde_json::from_str(&text).expect("解析 storage");
        let envelope = storage[icube::CLOUDIDE_KEY].as_str().expect("cloudide 键");
        let plain = icube::tc_decrypt(envelope, icube::TcMode::Aes).expect("解密");
        serde_json::from_str(&plain).expect("解析明文")
    }

    /// 核心路径：stale ⇒ 信封换成账号库这一代、缓存清掉、留档生成、复核通过。
    #[test]
    fn stale_snapshot_is_resealed_with_the_account_generation() {
        let _env = TempEnv::empty();
        let uid = "1000000000000201";
        seed_account(uid, 2000, Some("rt-new"));
        let slot = seed_complete_snapshot(uid, 1000);

        let outcome =
            update_snapshot_credentials_locked(TraeVariant::TraeWork, uid).expect("更新不应失败");
        assert!(outcome.updated, "stale 快照必须被更新: {}", outcome.message);

        let cloudide = decrypt_cloudide(&slot);
        assert_eq!(
            jwt::normalize(cloudide["token"].as_str().expect("token")),
            jwt::normalize(&crate::modules::trae::icube::test_support::bare_jwt(
                uid, 2000
            ))
        );
        assert_eq!(cloudide["refreshToken"], json!("rt-new"));
        // 合成信封的 expiredAt 是数字 ⇒ 补丁保持数字形态。
        assert_eq!(cloudide["expiredAt"], json!(2000));
        assert_eq!(cloudide["userId"], json!(uid), "uid 必须保留");

        // UserInfoManager 缓存被清掉，其他键不动。
        let conn =
            rusqlite::Connection::open(slot.join("User/globalStorage/state.vscdb")).expect("开库");
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ItemTable WHERE key LIKE 'iCubeAuthInfo://%'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let others: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM ItemTable WHERE key = 'workbench.example'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0);
        assert_eq!(others, 1, "非登录缓存不得被清");

        // 更新后判定应回到同一代。
        assert_eq!(
            credential_sync::inspect_for(TraeVariant::TraeWork, uid).state,
            SnapshotCredentialState::Current
        );

        // 留档存在：DB 整组留档是**目录**（主库 + WAL/SHM）。
        let backups = paths::trae_dir()
            .join("backups")
            .join("vscdb")
            .join(TraeVariant::TraeWork.as_str());
        assert!(backups.is_dir(), "vscdb 留档目录必须存在");
        assert!(
            std::fs::read_dir(&backups)
                .map(|mut entries| entries
                    .any(|entry| entry.map(|entry| entry.path().is_dir()).unwrap_or(false)))
                .unwrap_or(false),
            "必须生成一份 DB 留档目录"
        );
    }

    /// 不同登录会话不自动补：必须留给人工处理。
    #[test]
    fn divergent_snapshot_is_refused() {
        let _env = TempEnv::empty();
        let uid = "1000000000000202";
        seed_account(uid, 2000, Some("rt-new"));
        seed_complete_snapshot(uid, 1000);
        // 把两代都登记成「各自的**硬**根」⇒ 谱系判定为两条会话。
        let snapshot_rt = format!("rt-{uid}");
        let lineage =
            |token: &str, refresh: Option<&str>| credential_lineage::fingerprint(token, refresh);
        credential_lineage::record_for(
            TraeVariant::TraeWork,
            uid,
            &lineage(
                &crate::modules::trae::icube::test_support::bare_jwt(uid, 1000),
                Some(&snapshot_rt),
            ),
            None,
            "oauth",
            Some(1000),
            Some(&credential_lineage::refresh_fingerprint(&snapshot_rt)),
        )
        .unwrap();
        credential_lineage::record_for(
            TraeVariant::TraeWork,
            uid,
            &lineage(
                &crate::modules::trae::icube::test_support::bare_jwt(uid, 2000),
                Some("rt-new"),
            ),
            None,
            "import",
            Some(2000),
            Some(&credential_lineage::refresh_fingerprint("rt-new")),
        )
        .unwrap();

        let error = update_snapshot_credentials_locked(TraeVariant::TraeWork, uid)
            .expect_err("不同会话必须拒绝");
        assert!(error.contains("不是同一条登录会话"), "{error}");
    }

    /// 客户端运行中且正登录该账号：不写实时目录，但仍用账号库当前一代更新快照槽位
    /// （否则「快照较旧」会一直挂到用户手动「保存登录态」）。
    #[test]
    fn running_client_still_converges_snapshot_without_touching_live_dir() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        let uid = "1000000000000208";
        seed_account(uid, 2000, Some("rt-new"));
        let slot = seed_complete_snapshot(uid, 1000);

        let live = platform::detect_data_dir_for(variant).expect("应能定位写侧数据目录");
        let global = live.join("User").join("globalStorage");
        std::fs::create_dir_all(&global).unwrap();
        let live_storage = json!({
            icube::CLOUDIDE_KEY: icube::test_support::synthetic_cloudide_envelope(uid, 1000),
            icube::SERVER_DATA_KEY: "{}",
            format!("{}dev-test-1", icube::ICUBE_DC_PREFIX):
                icube::test_support::synthetic_device_envelope(),
        });
        let live_path = icube::storage_path_in_dir(&live);
        std::fs::write(&live_path, serde_json::to_vec(&live_storage).unwrap()).unwrap();
        let live_before = std::fs::read(&live_path).unwrap();

        let outcome = update_snapshot_credentials_with_running(variant, uid, true)
            .expect("客户端运行中收敛快照槽位不应失败");
        assert!(outcome.updated, "{}", outcome.message);
        assert!(
            outcome.message.contains("未写实时目录"),
            "{}",
            outcome.message
        );

        // 槽位换到账号库这一代。
        let cloudide = decrypt_cloudide(&slot);
        assert_eq!(
            jwt::normalize(cloudide["token"].as_str().expect("token")),
            jwt::normalize(&crate::modules::trae::icube::test_support::bare_jwt(
                uid, 2000
            ))
        );
        assert_eq!(cloudide["refreshToken"], json!("rt-new"));
        assert_eq!(
            credential_sync::inspect_for(variant, uid).state,
            SnapshotCredentialState::Current
        );

        // 实时目录（运行中的客户端）一个字节都不能动。
        assert_eq!(std::fs::read(&live_path).unwrap(), live_before);
        let live_cloudide = decrypt_cloudide(&live);
        assert_eq!(
            jwt::normalize(live_cloudide["token"].as_str().expect("token")),
            jwt::normalize(&crate::modules::trae::icube::test_support::bare_jwt(
                uid, 1000
            ))
        );
    }

    /// 客户端关闭、实时目录仍属该账号：先同步实时目录，再更新快照
    /// （否则用户直接启动客户端会拿到旧代）。
    #[cfg(windows)]
    #[test]
    fn closed_client_live_dir_is_synced_before_snapshot() {
        let env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        if platform::is_running_for(variant) {
            return; // 宿主真在跑客户端时不测这条（会与真实进程状态纠缠）
        }
        let uid = "1000000000000205";
        seed_account(uid, 2000, Some("rt-new"));
        seed_complete_snapshot(uid, 1000);

        let live = env.appdata().join("TRAE SOLO CN");
        let global = live.join("User").join("globalStorage");
        std::fs::create_dir_all(&global).unwrap();
        let storage = json!({
            icube::CLOUDIDE_KEY: icube::test_support::synthetic_cloudide_envelope(uid, 1000),
            icube::SERVER_DATA_KEY: "{}",
            format!("{}dev-test-1", icube::ICUBE_DC_PREFIX):
                icube::test_support::synthetic_device_envelope(),
        });
        std::fs::write(
            icube::storage_path_in_dir(&live),
            serde_json::to_vec(&storage).unwrap(),
        )
        .unwrap();

        let outcome = patch_snapshot_credentials_for(variant, uid).expect("同步不应失败");
        assert!(outcome.updated);
        assert!(outcome.message.contains("实时目录"), "{}", outcome.message);

        let live_cloudide = decrypt_cloudide(&live);
        assert_eq!(
            jwt::normalize(live_cloudide["token"].as_str().expect("token")),
            jwt::normalize(&crate::modules::trae::icube::test_support::bare_jwt(
                uid, 2000
            )),
            "实时目录必须同步到账号库这一代"
        );
        assert_eq!(
            credential_sync::inspect_for(variant, uid).state,
            SnapshotCredentialState::Current
        );
    }

    /// JWT-only 账号（无 refresh token）不得把令牌单独拼进快照。
    #[test]
    fn jwt_only_account_is_refused() {
        let _env = TempEnv::empty();
        let uid = "1000000000000204";
        seed_account(uid, 2000, None);
        seed_complete_snapshot(uid, 1000);
        let error = update_snapshot_credentials_locked(TraeVariant::TraeWork, uid)
            .expect_err("无 refresh token 必须拒绝");
        assert!(error.contains("refresh token"), "{error}");
    }

    /// 实时目录指纹必须能发现「暂存期间客户端改写」（评审 P2）。
    #[test]
    fn live_state_fingerprint_detects_client_writes() {
        let _env = TempEnv::empty();
        let uid = "1000000000000206";
        seed_account(uid, 2000, Some("rt-new"));
        let slot = seed_complete_snapshot(uid, 1000);
        let before = state_dir_fingerprint(&slot);
        assert_eq!(before, state_dir_fingerprint(&slot), "未改动时指纹必须稳定");

        std::thread::sleep(std::time::Duration::from_millis(20));
        let path = icube::storage_path_in_dir(&slot);
        let mut value: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        value["clientWrote"] = serde_json::json!(true);
        std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        assert_ne!(
            before,
            state_dir_fingerprint(&slot),
            "文件被改写后指纹必须变化（否则提交前复核形同虚设）"
        );
    }

    /// 不完整的快照不进补丁（半份登录态没有可写的底子）。
    #[test]
    fn incomplete_snapshot_is_refused() {
        let _env = TempEnv::empty();
        let uid = "1000000000000203";
        seed_account(uid, 2000, Some("rt-new"));
        let slot = paths::profile_dir_for(TraeVariant::TraeWork, uid).expect("快照目录");
        std::fs::create_dir_all(slot.join("User/globalStorage")).unwrap();
        let storage = json!({
            icube::CLOUDIDE_KEY: icube::test_support::synthetic_cloudide_envelope(uid, 1000),
        });
        std::fs::write(
            icube::storage_path_in_dir(&slot),
            serde_json::to_vec(&storage).unwrap(),
        )
        .unwrap();

        let error = update_snapshot_credentials_locked(TraeVariant::TraeWork, uid)
            .expect_err("缺 serverData 必须拒绝");
        assert!(error.contains("不完整"), "{error}");
    }

    /// 提交被辅助文件阻断时，回滚不能留下整份临时数据库副本。
    #[test]
    fn failed_aux_cleanup_removes_temporary_database() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        let uid = "1000000000000207";
        seed_account(uid, 2000, Some("rt-new"));
        let slot = seed_complete_snapshot(uid, 1000);
        let global = slot.join("User").join("globalStorage");
        // 目录不会被复制进暂存或留档，故错误只会在提交阶段删除辅助文件时触发。
        std::fs::create_dir(global.join("state.vscdb-shm")).expect("创建阻断目录");
        let account = account::find_for(variant, uid).expect("账号存在");
        let fingerprint =
            credential_lineage::fingerprint(&account.jwt, account.refresh_token.as_deref());

        let error = patch_state_dir(variant, uid, &slot, &account, None, &fingerprint, "", false)
            .expect_err("辅助文件无法清理时必须终止提交");
        assert!(error.contains("state.vscdb-shm"), "{error}");
        let leftovers: Vec<_> = std::fs::read_dir(&global)
            .expect("读取快照目录")
            .map(|entry| entry.expect("读取目录项").file_name())
            .filter(|name| name.to_string_lossy().starts_with("state.vscdb.new-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "提交失败遗留临时数据库: {leftovers:?}"
        );
    }

    /// 辅助文件清理：只有「不存在」可以忽略，其它错误必须传播（§12.2）。
    ///
    /// 可证伪：把 `remove_aux_file` 改回 `let _ = remove_file` ⇒ 第二条断言红。
    #[test]
    fn aux_file_cleanup_only_ignores_missing_files() {
        let dir = std::env::temp_dir().join(format!("bs-aux-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();

        let missing = dir.join("state.vscdb-wal");
        assert!(
            remove_aux_file(&missing).is_ok(),
            "不存在必须当成功（幂等）"
        );

        // 用目录占位：删文件会失败（Windows 拒绝访问 / Unix EISDIR），必须上报。
        let blocked = dir.join("state.vscdb-shm");
        std::fs::create_dir_all(&blocked).unwrap();
        let error = remove_aux_file(&blocked).expect_err("删不掉就必须报错");
        assert!(error.contains("state.vscdb-shm"), "{error}");

        std::fs::remove_dir_all(&dir).ok();
    }
}
