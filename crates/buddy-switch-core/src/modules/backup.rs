//! 全局备份 envelope 契约、导出与导入（§2.6 / §1.2 / §1.3 / §1.7 / §1.8）。
//!
//! ## 范围（T01 导出 + T02 导入 / 快照 / 定时备份）
//!
//! - **T01**：常量、`BackupSelection`、`parse_envelope` / `migrate_envelope`（fail-closed
//!   的解析入口）、`export_backup`（遍历 `SCOPES` 组装 + 按 [`CREDENTIAL_KEYS`] 剥离凭据）。
//! - **T02**：`preview_import_backup`（★ 只读安全阀）、`import_backup`（先快照 → 逐 scope
//!   合并 → 汇总）、`snapshot_before_import`（D18 强制）、`auto_backup` / `list_auto_backups`
//!   / `restore_auto_backup`（D17 定时备份）。
//!
//! ## 本地快照 vs 导出给他人（凭据处理的分界）
//!
//! [`export_backup`] 是**给他人 / 换机**的产物 ⇒ 必须按 [`CREDENTIAL_KEYS`] 剥离凭据
//! （§1.3 红线）。而 [`snapshot_before_import`] / [`auto_backup`] 是**本机**的
//! 「撤销导入 / 出事恢复」依据 ⇒ **全量保真**（含凭据与加密信封）：剥离它们会让「撤销」
//! 无法真正还原（账号丢 token）。二者共用 [`build_envelope`] 组装，只在是否剥离上分开。
//!
//! ## 为什么不直接打包 store 原始文件（§2.6）
//!
//! 原始文件含凭据与缓存（**做不到「不含凭据」开关**）、格式随版本演化（跨版本必碎）、
//! 无法选择性导出 ⇒ 用**结构化 JSON envelope**：
//!
//! ```jsonc
//! {
//!   "kind": "buddy-switch-backup",
//!   "formatVersion": 1,
//!   "appVersion": "…",           // 仅提示，不参与判断
//!   "exportedAt": "…",
//!   "includesCredentials": false,
//!   "scopes": { "wb-cn": { "accounts": […], "config": {…}, "gateway": {…} }, … },
//!   "appSettings": { … }
//! }
//! ```
//!
//! ⚠️ Trae 作用域的 `accounts` 是**容器**（`{ "accounts": […], "deviceBindings": {…} }`）：
//! 绑定与账号同库同事务，恢复必须一起还原（见 `backup_sections::trae_payload`）。
//! 导出时 `deviceBindings` 被 [`strip_local_state`] 剥掉 —— 本机设备身份不出门。
//!
//! ## ★ 凭据红线（P7 最硬的安全要求，§1.3）
//!
//! `includesCredentials=false` 的备份文件里**不得出现任何凭据**。判据必须**可证伪**：
//!
//! 1. **实现层**：导出时按固定键集 [`CREDENTIAL_KEYS`] 逐条剥离（**白名单剔除**）；
//! 2. **验收层**：把导出文本当**纯文本**搜 [`CREDENTIAL_KEYS`] ⇒ **0 命中**
//!    （[`contains_credential_key`] 即验收搜索的共用实现）。
//!
//! ⇒ 导出剥离与验收搜索**共用同一常量**，杜绝「判据漂移」。

use std::collections::BTreeMap;

use serde_json::{json, Value};

use crate::modules::backup_sections::{
    backup_sections, ensure_section_files_readable, gateway_preview_payload, SectionCounts,
};
use crate::modules::config;
use crate::modules::export_import::ConflictPolicy;
use crate::modules::product::Scope;
use crate::modules::update;

/// 备份文件类型标识；导入前先校验（防误导入任意 JSON）。
pub const BACKUP_KIND: &str = "buddy-switch-backup";

/// 当前 envelope 契约版本（**唯一兼容依据**，单调递增）。
pub const SUPPORTED_FORMAT_VERSION: u32 = 1;

/// ★ 凭据键**唯一来源**：导出剥离与验收搜索**共用**同一集合。
///
/// ## ⚠️ 必须用账号库的**真实键**（否则断言恒真 = 假阴性）
///
/// 账号库记录的键是 **snake_case**（`access_token` / `refresh_token`，见
/// `export_import.rs` 的 `get_str(item, "access_token")`）；只有**客户端认证文件**里
/// 才是 camelCase（`accessToken`）。若判据只搜 camelCase，**即便 `access_token` 明文
/// 躺在文件里也测不出** —— 那是最可怕的一种：**一条看起来是绿的假断言**。
/// 因此两组键都收，且以真实键（snake_case）为准。
///
/// ## 各项来源
///
/// | 键 | 来源 | 说明 |
/// |:---|:---|:---|
/// | `access_token` | WorkBuddy 账号库（snake_case） | 明文 Bearer |
/// | `refresh_token` | WorkBuddy 账号库 / Trae 账号库 | 刷新令牌 |
/// | `accessToken` | 客户端认证文件（camelCase） | 保险：防误抄进来 |
/// | `refreshToken` | 客户端认证文件（camelCase） | 保险 |
/// | `$wbEncrypted` | 账号库 | 加密信封标记（信封本身也是凭据载体） |
/// | `jwt` | Trae 账号库 | Trae 的凭据是 `Cloud-IDE-JWT`，键名 `jwt` |
/// | `personal_token` | Qoder 账号库（snake_case） | PAT（`pt-` 前缀长期令牌，可用作兜底） |
/// | `personalToken` | Qoder 导出文件（camelCase） | 同上，保险：防误抄进来 |
/// | `apiKey` | Trae 模块设置 `trae/settings.json`（camelCase） | 旧版 API 网关 Bearer Token（兼容保留在 `TraeSettings::api_key`） |
/// | `api_key` | 保险（防误抄 snake_case 写法） | 同上 |
///
/// ⚠️ **`jwt` 是必须的**：全局备份遍历 `SCOPES`，Trae 作用域的账号记录里凭据就是
/// `jwt`。若只收设计文档列出的 5 个键，Trae 的 JWT 会**原样进文件**（真实泄露）。
/// 这一条与「更新代理 URL 的 `user:pass@`」同属「设计文档的键集没覆盖到的凭据载体」。
///
/// ⚠️ **`personal_token` 同理（2026-12-05 安全审计 P1）**：Qoder 账号库里 PAT 是
/// **长期有效**的令牌（`docs/specs/QODER-PLATFORM.md`），它既不是 `access_token` 也不是
/// `refresh_token`。此前键集漏了它 ⇒「不含凭据」导出的文件里 PAT **原样可读**，
/// 而断言 `contains_credential_key` 也搜不到 ⇒ 一条看起来是绿的假断言。
///
/// ⚠️ **`apiKey` 同理（2026-12-21）**：Trae 的 `config` 分区导出 `trae/settings.json`，
/// 其中 `apiKey` 是旧版 API 网关 Bearer Token（`TraeSettings::api_key` 兼容保留，
/// 旧用户的键库缺失时仍会回落到它）。此前键集漏了它 ⇒ 关闭「包含登录凭据」导出时，
/// 非空的旧 `apiKey` 仍会随 `config` 分区明文落盘。
pub const CREDENTIAL_KEYS: &[&str] = &[
    "access_token",
    "refresh_token",
    "accessToken",
    "refreshToken",
    "$wbEncrypted",
    "jwt",
    "personal_token",
    "personalToken",
    "api_key",
    "apiKey",
];

/// 导出勾选：每个 scope 的每个分区（三态），外加是否含凭据。
///
/// 字段名用 **camelCase**（前端约定），`scopes` 的键是 scope 字符串（`wb-cn` 等）。
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSelection {
    /// 逐 scope 的分区勾选；缺省（空表 / 缺某 scope）⇒ 该 scope **默认全选**（D14）。
    #[serde(default)]
    pub scopes: BTreeMap<String, ScopeSelection>,
    /// 是否包含明文凭据（D15：默认关）。
    #[serde(default)]
    pub includes_credentials: bool,
    /// `appSettings` 的 **localStorage 段**（语言 / 外观 / 紧凑模式 / 上次作用域，§7 #3）。
    ///
    /// 由**前端**取值传入；开机自启（OS）与更新代理（后端 `githubConfig`）由后端
    /// 从各自来源读（见 [`export_backup`]）。
    #[serde(default)]
    pub app_settings: Option<Value>,
}

/// 单个 scope 的分区勾选（账号 / 配置 / 网关）。
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ScopeSelection {
    /// 账号分区。
    #[serde(default)]
    pub accounts: bool,
    /// 配置分区。
    #[serde(default)]
    pub config: bool,
    /// 网关分区。
    #[serde(default)]
    pub gateway: bool,
}

impl ScopeSelection {
    /// 该分区 id 是否被勾选（未知 id ⇒ `false`）。
    pub fn wants(&self, section_id: &str) -> bool {
        match section_id {
            "accounts" => self.accounts,
            "config" => self.config,
            "gateway" => self.gateway,
            _ => false,
        }
    }
}

/// ★ 验收搜索：把文本当**纯文本**搜 [`CREDENTIAL_KEYS`] ⇒ 命中即返回该键。
///
/// 与导出剥离**共用**同一常量；`None` = 不含任何凭据键（可证伪断言成立）。
pub fn contains_credential_key(text: &str) -> Option<&'static str> {
    CREDENTIAL_KEYS
        .iter()
        .copied()
        .find(|key| text.contains(key))
}

/// 解析 envelope（fail-closed）：`kind` / `formatVersion` 逐个校验。
///
/// ## 校验顺序（每一步失败即 `Err`，**不尽力解析**）
///
/// 1. 非空、合法 JSON、是对象；
/// 2. `kind == "buddy-switch-backup"`（缺 / 不匹配 ⇒ 拒绝，防误导入任意 JSON）；
/// 3. `formatVersion` 存在；`> 上限` ⇒ 拒绝 + 提示升级（fail-closed）；
///    `< 当前` ⇒ 走 [`migrate_envelope`] 逐版升级；
/// 4. `scopes`（若有）必须是对象。
///
/// ## ⚠️ 为什么不在这里拒绝未知 scope
///
/// §1.6 要求「未知 scope ⇒ **该分区**整体拒绝并报错，**其余已知 scope 照常**」
/// （部分失败态）。若解析阶段就对未知 scope 硬失败，整份文件都会导不进 —— 与 §1.6
/// 冲突。因此未知 scope 的**逐分区**拒绝交给导入编排（T02）：它用 [`unknown_scope_keys`]
/// / [`resolve_scope_key`] 逐个键判定，已知的照常、未知的记为该分区失败。
pub fn parse_envelope(text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        return Err("文件内容为空".to_string());
    }
    let value: Value =
        serde_json::from_str(text).map_err(|error| format!("文件不是合法的 JSON：{error}"))?;
    let Some(object) = value.as_object() else {
        return Err("备份文件应为 JSON 对象（含 kind / formatVersion / scopes）".to_string());
    };

    match object.get("kind").and_then(Value::as_str) {
        Some(kind) if kind == BACKUP_KIND => {}
        Some(other) => {
            return Err(format!(
                "不是本应用的备份文件（kind = {other}），已拒绝导入。"
            ))
        }
        None => return Err("备份文件缺少 kind 字段，无法确认来源，已拒绝导入。".to_string()),
    }

    let version = object
        .get("formatVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| "备份文件缺少 formatVersion 字段".to_string())? as u32;
    if version > SUPPORTED_FORMAT_VERSION {
        return Err(format!(
            "备份文件版本为 {version}，高于本应用支持的 {SUPPORTED_FORMAT_VERSION}；\
             请先升级应用再导入（不会尽力解析未知版本）。"
        ));
    }

    let value = if version < SUPPORTED_FORMAT_VERSION {
        migrate_envelope(value, version)?
    } else {
        value
    };

    if let Some(scopes) = value.get("scopes") {
        if !scopes.is_object() {
            return Err("备份文件的 scopes 字段应为对象".to_string());
        }
    }

    Ok(value)
}

/// ★ 版本迁移入口（§7 #8）：本期**只处理 v1**。
///
/// 当前只有 v1、**无历史版本可迁**；`from == SUPPORTED_FORMAT_VERSION` 时原样返回。
/// 真出现 v2 时在 `match` 里补一支，**不空转**（不写「暂无迁移」的死分支）。
pub fn migrate_envelope(value: Value, from: u32) -> Result<Value, String> {
    match from {
        v if v == SUPPORTED_FORMAT_VERSION => Ok(value),
        _ => Err(format!(
            "暂不支持从版本 {from} 迁移备份文件（当前契约版本 {SUPPORTED_FORMAT_VERSION}）。"
        )),
    }
}

/// 解析单个 scope 键（fail-closed）；未知 ⇒ 可读 `Err`（导入编排逐分区判定用）。
pub fn resolve_scope_key(key: &str) -> Result<Scope, String> {
    Scope::parse(key).map_err(|error| error.message())
}

/// 列出 envelope 里**无法解析**的 scope 键（导入编排据此「该分区整体拒绝」）。
pub fn unknown_scope_keys(envelope: &Value) -> Vec<String> {
    let Some(scopes) = envelope.get("scopes").and_then(Value::as_object) else {
        return vec![];
    };
    scopes
        .keys()
        .filter(|key| Scope::parse(key).is_err())
        .cloned()
        .collect()
}

/// ★ 导出：遍历 `SCOPES` 组装 envelope；`includesCredentials=false` 时按
/// [`CREDENTIAL_KEYS`] 剥离凭据。
///
/// - **按 scope 分组**（不是按平台）：加平台 / 区域时备份**自动覆盖，代码零改动**（§1.11）；
/// - **分区表驱动**：分区勾选来自 [`backup_sections`]，加类型 = 加一行；
/// - **凭据剥离**：`strip_credentials` 递归剔除 [`CREDENTIAL_KEYS`] + 信封对象；
///   代理 URL 的 `user:pass@` 也一并剥离（与账号凭据同一条红线）。
pub fn export_backup(selection: &BackupSelection) -> Result<Value, String> {
    let op = crate::modules::operation_log::Operation::start("backup-export", "global");
    let result = export_backup_inner(selection, &op);
    match &result {
        Ok(_) => op.finish("ok"),
        Err(error) => op.fail("failed", error),
    }
    result
}

fn export_backup_inner(
    selection: &BackupSelection,
    op: &crate::modules::operation_log::Operation,
) -> Result<Value, String> {
    op.stage("build_envelope");
    let mut envelope = build_envelope(selection, selection.includes_credentials)?;

    // ★ 凭据红线：递归剥离凭据键（含信封）。`includesCredentials=true` 时保留明文凭据，
    //   但**信封照旧剥离**（换机解不开，无搬运价值，§1.3）。
    op.stage("strip_credentials");
    strip_credentials(&mut envelope, selection.includes_credentials);
    // ★ 本机状态红线：设备绑定（`device_bindings`）**永不**进导出文件 —— 它是
    //   「这台机器的 iCube deviceId」，跟着账号走会让接收方拿本机的设备身份续期。
    //   本地快照（`snapshot_before_import` / `auto_backup`）不经过本函数，故快照仍保真。
    op.stage("strip_local_state");
    strip_local_state(&mut envelope);

    Ok(envelope)
}

/// 剥掉**只对本机有意义**的状态（当前只有 Trae 账号分区上的 `deviceBindings`）。
///
/// ## 为什么与 `strip_credentials` 分开
///
/// 两者的判据不同：凭据是「用户可选是否带走」（`includesCredentials`），而设备绑定
/// 是**本机身份**，没有「带走」的语义 —— 换一台机器它必然无效，带过去只会让对方的
/// 续期用错私钥（20403/20405）。所以它无条件剥离，不受开关影响。
///
/// 分区载荷可能是裸数组（WB / Qoder / 旧备份）⇒ 无 `deviceBindings` 可剥，直接跳过。
fn strip_local_state(envelope: &mut Value) {
    let Some(scopes) = envelope.get_mut("scopes").and_then(Value::as_object_mut) else {
        return;
    };
    for scope_value in scopes.values_mut() {
        if let Some(accounts) = scope_value
            .get_mut("accounts")
            .and_then(Value::as_object_mut)
        {
            accounts.remove("deviceBindings");
        }
    }
}

/// 快照 / 导出组装时读取账号分区的策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AccountReadMode {
    /// 账号库不可读 ⇒ 整份 envelope 构建失败（导出与自动备份用：绝不产出「账号为空」的文件）。
    Strict,
    /// 账号库不可读 ⇒ 跳过该作用域的 `accounts` 分区（导入 / 恢复前的补偿快照用：
    /// 不因本机损坏阻断恢复，也不写空数组，避免回滚时用空账号覆盖已恢复的数据）。
    SkipUnreadable,
}

/// 组装 envelope（**不剥离**凭据）：导出与本地快照共用同一组装逻辑。
///
/// - **按 scope 分组**（不是按平台）：加平台 / 区域时备份**自动覆盖，代码零改动**（§1.11）；
/// - **分区表驱动**：分区勾选来自 [`backup_sections`]，加类型 = 加一行；
/// - ⚠️ **不在此剥离凭据**：剥离由调用方决定（导出剥离、本地快照不剥离）—— 若把剥离写进
///   组装，本地快照就无法「全量保真」，撤销导入会丢账号 token。
fn build_envelope(
    selection: &BackupSelection,
    includes_credentials: bool,
) -> Result<Value, String> {
    build_envelope_with_accounts(selection, includes_credentials, AccountReadMode::Strict)
}

fn build_envelope_with_accounts(
    selection: &BackupSelection,
    includes_credentials: bool,
    account_mode: AccountReadMode,
) -> Result<Value, String> {
    let mut scopes = serde_json::Map::new();
    for scope in Scope::all() {
        let scope_selection = selection.scopes.get(scope.as_str());
        let mut scope_object = serde_json::Map::new();
        for spec in backup_sections() {
            // 未提供该作用域的选择 ⇒ 默认全选（D14）；提供了则按分区勾选。
            let wanted = match scope_selection {
                Some(sel) => sel.wants(spec.id),
                None => true,
            };
            if !wanted {
                continue;
            }
            let value = match (spec.read)(scope) {
                Ok(value) => value,
                // 只有补偿快照走这里：跳过不可读账号分区（不写空数组），让恢复 / 导入继续。
                Err(_)
                    if account_mode == AccountReadMode::SkipUnreadable && spec.id == "accounts" =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            };
            scope_object.insert(spec.id.to_string(), value);
        }
        scopes.insert(scope.as_str().to_string(), Value::Object(scope_object));
    }

    let app_settings = build_app_settings(selection.app_settings.as_ref());

    Ok(json!({
        "kind": BACKUP_KIND,
        "formatVersion": SUPPORTED_FORMAT_VERSION,
        "appVersion": env!("CARGO_PKG_VERSION"),
        "exportedAt": now_rfc3339(),
        "includesCredentials": includes_credentials,
        "scopes": Value::Object(scopes),
        "appSettings": app_settings,
    }))
}

/// 组装 `appSettings`：前端 localStorage 段（传入）+ 后端来源（更新代理）。
///
/// - 前端段：语言 / 外观 / 紧凑模式 / 上次作用域（§7 #3）；
/// - 后端段：更新代理（`githubConfig.proxy`）—— ⚠️ 可能形如 `http://user:pass@host`
///   （代理认证）⇒ 命中即按同一红线剥离；
/// - 开机自启（OS）由宿主读入（T03），core 读不到，保持前端传入值。
fn build_app_settings(frontend_segment: Option<&Value>) -> Value {
    let mut settings = match frontend_segment {
        Some(Value::Object(map)) => map.clone(),
        _ => serde_json::Map::new(),
    };

    // 后端来源：更新代理。后端是**权威来源**（前端段即便带同名键也会被覆盖）。
    let github = update::load_github_config();
    if let Some(proxy) = github.get("proxy").and_then(Value::as_str) {
        if !proxy.trim().is_empty() {
            settings.insert("updateProxy".to_string(), json!(proxy));
        }
    }

    let mut value = Value::Object(settings);
    // ★ 代理 URL 可能内嵌 `user:pass@`（代理认证）⇒ 与账号凭据同一条红线，一并剥离。
    redact_url_userinfo_in(&mut value);
    value
}

// ---------------------------------------------------------------------------
// 导入：预览（安全阀）→ 快照（D18）→ 合并 → 汇总（部分失败态）
// ---------------------------------------------------------------------------

/// 全选 selection（4 作用域 × 3 分区 + 含凭据）：本地快照 / 定时备份用。
///
/// ⚠️ `includes_credentials = true`：本地快照必须**全量保真**（撤销导入要还原 token）。
fn full_selection() -> BackupSelection {
    BackupSelection {
        includes_credentials: true,
        ..Default::default()
    }
}

/// ★ 导入**预览**（**只读、不写盘** —— 安全阀，§1.7）。
///
/// - 头部：`formatVersion` / `exportedAt` / `includesCredentials`（对应断言「预览显示契约版本」）；
/// - 逐 scope：新增 / 覆盖 / 跳过 / 冲突 计数（在本地数据的**副本**上 dry-run 合并得到）；
/// - 配置：列出**将被覆盖**的配置项（签到 / 旅行 / 轮换 / 切换）；
/// - 不含凭据 ⇒ 统计「需重新登录」的账号数（断言）。
///
/// ⚠️ **不写盘**：`merge` 只作用于 `read` 出来的一份副本、随即丢弃；没有任何 `write` 调用。
/// 预览（**全选**口径）：等价于「导出时全勾、不限定 scope」。
///
/// 保留这个签名给测试与旧调用方；宿主应使用 [`preview_import_backup_for`]，
/// 把用户当前的分区 / scope 选择一并传进来。
pub fn preview_import_backup(text: &str, policy: ConflictPolicy) -> Result<Value, String> {
    preview_import_backup_for(text, policy, &BackupSelection::default(), &[])
}

/// ★ 导入**预览**（按用户选择，**只读、不写盘** —— 安全阀，§1.7）。
///
/// `selection` / `only_scopes` 与 [`import_backup`] **同一口径**：预览只检查
/// 用户真正要导入的分区。完整备份里若有未勾选分区的本地文件损坏，预览不该整体
/// 报错——否则用户连「只导账号」都开始不了，而真实导入本来就会跳过那个分区。
pub fn preview_import_backup_for(
    text: &str,
    policy: ConflictPolicy,
    selection: &BackupSelection,
    only_scopes: &[String],
) -> Result<Value, String> {
    let envelope = parse_envelope(text)?;
    let format_version = envelope
        .get("formatVersion")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let exported_at = envelope
        .get("exportedAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let includes_credentials = envelope
        .get("includesCredentials")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut rows: Vec<Value> = Vec::new();
    let mut need_relogin = 0usize;
    let mut config_overwrites: Vec<String> = Vec::new();

    for (scope_key, scope_value) in envelope_scopes(&envelope) {
        // 「只重试失败项」/ 只导选定 scope：与导入同一条过滤，避免预览与导入分叉。
        if !only_scopes.is_empty() && !only_scopes.iter().any(|key| key == &scope_key) {
            continue;
        }
        // 未知 scope ⇒ 该行标记为**拒绝**（fail-closed；不静默跳过、不回落，§1.6）。
        let scope = match resolve_scope_key(&scope_key) {
            Ok(scope) => scope,
            Err(error) => {
                rows.push(json!({
                    "scope": scope_key,
                    "added": 0, "overwritten": 0, "skipped": 0, "conflicts": 0,
                    "rejected": true,
                    "error": error,
                }));
                continue;
            }
        };
        let mut counts = SectionCounts::default();
        for spec in backup_sections() {
            // 未勾选的分区不检查、不计数：本地文件坏了也不该拦住「只导账号」。
            if !wanted_section(selection, &scope_key, spec.id) {
                continue;
            }
            let Some(incoming) = scope_value.get(spec.id) else {
                continue;
            };
            // ★ 预览与导入必须**同一判据**（2026-12-09 审查 F1）：导入在锁内用
            //   `read_json_file_for_merge` 读，本地文件损坏 ⇒ 该分区失败。预览若继续按
            //   「空文件」计数，就是在承诺一件不会发生的事。这里提前报同一个错，
            //   错误信息直接告诉用户「修复或删除哪个文件」。
            ensure_section_files_readable(scope, spec.id, incoming)?;
            // 只读本地（**不写盘**）；在副本上 dry-run 合并。
            let mut local = (spec.read)(scope)?;
            if spec.id == "config" {
                config_overwrites.extend(overwritten_config_keys(&local, incoming, policy));
            }
            if spec.id == "accounts" {
                need_relogin += count_needs_relogin(incoming);
            }
            // ★ 网关预览必须复用实际导入的「空值跳过 + 无落盘文件的子项忽略」规则
            //   （2026-12-09 复核 P2）：正常备份里的 `models: null` 导入会跳过，
            //   直接交给 `merge_object_section` 会被计成「新增」。
            let section = if spec.id == "gateway" {
                let effective = gateway_preview_payload(scope, incoming)?;
                (spec.merge)(scope, &mut local, &effective, policy)
            } else {
                (spec.merge)(scope, &mut local, incoming, policy)
            };
            counts.added += section.added;
            counts.overwritten += section.overwritten;
            counts.skipped += section.skipped;
            counts.conflicts += section.conflicts;
        }
        rows.push(json!({
            "scope": scope_key,
            "added": counts.added,
            "overwritten": counts.overwritten,
            "skipped": counts.skipped,
            "conflicts": counts.conflicts,
            "rejected": false,
        }));
    }

    config_overwrites.sort();
    config_overwrites.dedup();

    Ok(json!({
        "formatVersion": format_version,
        "exportedAt": exported_at,
        "includesCredentials": includes_credentials,
        "scopes": rows,
        "configOverwrites": config_overwrites,
        "needRelogin": need_relogin,
    }))
}

/// ★ 导入：**先快照**（D18，强制）→ 逐 scope 合并 → 汇总（含失败项，供「重试」）。
///
/// 默认冲突策略是 [`ConflictPolicy::KeepLocal`]（D16）⇒ 同一文件连导两次，第二次
/// 全部「跳过」（**幂等**，§1.5）。
///
/// 逐 scope 独立：某个作用域合并失败（写入异常 / 来件形状不合法）⇒ 计入 `failed`，
/// **其余已知作用域照常**（部分失败态，§3.6）。
///
/// ## ★ `only_scopes` = 「只重试失败项」（C1）
///
/// 失败单元就是 **scope**（见上方逐 scope 事务），所以重试的最小 honest 粒度是 scope：
/// 传上次返回的 `retryableScopes` 回来即可**只重跑失败分区**，不碰已成功的分区
/// （不再整份重来、也不再弹文件选择器）。
///
/// - 空 ⇒ 全量导入（首次导入 / 恢复自动备份都走这里）。
/// - 非空 ⇒ **只处理列出的 scope**，其余**连读都不读**（不是「读了再跳过」），
///   因此重试不会因为已成功分区的形状异常而再次失败。
/// - 重试同样**先快照**：重试也是写操作，必须可撤销（D18 不因重试而豁免）。
///
/// ⚠️ 重试**不是事务回滚**：一个 scope 内 3 个 section 共用一个 `Result`，若第 2 个
/// section 写失败，第 1 个**已经落盘**。重试该 scope 时，已落盘的 section 在
/// `KeepLocal` 下计为「跳过」⇒ 结果依然收敛，且不会丢数据。
pub fn import_backup(
    text: &str,
    policy: ConflictPolicy,
    selection: &BackupSelection,
    only_scopes: &[String],
) -> Result<Value, String> {
    let op = crate::modules::operation_log::Operation::start("backup-import", "global");
    let result = import_backup_inner(text, policy, selection, only_scopes, &op);
    match &result {
        // 有分区失败时是 `partial`：调用方据此区分「全成功」与「部分成功」。
        Ok(value) if value.get("failed").and_then(Value::as_u64).unwrap_or(0) > 0 => {
            /* ★ 分区失败必须留下 **ERROR** 级日志（2026-12-09 复核 P2）。
            诊断包的 `recentErrors` 只读 ERROR：此前这里只 `finish("partial")`（INFO），
            配置 / 网关分区写失败时没有任何原因可查 —— 全部失败也一样。
            保留 `result=partial` 的汇总语义，同时带上失败作用域与具体错误。 */
            op.fail("partial", &partial_failure_summary(value))
        }
        Ok(_) => op.finish("ok"),
        Err(error) => op.fail("failed", error),
    }
    result
}

/// 部分失败的分区摘要（`scope: error` 逐条拼接），供操作日志的 ERROR 行使用。
///
/// 只取 `perScope` 里带 `error` 的行：未知 scope 与合并失败都已写入该字段，
/// 两类失败单元都不会漏。`operation_log::fail` 另有 400 字符上限，这里不再截断。
fn partial_failure_summary(value: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(rows) = value.get("perScope").and_then(Value::as_array) {
        for row in rows {
            let (Some(scope), Some(error)) = (
                row.get("scope").and_then(Value::as_str),
                row.get("error").and_then(Value::as_str),
            ) else {
                continue;
            };
            parts.push(format!("{scope}: {error}"));
        }
    }
    if parts.is_empty() {
        // 形状异常兜底：宁可给一句「没有具体原因」，也不能静默当成全成功。
        return "部分分区失败（汇总未给出具体原因）".to_string();
    }
    format!("{} 个作用域失败 — {}", parts.len(), parts.join("；"))
}

fn import_backup_inner(
    text: &str,
    policy: ConflictPolicy,
    selection: &BackupSelection,
    only_scopes: &[String],
    op: &crate::modules::operation_log::Operation,
) -> Result<Value, String> {
    op.stage("parse_envelope");
    let envelope = parse_envelope(text)?;

    // ★ 导入前强制快照（D18，不可关）：UI 才敢承诺「可撤销」（§2.5 第 3 条）。
    op.stage("snapshot_before_import");
    let snapshot_path = snapshot_before_import()?;

    // `appSettings` 的**后端来源**：更新代理（前端 localStorage 段由前端负责，§7 #3）。
    op.stage("restore_update_proxy");
    restore_update_proxy(&envelope);

    op.stage("import_scopes");

    let mut per_scope: Vec<Value> = Vec::new();
    let mut retryable_scopes: Vec<String> = Vec::new();
    let mut failed = 0usize;

    for (scope_key, scope_value) in envelope_scopes(&envelope) {
        // 「只重试失败项」：不在名单里的 scope **整段跳过**（含未知 scope —— 重试
        // 一个键名非法的分区没有意义，它不是「暂时失败」而是「永远无法导入」）。
        if !only_scopes.is_empty() && !only_scopes.iter().any(|key| key == &scope_key) {
            continue;
        }

        // 未知 scope ⇒ **该分区整体拒绝并报错**（不静默跳过、不回落，§1.6）；其余照常。
        let scope = match resolve_scope_key(&scope_key) {
            Ok(scope) => scope,
            Err(error) => {
                failed += 1;
                // ⚠️ **不可重试**：键名非法是来件的结构性缺陷，重试同一个文件必然
                // 再失败一次。此前这里与合并失败一样 `retryable += 1`，导致前端把
                // 「重试必然失败」的分区也塞进重试名单（假出口）。
                per_scope.push(json!({
                    "scope": scope_key,
                    "added": 0, "overwritten": 0, "skipped": 0, "conflicts": 0,
                    "error": error,
                    "retryable": false,
                }));
                continue;
            }
        };

        // 逐 scope 事务：读 → 合并 → 写。任一步失败 ⇒ 该 scope 计入失败，不影响其余 scope。
        //
        // ★ 账号分区走 `merge_commit`（同一段账号事务），配置 / 网关走三步（各自独立文件）。
        let merged: Result<SectionCounts, String> = (|| {
            let mut counts = SectionCounts::default();
            for spec in backup_sections() {
                let Some(incoming) = scope_value.get(spec.id) else {
                    continue;
                };
                if !wanted_section(selection, &scope_key, spec.id) {
                    continue;
                }
                let section = match spec.merge_commit {
                    // ★ 读 → 合并 → 写在**同一个账号事务**里：否则并发的令牌刷新
                    //   会被本次整库写回覆盖（2026-12-05 安全审计 P1）。
                    Some(commit) => commit(scope, incoming, policy)?,
                    None => {
                        let mut local = (spec.read)(scope)?;
                        let section = (spec.merge)(scope, &mut local, incoming, policy);
                        (spec.write)(scope, &local)?;
                        section
                    }
                };
                counts.added += section.added;
                counts.overwritten += section.overwritten;
                counts.skipped += section.skipped;
                counts.conflicts += section.conflicts;
            }
            Ok(counts)
        })();

        match merged {
            Ok(counts) => per_scope.push(json!({
                "scope": scope_key,
                "added": counts.added,
                "overwritten": counts.overwritten,
                "skipped": counts.skipped,
                "conflicts": counts.conflicts,
                "retryable": false,
            })),
            Err(error) => {
                failed += 1;
                // ★ 可重试（写入异常 / 形状不合法）：前端把这批 scope 原样传回即可
                // **只重试这些分区**，无需重新选文件。
                retryable_scopes.push(scope_key.clone());
                per_scope.push(json!({
                    "scope": scope_key,
                    "added": 0, "overwritten": 0, "skipped": 0, "conflicts": 0,
                    "error": error,
                    "retryable": true,
                }));
            }
        }
    }

    Ok(json!({
        "perScope": per_scope,
        "failed": failed,
        // 与 `retryableScopes` 同义（前端读后者即可拿到要回传的具体 id）。
        "retryable": retryable_scopes.len(),
        "retryableScopes": retryable_scopes,
        "snapshotPath": snapshot_path,
    }))
}

// ---------------------------------------------------------------------------
// 快照 / 定时备份 / 恢复（D17 / D18）
// ---------------------------------------------------------------------------

/// ★ 导入前强制快照（D18，**不可关**）：把**当前全量**写入 `backup_dir()`，返回快照路径。
///
/// 快照**全量保真**（含凭据与加密信封）：它是「撤销导入」的依据，且只落在本机 —— 与
/// 「导出给他人」（剥离凭据）不同。写入后按 [`config::AUTO_BACKUP_KEEP`] 清理最旧备份。
///
/// ★ **补偿快照跳过不可读账号分区**：走 [`AccountReadMode::SkipUnreadable`] —— 某作用域
/// 账号库损坏 / 为空白时省略该作用域的 `accounts` 分区（**不写空数组**），让导入 / 恢复
/// 在损坏场景下仍能进行（否则备份安全网的恢复入口会被整体阻断，且回滚空快照会覆盖已恢复
/// 的账号）。自动备份仍走严格读，读取失败即中止，绝不产生「账号为空」的备份。
pub fn snapshot_before_import() -> Result<String, String> {
    let envelope =
        build_envelope_with_accounts(&full_selection(), true, AccountReadMode::SkipUnreadable)?;
    // ★ 先**占名**再写内容：`exists()` 探测与写入之间还有一个窗口，两个进程
    //   （桌面端 + WebUI）同时导入时都会探到「这个名字空着」，后写者覆盖先写者 ——
    //   最初那个恢复点（唯一能撤销第一次导入的依据）永久消失。
    //   `create_new` 是**原子**的「占名」：谁创建成功谁拥有这个名字。
    let path = claim_pre_import_snapshot_path()?;
    write_envelope_file(&path, &envelope)?;
    config::prune_managed_backups(config::AUTO_BACKUP_KEEP);
    Ok(path.to_string_lossy().into_owned())
}

/// ★ 取一个**由本次调用独占**的导入前快照路径（`pre-import-<stamp>[-n].json`）。
///
/// ## 为什么不能只用秒级时间戳（2026-12-05 安全审计 P2）
///
/// 同一秒内连做两次导入（或「导入 → 立刻恢复」）时，两次快照会**同名**：第二次把第一次
/// 写的文件覆盖掉 ⇒ 最初那个恢复点（唯一能撤销第一次导入的依据）**永久消失**。
/// 文件名冲突不该是「数据丢失」的理由，所以：
///
/// 1. 时间戳精确到毫秒（先让同名概率接近 0）；
/// 2. 仍然探测 + 追加序号（极端情况 / 时钟回拨也保证唯一）。
///
/// ## 为什么是 `create_new` 而不是 `exists()`（同一条审计的收尾）
///
/// 「探测到不存在 → 稍后写入」是**两段**动作：两个进程可以同时探测到同一个空名，
/// 然后先后写同一个文件 —— 第二份把第一份覆盖，恢复点照样消失（只是窗口从「一秒」
/// 缩到「几毫秒」）。`OpenOptions::create_new` 把「探测 + 占名」合成一次**原子**系统
/// 调用：失败者拿到 `AlreadyExists`，换下一个序号重试，永远不会撞车。
///
/// 占名后留下一个**空文件**，随即被 [`write_envelope_file`] 的原子写覆盖。即使进程
/// 恰在两步之间崩溃，残留的也只是一个空 `.json`（恢复时会明确报「解析失败」），
/// 不会伪装成一份「可用但内容错误」的备份。
fn claim_pre_import_snapshot_path() -> Result<std::path::PathBuf, String> {
    let dir = config::backup_dir();
    config::ensure_private_dir(&dir).map_err(|error| format!("创建备份目录失败：{error}"))?;
    claim_snapshot_path(&dir, &now_compact_stamp())
}

/// [`claim_pre_import_snapshot_path`] 的**可注入时间戳**版本（测试用固定 stamp 打并发）。
///
/// `create_new` 是**原子**的「占名」：并发调用必然有一个拿到 `AlreadyExists` 并换下一个
/// 序号，因此「两个进程拿到同一个名字」在结构上不可能。
fn claim_snapshot_path(dir: &std::path::Path, stamp: &str) -> Result<std::path::PathBuf, String> {
    // 上界只是防御「目录里有几万个同名文件」的病态情形；正常路径第一次就成功。
    for index in 0..64 {
        let name = if index == 0 {
            config::pre_import_snapshot_file_name(stamp)
        } else {
            format!("{}{stamp}-{index}.json", config::PRE_IMPORT_SNAPSHOT_PREFIX)
        };
        let candidate = dir.join(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(_) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "创建导入前快照失败（{}）：{error}",
                    candidate.display()
                ))
            }
        }
    }
    Err("创建导入前快照失败：同名文件过多，请清理备份目录后重试".to_string())
}

/// 定时自动备份（D17）：每日一份、保留最近 7 份、写 `backup_dir()`。
///
/// **幂等**：当日文件已存在 ⇒ 直接返回（不重复产生、不重复读全量）。
/// **是否启用由宿主决定**（`config::is_auto_backup_enabled()`：默认开、可在设置里关掉，
/// §7 #7）—— 本函数只负责「产生一份全量快照」。
///
/// ★ **读取失败即中止**：`build_envelope` 里的账号分区是严格读；账号库损坏 / 读取失败
/// 会在**写盘前**返回 `Err`，绝不产生一份「账号为空」的自动备份（否则之后恢复它会
/// 清空原本正常的账号库）。
pub fn auto_backup() -> Result<String, String> {
    let date = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let path = config::backup_dir().join(config::auto_backup_file_name(&date));
    if path.exists() {
        return Ok(path.to_string_lossy().into_owned());
    }
    // 实际尝试备份时才记操作日志（幂等命中不产生噪声）；失败写入 ERROR，
    // 让诊断包 recentErrors / 运行日志能看到「自动备份为何中止」。
    let op = crate::modules::operation_log::Operation::start("backup-auto", "global");
    let result = auto_backup_inner(path, &op);
    match &result {
        Ok(_) => op.finish("ok"),
        Err(error) => op.fail("failed", error),
    }
    result
}

fn auto_backup_inner(
    path: std::path::PathBuf,
    op: &crate::modules::operation_log::Operation,
) -> Result<String, String> {
    op.stage("build_envelope");
    let envelope = build_envelope(&full_selection(), true)?;
    op.stage("write_snapshot");
    write_envelope_file(&path, &envelope)?;
    config::prune_managed_backups(config::AUTO_BACKUP_KEEP);
    Ok(path.to_string_lossy().into_owned())
}

/// 列出保留集里的自动备份 / 导入前快照（**最新在前**）。
pub fn list_auto_backups() -> Result<Value, String> {
    let items: Vec<Value> = config::managed_backup_files()
        .into_iter()
        .rev()
        .map(|path| backup_file_entry(&path))
        .collect();
    Ok(json!({ "backups": items }))
}

/// 从自动备份 / 导入前快照**恢复**（**整份替换**，不是合并）。
///
/// 恢复本身也**先快照**（见 [`restore_backup_text`]）⇒ 恢复动作可撤销；且只有**受管**备份
/// （自动备份 / 导入前快照，且是裸文件名）可被恢复 —— 恢复入口不得被用来读任意文件。
pub fn restore_auto_backup(file_name: &str) -> Result<Value, String> {
    restore_auto_backup_for(file_name, &[])
}

/// 从受管备份恢复，`only_scopes` 非空时**只恢复列出的作用域**（「重试失败项」）。
///
/// 与 [`import_backup`] 的 `only_scopes` 同一口径：重试不能回退到别的文件，也不能把
/// 已成功的 scope 再跑一遍。
pub fn restore_auto_backup_for(file_name: &str, only_scopes: &[String]) -> Result<Value, String> {
    let path = resolve_managed_backup_path(file_name)?;
    let text =
        std::fs::read_to_string(&path).map_err(|error| format!("读取备份文件失败：{error}"))?;
    restore_backup_text_for(&text, only_scopes)
}

/// ★ 恢复：**把备份里有的分区整份替换成本地现状**（不是合并）。
///
/// ## 为什么不能复用 [`import_backup`]（2026-12-05 安全审计 P1）
///
/// 导入是**合并**语义（`Overwrite` 也只覆盖同名键）。用它做「恢复」时：
///
/// ```text
/// 本地 A → 导入 B（合并后 A+B）→ 恢复导入前快照（快照里只有 A）
/// ⇒ 合并结果仍是 A+B：B 一条都没被撤销
/// ```
///
/// 用户点「恢复」的预期是「回到那个时刻」，不是「把旧记录盖在新记录上」。故恢复走
/// `replace_commit` / `write` **直写**：备份里没有的本地记录**会消失**，这正是「撤销导入」。
///
/// ## 仍然先快照
///
/// 恢复也是写操作，必须可撤销（D18 不因「它本身是恢复」而豁免）—— 否则恢复到一份更旧的
/// 备份后，中间那段状态就再也回不去了。
///
/// ## 计数口径
///
/// 整份替换没有「新增 / 跳过」：写入的条目一律计入 `overwritten`（配置 / 网关按顶层键数）。
/// 返回体带 `"mode": "replace"`，前端可据此区分「撤销」与「合并导入」。
pub fn restore_backup_text(text: &str) -> Result<Value, String> {
    restore_backup_text_for(text, &[])
}

/// [`restore_backup_text`] 的 `only_scopes` 版本（「只重试失败项」）。
///
/// 与 [`import_backup`] 同一条过滤：不在名单里的 scope **整段跳过**（连读都不读），
/// 因此重试不会重新处理已成功的分区，也不会因为别处损坏再次失败。
pub fn restore_backup_text_for(text: &str, only_scopes: &[String]) -> Result<Value, String> {
    let envelope = parse_envelope(text)?;

    // ★ 恢复前强制快照（与导入同一条铁律）：恢复本身也要可撤销。
    let snapshot_path = snapshot_before_import()?;
    restore_update_proxy(&envelope);

    let mut per_scope: Vec<Value> = Vec::new();
    let mut retryable_scopes: Vec<String> = Vec::new();
    let mut failed = 0usize;

    for (scope_key, scope_value) in envelope_scopes(&envelope) {
        if !only_scopes.is_empty() && !only_scopes.iter().any(|key| key == &scope_key) {
            continue;
        }
        // 未知 scope ⇒ 该分区整体拒绝并报错（其余照常，§1.6），与导入同一口径。
        let scope = match resolve_scope_key(&scope_key) {
            Ok(scope) => scope,
            Err(error) => {
                failed += 1;
                per_scope.push(json!({
                    "scope": scope_key,
                    "added": 0, "overwritten": 0, "skipped": 0, "conflicts": 0,
                    "error": error,
                    "retryable": false,
                }));
                continue;
            }
        };

        let replaced: Result<SectionCounts, String> = (|| {
            let mut counts = SectionCounts::default();
            for spec in backup_sections() {
                let Some(incoming) = scope_value.get(spec.id) else {
                    continue;
                };
                let section = match spec.replace_commit {
                    // 账号分区：整份替换也要在账号事务内（写整库）。
                    Some(commit) => commit(scope, incoming)?,
                    // 配置 / 网关：`write` 只写来件里出现过的子项（`null` 跳过）。
                    None => {
                        (spec.write)(scope, incoming)?;
                        SectionCounts {
                            overwritten: section_entry_count(incoming),
                            ..Default::default()
                        }
                    }
                };
                counts.added += section.added;
                counts.overwritten += section.overwritten;
                counts.skipped += section.skipped;
                counts.conflicts += section.conflicts;
            }
            Ok(counts)
        })();

        match replaced {
            Ok(counts) => per_scope.push(json!({
                "scope": scope_key,
                "added": counts.added,
                "overwritten": counts.overwritten,
                "skipped": counts.skipped,
                "conflicts": counts.conflicts,
                "retryable": false,
            })),
            Err(error) => {
                failed += 1;
                retryable_scopes.push(scope_key.clone());
                per_scope.push(json!({
                    "scope": scope_key,
                    "added": 0, "overwritten": 0, "skipped": 0, "conflicts": 0,
                    "error": error,
                    "retryable": true,
                }));
            }
        }
    }

    Ok(json!({
        "mode": "replace",
        "perScope": per_scope,
        "failed": failed,
        "retryable": retryable_scopes.len(),
        "retryableScopes": retryable_scopes,
        "snapshotPath": snapshot_path,
    }))
}

/// 分区来件的条目数（数组 = 记录数；对象 = 顶层键数；其它 = 0）。
fn section_entry_count(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.len(),
        Value::Object(map) => map.len(),
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// 导入 / 快照辅助
// ---------------------------------------------------------------------------

/// envelope 的 `scopes` 段（缺 / 非对象 ⇒ 空）。
fn envelope_scopes(envelope: &Value) -> Vec<(String, Value)> {
    envelope
        .get("scopes")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// 该分区在本次导入里是否被选中（缺省 ⇒ 全选，D14）。
fn wanted_section(selection: &BackupSelection, scope_key: &str, section_id: &str) -> bool {
    match selection.scopes.get(scope_key) {
        Some(selected) => selected.wants(section_id),
        None => true,
    }
}

/// 把 envelope 的 `appSettings.updateProxy` 写回后端 `githubConfig.proxy`（§7 #3）。
///
/// 这是 `appSettings` 的**后端来源**：前端段（语言 / 外观 / 紧凑模式 / 上次作用域）由前端
/// 自行落 localStorage，core 不越权；更新代理是后端 `githubConfig` 里的字段，故在此回写。
///
/// **缺省即跳过**：来件没有 `updateProxy`（或为空串）⇒ 保持本地现值，不把代理清空。
fn restore_update_proxy(envelope: &Value) {
    let Some(proxy) = envelope
        .get("appSettings")
        .and_then(|settings| settings.get("updateProxy"))
        .and_then(Value::as_str)
    else {
        return;
    };
    if proxy.trim().is_empty() {
        return;
    }
    let mut config = update::load_github_config();
    if let Some(object) = config.as_object_mut() {
        object.insert("proxy".to_string(), json!(proxy));
    }
    let _ = update::save_github_config(&config);
}

/// 按策略列出「将被覆盖」的配置项（来件与本地都有的顶层键）。
///
/// 只在**覆盖类**策略下非空：`KeepLocal`（默认）下不覆盖任何配置项，列出来反而误导。
fn overwritten_config_keys(local: &Value, incoming: &Value, policy: ConflictPolicy) -> Vec<String> {
    if !matches!(policy, ConflictPolicy::Overwrite | ConflictPolicy::KeepBoth) {
        return Vec::new();
    }
    let (Some(local_map), Some(incoming_map)) = (local.as_object(), incoming.as_object()) else {
        return Vec::new();
    };
    incoming_map
        .keys()
        .filter(|key| local_map.contains_key(*key))
        .cloned()
        .collect()
}

/// 统计来件里「无明文凭据、导入后需重新登录」的账号数。
fn count_needs_relogin(incoming: &Value) -> usize {
    account_records(incoming)
        .iter()
        .filter(|item| record_needs_relogin(item))
        .count()
}

/// 分区载荷里的账号记录数组（**两种形状都认**：裸数组 / Trae 容器）。
///
/// 只认数组会让 Trae 的「需重新登录」统计恒为 0 —— 预览里那条提示消失，用户以为
/// 导入后不用重登，实际全部 401。
fn account_records(value: &Value) -> &[Value] {
    crate::modules::backup_sections::accounts_of(value)
}

/// 该账号记录是否**缺明文凭据**（WorkBuddy `access_token` / `refresh_token`，Trae `jwt`，
/// Qoder `personal_token`）。
///
/// 与 [`CREDENTIAL_KEYS`] 同源（取其中**承载实际令牌**的键）：命中任一非空串即视为
/// 「自带凭据」，否则导入后需重新登录。
fn record_needs_relogin(item: &Value) -> bool {
    !["access_token", "refresh_token", "jwt", "personal_token"]
        .iter()
        .any(|key| {
            item.get(*key)
                .and_then(Value::as_str)
                .map(|value| !value.trim().is_empty())
                .unwrap_or(false)
        })
}

/// 组装一条备份文件条目（文件名 / 路径 / 大小 / 修改时间 / 类别）。
fn backup_file_entry(path: &std::path::Path) -> Value {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_string();
    let meta = std::fs::metadata(path).ok();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified_at = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let kind = if name.starts_with(config::AUTO_BACKUP_PREFIX) {
        "auto"
    } else if name.starts_with(config::PRE_IMPORT_SNAPSHOT_PREFIX) {
        "preImport"
    } else {
        "other"
    };
    json!({
        "fileName": name,
        "path": path.to_string_lossy(),
        "sizeBytes": size,
        "modifiedAt": modified_at,
        "kind": kind,
    })
}

/// 把「文件名」解析成 `backup_dir()` 里的**受管**备份路径（**防目录穿越**）。
///
/// 只接受**裸文件名**（不含 `/`、`\`、`..`）且必须属于保留集（自动备份 / 导入前快照）。
/// 拒绝一切绝对路径 / 相对路径 / 越权文件名 —— 恢复入口不得被用来读任意文件。
fn resolve_managed_backup_path(file_name: &str) -> Result<std::path::PathBuf, String> {
    let name = file_name.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !config::is_managed_backup_name(name)
    {
        return Err("备份文件名不合法".to_string());
    }
    let path = config::backup_dir().join(name);
    if !path.is_file() {
        return Err(format!("备份文件不存在：{name}"));
    }
    Ok(path)
}

/// 原子写一份 envelope 到指定文件（自动建目录）。
fn write_envelope_file(path: &std::path::Path, envelope: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        // ★ 备份是**明文全量**（`snapshot_before_import` 刻意不剥凭据），目录必须 0700：
        //   否则同机其他用户能枚举出「这个用户在什么时候导出过账号」。
        config::ensure_private_dir(parent).map_err(|error| format!("创建备份目录失败：{error}"))?;
    }
    let text = serde_json::to_string_pretty(envelope).map_err(|error| error.to_string())?;
    config::atomic_write(path, &text).map_err(|error| format!("写入备份文件失败：{error}"))
}

/// 紧凑时间戳（UTC，**毫秒精度**，文件名安全）：`20261004T120000123Z`。
///
/// 秒级精度不够：同一秒内的两次导入会争同一个快照文件名（见
/// [`claim_pre_import_snapshot_path`]）。
fn now_compact_stamp() -> String {
    chrono::Utc::now().format("%Y%m%dT%H%M%S%3fZ").to_string()
}

/// 当前时间的 RFC 3339（UTC，秒精度）：`2026-10-01T14:00:00Z`。
fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

// ---------------------------------------------------------------------------
// ★ 凭据剥离（实现层）
// ---------------------------------------------------------------------------

/// 递归剥离凭据。
///
/// - **加密信封**（含 `$wbEncrypted` 的对象）：**一律**整体置 `null` —— 信封密钥在
///   客户端 OS 安全存储里，换机解不开，且 `envelope` 密文本身也是凭据载体（§1.3）；
/// - `include_credentials == false`：递归移除所有 [`CREDENTIAL_KEYS`] 键（**不是写成
///   `null`** —— 「文件里搜不到该键」才是可证伪断言）；
/// - `include_credentials == true`：保留明文凭据，仅剥离信封。
fn strip_credentials(value: &mut Value, include_credentials: bool) {
    match value {
        Value::Object(map) => {
            if map.contains_key("$wbEncrypted") {
                // 信封整体剥离（含密文 `envelope`）。
                *value = Value::Null;
                return;
            }
            if include_credentials {
                // 明文凭据保留；信封标记（保险）剔除。
                map.remove("$wbEncrypted");
            } else {
                for key in CREDENTIAL_KEYS {
                    map.remove(*key);
                }
            }
            for (_, child) in map.iter_mut() {
                strip_credentials(child, include_credentials);
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                strip_credentials(item, include_credentials);
            }
        }
        _ => {}
    }
}

/// 递归剥离字符串里的 URL 用户信息段（`user:pass@`）。
fn redact_url_userinfo_in(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (_, child) in map.iter_mut() {
                redact_url_userinfo_in(child);
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                redact_url_userinfo_in(item);
            }
        }
        Value::String(text) => {
            let redacted = redact_url_userinfo(text);
            if redacted != *text {
                *text = redacted;
            }
        }
        _ => {}
    }
}

/// 剥离 URL 里的 `user:pass@`（代理认证）。
///
/// 只处理 `scheme://` 之后、路径 / 查询 / 片段之前的 **authority** 段：该段若含 `@`，
/// `@` 之前即凭据。非 URL（无 `://`）或 authority 无 `@` ⇒ 原样返回。
fn redact_url_userinfo(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let after_scheme = scheme_end + 3;
    let rest = &url[after_scheme..];
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    match authority.rfind('@') {
        Some(at) => format!(
            "{}{}{}",
            &url[..after_scheme],
            &authority[at + 1..],
            &rest[authority_end..]
        ),
        None => url.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一条带**真实键**（snake_case）凭据 + 加密信封的账号记录。
    fn account_with_credentials() -> Value {
        json!({
            "id": "a1",
            "uid": "u1",
            "nickname": { "$wbEncrypted": 1, "envelope": "SECRET-ENVELOPE" },
            "access_token": "PLAIN-ACCESS",
            "refresh_token": "PLAIN-REFRESH",
            "auth_raw": { "accessToken": "NESTED-CAMEL", "refreshToken": "NESTED-CAMEL-R" },
            "createdAt": 1,
        })
    }

    /// ★★ 本用例即「可证伪断言」的实现层对照：剥离后搜 [`CREDENTIAL_KEYS`] ⇒ 0 命中。
    ///
    /// 覆盖**全部**键集，含 WorkBuddy（snake_case 明文 + 加密信封 + camelCase 嵌套）与
    /// **Trae（`jwt`）**—— 后者是设计文档键集**没覆盖到**、但真实存在于 Trae 账号库的凭据载体。
    ///
    /// 可证伪：把 `strip_credentials` 改成「不剥离」（或只剥离 camelCase），本用例立即变红。
    #[test]
    fn strip_credentials_removes_every_credential_key_recursively() {
        let mut value = json!({
            "accounts": [account_with_credentials()],
            // Trae 账号：凭据键是 `jwt`（`Cloud-IDE-JWT`）—— 必须同样被剥离，否则换机备份泄露。
            "trae": [{ "uid": "t1", "jwt": "PLAIN-JWT", "refresh_token": "T-REFRESH" }],
            // Qoder 账号：凭据是**长期** PAT（`pt-` 前缀），键名两套都要覆盖。
            "qoder": [{
                "uid": "q1",
                "personal_token": "pt-PLAIN-PAT",
                "meta": { "personalToken": "pt-NESTED-PAT" },
            }],
            // Trae 模块设置（`config` 分区）：旧版网关 Bearer Token 兼容保留为 `apiKey`。
            "traeSettings": {
                "proxyPort": 57892,
                "apiKey": "sk-trae-LEGACY-PLAIN",
                "nested": { "api_key": "sk-trae-LEGACY-SNAKE" },
            },
        });
        strip_credentials(&mut value, false);
        let text = serde_json::to_string(&value).unwrap();

        assert_eq!(
            contains_credential_key(&text),
            None,
            "剥离后仍能搜到凭据键：{text}"
        );
        // 非凭据字段必须**保留**（不能「无脑全清」）。
        assert_eq!(value["accounts"][0]["uid"], json!("u1"));
        assert_eq!(value["accounts"][0]["createdAt"], json!(1));
        assert_eq!(value["trae"][0]["uid"], json!("t1"));
        assert_eq!(value["qoder"][0]["uid"], json!("q1"));
        assert_eq!(value["traeSettings"]["proxyPort"], json!(57892));
        // 信封整体剥离 ⇒ nickname 为 null，密文不再出现。
        assert_eq!(value["accounts"][0]["nickname"], Value::Null);
        assert!(
            !text.contains("SECRET-ENVELOPE"),
            "信封密文不得残留：{text}"
        );
        assert!(!text.contains("PLAIN-ACCESS"), "明文 access_token 不得残留");
        assert!(!text.contains("PLAIN-JWT"), "Trae jwt 不得残留：{text}");
        assert!(
            !text.contains("PLAIN-PAT") && !text.contains("NESTED-PAT"),
            "Qoder PAT（长期令牌）不得残留：{text}"
        );
        assert!(
            !text.contains("LEGACY-PLAIN") && !text.contains("LEGACY-SNAKE"),
            "Trae 旧版 apiKey 不得残留：{text}"
        );
    }

    /// ★ 对照：**只搜 camelCase** 会漏掉 snake_case 明文 —— 证明「用错键集 = 假阴性」。
    #[test]
    fn camel_case_only_search_would_miss_snake_case_leak() {
        // 构造一份**故意没剥离**的文本（模拟「导出漏剥」的缺陷态）。
        let leaked = serde_json::to_string(&json!({
            "accounts": [{ "access_token": "PLAIN-ACCESS", "refresh_token": "PLAIN-REFRESH" }]
        }))
        .unwrap();
        // 旧判据（只搜 camelCase）⇒ 抓不到（假阴性）。
        assert!(
            !leaked.contains("accessToken"),
            "旧判据抓不到 snake_case 泄露"
        );
        // 新判据（CREDENTIAL_KEYS 含真实键）⇒ 抓到。
        assert_eq!(contains_credential_key(&leaked), Some("access_token"));
    }

    /// `includesCredentials=true`：保留明文凭据，但**信封照旧剥离**（§1.3）。
    #[test]
    fn include_credentials_keeps_plaintext_but_still_strips_envelope() {
        let mut value = json!({ "accounts": [account_with_credentials()] });
        strip_credentials(&mut value, true);
        let text = serde_json::to_string(&value).unwrap();
        assert_eq!(value["accounts"][0]["access_token"], json!("PLAIN-ACCESS"));
        assert_eq!(
            value["accounts"][0]["refresh_token"],
            json!("PLAIN-REFRESH")
        );
        assert_eq!(
            value["accounts"][0]["nickname"],
            Value::Null,
            "信封必须剥离"
        );
        assert!(!text.contains("$wbEncrypted"), "信封标记不得残留：{text}");
        assert!(!text.contains("SECRET-ENVELOPE"), "信封密文不得残留");
    }

    #[test]
    fn redact_url_userinfo_strips_proxy_credentials_only() {
        assert_eq!(
            redact_url_userinfo("http://user:pass@host:8080"),
            "http://host:8080"
        );
        assert_eq!(
            redact_url_userinfo("https://alice:secret@proxy.example.com/path?x=1"),
            "https://proxy.example.com/path?x=1"
        );
        // 无凭据 / 非 URL ⇒ 原样。
        assert_eq!(redact_url_userinfo("http://host:8080"), "http://host:8080");
        assert_eq!(
            redact_url_userinfo("socks5://127.0.0.1:1080"),
            "socks5://127.0.0.1:1080"
        );
        assert_eq!(redact_url_userinfo("not a url"), "not a url");
    }

    #[test]
    fn redact_url_userinfo_in_walks_nested_strings() {
        let mut value = json!({
            "updateProxy": "http://user:pass@host:8080",
            "nested": { "list": ["http://a:b@c", "plain"] },
        });
        redact_url_userinfo_in(&mut value);
        assert_eq!(value["updateProxy"], json!("http://host:8080"));
        assert_eq!(value["nested"]["list"][0], json!("http://c"));
        assert_eq!(value["nested"]["list"][1], json!("plain"));
    }

    #[test]
    fn parse_envelope_rejects_missing_or_wrong_kind() {
        assert!(parse_envelope("").is_err());
        assert!(parse_envelope("not json").is_err());
        assert!(parse_envelope("[]").is_err());
        assert!(parse_envelope(r#"{"formatVersion":1}"#).is_err(), "缺 kind");
        let wrong = r#"{"kind":"something-else","formatVersion":1}"#;
        assert!(parse_envelope(wrong).is_err(), "kind 不匹配必须拒绝");
    }

    /// `formatVersion` 是唯一兼容依据：`> 上限` 拒绝 + 提示升级；缺 ⇒ 拒绝。
    #[test]
    fn parse_envelope_version_is_fail_closed() {
        assert!(
            parse_envelope(r#"{"kind":"buddy-switch-backup"}"#).is_err(),
            "缺版本"
        );
        let too_new = r#"{"kind":"buddy-switch-backup","formatVersion":2}"#;
        let error = parse_envelope(too_new).unwrap_err();
        assert!(error.contains("升级"), "应提示升级：{error}");

        let ok = parse_envelope(r#"{"kind":"buddy-switch-backup","formatVersion":1}"#);
        assert!(ok.is_ok());
    }

    /// ★ 边界：**损坏的备份文件**（非法 / 截断 / 非对象）⇒ 给出**可理解的错误**，不是崩溃。
    ///
    /// 用户可能把任意文件当备份选中（或文件被截断）⇒ 解析必须 fail-closed 且**错误可读**，
    /// 绝不 panic / 绝不尽力解析。
    #[test]
    fn parse_envelope_reports_readable_error_for_corrupted_file() {
        // 各类损坏形态：空 / 空白 / 截断 / 非法 JSON / 非对象标量。
        for broken in [
            "",
            "   ",
            "{",
            "{\"kind\":",
            "[1,2",
            "123",
            "null",
            "not json",
        ] {
            let error = parse_envelope(broken)
                .expect_err(&format!("损坏文件必须报错而不是崩溃：{broken:?}"));
            assert!(!error.is_empty(), "损坏文件必须给可读错误：{broken:?}");
        }
        // 错误信息应能让人看懂（指明 JSON 解析失败 / 内容为空 / 应为对象），而不是一句 panic。
        assert!(
            parse_envelope("{").unwrap_err().contains("JSON"),
            "非法 JSON 的错误应指明 JSON 解析失败"
        );
        assert!(
            parse_envelope("   ").unwrap_err().contains("空"),
            "空文件应提示内容为空"
        );
        assert!(
            parse_envelope("123").unwrap_err().contains("对象"),
            "非对象 JSON 应提示「应为对象」"
        );
    }

    #[test]
    fn migrate_envelope_only_handles_current_version() {
        let value = json!({"kind": BACKUP_KIND, "formatVersion": 1});
        assert_eq!(migrate_envelope(value.clone(), 1).unwrap(), value);
        assert!(
            migrate_envelope(value, 0).is_err(),
            "无历史版本可迁 ⇒ Err（不空转）"
        );
    }

    #[test]
    fn unknown_scope_keys_lists_unparseable_scope_keys() {
        let envelope = json!({ "scopes": { "wb-cn": {}, "foo-cn": {}, "trae-glboal": {} } });
        let mut unknown = unknown_scope_keys(&envelope);
        unknown.sort();
        assert_eq!(
            unknown,
            vec!["foo-cn".to_string(), "trae-glboal".to_string()]
        );
        assert!(resolve_scope_key("wb-cn").is_ok());
        assert!(resolve_scope_key("foo-cn").is_err());
    }

    /// 导出**必须覆盖全部作用域**（§1.11：加平台后自动 6/6）。
    ///
    /// 可证伪：把导出改成「只导出当前 scope」，本用例立即变红。
    #[test]
    fn export_backup_covers_all_scopes() {
        let home = isolated_home("scopes");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let selection = BackupSelection::default();
        let envelope = export_backup(&selection).expect("导出应成功");
        let scopes = envelope["scopes"].as_object().expect("scopes 应为对象");
        assert_eq!(
            scopes.len(),
            6,
            "必须 6/6 覆盖（3 平台 × 2 区域）：{envelope}"
        );
        for scope in Scope::all() {
            assert!(
                scopes.contains_key(scope.as_str()),
                "缺作用域 {}",
                scope.as_str()
            );
        }
        assert_eq!(envelope["kind"], json!(BACKUP_KIND));
        assert_eq!(envelope["formatVersion"], json!(SUPPORTED_FORMAT_VERSION));
        assert_eq!(envelope["includesCredentials"], json!(false));

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★★ 导出后**搜 [`CREDENTIAL_KEYS`] ⇒ 0 命中**（端到端可证伪断言）。
    ///
    /// ⚠️ **必须真种入带凭据的账号**：若在**空 home** 上跑，导出里本就没有凭据，
    /// 「0 命中」会**恒真** —— 那正是一条「看起来是绿的假断言」（把
    /// `export_backup` 里的 `strip_credentials` 整段删掉它也会过）。
    /// 因此这里先种入含明文 token + 加密信封的 WorkBuddy 账号，并断言**非凭据字段
    /// 确实出现在导出里**（阳性对照），从而证明「导出管线真的调用了剥离」而不是
    /// 「恰好没数据可泄露」。
    ///
    /// 可证伪：把 `export_backup` 里的 `strip_credentials(...)` 去掉 ⇒ 本用例立即变红。
    #[test]
    fn export_backup_output_is_credential_free() {
        let home = isolated_home("export");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        // 种入带凭据的 WorkBuddy CN 账号（明文 snake_case + 加密信封 + camelCase 嵌套）。
        crate::modules::account::save_accounts_for(
            crate::modules::region::Region::Cn,
            &[account_with_credentials()],
        )
        .expect("seed accounts");
        // 种入 Trae 模块设置里的旧版网关 apiKey（`config` 分区会导出该文件）。
        // `proxyPort` 用非默认值：阳性对照要证明种入的 settings 真被读取，而不是默认值凑数。
        let trae_settings = crate::modules::trae::paths::settings_file();
        std::fs::create_dir_all(trae_settings.parent().unwrap()).expect("create trae dir");
        std::fs::write(
            &trae_settings,
            serde_json::json!({
                "proxyPort": 59999,
                "apiKey": "sk-trae-LEGACY-EXPORT-LEAK",
            })
            .to_string(),
        )
        .expect("seed trae settings");

        let envelope = export_backup(&BackupSelection::default()).expect("导出应成功");
        let text = serde_json::to_string(&envelope).unwrap();

        // ★ 阳性对照：账号确实被导出（否则下面的「0 命中」恒真、断言无效）。
        assert!(
            text.contains("\"u1\""),
            "账号 uid 应出现在导出里，否则本条断言恒真（假阴性）：{text}"
        );
        assert!(
            text.contains("\"proxyPort\":59999"),
            "种入的 Trae 设置应出现在导出里（阳性对照，证明种入文件真被读取）：{text}"
        );
        assert!(
            !text.contains("SECRET-ENVELOPE"),
            "信封密文不得残留：{text}"
        );
        assert!(
            !text.contains("LEGACY-EXPORT-LEAK"),
            "Trae 旧版 apiKey 明文不得残留：{text}"
        );

        // ★★ 红线：搜真实键集 ⇒ 0 命中。
        assert_eq!(
            contains_credential_key(&text),
            None,
            "导出文本仍能搜到凭据键：{text}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 未勾选任何分区的作用域 ⇒ envelope 里该 scope 为空对象（键仍在，4/4 不破）。
    #[test]
    fn export_backup_respects_empty_scope_selection() {
        let home = isolated_home("empty-scope");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let mut selection = BackupSelection::default();
        let empty = ScopeSelection::default();
        selection.scopes.insert("trae-global".to_string(), empty);
        let envelope = export_backup(&selection).expect("导出应成功");
        assert_eq!(envelope["scopes"]["trae-global"], json!({}));
        // 其余作用域默认全选。
        assert!(envelope["scopes"]["wb-cn"]
            .as_object()
            .unwrap()
            .contains_key("accounts"));

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    // ── T02 · 导入 / 预览 / 快照 / 定时备份 ──────────────────────────────────────

    /// 造一份「单账号」备份文本（wb-cn · accounts），用于导入编排测试。
    fn backup_text_with_account(uid: &str, nickname: &str, token: Option<&str>) -> String {
        let mut account = json!({ "id": format!("id-{uid}"), "uid": uid, "nickname": nickname });
        if let Some(token) = token {
            account["access_token"] = json!(token);
        }
        json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "includesCredentials": token.is_some(),
            "scopes": { "wb-cn": { "accounts": [account] } },
        })
        .to_string()
    }

    /// ★★ **幂等**（§1.5）：同一文件**连导两次**，第二次结果应为**全部「跳过」**。
    ///
    /// 可证伪：把默认策略改成 `KeepBoth`（每次增行）⇒ 第二条断言（第二次 added=0）即红。
    #[test]
    fn import_backup_is_idempotent_with_default_policy() {
        let home = isolated_home("idempotent");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = backup_text_with_account("u1", "甲", Some("tok"));
        let selection = BackupSelection::default();

        let first = import_backup(&text, ConflictPolicy::KeepLocal, &selection, &[])
            .expect("首次导入应成功");
        assert_eq!(first["failed"], json!(0), "{first}");

        let second = import_backup(&text, ConflictPolicy::KeepLocal, &selection, &[])
            .expect("二次导入应成功");
        let rows = second["perScope"].as_array().unwrap();
        let wb_cn = rows.iter().find(|row| row["scope"] == "wb-cn").unwrap();
        assert_eq!(wb_cn["added"], json!(0), "第二次不得新增（幂等）：{second}");
        assert_eq!(wb_cn["skipped"], json!(1), "第二次应全部跳过：{second}");
        assert_eq!(
            crate::modules::account::load_accounts_for(crate::modules::region::Region::Cn).len(),
            1,
            "连导两次不得产生重复账号"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 未知 scope **fail-closed**（§1.6）：该分区整体拒绝并报错，**其余已知 scope 照常**。
    ///
    /// 可证伪：把未知 scope 改成「静默跳过」（不计失败、不报错）⇒ 第一条断言（failed=1）即红。
    #[test]
    fn import_backup_rejects_unknown_scope_fail_closed() {
        let home = isolated_home("unknown-scope");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "includesCredentials": true,
            "scopes": {
                "wb-cn": { "accounts": [{ "id": "x", "uid": "u", "nickname": "n", "access_token": "t" }] },
                "foo-cn": { "accounts": [{ "id": "y", "uid": "v", "nickname": "m", "access_token": "t" }] },
                // 真实世界的拼写错例（`global` 拼成 `glboal`）—— 必须同样被拒。
                "trae-glboal": { "accounts": [{ "id": "z", "uid": "w", "nickname": "k", "access_token": "t" }] },
            }
        })
        .to_string();

        let summary = import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &BackupSelection::default(),
            &[],
        )
        .unwrap();
        assert_eq!(
            summary["failed"],
            json!(2),
            "两个未知 scope 必须计入失败：{summary}"
        );
        let rows = summary["perScope"].as_array().unwrap();
        for bad_scope in ["foo-cn", "trae-glboal"] {
            let bad = rows.iter().find(|row| row["scope"] == bad_scope).unwrap();
            assert!(
                bad["error"].as_str().is_some(),
                "未知 scope {bad_scope} 必须报错、不得静默跳过：{summary}"
            );
        }
        // 已知 scope 照常导入（部分失败态）。
        let good = rows.iter().find(|row| row["scope"] == "wb-cn").unwrap();
        assert_eq!(good["added"], json!(1), "已知 scope 应照常导入：{summary}");
        // ★ 未知 scope **不可重试**：键名非法是来件的结构性缺陷，重试必然再失败。
        //   （此前它与合并失败一样被计入 `retryable`，前端会把它塞进重试名单 ⇒ 假出口。）
        assert_eq!(
            summary["retryable"],
            json!(0),
            "未知 scope 不该计入可重试（重试同一个坏键名必然再失败）：{summary}"
        );
        assert!(
            summary["retryableScopes"].as_array().unwrap().is_empty(),
            "未知 scope 不得进重试名单：{summary}"
        );
        for bad_scope in ["foo-cn", "trae-glboal"] {
            let bad = rows.iter().find(|row| row["scope"] == bad_scope).unwrap();
            assert_eq!(
                bad["retryable"],
                json!(false),
                "未知 scope {bad_scope} 必须标为不可重试：{summary}"
            );
        }
        // ★ 未知 scope 的账号**不得**被塞进任何已知 scope（防「跨库串数据」，R6）。
        assert_eq!(
            crate::modules::account::load_accounts_for(crate::modules::region::Region::Cn).len(),
            1,
            "未知 scope 的记录不得回落到已知 scope：{summary}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 2026-12-09 复核 P2：分区失败时**必须留下 ERROR 级原因**，同时保留 `partial` 汇总。
    ///
    /// 诊断包的 `recentErrors` 只读 ERROR：此前 partial 只写 INFO `finish`，配置 / 网关
    /// 分区写失败（乃至全部失败）在诊断包里没有任何记录。
    ///
    /// 可证伪：把 `import_backup` 的 partial 分支改回 `op.finish("partial")` ⇒
    /// ERROR 摘要里找不到本次失败，本用例变红。
    #[test]
    fn partial_import_failure_is_logged_as_error_with_scope_and_reason() {
        let home = isolated_home("partial-log");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);
        let _ = crate::modules::runtime_log::clear();

        // 合法 JSON、顶层不是对象 ⇒ qoder-cn 的配置分区失败（其余 scope 不受影响）。
        let settings = crate::modules::qoder::paths::settings_file();
        std::fs::create_dir_all(settings.parent().expect("父目录")).expect("建目录");
        std::fs::write(&settings, "[]").expect("写非对象设置");

        let text = json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "scopes": { "qoder-cn": { "config": { "theme": "dark" } } },
        })
        .to_string();

        let summary = import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &BackupSelection::default(),
            &[],
        )
        .expect("编排应返回部分失败汇总");
        assert_eq!(summary["failed"], json!(1), "{summary}");

        let errors = crate::modules::runtime_log::read(&json!({ "level": "error", "limit": 50 }));
        let messages: Vec<&str> = errors["entries"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["message"].as_str())
            .collect();
        assert!(
            messages.iter().any(|line| {
                line.contains("kind=backup-import")
                    && line.contains("event=fail")
                    && line.contains("result=partial")
                    && line.contains("qoder-cn")
                    && line.contains("不是 JSON 对象")
            }),
            "部分失败必须留下可定位的 ERROR 摘要：{messages:?}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★★ C1：「重试失败项」是**真重试** —— 只重跑名单内的 scope，且重试本身也先快照。
    ///
    /// 覆盖两个曾经**假**的地方：
    /// 1. `only_scopes` 非空时，**不在名单里的 scope 连读都不读**（不是「读了再跳过」）
    ///    ⇒ 名单外的坏分区不会让重试整体失败；
    /// 2. 重试也要产生 `pre-import-` 快照（重试是写操作，必须可撤销，D18）。
    ///
    /// 可证伪：把 `only_scopes` 的过滤去掉（本改成 `let _ = only_scopes;`）⇒
    /// 第一条断言（`trae-cn` 未出现在 `perScope`）即红。
    #[test]
    fn import_backup_retry_only_touches_listed_scopes_and_snapshots() {
        let home = isolated_home("retry-scopes");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "includesCredentials": true,
            "scopes": {
                "wb-cn": { "accounts": [{ "id": "x", "uid": "u", "nickname": "n", "access_token": "t" }] },
                "trae-cn": { "accounts": [{ "id": "y", "uid": "v", "nickname": "m", "access_token": "t" }] },
                // 一个**永远失败**的分区：不在重试名单里，就必须被无视。
                "foo-cn": { "accounts": [{ "id": "z", "uid": "w", "nickname": "k", "access_token": "t" }] },
            }
        })
        .to_string();

        let summary = import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &BackupSelection::default(),
            &["trae-cn".to_string()],
        )
        .unwrap();

        let rows = summary["perScope"].as_array().unwrap();
        assert_eq!(
            rows.len(),
            1,
            "重试只应处理名单内的 scope，实际处理了 {:?}",
            rows.iter()
                .map(|r| r["scope"].as_str().unwrap())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            rows[0]["scope"],
            json!("trae-cn"),
            "只应重跑 trae-cn：{summary}"
        );
        assert_eq!(
            summary["failed"],
            json!(0),
            "名单外的坏分区不该让重试失败：{summary}"
        );
        // wb-cn 未被本次重试触碰（名单外 ⇒ 整段跳过）。
        assert!(
            !rows.iter().any(|row| row["scope"] == "wb-cn"),
            "名单外的 wb-cn 不得被重试处理：{summary}"
        );
        // ★ 重试也是写操作 ⇒ 必须同样先快照。
        let snapshot = summary["snapshotPath"].as_str().unwrap_or_default();
        assert!(
            snapshot.contains("pre-import-"),
            "重试必须同样产生导入前快照（可撤销），实际：{snapshot}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 预览是**只读安全阀**（§1.7）：预览后本地未被改动、也未产生快照文件。
    ///
    /// 可证伪：让预览走「合并即落盘」⇒ 本地账号库非空 ⇒ 变红。
    #[test]
    fn preview_import_backup_does_not_write() {
        let home = isolated_home("preview");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = backup_text_with_account("u1", "甲", Some("tok"));
        let preview = preview_import_backup(&text, ConflictPolicy::KeepLocal).unwrap();
        assert_eq!(preview["formatVersion"], json!(SUPPORTED_FORMAT_VERSION));
        assert_eq!(
            preview["needRelogin"],
            json!(0),
            "带凭据 ⇒ 无需重新登录：{preview}"
        );

        assert!(
            crate::modules::account::load_accounts_for(crate::modules::region::Region::Cn)
                .is_empty(),
            "预览不得写盘"
        );
        assert!(
            config::managed_backup_files().is_empty(),
            "预览不得产生备份文件"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 不含凭据 ⇒ 预览统计「需重新登录 N 个账号」（§1.7 断言）。
    #[test]
    fn preview_counts_need_relogin_for_credential_free_accounts() {
        let home = isolated_home("relogin");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "includesCredentials": false,
            "scopes": { "wb-cn": { "accounts": [
                { "id": "a", "uid": "u1", "nickname": "甲" },
                { "id": "b", "uid": "u2", "nickname": "乙" },
                { "id": "c", "uid": "u3", "nickname": "丙", "access_token": "tok" },
            ] } }
        })
        .to_string();

        let preview = preview_import_backup(&text, ConflictPolicy::KeepLocal).unwrap();
        assert_eq!(preview["includesCredentials"], json!(false));
        assert_eq!(
            preview["needRelogin"],
            json!(2),
            "两个无凭据账号需重新登录：{preview}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 导入**前**强制快照（D18）：返回快照路径，且该文件确实存在、属导入前快照。
    ///
    /// 可证伪：绕过 `snapshot_before_import` ⇒ `snapshotPath` 无文件 ⇒ 变红。
    #[test]
    fn import_backup_snapshots_before_writing() {
        let home = isolated_home("snapshot");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = backup_text_with_account("u1", "甲", Some("tok"));
        let summary = import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &BackupSelection::default(),
            &[],
        )
        .unwrap();
        let snapshot = summary["snapshotPath"].as_str().expect("必须返回快照路径");
        let path = std::path::Path::new(snapshot);
        assert!(path.is_file(), "导入前必须产生快照：{snapshot}");
        assert!(
            path.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with(config::PRE_IMPORT_SNAPSHOT_PREFIX))
                .unwrap_or(false),
            "快照文件名前缀应为导入前快照：{snapshot}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 连续两次导入的快照**不得同名覆盖**（2026-12-05 安全审计 P2）。
    ///
    /// 可证伪：把时间戳改回秒级、且不做 `exists()` 探测 ⇒ 同一秒内两次快照路径相同，
    /// 第二个文件覆盖第一个 ⇒ 最初的恢复点消失（`assert_ne!` 变红）。
    #[test]
    fn consecutive_snapshots_never_overwrite_each_other() {
        let home = isolated_home("snapshot-unique");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let mut seen: Vec<String> = Vec::new();
        for _ in 0..5 {
            let path = snapshot_before_import().expect("snapshot");
            assert!(
                !seen.contains(&path),
                "快照路径重复（会覆盖旧恢复点）：{path}"
            );
            assert!(
                std::path::Path::new(&path).is_file(),
                "快照必须落盘：{path}"
            );
            seen.push(path);
        }
        assert_eq!(seen.len(), 5);

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★★ **真正并发**时快照名也必须唯一（2026-12-05 安全审计收尾）。
    ///
    /// 上一条用例是**串行**连做 5 次，测不到「两个进程/线程同时探到同一个空名」。
    /// 这里把时间戳**固定**（否则每次调用天然不同名，等于没测），让 N 个线程同时抢：
    ///
    /// - 现行实现用 `create_new` 原子占名 ⇒ 必然拿到 N 个不同名字；
    /// - 退回「`exists()` 探测 + 之后写」⇒ 所有线程都探到「空着」⇒ 拿到**同一个**名字，
    ///   后写者覆盖先写者（最初那个恢复点永久消失）。
    #[test]
    fn concurrent_claims_on_the_same_stamp_never_collide() {
        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-snapshot-claim-")
            .tempdir()
            .expect("建临时目录");
        let stamp = "20260101T000000000Z";
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));

        let handles: Vec<_> = (0..8)
            .map(|_| {
                let dir = dir.path().to_path_buf();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    claim_snapshot_path(&dir, stamp).expect("占名应成功")
                })
            })
            .collect();

        let mut paths: Vec<String> = handles
            .into_iter()
            .map(|handle| {
                handle
                    .join()
                    .expect("线程不应 panic")
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        paths.sort();
        paths.dedup();
        assert_eq!(paths.len(), 8, "并发占名必须得到 8 个互不相同的路径");
        for path in &paths {
            assert!(
                std::path::Path::new(path).is_file(),
                "占名必须真的落一个文件（否则下一个调用者会重复占它）：{path}"
            );
        }
    }

    /// `TokenPolicy::Allow`：**无凭据**账号（`includesCredentials=false`）也能导入。
    ///
    /// 可证伪：若全局导入误用 `Require`（账号级语义）⇒ 无 token 记录被跳过 ⇒ added=0 ⇒ 变红。
    #[test]
    fn import_backup_accepts_records_without_credentials() {
        let home = isolated_home("no-creds");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let text = backup_text_with_account("u1", "甲", None);
        let summary = import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &BackupSelection::default(),
            &[],
        )
        .unwrap();
        let rows = summary["perScope"].as_array().unwrap();
        let wb_cn = rows.iter().find(|row| row["scope"] == "wb-cn").unwrap();
        assert_eq!(
            wb_cn["added"],
            json!(1),
            "无凭据账号必须能导入（Allow）：{summary}"
        );
        assert_eq!(
            crate::modules::account::load_accounts_for(crate::modules::region::Region::Cn).len(),
            1
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// `ConflictPolicy::Overwrite`：命中同 uid ⇒ 覆盖本地（区别于默认的保留本地）。
    #[test]
    fn import_backup_overwrite_policy_replaces_local() {
        let home = isolated_home("overwrite");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let local =
            json!([{ "id": "local", "uid": "u1", "nickname": "本地", "access_token": "t" }]);
        crate::modules::account::save_accounts_for(
            crate::modules::region::Region::Cn,
            &[local[0].clone()],
        )
        .expect("seed");

        let text = backup_text_with_account("u1", "导入", Some("tok-new"));
        let summary = import_backup(
            &text,
            ConflictPolicy::Overwrite,
            &BackupSelection::default(),
            &[],
        )
        .unwrap();
        let rows = summary["perScope"].as_array().unwrap();
        let wb_cn = rows.iter().find(|row| row["scope"] == "wb-cn").unwrap();
        assert_eq!(wb_cn["overwritten"], json!(1), "覆盖策略应覆盖：{summary}");

        let accounts =
            crate::modules::account::load_accounts_for(crate::modules::region::Region::Cn);
        assert_eq!(accounts.len(), 1, "覆盖不得增行");
        assert_eq!(accounts[0]["nickname"], json!("导入"));

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 定时备份（D17）：**同日幂等**（同一文件），且写进 `backup_dir()`。
    #[test]
    fn auto_backup_is_daily_idempotent() {
        let home = isolated_home("auto");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let first = auto_backup().expect("自动备份应成功");
        let second = auto_backup().expect("自动备份应成功");
        assert_eq!(first, second, "同日自动备份应幂等（同一文件）");
        assert!(std::path::Path::new(&first).is_file());
        assert_eq!(config::managed_backup_files().len(), 1);

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 保留策略（D17）：超过 7 份删最旧；**手动导出**的文件不进保留集。
    #[test]
    fn prune_managed_backups_keeps_newest_seven_and_spares_manual_exports() {
        let home = isolated_home("retention");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let dir = config::backup_dir();
        std::fs::create_dir_all(&dir).expect("create backup dir");
        for index in 0..10 {
            let name = format!(
                "{}2026-01-{:02}.json",
                config::AUTO_BACKUP_PREFIX,
                index + 1
            );
            std::fs::write(dir.join(name), "{}").expect("seed managed backup");
        }
        // 手动导出（非受管前缀）—— 不得被清理。
        std::fs::write(dir.join("manual-export.json"), "{}").expect("seed manual export");

        let removed = config::prune_managed_backups(config::AUTO_BACKUP_KEEP);
        assert_eq!(removed, 3, "10 份保留 7 份应删 3");
        assert_eq!(config::managed_backup_files().len(), 7, "保留集应剩 7 份");
        assert!(
            dir.join("manual-export.json").exists(),
            "手动导出不进保留集"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 恢复入口**防目录穿越**：只接受受管的裸文件名（拒绝相对 / **绝对** / 越权路径）。
    #[test]
    fn restore_auto_backup_rejects_path_traversal() {
        let home = isolated_home("traversal");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        for bad in [
            "../secrets.json",
            "a/b.json",
            "a\\b.json",
            "",
            "random.json",
            // 绝对路径（POSIX / Windows）—— 恢复入口不得被用来读任意文件。
            "/etc/passwd",
            "C:\\Windows\\win.ini",
            // 反斜杠穿越。
            "..\\..\\evil.json",
            // 受管前缀夹带穿越（前缀骗不过分隔符 / `..` 检查）。
            "auto-backup-2026-01-01.json/../../x.json",
        ] {
            assert!(
                restore_auto_backup(bad).is_err(),
                "非法恢复文件名必须拒绝：{bad:?}"
            );
        }

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★★ 恢复必须是**整份替换**，不是合并（2026-12-05 安全审计 P1）。
    ///
    /// 现场形态：本地有 A → 导入 B（A+B）→ 点「恢复导入前快照」（快照里只有 A）
    /// ⇒ 改造前走 `import_backup(Overwrite)`，合并结果仍是 A+B，B **一条都没被撤销**。
    ///
    /// 可证伪：把 `restore_auto_backup` 改回 `import_backup(.., Overwrite, ..)` ⇒
    /// 最后一条断言（只剩 A）变红。
    #[test]
    fn restore_reverts_an_import_instead_of_merging_it() {
        let home = isolated_home("restore-revert");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let region = crate::modules::region::Region::Cn;
        crate::modules::account::save_accounts_for(
            region,
            &[json!({ "id": "a", "uid": "u-a", "nickname": "本地 A" })],
        )
        .expect("seed A");

        // 导入 B（不同 uid，KeepLocal 下必然新增）。
        let text = backup_text_with_account("u-b", "导入 B", Some("tok-b"));
        let summary = import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &BackupSelection::default(),
            &[],
        )
        .expect("import");
        assert_eq!(
            crate::modules::account::load_accounts_for(region).len(),
            2,
            "导入后应为 A+B"
        );

        // 恢复导入前快照 ⇒ 必须回到「只有 A」。
        let snapshot = summary["snapshotPath"].as_str().expect("必须有快照路径");
        let file_name = std::path::Path::new(snapshot)
            .file_name()
            .and_then(|name| name.to_str())
            .expect("快照文件名");
        let restored = restore_auto_backup(file_name).expect("restore");
        assert_eq!(restored["mode"], json!("replace"), "恢复语义必须是替换");

        let accounts = crate::modules::account::load_accounts_for(region);
        assert_eq!(accounts.len(), 1, "恢复后 B 必须消失：{accounts:?}");
        assert_eq!(accounts[0]["uid"], json!("u-a"), "留下的必须是 A");

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★★ 并发「导入」与「令牌刷新」不得互相覆盖（2026-12-05 安全审计 P1）。
    ///
    /// 可证伪：把账号分区的导入改回三次独立调用（`read` / `merge` / `write` 无事务）⇒
    /// 导入线程用旧快照整库写回，刷新线程刚落盘的新 token 被回滚、或导入的 B 被抹掉。
    #[test]
    fn concurrent_import_and_token_refresh_keep_every_write() {
        use crate::modules::region::Region;

        let home = isolated_home("import-race");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);
        let region = Region::Cn;

        for round in 0..12 {
            crate::modules::account::save_accounts_for(
                region,
                &[json!({
                    "id": "a", "uid": "u-a", "nickname": "A",
                    "access_token": "old-token",
                })],
            )
            .expect("seed");

            let text = backup_text_with_account("u-b", "B", Some("tok-b"));
            let importer = std::thread::spawn(move || {
                import_backup(
                    &text,
                    ConflictPolicy::KeepLocal,
                    &BackupSelection::default(),
                    &[],
                )
            });

            // 与导入的「读 → 写」交错：刷新把新 token 写进同一条记录。
            crate::modules::account::upsert_account_for(
                region,
                &json!({
                    "id": "a", "uid": "u-a", "nickname": "A",
                    "access_token": format!("refreshed-{round}"),
                }),
            )
            .expect("refresh upsert");

            importer.join().expect("importer").expect("import ok");

            let accounts = crate::modules::account::load_accounts_for(region);
            let a = accounts
                .iter()
                .find(|item| item["uid"] == json!("u-a"))
                .expect("A 不得消失");
            assert_eq!(
                a["access_token"],
                json!(format!("refreshed-{round}")),
                "刷新的 token 被导入的旧快照覆盖了（第 {round} 轮）"
            );
            assert!(
                accounts.iter().any(|item| item["uid"] == json!("u-b")),
                "导入的 B 被刷新的整库写回抹掉了（第 {round} 轮）：{accounts:?}"
            );
        }

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 定时备份开关：**默认开、且必须能关**（§7 #7）；关闭后不再产生新备份、已产生的保留。
    ///
    /// 宿主侧据此守卫：两宿主的 `TaskKind::AutoBackup` 分支都写
    /// `if is_auto_backup_enabled() { auto_backup() }`（见 `background.rs` 跨文件护栏 +
    /// `check-scope-registry.cjs` 的静态断言）——关闭 ⇒ 宿主**不再调用** `auto_backup()`。
    ///
    /// 可证伪：把 `is_auto_backup_enabled` 改成恒 `true`（只能默认开、不能关）⇒ 本条变红。
    #[test]
    fn auto_backup_defaults_on_and_can_be_disabled() {
        let home = isolated_home("auto-toggle");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        // 默认开（D17 / §7 #7：备份价值在于「出事时有」）。
        assert!(config::is_auto_backup_enabled(), "定时备份默认应开启");

        // 关掉 ⇒ 标志变 false（宿主据此不再产生新备份）。
        config::save_auto_backup_config(&json!({ "enabled": false })).expect("保存配置");
        assert!(
            !config::is_auto_backup_enabled(),
            "关闭后必须为 false（用户能关）"
        );

        // 已产生的备份在关闭后**保留**（不追溯删除）。
        let produced = auto_backup().expect("自动备份应成功");
        assert!(std::path::Path::new(&produced).is_file());
        config::save_auto_backup_config(&json!({ "enabled": false })).expect("保存配置");
        assert!(
            std::path::Path::new(&produced).is_file(),
            "关闭定时备份不得追溯删除已产生的备份"
        );

        // 再开 ⇒ 恢复 true（开关可双向）。
        config::save_auto_backup_config(&json!({ "enabled": true })).expect("保存配置");
        assert!(config::is_auto_backup_enabled());

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 边界：损坏文件走**导入 / 预览**入口 ⇒ 返回可读 `Err`，且**不产生任何副作用**。
    ///
    /// 关键：`import_backup` **先 `parse_envelope` 再 `snapshot_before_import`** ⇒
    /// 损坏文件**不得**留下快照、不得改动账号库。
    #[test]
    fn corrupted_backup_is_rejected_without_side_effects() {
        let home = isolated_home("corrupted");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);

        let broken = "{\"kind\":\"buddy-switch-backup\",\"formatVersion\":1,\"scopes\":";
        assert!(
            preview_import_backup(broken, ConflictPolicy::KeepLocal).is_err(),
            "损坏文件的预览必须报错"
        );
        assert!(
            import_backup(
                broken,
                ConflictPolicy::KeepLocal,
                &BackupSelection::default(),
                &[]
            )
            .is_err(),
            "损坏文件的导入必须报错"
        );
        assert!(
            crate::modules::account::load_accounts_for(crate::modules::region::Region::Cn)
                .is_empty(),
            "损坏文件不得改动账号库"
        );
        assert!(
            config::managed_backup_files().is_empty(),
            "损坏文件不得产生快照"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 2026-12-15 回归：恢复部分失败后「只重试失败项」必须只处理列出 scope。
    ///
    /// 可证伪：去掉 `restore_backup_text_for` 的 `only_scopes` 过滤 ⇒ 重试会再次整份
    /// 恢复 `wb-cn`，把期间新写入的 C 覆盖回备份里的 B。
    #[test]
    fn restore_retry_only_touches_listed_scopes() {
        let home = isolated_home("restore-retry-scopes");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);
        let region = crate::modules::region::Region::Cn;

        crate::modules::account::save_accounts_for(
            region,
            &[json!({ "id": "a", "uid": "u-a", "nickname": "A" })],
        )
        .expect("seed A");

        let envelope = json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "includesCredentials": true,
            "scopes": {
                "wb-cn": { "accounts": [{ "id": "b", "uid": "u-b", "nickname": "B" }] },
                "qoder-cn": { "config": { "theme": "dark" } },
            }
        });
        let file_name = config::auto_backup_file_name("2026-01-01");
        let backup_path = config::backup_dir().join(&file_name);
        write_envelope_file(&backup_path, &envelope).expect("写备份");

        // 让 qoder 配置目录暂时不可写：该分区恢复失败，wb-cn 成功，形成部分失败态。
        let qoder_dir = crate::modules::qoder::paths::settings_file()
            .parent()
            .expect("qoder 配置父目录")
            .to_path_buf();
        std::fs::write(&qoder_dir, "blocked").expect("占住 qoder 目录路径");

        let summary = restore_auto_backup(&file_name).expect("恢复编排应返回部分失败汇总");
        assert_eq!(summary["failed"], json!(1), "{summary}");
        assert_eq!(
            summary["retryableScopes"],
            json!(["qoder-cn"]),
            "只有失败的 qoder-cn 可重试：{summary}"
        );
        // wb-cn 已成功恢复为 B。
        let accounts = crate::modules::account::load_accounts_for(region);
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0]["uid"], json!("u-b"), "wb-cn 应已恢复为 B");

        // 修好 qoder 目录；期间 wb-cn 被改成 C。
        std::fs::remove_file(&qoder_dir).expect("移除占位文件");
        crate::modules::account::save_accounts_for(
            region,
            &[json!({ "id": "c", "uid": "u-c", "nickname": "C" })],
        )
        .expect("写 C");

        let retried =
            restore_auto_backup_for(&file_name, &["qoder-cn".to_string()]).expect("重试恢复应成功");
        assert_eq!(retried["failed"], json!(0), "{retried}");
        let rows = retried["perScope"].as_array().expect("perScope");
        assert_eq!(rows.len(), 1, "重试只应处理 qoder-cn：{retried}");
        assert_eq!(rows[0]["scope"], json!("qoder-cn"));
        assert_eq!(
            crate::modules::account::load_accounts_for(region)[0]["uid"],
            json!("u-c"),
            "重试不得重新恢复已成功的 wb-cn（C 不能被覆盖回 B）"
        );
        let settings: Value = serde_json::from_str(
            &std::fs::read_to_string(crate::modules::qoder::paths::settings_file())
                .expect("读回 Qoder 设置"),
        )
        .expect("解析 Qoder 设置");
        assert_eq!(settings["theme"], json!("dark"), "失败的 qoder-cn 应被恢复");

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// ★ 2026-12-16 回归：本机账号库为空白文件时，恢复仍可进行并写回备份里的账号。
    ///
    /// 可证伪：补偿快照改回严格读 ⇒ `restore_auto_backup` 在写回任何分区前报错；
    /// 补偿快照把不可读账号库写成空数组 ⇒ 回滚快照会留下空账号分区（本用例断言被跳过）。
    #[test]
    fn restore_recovers_blank_accounts_library() {
        let home = isolated_home("restore-blank-accounts");
        let _guard = crate::modules::config::HomeOverrideGuard::set(&home);
        let region = crate::modules::trae::region::TraeRegion::Cn;
        let accounts_path = crate::modules::trae::paths::accounts_file_for_region(region);
        std::fs::create_dir_all(accounts_path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&accounts_path, "  \n").expect("写空白账号库");

        let envelope = json!({
            "kind": BACKUP_KIND,
            "formatVersion": SUPPORTED_FORMAT_VERSION,
            "includesCredentials": true,
            "scopes": {
                "trae-cn": {
                    "accounts": {
                        "accounts": [{ "UserID": "u-trae", "name": "u-trae", "jwt": "jwt-new" }],
                        "deviceBindings": null
                    }
                }
            }
        });
        let file_name = config::auto_backup_file_name("2026-01-02");
        let backup_path = config::backup_dir().join(&file_name);
        write_envelope_file(&backup_path, &envelope).expect("写备份");

        let summary = restore_auto_backup(&file_name).expect("空白账号库不得阻断恢复");
        assert_eq!(summary["failed"], json!(0), "{summary}");
        let accounts = crate::modules::trae::account::load_accounts_for_region(region);
        assert_eq!(accounts.accounts.len(), 1, "备份里的账号应写回空白库");
        assert_eq!(accounts.accounts[0].user_id.as_deref(), Some("u-trae"));

        let snapshot_path = summary["snapshotPath"].as_str().expect("snapshotPath");
        let snapshot: Value =
            serde_json::from_str(&std::fs::read_to_string(snapshot_path).expect("读回补偿快照"))
                .expect("解析补偿快照");
        assert!(
            snapshot["scopes"]["trae-cn"].get("accounts").is_none(),
            "不可读账号分区必须被跳过，而不是写成空数组：{snapshot}"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 建一个隔离的临时 home（已存在），避免导出测试触碰真实用户数据。
    fn isolated_home(label: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!(
            "buddy-switch-backup-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&home).expect("create isolated home");
        home
    }
}
