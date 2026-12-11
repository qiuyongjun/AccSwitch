//! 官方认证文件 `workbuddy-desktop.info` 的路径与读写（四段 JSON）。
//!
//! 对照 server.py `auth_file_path` / `workbuddy_app_path` / `read_auth_file` /
//! `import_from_auth_file`。切换写入（build_account_obj / build_auth_obj /
//! write_account_to_auth_file）在阶段 2 随 switch.rs 落地。
//!
//! **region 化**：新增 `*_for(region, …)` 变体；旧 CN 签名保留为薄包装，内部转调
//! `Region::Cn`，保证 P0-1「CN 行为零变化」。安全红线 F：读取后若凭据域与目标
//! region 不符，必须拒绝使用并返回结构化 [`RegionMismatch`]，且不发起任何上游请求。
//!
//! **路径迁移（WorkBuddy 5.13.0，2026-12-11）**：客户端把认证文件从
//! `CodeBuddyExtension/Data/Public/auth/` 迁到 `<客户端数据目录>/auth/`（CN
//! `.workbuddy` / Global `.workbuddy-ai`），且只在升级时复制一次。所有读取、切号、
//! 导入、续期写回、备份统一经 [`auth_file_path_for`] 解析**活动路径**；旧客户端仍走
//! 旧目录（兼容 5.12 及更早）。

use serde_json::{json, Map, Value};
use std::path::PathBuf;

use crate::modules::account::{get_str, is_envelope, secret_value};
use crate::modules::config::{atomic_write, backup_dir, now_ms, utc_iso};
use crate::modules::region::{region_of, region_spec, Region};

pub use crate::modules::region::RegionMismatch;

/// CN 认证文件路径（新版布局优先，见 [`auth_file_path_for`]）。
pub fn auth_file_path() -> PathBuf {
    auth_file_path_for(Region::Cn)
}

/// 当前客户端**实际使用**的认证文件路径（读取、切号、导入、续期写回、备份共用）。
///
/// WorkBuddy 5.13.0 把认证文件从 `CodeBuddyExtension/Data/Public/auth/` 迁到
/// 客户端自己的数据目录（CN `.workbuddy/auth/`、Global `.workbuddy-ai/auth/`）。
/// 迁移只在升级时复制一次，之后新旧两份**不再同步** —— 若继续只读旧目录，会读到
/// 上一个账号的残留登录态（2026-12-11 真机：旧文件是 QYJ，新文件是「如愿以偿。」）。
///
/// 选择顺序（读写共用，避免「读新写旧」）：
///
/// 1. 新版认证文件存在 → 新版；
/// 2. 新版「已登出」标记 `<文件名>.logged-out` 存在 → 新版；
/// 3. 迁移标记 `<文件名>.migrated` 存在 → 新版
///    （客户端登出会删认证文件但保留这两个标记，此时**不能**回落到旧目录的残留账号）；
/// 4. 旧版候选存在 → 旧版（兼容 5.12 及更早客户端）；
/// 5. 都没有 → 旧版主路径（保持历史默认，旧客户端首次登录仍写在旧位置）。
///
/// ⚠️ 裸 `auth/` 目录**不是**信号：客户端 5.13 的 `resolveAuthFileForSyncRead`
/// 只认认证文件、`.logged-out` 与 `.migrated`；把空目录当信号会在迁移中断 /
/// 回退旧版时造成「AccSwitch 读写新版、客户端仍读旧版」的分叉。
pub fn auth_file_path_for(region: Region) -> PathBuf {
    let modern = modern_auth_file_path_for(region);
    if path_present(&modern)
        || path_present(&modern_logout_marker_path_for(region))
        || path_present(&migration_marker_path_for(region))
    {
        return modern;
    }
    let legacy = legacy_auth_candidates_for(region);
    if let Some(existing) = legacy.iter().find(|path| path_present(path)) {
        return existing.clone();
    }
    legacy.into_iter().next().unwrap_or(modern)
}

/// 路径是否存在；**无法判定时按存在处理**。
///
/// `Path::exists()` 会把权限错误等一并折成 `false`，让主路径「消失」并回落到旧目录的
/// 残留文件 —— 在认证文件上，这等于把别的账号当成当前登录态。
fn path_present(path: &std::path::Path) -> bool {
    match std::fs::metadata(path) {
        Ok(_) => true,
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

/// 新版客户端（5.13+）认证文件：`<客户端数据目录>/auth/<auth_filename>`。
///
/// 目录复用 [`session_data_dir`](crate::modules::session::session_data_dir)：
/// CN `.workbuddy` / Global `.workbuddy-ai`，不在这里手拼目录名。
fn modern_auth_file_path_for(region: Region) -> PathBuf {
    crate::modules::session::session_data_dir(region)
        .join("auth")
        .join(region_spec(region).auth_filename)
}

/// 认证文件的同名旁路文件：`<auth 文件名><suffix>`（与认证文件同目录）。
fn sidecar_path(path: PathBuf, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    path.with_file_name(name)
}

/// 迁移完成标记：`<auth_filename>.migrated`（5.13 迁移时写入）。
fn migration_marker_path_for(region: Region) -> PathBuf {
    sidecar_path(modern_auth_file_path_for(region), ".migrated")
}

/// 新版客户端的「已登出」标记：`<auth_filename>.logged-out`。
///
/// 单独构造而不是调用 [`logout_marker_path_for`]：后者依赖 [`auth_file_path_for`]，
/// 在活动路径解析里调用会递归。
fn modern_logout_marker_path_for(region: Region) -> PathBuf {
    sidecar_path(modern_auth_file_path_for(region), ".logged-out")
}

/// 旧版客户端（5.12 及更早）认证文件候选，按平台排列。
///
/// Windows **只列 Local**：5.12.3 与 5.13 都只读 `%LOCALAPPDATA%`，5.13 迁移也只从
/// Local 复制。把 Roaming 列为候选会让「本机只有 Roaming 残留」的机器把切号写进
/// Roaming —— 客户端读不到目标账号，切号静默失败（评审 P2，2026-12-11）。
fn legacy_auth_candidates_for(region: Region) -> Vec<PathBuf> {
    let home = crate::modules::config::home_dir();
    let filename = region_spec(region).auth_filename;

    #[cfg(target_os = "macos")]
    {
        vec![home.join(format!(
            "Library/Application Support/CodeBuddyExtension/Data/Public/auth/{filename}"
        ))]
    }
    #[cfg(target_os = "windows")]
    {
        vec![home.join(format!(
            "AppData/Local/CodeBuddyExtension/Data/Public/auth/{filename}"
        ))]
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        vec![
            home.join(format!(
                ".local/share/CodeBuddyExtension/Data/Public/auth/{filename}"
            )),
            home.join(format!(
                ".config/CodeBuddyExtension/Data/Public/auth/{filename}"
            )),
        ]
    }
}

/// 认证文件探测候选：新版在前，旧版按平台回退。
///
/// ⚠️ 候选顺序只描述**可能的位置**，不代表当前客户端用的是哪一份；
/// 读写请一律走 [`auth_file_path_for`]，否则会出现「读新写旧」。
pub fn auth_candidates_for(region: Region) -> Vec<PathBuf> {
    let mut candidates = vec![modern_auth_file_path_for(region)];
    candidates.extend(legacy_auth_candidates_for(region));
    candidates
}

/// WorkBuddy 应用路径（CN）。
pub fn workbuddy_app_path() -> PathBuf {
    workbuddy_app_path_for(Region::Cn)
}

/// 按 region 解析 WorkBuddy 应用路径。
///
/// macOS 走 app bundle 动态探测（`WorkBuddy.app` / `WorkBuddy AI.app`）；
/// Windows 走 exe 动态探测（CN `WorkBuddy.exe`、Global `WorkBuddyAI.exe`，后者
/// 安装目录/可执行文件为**无空格**实测形态）；其余平台返回默认路径。
pub fn workbuddy_app_path_for(region: Region) -> PathBuf {
    #[cfg(target_os = "macos")]
    return crate::modules::process::macos_workbuddy_app_path_for(region);

    #[cfg(target_os = "windows")]
    {
        // 探测顺序见 `process::windows_workbuddy_exe_path_for`：进程内缓存 →
        // 上次成功路径缓存 → 运行进程 → 注册表 → 环境变量/盘符扫描。
        // 都找不到时返回 LOCALAPPDATA 默认路径，供启动失败文案写出尝试路径。
        if let Some(exe) = crate::modules::process::windows_workbuddy_exe_path_for(region) {
            return exe;
        }
        let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
        // 国际版实测安装目录/可执行文件为无空格 `WorkBuddyAI`，此处默认路径对齐
        // 现实（该分支仅在动态探测全部落空时用于文案与 `.exists()` 兜底）。
        let (folder, exe) = match region {
            Region::Cn => ("WorkBuddy", "WorkBuddy.exe"),
            Region::Global => ("WorkBuddyAI", "WorkBuddyAI.exe"),
        };
        std::path::Path::new(&local)
            .join("Programs")
            .join(folder)
            .join(exe)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = region;
        PathBuf::from("/usr/bin/workbuddy")
    }
}

/// 读取认证文件 JSON；不存在或解析失败返回 None。
pub fn read_auth_file() -> Option<Value> {
    read_auth_file_for(Region::Cn)
}

/// 读取**当前客户端实际使用**的认证文件 JSON；不存在、解析失败、或客户端**已登出**
/// 返回 None。
///
/// 选中哪一份由 [`auth_file_path_for`] 决定；这里**不再逐个候选回退** ——
/// 5.13 升级后旧文件仍在，回退会造成「读旧文件、写新文件」的分叉，并把旧目录里
/// 上一个账号的残留登录态当成当前账号。
///
/// 登出标记**优先于文件**（评审 P2，2026-12-11）：客户端判定会话失效时写
/// `<auth 文件名>.logged-out` 并删除认证文件；删除失败 / 文件被回填时两份会同时
/// 存在。此时文件里的账号已不是客户端的登录态 —— 继续读它会让界面显示「已登录」，
/// 客户端却停在登录页。
pub fn read_auth_file_for(region: Region) -> Option<Value> {
    if path_present(&logout_marker_path_for(region)) {
        return None;
    }
    read_auth_file_raw_for(region)
}

/// 读取活动认证文件的**原始内容**：只看文件本身，**不看**登出标记。
///
/// 只给与「当前登录态」无关的用途（写前合并 `allAccounts`）：写成功后标记会被清掉，
/// 而合并残缺会把客户端账号列表里的其他账号弄丢。
fn read_auth_file_raw_for(region: Region) -> Option<Value> {
    let path = auth_file_path_for(region);
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// 从认证文档提取凭据域（顶层 `domain` 或 `auth.domain`）。
pub fn credential_domain(root: &Value) -> Option<String> {
    get_str(root, "domain").or_else(|| root.get("auth").and_then(|auth| get_str(auth, "domain")))
}

/// 校验凭据域与目标 region 一致；不一致返回结构化 [`RegionMismatch`]。
///
/// 安全红线 F 的核心：**只做判定，不发起任何上游请求**。
pub fn ensure_region_matches(region: Region, root: &Value) -> Result<(), RegionMismatch> {
    let domain = credential_domain(root).unwrap_or_default();
    let actual = region_of(&domain);
    if actual == region {
        Ok(())
    } else {
        Err(RegionMismatch::new(domain, actual, region))
    }
}

/// 读取并校验 region：不匹配即拒绝（返回 Err，且调用方不得发起上游请求）。
pub fn read_auth_file_checked_for(region: Region) -> Result<Option<Value>, RegionMismatch> {
    match read_auth_file_for(region) {
        Some(root) => {
            ensure_region_matches(region, &root)?;
            Ok(Some(root))
        }
        None => Ok(None),
    }
}

/// 切换前备份当前认证文件，返回备份路径。对照 server.py `backup_auth_file`。
pub fn backup_auth_file() -> Option<PathBuf> {
    backup_auth_file_for(Region::Cn)
}

/// 按 region 备份**当前客户端实际使用**的认证文件（路径见 [`auth_file_path_for`]）。
pub fn backup_auth_file_for(region: Region) -> Option<PathBuf> {
    let path = auth_file_path_for(region);
    if !path.exists() {
        return None;
    }
    let dir = backup_dir();
    std::fs::create_dir_all(&dir).ok()?;
    let ts = utc_iso();
    let filename = region_spec(region).auth_filename;
    let stem = filename.strip_suffix(".info").unwrap_or(filename);
    let dest = dir.join(format!("{stem}.{ts}.info"));
    std::fs::copy(&path, &dest).ok()?;
    Some(dest)
}

/// 从账号库记录构造官方 account 字段。对照 server.py `build_account_obj`。
pub fn build_account_obj(acc: &Value) -> Value {
    let mut obj: Map<String, Value> = match acc.get("profile_raw") {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    obj.insert(
        "uid".to_string(),
        acc.get("uid").cloned().unwrap_or_else(|| json!("")),
    );
    obj.insert(
        "nickname".to_string(),
        acc.get("nickname").cloned().unwrap_or_else(|| json!("")),
    );
    setdefault(&mut obj, "type", json!("personal"));
    setdefault(&mut obj, "accountType", json!(""));
    setdefault(&mut obj, "idp", json!(""));
    setdefault(&mut obj, "oneidAccountId", json!(""));
    setdefault(&mut obj, "areaInfoComplete", json!(false));
    setdefault(&mut obj, "isCurrentOneIdEnterprise", json!(false));
    setdefault(&mut obj, "isCurrentOneIdPersonal", json!(false));
    setdefault(&mut obj, "isFirstLogin", json!(false));
    setdefault(&mut obj, "isCreator", json!(false));
    setdefault(&mut obj, "isAdmin", json!(false));
    setdefault(&mut obj, "uin", json!(""));
    setdefault(&mut obj, "phoneNumber", json!(""));
    setdefault(&mut obj, "lastLogin", json!(true));
    setdefault(&mut obj, "pluginEnabled", json!(true));
    setdefault(
        &mut obj,
        "deployStatus",
        json!({"statusCode": 0, "statusMsg": "", "detailMsg": ""}),
    );
    setdefault(
        &mut obj,
        "sso",
        json!({"domain": "", "domainModifiedTimes": 0}),
    );
    Value::Object(obj)
}

/// 从账号库记录构造官方 auth 字段。对照 server.py `build_auth_obj`。
pub fn build_auth_obj(acc: &Value) -> Value {
    let mut obj: Map<String, Value> = Map::new();
    let raw = acc.get("auth_raw");
    if let Some(Value::Object(m)) = raw {
        let inner = match m.get("auth") {
            Some(Value::Object(im)) => im.clone(),
            _ => m.clone(),
        };
        obj.extend(inner);
    }
    let token_type = acc
        .get("token_type")
        .and_then(|v| v.as_str())
        .unwrap_or("Bearer")
        .to_string();
    let expires_at = acc.get("expiresAt").and_then(|v| v.as_i64());
    let now = now_ms();

    // token 可能是明文字符串，也可能是 WorkBuddy 5.6 的加密信封：信封必须**原样写回**，
    // 由客户端用同一 keyblob 自行解密。降级成空串会静默毁掉客户端登录态。
    obj.insert(
        "accessToken".to_string(),
        secret_value(acc, "access_token").unwrap_or_else(|| json!("")),
    );
    obj.insert(
        "refreshToken".to_string(),
        secret_value(acc, "refresh_token").unwrap_or_else(|| json!("")),
    );
    obj.insert("tokenType".to_string(), token_type.into());
    obj.insert(
        "domain".to_string(),
        get_str(acc, "domain").unwrap_or_default().into(),
    );
    obj.insert("lastRefreshTime".to_string(), json!(now));
    setdefault(
        &mut obj,
        "scope",
        json!("openid profile offline_access email"),
    );

    if let Some(expires_at) = expires_at {
        obj.insert("expiresAt".to_string(), json!(expires_at));
        obj.insert(
            "expiresIn".to_string(),
            json!(((expires_at - now) / 1000).max(0)),
        );
        // 刷新令牌到期时间以账号库的**最新值**为准：`auth_raw` 是导入时的旧快照，
        // 若先取它，刷新后写回会把过期时间倒退（令牌是新的、有效期是旧的）。
        let refresh_exp = acc
            .get("refreshExpiresAt")
            .and_then(Value::as_i64)
            .or_else(|| {
                raw.and_then(|r| r.get("refreshExpiresAt"))
                    .and_then(Value::as_i64)
            })
            .unwrap_or(expires_at);
        obj.insert("refreshExpiresAt".to_string(), json!(refresh_exp));
        obj.insert(
            "refreshExpiresIn".to_string(),
            json!(((refresh_exp - now) / 1000).max(0)),
        );
    } else {
        setdefault(&mut obj, "expiresIn", json!(0));
        setdefault(&mut obj, "refreshExpiresIn", json!(0));
    }
    setdefault(&mut obj, "notBeforePolicy", json!(0));
    setdefault(&mut obj, "sessionState", json!(""));
    Value::Object(obj)
}

/// 客户端「已登出」标记路径：`<auth 文件名>.logged-out`（与认证文件同目录）。
///
/// 客户端判定会话失效后会写这个标记并删除认证文件。写入/恢复一份新登录态时
/// 必须清掉它，否则客户端可能继续按「已登出」处理。
pub fn logout_marker_path_for(region: Region) -> PathBuf {
    sidecar_path(auth_file_path_for(region), ".logged-out")
}

/// 读切换前「已登出」标记的原始内容（不存在 ⇒ `None`）。
///
/// 回滚要**原样还原**切换前的标记状态：切号写新登录态会清掉标记（见
/// [`write_account_to_auth_file_for`]），失败回滚若只把旧认证文件抄回去、却让标记
/// 保持清除状态，「客户端已登出」就变成了「残留文件被当成已登录」（评审 P2，
/// 2026-12-11）。文件存在但读不出时返回**空内容**（而非 `None`）：存在性本身就是要
/// 还原的状态。
pub fn logout_marker_snapshot_for(region: Region) -> Option<Vec<u8>> {
    let path = logout_marker_path_for(region);
    if !path_present(&path) {
        return None;
    }
    Some(std::fs::read(&path).unwrap_or_default())
}

/// 在已确定的认证路径还原登出标记；失败必须返回，避免回滚误报成功。
pub(crate) fn restore_logout_marker_at(
    auth_path: &std::path::Path,
    snapshot: Option<&[u8]>,
) -> Result<(), String> {
    // 回滚可能删除本轮新建的认证文件；重新选路会丢失新版布局的唯一信号。
    let marker = sidecar_path(auth_path.to_path_buf(), ".logged-out");
    match snapshot {
        Some(bytes) => {
            if let Some(parent) = marker.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|error| format!("恢复登出标记目录失败: {error}"))?;
            }
            std::fs::write(&marker, bytes)
                .map_err(|error| format!("恢复切换前的登出标记失败: {error}"))?;
        }
        None => match std::fs::remove_file(&marker) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("清除回滚后的登出标记失败: {error}")),
        },
    }
    Ok(())
}

/// 客户端最近一次登出的归因文件：`<auth 文件名>.logout-origin.json`。
///
/// 内含 `reason`（如 `session_expired`）与 `identity.userId`；自动反向恢复只在
/// 「会话过期」这一类非用户主动登出时触发。
pub fn logout_origin_path_for(region: Region) -> PathBuf {
    sidecar_path(auth_file_path_for(region), ".logout-origin.json")
}

/// 把账号写入官方认证文件（原子写 + 写后校验）。对照 server.py `write_account_to_auth_file`。
pub fn write_account_to_auth_file(acc: &Value) -> Result<(), String> {
    write_account_to_auth_file_for(Region::Cn, acc)
}

/// 按 region 把账号写入官方认证文件（含凭据域校验，安全红线 F）。
pub fn write_account_to_auth_file_for(region: Region, acc: &Value) -> Result<(), String> {
    // 安全红线 F：写入前校验凭据域归属，不匹配即拒绝（不写文件、不发上游请求）。
    let domain = get_str(acc, "domain").unwrap_or_default();
    let actual_region = region_of(&domain);
    if actual_region != region {
        return Err(RegionMismatch::new(domain, actual_region, region).message());
    }

    let path = auth_file_path_for(region);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    // 合并源用**原始内容**：登出标记存在时 `read_auth_file_for` 会返回 None，
    // 照搬会把 `allAccounts` 清空，客户端账号列表里的其他账号随之丢失。
    let existing = read_auth_file_raw_for(region).unwrap_or_else(|| json!({}));
    let all_accounts = existing
        .get("allAccounts")
        .cloned()
        .or_else(|| existing.get("accounts").cloned())
        .filter(|v| v.is_array())
        .unwrap_or_else(|| json!([]));
    let account_obj = build_account_obj(acc);
    let auth_obj = build_auth_obj(acc);

    // 把目标账号并入 allAccounts（去重：按 uid 或 id）
    let target_uid = get_str(acc, "uid").unwrap_or_default();
    let mut all: Vec<Value> = all_accounts.as_array().cloned().unwrap_or_default();
    all.retain(|a| {
        let primary = a
            .get("uid")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                a.get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or("");
        primary != target_uid
    });
    all.push(account_obj.clone());
    eprintln!("[auth] write_account: merged allAccounts len={}", all.len());

    let session = json!({
        "account": &account_obj,
        "auth": &auth_obj,
        "accounts": &all,
        "allAccounts": &all,
    });
    let content = serde_json::to_string_pretty(&session).map_err(|e| e.to_string())?;
    if let Err(e) = atomic_write(&path, &content) {
        eprintln!("[auth] atomic_write FAILED: {e}");
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            return Err(super::error_code::AppError::new(
                super::error_code::ErrorCode::PermissionDenied,
                "无权限写入认证文件：请打开 系统设置→隐私与安全性→App 管理，允许本 App 控制 WorkBuddy 的数据（或为其开启『完全磁盘访问』后重试）",
            )
            .to_wire());
        }
        return Err(e.to_string());
    }

    // 写后校验
    let written: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    // ★ 按**值**比较，不能 `as_str()`。
    //
    // token 可能是明文，也可能是 WorkBuddy 5.6 的加密信封对象。用 `as_str()` 时信封
    // 被折成 `""`，而期望值那边 `get_str` 也只认字符串 ⇒ 同样折成 `""` ⇒ 两侧都空
    // ⇒ 校验**恒真**，等于给「token 已经被写坏」盖章放行（假阳性比没有校验更坏）。
    let written_token = written
        .get("auth")
        .and_then(|a| a.get("accessToken"))
        .cloned()
        .unwrap_or(Value::Null);
    let expect_token = acc.get("access_token").cloned().unwrap_or(Value::Null);
    if written_token != expect_token {
        return Err("认证文件写后校验失败，未写入目标账号".to_string());
    }
    // 新登录态已落盘：旧的「已登出」标记必须一并清掉（见 `logout_marker_path_for`）。
    let _ = std::fs::remove_file(logout_marker_path_for(region));
    Ok(())
}

fn setdefault(map: &mut Map<String, Value>, key: &str, value: Value) {
    if !map.contains_key(key) {
        map.insert(key.to_string(), value);
    }
}

/// 从当前 WorkBuddy 登录态导入账号。对照 server.py `import_from_auth_file`。
pub fn import_from_auth_file() -> Option<Value> {
    import_from_auth_file_for(Region::Cn)
}

/// 按 region 从当前登录态导入账号。
///
/// ★ **导入是解锁信封凭据的唯一收口**（`account::import_local_for` 与网关的
/// `account_strategy` 都走这里）：客户端 5.6 把 `accessToken` / `refreshToken` /
/// `nickname` 存成 at-rest 信封，不解开的话签到 / 积分 / Token 统计全都用不了。
///
/// 解锁**尽力而为**：本机没装客户端、客户端换了加密实现、取钥超时……都只打日志并
/// **保留信封**（退回改动前的行为），绝不让「导入」这个动作整体失败 —— 信封账号
/// 至少还能用于切换。
pub fn import_from_auth_file_for(region: Region) -> Option<Value> {
    let account = imported_account_from_root(read_auth_file_for(region)?)?;
    if !crate::modules::at_rest::is_unlockable(&account) {
        return Some(account);
    }
    match crate::modules::at_rest::unlock_account_for(region, &account) {
        Ok(Some(unlocked)) => Some(unlocked),
        // `None` = 读认证文件与解锁之间字段变了（并发切换），用原值即可。
        Ok(None) => Some(account),
        Err(error) => {
            eprintln!(
                "[at-rest] 信封凭据未解锁（{}）：{error}；保留信封，账号仍可用于切换",
                error.code()
            );
            Some(account)
        }
    }
}

/// 从**文本**导入账号（粘贴凭据，issue #62）。
///
/// 与 [`import_from_auth_file_for`] 共用**同一条解析与解锁链**，差别只在数据源：
/// 那边读本机认证文件，这边吃用户粘进来的 JSON。服务器 / 容器里没有客户端目录，
/// 让用户把 `auth/workbuddy-desktop-ai.info` 的内容贴过来是最省事的入库方式。
///
/// 解锁口径与文件导入**逐字一致**：解不开就保留信封（账号仍可用于切换 / 网关），
/// 绝不因为「本机拿不到密钥」把整个导入判失败。
pub fn import_account_from_text_for(region: Region, text: &str) -> Result<Value, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("凭据内容为空".to_string());
    }
    let root: Value = serde_json::from_str(trimmed)
        .map_err(|error| format!("不是合法的认证文件 JSON：{error}"))?;
    let account = imported_account_from_root(root)
        .ok_or("没有找到可用的凭据（accessToken / refreshToken）")?;
    if !crate::modules::at_rest::is_unlockable(&account) {
        return Ok(account);
    }
    match crate::modules::at_rest::unlock_account_for(region, &account) {
        Ok(Some(unlocked)) => Ok(unlocked),
        // `None` = 读取与解锁之间字段变了（并发切换），用原值即可。
        Ok(None) => Ok(account),
        Err(error) => {
            eprintln!(
                "[at-rest] 粘贴的凭据未解锁（{}）：{error}；保留信封，账号仍可用于切换",
                error.code()
            );
            Ok(account)
        }
    }
}

/// 字段取值：**明文优先**（`get_str`：trim + 空串视为缺失，保持历史回落链），
/// 明文取不到时接受 WorkBuddy 5.6 的**加密信封**并原样返回。
///
/// 为什么不直接用 `account::secret_value` 替掉 `get_str`：`secret_value` 不 trim、
/// 也不把空串当缺失 ⇒ 会让「`nickname: ""` 且 `name: "X"`」这类历史数据**停在空昵称上**，
/// 把一条本来会继续往下回落的链子截断。这里保持「明文行为逐字不变、只新增信封这一档」。
fn plain_text_or_envelope(v: &Value, key: &str) -> Option<Value> {
    if let Some(text) = get_str(v, key) {
        return Some(Value::String(text));
    }
    if is_envelope(v, key) {
        return v.get(key).cloned();
    }
    None
}

fn imported_account_from_root(root: Value) -> Option<Value> {
    let account_obj = root
        .get("account")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let auth_obj = root
        .get("auth")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));

    let uid = get_str(&root, "uid").or_else(|| get_str(&account_obj, "uid"));
    let uid = uid.or_else(|| get_str(&account_obj, "id"));
    // WorkBuddy 5.6 起 `nickname` / `accessToken` / `refreshToken` 可能是
    // `{"$wbEncrypted":1,"envelope":"…"}` 加密信封：这里必须**原样保留**，不能强转字符串 ——
    // 否则 `accessToken` 取不到 ⇒ `access_token.is_none()` ⇒ 导入**恒失败**；
    // 即便绕过这一步，切换写回时也会把信封覆盖成空串（毁掉客户端登录态）。
    let nickname = plain_text_or_envelope(&root, "nickname")
        .or_else(|| plain_text_or_envelope(&root, "name"))
        .or_else(|| plain_text_or_envelope(&account_obj, "nickname"))
        .or_else(|| plain_text_or_envelope(&account_obj, "label"));
    let email = get_str(&root, "email")
        .or_else(|| get_str(&account_obj, "email"))
        .or_else(|| get_str(&auth_obj, "email"));
    let access_token = plain_text_or_envelope(&auth_obj, "accessToken")
        .or_else(|| plain_text_or_envelope(&auth_obj, "access_token"))
        .or_else(|| plain_text_or_envelope(&root, "accessToken"))
        .or_else(|| plain_text_or_envelope(&root, "access_token"));
    let refresh_token = plain_text_or_envelope(&auth_obj, "refreshToken")
        .or_else(|| plain_text_or_envelope(&auth_obj, "refresh_token"))
        .or_else(|| plain_text_or_envelope(&root, "refreshToken"))
        .or_else(|| plain_text_or_envelope(&root, "refresh_token"));
    let token_type = get_str(&auth_obj, "tokenType")
        .or_else(|| get_str(&auth_obj, "token_type"))
        .unwrap_or_else(|| "Bearer".to_string());
    let domain = get_str(&root, "domain").or_else(|| get_str(&auth_obj, "domain"));
    let expires_at = parse_ts(root.get("expiresAt").or_else(|| auth_obj.get("expiresAt")));
    let refresh_expires_at = parse_ts(
        root.get("refreshExpiresAt")
            .or_else(|| auth_obj.get("refreshExpiresAt")),
    );

    access_token.as_ref()?;

    Some(json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "uid": uid,
        "nickname": nickname,
        "email": email,
        "enterpriseName": get_str(&root, "enterpriseName")
            .or_else(|| get_str(&root, "enterprise_name"))
            .or_else(|| get_str(&account_obj, "enterpriseName"))
            .or_else(|| get_str(&account_obj, "enterprise_name")),
        "enterpriseId": get_str(&root, "enterpriseId")
            .or_else(|| get_str(&root, "enterprise_id"))
            .or_else(|| get_str(&account_obj, "enterpriseId"))
            .or_else(|| get_str(&account_obj, "enterprise_id")),
        "access_token": access_token,
        "refresh_token": refresh_token,
        "token_type": token_type,
        "domain": domain,
        "expiresAt": expires_at,
        "refreshExpiresAt": refresh_expires_at,
        "auth_raw": root,
        "profile_raw": account_obj,
        "createdAt": now_ms(),
    }))
}

/// 字符串时间戳转 i64（数字原样保留，不做秒/毫秒换算）。
/// 对照 server.py `import_from_auth_file` 的 str→int 逻辑。
fn parse_ts(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok().map(|f| f as i64),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 粘贴凭据（issue #62）：空内容 / 非 JSON 必须给**可读原因**，
    /// 不能返回一个「没有凭据」的模糊错误（用户会以为是自己的凭据坏了）。
    #[test]
    fn paste_credential_rejects_empty_and_invalid_json() {
        let empty = import_account_from_text_for(Region::Cn, "   ").unwrap_err();
        assert!(empty.contains("为空"), "空内容的提示应点明是空的: {empty}");

        let invalid = import_account_from_text_for(Region::Cn, "{not-json").unwrap_err();
        assert!(
            invalid.contains("JSON"),
            "非 JSON 必须说清是格式问题: {invalid}"
        );
    }

    /// 粘贴凭据：结构对但没有凭据字段 ⇒ 明确说「没有可用凭据」。
    #[test]
    fn paste_credential_reports_missing_tokens() {
        let error = import_account_from_text_for(Region::Cn, r#"{"uid":"u1"}"#).unwrap_err();
        assert!(
            error.contains("accessToken") || error.contains("refreshToken"),
            "应指出缺哪个字段: {error}"
        );
    }

    /// 粘贴凭据与文件导入共用解析链：最小可用的 auth 结构应能解析出账号。
    ///
    /// 断言的是**同一条链**（`imported_account_from_root`）：字段名与嵌套形态与
    /// 客户端 auth 文件一致（`auth.accessToken` + `account.uid`）。
    #[test]
    fn paste_credential_parses_minimal_auth_payload() {
        let text = r#"{
            "uid": "u-paste-1",
            "auth": { "accessToken": "at-123", "refreshToken": "rt-456" }
        }"#;
        let account = import_account_from_text_for(Region::Cn, text).expect("应能解析出账号");
        // ⚠️ `id` 是**本仓生成的 UUID**（与客户端 uid 不是一回事），
        // 断言要落在真正搬运的字段上：uid 与两个 token。
        assert_eq!(
            account.get("uid").and_then(Value::as_str),
            Some("u-paste-1"),
            "uid 应原样保留: {account}"
        );
        assert_eq!(
            account.get("access_token").and_then(Value::as_str),
            Some("at-123"),
            "access_token 应取自 auth.accessToken: {account}"
        );
        assert_eq!(
            account.get("refresh_token").and_then(Value::as_str),
            Some("rt-456"),
            "refresh_token 应取自 auth.refreshToken: {account}"
        );
    }

    /// 隔离 home；调用方负责 `drop(guard)` 后删除目录。
    fn temp_home(tag: &str) -> (PathBuf, crate::modules::config::HomeOverrideGuard) {
        let dir = std::env::temp_dir().join(format!(
            "buddy-switch-auth-path-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create temp home");
        let guard = crate::modules::config::HomeOverrideGuard::set(&dir);
        (dir, guard)
    }

    fn write_json(path: &std::path::Path, value: &Value) {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("create parent");
        std::fs::write(
            path,
            serde_json::to_string_pretty(value).expect("serialize"),
        )
        .expect("write json");
    }

    fn auth_doc(uid: &str) -> Value {
        json!({
            "account": {"uid": uid},
            "auth": {"accessToken": "AT", "domain": "www.codebuddy.cn"},
        })
    }

    fn switchable_account(uid: &str) -> Value {
        json!({
            "id": "a-1",
            "uid": uid,
            "nickname": "切换目标",
            "domain": "www.codebuddy.cn",
            "access_token": "AT-NEW",
            "refresh_token": "RT-NEW",
        })
    }

    fn read_uid(path: &std::path::Path) -> String {
        let value: Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("read auth file"))
                .expect("auth json");
        value["account"]["uid"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    }

    #[test]
    fn auth_file_path_uses_modern_layout_when_client_migrated() {
        let (home, guard) = temp_home("modern-location");
        let modern = modern_auth_file_path_for(Region::Cn);
        write_json(&modern, &auth_doc("u-modern"));

        assert_eq!(auth_file_path(), modern);
        let text = modern.to_string_lossy();
        assert!(
            text.contains(".workbuddy"),
            "新版路径应位于 .workbuddy/auth: {text}"
        );
        assert!(
            text.ends_with("workbuddy-desktop.info"),
            "文件名应为 workbuddy-desktop.info: {text}"
        );
        assert_eq!(read_uid(&modern), "u-modern");

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 新版布局存在时，`auth_file_path_for` 必须命中候选表的第 0 项（新版）。
    ///
    /// ## 为什么用隔离 home
    ///
    /// `auth_file_path_for` 会探测文件系统；直接读真实 home 会让断言依赖开发者
    /// 本机是否装过 5.13，CI 与真机结论不一致。
    #[test]
    fn modern_auth_file_path_is_first_candidate() {
        let (home, guard) = temp_home("first-candidate");
        let modern = modern_auth_file_path_for(Region::Cn);
        write_json(&modern, &auth_doc("u"));

        assert_eq!(auth_candidates_for(Region::Cn)[0], modern);
        assert_eq!(auth_file_path(), auth_file_path_for(Region::Cn));
        assert_eq!(auth_file_path_for(Region::Cn), modern);

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn global_auth_path_uses_ai_filename_and_own_data_dir() {
        let (home, guard) = temp_home("global-location");
        let modern = modern_auth_file_path_for(Region::Global);
        write_json(
            &modern,
            &json!({
                "account": {"uid": "u-global"},
                "auth": {"accessToken": "AT", "domain": "www.workbuddy.ai"},
            }),
        );

        assert!(
            modern
                .to_string_lossy()
                .ends_with("workbuddy-desktop-ai.info"),
            "国际版文件名应为 workbuddy-desktop-ai.info: {modern:?}"
        );
        assert_eq!(auth_file_path_for(Region::Global), modern);
        // 两版各有自己的客户端数据目录，认证文件不再共用同一父目录。
        assert_ne!(
            modern_auth_file_path_for(Region::Cn).parent(),
            modern_auth_file_path_for(Region::Global).parent()
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 5.13 升级后新旧两份并存：必须读/写新版，绝不能继续读旧目录的残留账号。
    ///
    /// 可证伪：把 `auth_file_path_for` 改回「候选表第 0 项」以外的旧优先级、
    /// 或让 `read_auth_file_for` 逐个候选回退，本用例第一条断言即红。
    #[test]
    fn migrated_client_reads_and_writes_modern_file_not_legacy_copy() {
        let (home, guard) = temp_home("modern-wins");
        let modern = modern_auth_file_path_for(Region::Cn);
        let legacy = legacy_auth_candidates_for(Region::Cn)[0].clone();
        write_json(&modern, &auth_doc("uid-modern"));
        write_json(&legacy, &auth_doc("uid-legacy"));

        assert_eq!(auth_file_path_for(Region::Cn), modern);
        assert_eq!(
            read_auth_file_for(Region::Cn).expect("应读到新版")["account"]["uid"],
            "uid-modern",
            "新旧并存时必须读新版（旧目录是 5.13 迁移后的残留）"
        );
        assert_eq!(
            logout_marker_path_for(Region::Cn),
            modern.with_file_name("workbuddy-desktop.info.logged-out"),
            "登出标记必须跟着活动认证目录走"
        );
        // 「从本机导入」走同一条读取链：必须导入新版里的账号，而不是旧目录残留。
        let imported = import_from_auth_file_for(Region::Cn).expect("导入应读到新版");
        assert_eq!(imported["uid"], "uid-modern");

        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("写新版认证文件");
        assert_eq!(read_uid(&modern), "uid-switched");
        assert_eq!(read_uid(&legacy), "uid-legacy", "切换不得改写旧目录残留");

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 客户端登出会删新版认证文件，但 `.migrated` 标记仍在：必须继续用新版路径，
    /// 不能回落到旧目录的残留账号（否则界面会把上一个账号显示成当前登录）。
    #[test]
    fn migration_marker_keeps_modern_path_after_auth_file_is_gone() {
        let (home, guard) = temp_home("marker");
        let modern = modern_auth_file_path_for(Region::Cn);
        let legacy = legacy_auth_candidates_for(Region::Cn)[0].clone();
        write_json(
            &migration_marker_path_for(Region::Cn),
            &json!({"result": "copied"}),
        );
        write_json(&legacy, &auth_doc("uid-stale"));

        assert_eq!(auth_file_path_for(Region::Cn), modern);
        assert!(
            read_auth_file_for(Region::Cn).is_none(),
            "已迁移但当前未登录时，不得回落到旧目录残留"
        );

        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("应写入新版路径");
        assert!(modern.is_file(), "切号应落到新版路径");
        assert_eq!(read_uid(&modern), "uid-switched");
        assert_eq!(read_uid(&legacy), "uid-stale", "旧目录残留必须原样不动");

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 仅有新版 `auth/` 目录、没有任何状态文件时**不能**算新版布局：
    /// 客户端 5.13 的解析器只认认证文件 / `.logged-out` / `.migrated`，空目录必须回退旧版。
    ///
    /// 可证伪：把 `auth_file_path_for` 的条件改回「`modern.parent()` 存在即新版」，
    /// 本用例第一条路径断言即红。
    #[test]
    fn bare_modern_auth_dir_does_not_make_it_active() {
        let (home, guard) = temp_home("bare-dir");
        let modern = modern_auth_file_path_for(Region::Cn);
        std::fs::create_dir_all(modern.parent().expect("auth parent")).expect("create auth dir");
        let legacy = legacy_auth_candidates_for(Region::Cn)[0].clone();
        write_json(&legacy, &auth_doc("uid-legacy"));

        assert!(!modern.exists(), "夹具前提：新版认证文件不存在，只有目录");
        assert_eq!(
            auth_file_path_for(Region::Cn),
            legacy,
            "裸 auth/ 目录不是信号，必须回退旧版"
        );
        assert_eq!(
            read_auth_file_for(Region::Cn).expect("应读到旧版")["account"]["uid"],
            "uid-legacy"
        );

        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("应写旧版认证文件");
        assert_eq!(read_uid(&legacy), "uid-switched");
        assert!(!modern.exists(), "不得凭空创建新版认证文件");

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 新版客户端登出后可能只保留 `.logged-out` 而不保留认证文件：这同样是新版信号，
    /// 不能回退到旧目录残留（与客户端 `hasAuthFileState` 对齐）。
    #[test]
    fn modern_logout_marker_keeps_modern_path_when_auth_file_is_gone() {
        let (home, guard) = temp_home("logged-out");
        let modern = modern_auth_file_path_for(Region::Cn);
        let marker = modern.with_file_name("workbuddy-desktop.info.logged-out");
        write_json(&marker, &json!({"reason": "user_logout"}));
        let legacy = legacy_auth_candidates_for(Region::Cn)[0].clone();
        write_json(&legacy, &auth_doc("uid-stale"));

        assert_eq!(auth_file_path_for(Region::Cn), modern);
        assert!(
            read_auth_file_for(Region::Cn).is_none(),
            "新版已登出时，不得回落到旧目录残留"
        );
        assert_eq!(logout_marker_path_for(Region::Cn), marker);

        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("应写入新版路径");
        assert_eq!(read_uid(&modern), "uid-switched");
        assert_eq!(read_uid(&legacy), "uid-stale", "旧目录残留必须原样不动");
        assert!(!marker.exists(), "写入新登录态后必须清掉新版登出标记");

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 认证文件与 `.logged-out` 标记**同时存在**：客户端已登出，读取必须为 None
    /// （评审 P2，2026-12-11）。
    ///
    /// 可证伪：把 `read_auth_file_for` 里的登出标记判断去掉 ⇒ 前三条断言红 ——
    /// 界面显示「已登录」，客户端却停在登录页。
    #[test]
    fn logout_marker_wins_over_a_residual_auth_file() {
        let (home, guard) = temp_home("logged-out-residual");
        let modern = modern_auth_file_path_for(Region::Cn);
        let marker = modern.with_file_name("workbuddy-desktop.info.logged-out");
        let original_accounts = json!([
            {"uid": "uid-stale", "nickname": "原账号", "custom": {"pinned": true}},
            {"uid": "uid-other-a", "nickname": "其他账号甲", "custom": {"group": "work"}},
            {"uid": "uid-other-b", "nickname": "其他账号乙", "custom": {"group": "personal"}},
            {"uid": "uid-switched", "nickname": "目标账号旧名称"},
        ]);
        let mut residual = auth_doc("uid-stale");
        residual["allAccounts"] = original_accounts.clone();
        write_json(&modern, &residual);
        write_json(&marker, &json!({"reason": "session_expired"}));

        assert!(
            read_auth_file_for(Region::Cn).is_none(),
            "登出标记存在时，残留认证文件不得当作当前登录态"
        );
        assert!(
            crate::modules::session::current_user_uid_for(Region::Cn).is_none(),
            "界面不得把已登出的残留账号显示成当前账号"
        );
        assert!(
            import_from_auth_file_for(Region::Cn).is_none(),
            "已登出时没有可导入的当前登录态"
        );

        // 切号仍要能写入并清掉标记：合并源是原始内容，不因标记把账号列表清空。
        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("应写入新版路径");
        assert_eq!(read_uid(&modern), "uid-switched");
        assert!(!marker.exists(), "写入新登录态后必须清掉登出标记");
        let written = read_auth_file_for(Region::Cn).expect("清除标记后应能读到新登录态");
        let all = written["allAccounts"].as_array().expect("账号列表应保留");
        assert_eq!(all.len(), 4, "其他账号应保留，目标账号不得重复");
        assert_eq!(
            &all[..3],
            &original_accounts.as_array().unwrap()[..3],
            "原账号和其他两个账号的完整资料必须原样保留"
        );
        assert_eq!(all[3]["uid"], "uid-switched");
        assert_eq!(all[3]["nickname"], "切换目标", "目标账号应更新资料");
        assert_eq!(
            written["accounts"], written["allAccounts"],
            "客户端的两个账号列表字段必须同步"
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ Windows：只有 Roaming 残留、Local 不存在时，写侧仍必须是 Local
    /// （5.12.3 / 5.13 都只读 Local；评审 P2，2026-12-11）。
    ///
    /// 可证伪：把 Roaming 放回旧版候选表 ⇒ 路径断言与写入断言同时红 —— 切号写进
    /// 客户端不读的文件，界面报成功、客户端仍是旧账号。
    #[cfg(target_os = "windows")]
    #[test]
    fn roaming_residual_never_becomes_the_auth_write_target() {
        let (home, guard) = temp_home("roaming-only");
        let filename = region_spec(Region::Cn).auth_filename;
        let roaming = home.join(format!(
            "AppData/Roaming/CodeBuddyExtension/Data/Public/auth/{filename}"
        ));
        let local = home.join(format!(
            "AppData/Local/CodeBuddyExtension/Data/Public/auth/{filename}"
        ));
        write_json(&roaming, &auth_doc("uid-roaming"));

        assert_eq!(auth_file_path_for(Region::Cn), local, "写侧必须是 Local");
        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("应写入 Local");
        assert_eq!(read_uid(&local), "uid-switched");
        assert_eq!(
            read_uid(&roaming),
            "uid-roaming",
            "Roaming 残留必须原样不动"
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 旧客户端（5.12 及更早）没有新版布局：读、写、登出标记都必须留在旧目录。
    #[test]
    fn legacy_client_without_modern_layout_still_uses_legacy_path() {
        let (home, guard) = temp_home("legacy");
        let legacy = legacy_auth_candidates_for(Region::Cn)[0].clone();
        write_json(&legacy, &auth_doc("uid-legacy"));

        assert_eq!(auth_file_path_for(Region::Cn), legacy);
        assert_eq!(
            read_auth_file_for(Region::Cn).expect("应读到旧版")["account"]["uid"],
            "uid-legacy"
        );
        assert_eq!(
            logout_marker_path_for(Region::Cn),
            legacy.with_file_name("workbuddy-desktop.info.logged-out")
        );

        write_account_to_auth_file_for(Region::Cn, &switchable_account("uid-switched"))
            .expect("写旧版认证文件");
        assert_eq!(read_uid(&legacy), "uid-switched");
        assert!(
            !modern_auth_file_path_for(Region::Cn).exists(),
            "旧客户端场景不得凭空创建新版认证文件"
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 备份必须抄**当前使用**的那一份（新版），而不是旧目录残留。
    #[test]
    fn backup_copies_active_modern_auth_file() {
        let (home, guard) = temp_home("backup");
        let modern = modern_auth_file_path_for(Region::Cn);
        let legacy = legacy_auth_candidates_for(Region::Cn)[0].clone();
        write_json(&modern, &auth_doc("uid-modern"));
        write_json(&legacy, &auth_doc("uid-legacy"));

        let backup = backup_auth_file_for(Region::Cn).expect("应产生备份");
        assert_eq!(read_uid(&backup), "uid-modern");

        drop(guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn ensure_region_matches_rejects_cross_region_credential() {
        let global_root = json!({"auth": {"domain": "www.workbuddy.ai"}});
        let err =
            ensure_region_matches(Region::Cn, &global_root).expect_err("国际版凭据不得用于 CN");
        assert_eq!(err.actual_domain, "www.workbuddy.ai");
        assert_eq!(err.actual_region, Region::Global);
        assert_eq!(err.expected_region, Region::Cn);
        assert_eq!(err.env_var, "WORKBUDDY_AUTH_FILE");
        assert_eq!(err.expected_file, "workbuddy-desktop.info");

        let cn_root = json!({"domain": "www.codebuddy.cn"});
        assert!(ensure_region_matches(Region::Cn, &cn_root).is_ok());
        assert!(ensure_region_matches(Region::Global, &cn_root).is_err());
    }

    #[test]
    fn import_from_auth_file_extracts_fields() {
        let root = json!({
            "account": {"uid": "u-1", "nickname": "小明", "email": "a@b.c"},
            "auth": {
                "accessToken": "AT-1",
                "refreshToken": "RT-1",
                "tokenType": "Bearer",
                "domain": "www.codebuddy.cn",
                "expiresAt": "1791912333558",
            },
            "domain": "www.codebuddy.cn",
        });
        // import_from_auth_file 从真实认证文件读取，此处直接测 parse_ts 与字段提取逻辑
        assert_eq!(parse_ts(root["auth"].get("expiresAt")), Some(1791912333558));
        assert_eq!(parse_ts(root["auth"].get("refreshToken")), None);
        assert_eq!(parse_ts(Some(&json!("1786728333"))), Some(1786728333));
    }

    #[test]
    fn import_without_email_does_not_synthesize_one() {
        let account = imported_account_from_root(json!({
            "account": {"uid": "u-1", "nickname": "同名用户"},
            "auth": {"accessToken": "test-token"}
        }))
        .expect("auth payload should import");

        assert_eq!(account["uid"], "u-1");
        assert_eq!(account["nickname"], "同名用户");
        assert!(account["email"].is_null());
    }

    // ── 加密信封（WorkBuddy 5.6）：导入与写回都必须**原样保留**凭据 ──────────

    /// ★ 信封 token 必须能被导入，否则「导入本机账号」在 5.6+ **恒失败**。
    ///
    /// 可证伪：把 `plain_text_or_envelope` 换回 `get_str`，本用例即红
    /// —— `access_token` 取不到 ⇒ `access_token.is_none()` ⇒ 函数返回 `None`。
    #[test]
    fn import_preserves_encrypted_envelope_credentials() {
        let envelope = json!({"$wbEncrypted": 1, "envelope": "eyJzdWl0ZSI6MSw="});
        let account = imported_account_from_root(json!({
            "account": {"uid": "u-1", "nickname": envelope.clone()},
            "auth": {
                "accessToken": envelope.clone(),
                "refreshToken": envelope.clone(),
                "tokenType": "Bearer",
                "domain": "www.codebuddy.cn",
            },
        }))
        .expect("信封凭据也必须能导入（否则 5.6+ 用户永远导不进账号）");

        assert_eq!(account["uid"], "u-1");
        // 凭据原样保留：我方解不开没关系，客户端用同一 keyblob 自己会解；丢掉才是错的。
        assert_eq!(account["access_token"], envelope);
        assert_eq!(account["refresh_token"], envelope);
        // 展示名同样原样保留（切换写回时由客户端解密，覆盖成空串等于把名字丢了）。
        assert_eq!(account["nickname"], envelope);
    }

    /// 对照：明文路径的历史回落链**逐字不变**。
    ///
    /// `root.nickname` 是空串时必须继续往下落到 `account.nickname`。
    /// 若把 `get_str` 整体换成不 trim、也不把空串当缺失的 `account::secret_value`，
    /// 这里会**停在一个空昵称上**（本次刻意不照抄参考实现的原因），故用本用例钉住。
    #[test]
    fn import_keeps_plaintext_fallback_chain_for_blank_nickname() {
        let account = imported_account_from_root(json!({
            "account": {"uid": "u-1", "nickname": "  小明  "},
            "auth": {"accessToken": "plain-token", "domain": "www.codebuddy.cn"},
            "nickname": "",
        }))
        .expect("plaintext payload should import");

        // 空串视为缺失 ⇒ 落到 `account.nickname`；明文仍走 trim。
        assert_eq!(account["nickname"], "小明");
        assert_eq!(account["access_token"], "plain-token");
    }

    /// ★ 切换写回：信封 token 必须**原样写回**，绝不能被抹成空串。
    ///
    /// 可证伪：把 `build_auth_obj` 换回 `get_str(..).unwrap_or_default()`，
    /// 前两条断言即红（写回的是 `""`，等于静默毁掉客户端登录态）。
    #[test]
    fn build_auth_obj_preserves_envelope_token_instead_of_blanking_it() {
        let envelope = json!({"$wbEncrypted": 1, "envelope": "blob"});
        let auth = build_auth_obj(&json!({
            "uid": "u-1",
            "access_token": envelope.clone(),
            "refresh_token": envelope.clone(),
            "token_type": "Bearer",
        }));
        assert_eq!(auth["accessToken"], envelope);
        assert_eq!(auth["refreshToken"], envelope);

        // 阳性对照：明文仍按明文写。
        let auth = build_auth_obj(&json!({"access_token": "AT", "refresh_token": "RT"}));
        assert_eq!(auth["accessToken"], "AT");
        assert_eq!(auth["refreshToken"], "RT");

        // 两者都没有 ⇒ 空串（历史行为；客户端会自行 refresh 重新加密）。
        let auth = build_auth_obj(&json!({"uid": "u-1"}));
        assert_eq!(auth["accessToken"], "");
    }

    /// ★ 端到端：把信封账号切进认证文件后，读回来**仍是信封**（不是空串）。
    ///
    /// 同时钉住「写后校验」那一处的**同源**问题：用 `as_str()` 比较时，写入侧与
    /// 期望侧的信封都会被折成 `""` ⇒ 两侧都空 ⇒ 校验**恒真** ⇒ 给「token 已被写坏」
    /// 盖章放行。这里直接断言文件里的值与账号里的值是**同一个 JSON 值**。
    #[test]
    fn write_back_keeps_envelope_token_in_auth_file() {
        let dir = std::env::temp_dir().join(format!(
            "buddy-switch-envelope-writeback-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let guard = crate::modules::config::HomeOverrideGuard::set(&dir);

        let envelope = json!({"$wbEncrypted": 1, "envelope": "blob"});
        let acc = json!({
            "id": "a-1",
            "uid": "u-1",
            "nickname": "小明",
            "domain": "www.codebuddy.cn",
            "access_token": envelope.clone(),
            "refresh_token": envelope.clone(),
        });

        write_account_to_auth_file_for(Region::Cn, &acc).expect("信封 token 也必须能写入");
        let written = read_auth_file_for(Region::Cn).expect("写回后必须能读回");
        assert_eq!(written["auth"]["accessToken"], envelope);
        assert_eq!(written["auth"]["refreshToken"], envelope);
        assert_eq!(written["auth"]["accessToken"], acc["access_token"]);

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ★ 真机用例（**默认忽略**，需本机装有客户端且当前登录态是信封）：
    /// 「从本机导入」必须**直接产出明文凭据**，而不是把信封原样存进账号库。
    ///
    /// ```bash
    /// cargo test -p buddy-switch-core --lib -- --ignored import_unlocks_envelope_credentials
    /// ```
    ///
    /// 这是用户看得见的那条链路的收口：导入之后签到 / 积分 / Token 统计应当立刻可用。
    /// 可证伪：把 `import_from_auth_file_for` 里的解锁那几行去掉 ⇒ `access_token`
    /// 变回对象，`as_str()` 为 `None`，第一条断言直接红。
    #[test]
    #[ignore = "需本机安装 WorkBuddy 客户端"]
    fn import_unlocks_envelope_credentials() {
        // ⚠️ 认证文件路径也是 `home_dir()` 派生的（见 `auth_candidates_for`）⇒
        // 隔离 home 之后就读不到真实文件了。所以先取真实内容，再把它**按生产路径**
        // 落到临时 home 里 —— 既确定，又不依赖用户当前登录态，也不写用户的文件。
        let raw_text = auth_candidates_for(Region::Cn)
            .into_iter()
            .find_map(|p| std::fs::read_to_string(p).ok())
            .expect("应能读到本机认证文件");
        let raw: Value = serde_json::from_str(&raw_text).expect("认证文件应是 JSON");
        if !crate::modules::account::is_envelope(&raw["auth"], "accessToken") {
            panic!("本机当前登录态不是信封，无法验证这条链路");
        }

        let dir = std::env::temp_dir().join(format!(
            "buddy-switch-import-unlock-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let guard = crate::modules::config::HomeOverrideGuard::set(&dir);

        let seeded = auth_candidates_for(Region::Cn)
            .into_iter()
            .next()
            .expect("至少有一个候选路径");
        std::fs::create_dir_all(seeded.parent().expect("parent")).expect("create auth dir");
        std::fs::write(&seeded, &raw_text).expect("seed auth file");
        // 临时 home 里没有 exe 缓存 ⇒ 显式种进去（走注册表/盘符扫描是另一条链路）。
        let exe = crate::modules::at_rest::client_executable_for(Region::Cn);
        crate::modules::config::save_workbuddy_exe_cache_for(Region::Cn, &exe).expect("cache exe");

        // ★ 走**用户点的那条入口**（`import_local_for` = 导入 + 落盘），
        // 而不是只测中间函数：这样连「存进账号库的那份也是明文」一起钉住。
        crate::modules::account::import_local_for(Region::Cn).expect("导入应成功");

        let saved = crate::modules::account::load_accounts_for(Region::Cn);
        let saved = saved.first().expect("导入后账号库应有一条");
        let token = saved["access_token"]
            .as_str()
            .expect("导入后 access_token 应是明文字符串，而不是信封对象");
        assert!(
            token.starts_with("eyJ"),
            "应是 JWT：{}",
            &token[..token.len().min(16)]
        );
        assert!(
            saved["refresh_token"]
                .as_str()
                .is_some_and(|v| v.starts_with("eyJ")),
            "refresh_token 也应解锁：{}",
            saved["refresh_token"]
        );
        assert!(
            saved["nickname"].as_str().is_some_and(|n| !n.is_empty()),
            "nickname 也应解锁：{}",
            saved["nickname"]
        );

        drop(guard);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
