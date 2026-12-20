//! Trae 多 API Key 存储：**只存 sha256 哈希 + 前缀 + 归属程序位**，明文仅创建时返回一次。
//!
//! 落盘 `~/.buddy-switch/trae/api_gateway_keys.json`（见 [`paths::api_gateway_keys_file`]）。
//! 与 WorkBuddy 的 [`crate::apikey::ApiKeyStore`] 同构（每次操作都读盘、无进程内缓存，
//! 使「独立监听」与「宿主合并路由」两份实例看到同一批 Key），差异只有一处：
//! 把 `region: Region` 换成了 `variant: TraeVariant`。
//!
//! ⚠️ 该 `variant` 自 2026-09-30 起是**程序位**（区域 × 程序，4 个取值），不再是
//! 「产品线」也不是「区域」：它同时决定 `/v1/models` 列哪份客户端清单与请求体带哪个
//! `function`（见 [`super::routes::TraeKeyVariant`]）。旧值 `cn` / `global` 仍可读，
//! 经 `TraeVariant::parse` 落**区域主程序**（TraeWork），老 Key 行为不变。
//!
//! ## 两条**零回归**前提（改动这里前务必先读）
//!
//! 1. **旧文件升级**：本文件**缺失**（首次升级）时，[`TraeApiKeyStore::load`] 会回落
//!    读取 `settings.json` 的 `apiKey`（字符串），合成一条 legacy 记录
//!    （`id = "legacy"`，`name = "旧版 Key（升级迁移）"`）。
//!    **`variant` 必须是 [`TraeVariant::default`]（= TraeWork）**：升级前的网关只从
//!    TraeWork 池选号（`account::entries()` = `entries_for(TraeWork)`），legacy Key 归
//!    TraeWork 才能让升级前后路由到同一个池、行为逐字节一致。若归到别的变体，
//!    老用户升级后所有调用会撞上「另一个池为空」。
//!
//!    ⚠️ 回落**只认「文件不存在」**：文件存在时（哪怕是空数组 `[]`，哪怕解析失败）
//!    一律以文件为准。否则「吊销并删除最后一把 legacy Key」会把台账写成 `[]`，
//!    下一次 `load()` 又从 `settings.json` 合成一把**未吊销**的旧 Key —— 已删除的
//!    密钥复活（2026-12-07 评审 P1）。解析失败同样不回落：损坏的台账不能变成
//!    「旧 Key 有效」，必须让鉴权失败。
//! 2. **不改写用户文件**：兼容读 `settings.json` 的 `apiKey`，但**绝不**删除或改写它
//!    （[`super::super::trae::settings`] 的 `apiKey` 字段保留为兼容读）。
//!    惰性物化（create / revoke / delete 时连同 legacy 一并落盘）保证「新建一把 Key」
//!    不会让旧 Key 失效。
//!
//! ## 序列化口径（前端能读对归属列的前提）
//!
//! `TraeVariant` 枚举**派生的** serde 是 `#[serde(rename_all = "lowercase")]`，会得到
//! `"traework"` / `"traecn"`，**不匹配**前端 `TraeVariantId = "trae_work" | "trae_cn"`。
//! 因此记录里的 `variant` 用 [`TraeVariant::as_str`]（→ `"trae_work"` / `"trae_cn"`）
//! 序列化、用 [`TraeVariant::parse`] 反序列化 —— **绝不**用派生 Serialize。
//! 未知值反序列化回落到 [`TraeVariant::default`]，保持宽容失败方向。

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use buddy_switch_core::modules::config as core_config;

/* ★ issue #76：策略类型**直接复用** WorkBuddy 侧那一套（`crate::apikey`）。
两条产品线的 Key 策略语义完全相同（配额单位/周期、账号白名单），各定义一份
必然漂移 —— 前端也只有一套 `KeyPolicy` 类型。 */
use crate::apikey::{KeyPolicy, QuotaMode, QuotaPeriod, QuotaUnit, ScopeMode};
use buddy_switch_core::modules::trae::{settings as trae_settings, variant::TraeVariant};

use crate::apikey::{constant_time_eq, sha256_hex};

/// legacy 合成记录的固定 id（升级迁移的旧 Key 只可能有一条）。
const LEGACY_ID: &str = "legacy";

/// 序列化 `TraeVariant` 为 `as_str()`（`"trae_work"` / `"trae_cn"`）。
///
/// 供 `#[serde(serialize_with = "variant_as_str")]` 使用；**不要**改用派生实现。
fn variant_as_str<S>(variant: &TraeVariant, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    serializer.serialize_str(variant.as_str())
}

/// 反序列化 `variant` 键：值缺失时由 `#[serde(default)]` 兜底，未知值回落默认变体。
fn variant_from_str<'de, D>(deserializer: D) -> Result<TraeVariant, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    Ok(TraeVariant::parse(&raw).unwrap_or_default())
}

/// 单条 Trae API Key（明文不落库）。**含归属产品线**。
///
/// 线上/磁盘形状为 camelCase（`createdAt` / `revokedAt` / `lastUsedAt`），
/// 前端类型 `TraeApiKeyRecord` 逐字对齐。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraeApiKeyRecord {
    pub id: String,
    pub name: String,
    /// 归属产品线；缺省 = [`TraeVariant::default`]（TraeWork）。
    ///
    /// 序列化用 [`TraeVariant::as_str`] 得 `"trae_work"` / `"trae_cn"`（前端同形）。
    #[serde(
        default,
        serialize_with = "variant_as_str",
        deserialize_with = "variant_from_str"
    )]
    pub variant: TraeVariant,
    /// 前缀（脱敏展示用），如 `sk-trae-a1b2`（新 Key）或 `sk-trae-0123`（legacy）。
    ///
    /// ⚠️ **不含省略号**：展示层统一按 `prefix••••••••suffix` 拼接（见
    /// [`legacy_prefix`] 的说明）—— 这里若自带 `…` 会拼出双省略号。
    pub prefix: String,
    /// ★ 尾部 4 位（如 `9f3c`）。列表显示 `prefix••••••••suffix`。
    ///
    /// 与 WorkBuddy 侧**同形**（`apikey.rs` 的 `ApiKeyRecord::suffix`，E3）：
    /// 只靠前缀，用户无法确认「到底是哪一把」（同时建两把时前缀可能只差一两位）。
    /// 4 位 + 前缀 4 位远不足以还原 32 位 secret ⇒ 不构成泄露。
    ///
    /// 旧台账 / 短 legacy Key 无此值 ⇒ 空串 ⇒ 展示层**省略尾部**（不报错、不补造）。
    #[serde(default)]
    pub suffix: String,
    /// `sha256(hex)` of 完整明文 Key。
    pub hash: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    /* ── 策略（issue #76）—— 与 WorkBuddy 侧**同一组枚举**（`crate::apikey`），
    全 `#[serde(default)]` ⇒ 老台账零迁移（读出来 = 改造前行为：不限额 + 全部账号）。 ── */
    #[serde(default)]
    pub quota_mode: QuotaMode,
    #[serde(default)]
    pub quota_limit: u64,
    #[serde(default)]
    pub quota_unit: QuotaUnit,
    #[serde(default)]
    pub quota_period: QuotaPeriod,
    #[serde(default)]
    pub scope_mode: ScopeMode,
    /// 允许访问的账号 uid（`scope_mode == Selected` 时有效）。
    #[serde(default)]
    pub scope_accounts: Vec<String>,
    /// 允许访问的**分组** id（与 `scope_accounts` 取并集）。
    #[serde(default)]
    pub scope_groups: Vec<String>,
}

impl TraeApiKeyRecord {
    /// 脱敏展示（**不含 hash**，可安全下发到前端）。
    pub fn masked(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "variant": self.variant.as_str(),
            "prefix": self.prefix,
            "suffix": self.suffix,
            "createdAt": self.created_at,
            "revokedAt": self.revoked_at,
            "revoked": self.revoked_at.is_some(),
            "lastUsedAt": self.last_used_at,
            /* 策略七件套（issue #76）—— 与 WB 侧同形，前端共用一套构件。 */
            "quotaMode": self.quota_mode,
            "quotaLimit": self.quota_limit,
            "quotaUnit": self.quota_unit,
            "quotaPeriod": self.quota_period,
            "scopeMode": self.scope_mode,
            "scopeAccounts": self.scope_accounts,
            "scopeGroups": self.scope_groups,
        })
    }

    /// 是否已吊销。
    pub fn is_revoked(&self) -> bool {
        self.revoked_at.is_some()
    }

    /// 取出策略部分（中继层只认策略，不认 hash / 明文）。
    pub fn policy(&self) -> KeyPolicy {
        KeyPolicy {
            quota_mode: self.quota_mode,
            quota_limit: self.quota_limit,
            quota_unit: self.quota_unit,
            quota_period: self.quota_period,
            scope_mode: self.scope_mode,
            scope_accounts: self.scope_accounts.clone(),
            scope_groups: self.scope_groups.clone(),
        }
    }
}

/// legacy Key 的**展示前缀**：前 12 个字符（不足则全部）。
///
/// ## 为什么不直接用 `super::mask_api_key`
///
/// 那个函数返回的是**一整个脱敏串**（`前12位…末4位`），而展示层统一按
/// `prefix••••••••suffix` 拼接 —— 两处各带一个省略号会拼出
/// `sk-trae-0123…cdef••••••••cdef`。拆成前缀 / 后缀两段之后，legacy 记录与
/// 新 Key 走**同一条**展示规则（`trae-api-key-table.tsx`），信息量不丢。
///
/// 按 `chars` 切而不是字节：legacy Key 由用户从 `settings.json` 手填，
/// 未必是纯 ASCII（字节切片会在多字节边界 panic）。
fn legacy_prefix(key: &str) -> String {
    key.trim().chars().take(12).collect()
}

/// legacy Key 的**展示后缀**：末 4 个字符。
///
/// 与 `super::mask_api_key` 的短串分支一致：长度 ≤ 12 时返回空串
/// （此时前缀已覆盖整把 Key，再给后缀等于把整串拼两遍）。
fn legacy_suffix(key: &str) -> String {
    let trimmed = key.trim();
    let total = trimmed.chars().count();
    if total <= 12 {
        return String::new();
    }
    trimmed.chars().skip(total - 4).collect()
}

/// 读写 `api_gateway_keys.json` 的多 Key 存储。
///
/// **无进程内缓存**：每次操作都读盘，因此两份实例（独立监听 / 宿主路由）创建即可见、
/// 吊销即时生效。
///
/// ## ★ 为什么每个写操作都要持 [`Self::guard`]（2026-12-05 安全审计 P1）
///
/// 所有写操作都是「整库 `load()` → 改 → 整库 `save()`」。没有互斥时，两条并发写
/// （典型：请求线程的 [`Self::touch`] 回写 `last_used_at` 与用户点「吊销」的
/// [`Self::revoke`]）会各自读到**同一份旧快照**，后写者整份覆盖先写者：
///
/// ```text
/// touch 读到 revoked_at=None → revoke 写盘 revoked_at=Now → touch 写盘（旧快照）
/// ⇒ 已吊销的 Key「复活」，且写入方全部返回成功
/// ```
///
/// 网关每个请求都可能 `touch`，而吊销是安全操作 —— 复活一把刚被吊销的 Key 是本模块
/// 最不能接受的结果。故**写路径一律持锁**，读路径（[`Self::list`] / [`Self::verify`]）
/// 不持锁（它们不产生覆盖写）。
///
/// 闸门来自 [`buddy_switch_core::modules::file_gate`]（**按路径**分键的全局表）：
/// 备份导入会直接写同一个 `trae/api_gateway_keys.json`，两边必须拿**同一把**锁 ——
/// 各持一个 `Mutex` 等于没锁（导入会把「吊销前」的快照写回去）。
pub struct TraeApiKeyStore {
    path: PathBuf,
    /// 写闸门：保护「整库读改写」这一段（`Mutex` 不可重入，写操作**不得互相调用**）。
    gate: std::sync::Arc<std::sync::Mutex<()>>,
}

impl TraeApiKeyStore {
    /// 新建存储（不读取文件；每次操作实时读盘）。
    pub fn new(path: PathBuf) -> Self {
        let gate = buddy_switch_core::modules::file_gate::gate_for(&path);
        Self { path, gate }
    }

    /// 取写闸门（中毒视为可用：锁保护的是「写盘不互相覆盖」，不是共享内存的不变式）。
    fn guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// 存储文件路径（供诊断/展示）。
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// 从 `settings.json` 的 `apiKey` 合成 legacy 记录；为空则 `None`。
    ///
    /// `variant` 固定 [`TraeVariant::default`]（TraeWork）——见模块级「零回归前提 1」。
    fn legacy_record() -> Option<TraeApiKeyRecord> {
        let key = trae_settings::load().api_key;
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return None;
        }
        Some(TraeApiKeyRecord {
            id: LEGACY_ID.to_string(),
            name: "旧版 Key（升级迁移）".to_string(),
            variant: TraeVariant::default(),
            prefix: legacy_prefix(trimmed),
            suffix: legacy_suffix(trimmed),
            hash: sha256_hex(trimmed),
            created_at: 0,
            revoked_at: None,
            last_used_at: None,
            // legacy 合成的 Key 没有策略 ⇒ 默认「不限额 + 全部账号」（改造前行为）。
            quota_mode: QuotaMode::Unlimited,
            quota_limit: 0,
            quota_unit: QuotaUnit::Token,
            quota_period: QuotaPeriod::None,
            scope_mode: ScopeMode::All,
            scope_accounts: Vec::new(),
            scope_groups: Vec::new(),
        })
    }

    /// 读取台账文件的原始状态。
    ///
    /// - `Ok(Some(records))`：文件存在且解析成功 —— **空数组也是权威状态**（用户删光了 Key）。
    /// - `Ok(None)`：文件不存在 —— 首次运行 / 升级迁移，可合成 legacy 记录。
    /// - `Err`：文件存在但读不出 / 解析失败 —— 调用方必须拒绝鉴权，不得回落。
    fn read_ledger(&self) -> Result<Option<Vec<TraeApiKeyRecord>>, String> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str::<Vec<TraeApiKeyRecord>>(&text)
                .map(Some)
                .map_err(|error| format!("解析 {} 失败: {error}", self.path.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("读取 {} 失败: {error}", self.path.display())),
        }
    }

    /// 读取 Key 列表。
    ///
    /// **只有台账文件不存在时**才回落 `settings::load().api_key` 合成一条 legacy 记录
    /// （升级迁移），保证多 Key 化不会让老用户升级后全量 401。
    ///
    /// 文件存在时以文件为准：`[]` = 用户已删光（不得复活旧 Key）；解析失败 = 返回空列表，
    /// 调用方（[`Self::verify`]）因此拒绝全部鉴权 —— 损坏的台账不能被当成「旧 Key 有效」。
    pub fn load(&self) -> Vec<TraeApiKeyRecord> {
        match self.read_ledger() {
            Ok(Some(records)) => records,
            Ok(None) => Self::legacy_record().into_iter().collect(),
            Err(error) => {
                eprintln!("[trae-gateway] API Key 台账不可用，拒绝全部鉴权: {error}");
                Vec::new()
            }
        }
    }

    /// 读账本并区分「不存在 / 可读 / 损坏」—— **所有写路径的唯一入口**。
    ///
    /// [`Self::load`] 在损坏时返回空表（拒绝全部鉴权 = fail-closed），只可给展示与鉴权；
    /// 写路径若也走它，`create` 会「空表 + 新记录」整库覆盖 ⇒ 永久抹掉全部旧 Key。
    /// 文件不存在时与 `load` 一致：回落 legacy 记录（新建 Key 会把老 Key 一并物化）。
    fn load_checked(&self) -> Result<Vec<TraeApiKeyRecord>, String> {
        match self.read_ledger() {
            Ok(Some(records)) => Ok(records),
            Ok(None) => Ok(Self::legacy_record().into_iter().collect()),
            Err(error) => Err(format!(
                "Trae API Key 台账损坏 / 不可读，已拒绝写入以免覆盖原数据（{}）：{error}",
                self.path.display()
            )),
        }
    }

    /// 原子写回文件（调用方保证 `records` 已含需要物化的 legacy 记录）。
    fn save(&self, records: &[TraeApiKeyRecord]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let content = serde_json::to_string_pretty(records).map_err(|error| error.to_string())?;
        core_config::atomic_write(&self.path, &content).map_err(|error| error.to_string())
    }

    /// 生成 Key：明文 `sk-trae-` + 32 位 hex；返回 `(记录, 明文)`。明文仅此一次返回。
    ///
    /// 写回时先 `load_checked()`（可能含合成的 legacy 记录）再 `save()`，于是 legacy Key
    /// **一并物化落盘**——新建 Key 不会让升级前那把 Key 失效。
    ///
    /// ⚠️ 台账**损坏 / 不可读**时返回 `Err`（不覆盖原文件）—— 见 [`Self::load_checked`]。
    pub fn create(
        &self,
        name: String,
        variant: TraeVariant,
    ) -> Result<(TraeApiKeyRecord, String), String> {
        let _guard = self.guard();
        let secret = uuid::Uuid::new_v4().simple().to_string(); // 32 hex
        let plaintext = format!("sk-trae-{secret}");
        let prefix = format!("sk-trae-{}", &secret[..4]);
        // ★ 尾部 4 位（32 hex 的末 4）—— 与 WorkBuddy 侧同形，用户靠它确认是哪一把。
        let suffix = secret[secret.len() - 4..].to_string();
        let record = TraeApiKeyRecord {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            variant,
            prefix,
            suffix,
            hash: sha256_hex(&plaintext),
            created_at: core_config::now_ms(),
            revoked_at: None,
            last_used_at: None,
            // 策略默认值：不限额 + 全部账号 = 改造前行为。
            quota_mode: QuotaMode::Unlimited,
            quota_limit: 0,
            quota_unit: QuotaUnit::Token,
            quota_period: QuotaPeriod::None,
            scope_mode: ScopeMode::All,
            scope_accounts: Vec::new(),
            scope_groups: Vec::new(),
        };
        let mut records = self.load_checked()?;
        records.push(record.clone());
        self.save(&records)?;
        Ok((record, plaintext))
    }

    /// 常量时间比较哈希；返回有效记录（携带 `variant`）。无效 / 不存在 / 已吊销返回 `None`。
    pub fn verify(&self, presented: &str) -> Option<TraeApiKeyRecord> {
        let presented = presented.trim();
        if presented.is_empty() {
            return None;
        }
        let digest = sha256_hex(presented);
        for record in self.load() {
            if constant_time_eq(record.hash.as_bytes(), digest.as_bytes()) {
                if record.revoked_at.is_some() {
                    return None;
                }
                return Some(record);
            }
        }
        None
    }

    /// 更新最近使用时间（60 秒节流，避免每个请求都写盘）。
    pub fn touch(&self, id: &str) {
        let _guard = self.guard();
        // 损坏 / 不可读 ⇒ 跳过（不覆盖原台账；使用时间是统计信息，不该阻断请求）。
        let mut records = match self.load_checked() {
            Ok(records) => records,
            Err(error) => {
                eprintln!("[trae-gateway] {error}（跳过 lastUsedAt 回写）");
                return;
            }
        };
        let now = core_config::now_ms();
        let mut changed = false;
        for record in records.iter_mut() {
            if record.id == id {
                let stale = record
                    .last_used_at
                    .map(|last| now - last > 60_000)
                    .unwrap_or(true);
                if stale {
                    record.last_used_at = Some(now);
                    changed = true;
                }
                break;
            }
        }
        if changed {
            let _ = self.save(&records);
        }
    }

    /// 吊销（置 `revoked_at`，不物理删除）。首次写盘即把 legacy 一并物化。
    /// 更新策略（配额 + 账号范围）。**不动** id / hash / 吊销态 / variant。
    ///
    /// 与 WB 侧 `ApiKeyStore::update_policy` **同一套规则**（含 `KeyPolicy::normalized`
    /// 的矛盾收敛）—— 复用同一个归一函数，不各写一份。
    pub fn update_policy(&self, id: &str, policy: KeyPolicy) -> Result<(), String> {
        let policy = policy.normalized()?;
        let _guard = self.guard();
        let mut records = self.load_checked()?;
        let mut found = false;
        for record in records.iter_mut() {
            if record.id == id {
                record.quota_mode = policy.quota_mode;
                record.quota_limit = policy.quota_limit;
                record.quota_unit = policy.quota_unit;
                record.quota_period = policy.quota_period;
                record.scope_mode = policy.scope_mode;
                record.scope_accounts = policy.scope_accounts;
                record.scope_groups = policy.scope_groups;
                found = true;
                break;
            }
        }
        if !found {
            return Err("API Key 不存在".to_string());
        }
        self.save(&records)
    }

    pub fn revoke(&self, id: &str) -> Result<(), String> {
        let _guard = self.guard();
        let mut records = self.load_checked()?;
        let mut found = false;
        for record in records.iter_mut() {
            if record.id == id {
                record.revoked_at = Some(core_config::now_ms());
                found = true;
                break;
            }
        }
        if !found {
            return Err("API Key 不存在".to_string());
        }
        self.save(&records)
    }

    /// 撤销吊销（清 `revoked_at`，Key **重新可用**），不物理删除。
    ///
    /// 与 WorkBuddy 侧 [`crate::apikey::ApiKeyStore::restore`] **同构同语义**：
    /// 只接受**已吊销**的 Key；不存在 / 未吊销一律 `Err`（静默成功会让用户误判状态）。
    ///
    /// ⚠️ 与 `delete` 一样走 `load_checked()`：若台账**文件缺失**则拿到的是**合成的 legacy 记录**
    /// （文件存在时以文件为准，空数组就是空；**损坏则直接 `Err`**，不覆盖原文件）。
    /// legacy 记录 `revoked_at == None` ⇒ 对它调 `restore` 必然落到「未吊销」，**不会**
    /// 顺手把 legacy 物化落盘（`save` 只在通过闸门之后才执行）—— 这是刻意的：
    /// 一次失败的读操作不该改写用户的文件。
    pub fn restore(&self, id: &str) -> Result<(), String> {
        let _guard = self.guard();
        let mut records = self.load_checked()?;
        let target_revoked = records
            .iter()
            .find(|record| record.id == id)
            .map(TraeApiKeyRecord::is_revoked);
        match target_revoked {
            None => return Err("API Key 不存在".to_string()),
            Some(false) => return Err("该 API Key 未吊销，无需恢复".to_string()),
            Some(true) => {}
        }
        for record in records.iter_mut() {
            if record.id == id {
                record.revoked_at = None;
                break;
            }
        }
        self.save(&records)
    }

    /// 物理删除（仅允许删除**已吊销**的 Key）。
    pub fn delete(&self, id: &str) -> Result<(), String> {
        let _guard = self.guard();
        let mut records = self.load_checked()?;
        let target_revoked = records
            .iter()
            .find(|record| record.id == id)
            .map(TraeApiKeyRecord::is_revoked);
        match target_revoked {
            None => return Err("API Key 不存在".to_string()),
            Some(false) => return Err("请先吊销该 API Key 再删除".to_string()),
            Some(true) => {}
        }
        records.retain(|record| record.id != id);
        self.save(&records)
    }

    /// 列出全部 Key（含已吊销）。
    pub fn list(&self) -> Vec<TraeApiKeyRecord> {
        self.load()
    }
}

/// 两条通道共用：`list` 的响应形状（**消除形状漂移**，见 `handlers.rs` 单点构造原则）。
///
/// 返回 `{ "keys": [masked…] }`。
pub fn list_response(store: &TraeApiKeyStore) -> Value {
    let keys: Vec<Value> = store.list().iter().map(TraeApiKeyRecord::masked).collect();
    json!({ "keys": keys })
}

/// 两条通道共用：`create` 的响应形状（明文**仅此一次**返回）。
///
/// 返回 `{ "ok": true, "key": "<明文>", "record": masked }`；台账损坏 / 不可读 ⇒ `Err`。
pub fn create_response(
    store: &TraeApiKeyStore,
    name: String,
    variant: TraeVariant,
) -> Result<Value, String> {
    let (record, plaintext) = store.create(name, variant)?;
    Ok(json!({
        "ok": true,
        "key": plaintext,
        "record": record.masked(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    /* `mask_api_key` 现在**只**被测试引用（生产路径改用 `legacy_prefix` / `legacy_suffix`
    两段式，见那里的说明）⇒ import 放在测试模块里，避免 lib 构建出现 unused 警告。 */
    use super::super::mask_api_key;
    use std::sync::{Mutex, MutexGuard};

    /// 串行化所有改 `BUDDY_SWITCH_HOME` 的用例（env 是进程级全局状态）。
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    /// 把 home 指向隔离目录，并在 drop 时恢复 env 与清理目录。
    ///
    /// 必须隔离 home —— 否则会读到这台机器上真实的
    /// `~/.buddy-switch/trae/settings.json`，测试结果随环境变化。
    struct EnvGuard {
        _lock: MutexGuard<'static, ()>,
        previous_new: Option<std::ffi::OsString>,
        home: PathBuf,
    }

    impl EnvGuard {
        fn set(home: PathBuf) -> Self {
            let lock = ENV_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let previous_new = std::env::var_os("BUDDY_SWITCH_HOME");
            std::env::set_var("BUDDY_SWITCH_HOME", &home);
            Self {
                _lock: lock,
                previous_new,
                home,
            }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            match self.previous_new.take() {
                Some(value) => std::env::set_var("BUDDY_SWITCH_HOME", value),
                None => std::env::remove_var("BUDDY_SWITCH_HOME"),
            }
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }

    /// 建一个隔离 home 并返回 `(guard, store)`；store 指向隔离目录下的
    /// `api_gateway_keys.json`。
    fn isolated(tag: &str) -> (EnvGuard, TraeApiKeyStore) {
        let home = std::env::temp_dir().join(format!(
            "trae-apikey-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join(".buddy-switch").join("trae")).expect("创建隔离目录");
        let guard = EnvGuard::set(home.clone());
        let store = TraeApiKeyStore::new(
            home.join(".buddy-switch")
                .join("trae")
                .join("api_gateway_keys.json"),
        );
        (guard, store)
    }

    /// 往隔离 home 的 `settings.json` 写入一个 legacy `apiKey`。
    fn write_settings_api_key(home: &std::path::Path, key: &str) {
        let file = home
            .join(".buddy-switch")
            .join("trae")
            .join("settings.json");
        std::fs::write(file, serde_json::json!({ "apiKey": key }).to_string())
            .expect("写入 settings.json");
    }

    #[test]
    fn legacy_settings_key_verifies_and_is_traework() {
        let (guard, store) = isolated("legacy");
        let legacy_key = "sk-trae-0123456789abcdef0123456789abcdef";
        write_settings_api_key(&guard.home, legacy_key);

        // 键库文件尚不存在 —— load() 必须回落 settings.apiKey。
        assert!(!store.path().exists(), "键库文件此时不应存在");
        let record = store
            .verify(legacy_key)
            .expect("旧 settings.apiKey 必须能 verify（否则升级即全量 401）");
        assert_eq!(record.id, "legacy");
        assert_eq!(record.name, "旧版 Key（升级迁移）");
        assert_eq!(
            record.variant,
            TraeVariant::default(),
            // ★ issue #28：默认变体已改为**合并版**（`TraeMerged`）——
            //   老默认 `TraeWork` 指向已被官方合并卸载的客户端。
            "legacy 记录必须归默认变体（升级前网关只从那个池选号）"
        );
        // ★ legacy 的 prefix / suffix 是**分段**的（见 `legacy_prefix` / `legacy_suffix`）：
        // 省略号由展示层统一补，这里若带 `…` 会拼出双省略号。
        assert_eq!(record.prefix, "sk-trae-0123");
        assert_eq!(record.suffix, "cdef");
        // 分段后**信息量不丢**：与完整脱敏串（`mask_api_key`）逐段一致。
        let masked = mask_api_key(legacy_key);
        assert!(
            masked.starts_with(&record.prefix),
            "legacy 前缀必须与脱敏串同源：{masked}"
        );
        assert!(
            masked.ends_with(&record.suffix),
            "legacy 后缀必须与脱敏串同源：{masked}"
        );
        assert_eq!(record.hash, sha256_hex(legacy_key));
    }

    /// ★ legacy 的展示串与「新 Key 的展示规则」逐字等价 —— 两段拼起来就是用户看到的东西。
    ///
    /// ⚠️ 两段各自 `isolated()` 会**死锁**：`EnvGuard` 持 [`ENV_LOCK`]，
    /// 同一线程连续取两次必阻塞（本仓踩过「guard 自锁死」）。故第一段包在块作用域里，
    /// 让 guard 在进入第二段之前 drop。
    #[test]
    fn legacy_mask_uses_the_same_display_rule_as_new_keys() {
        {
            let (guard, store) = isolated("legacy-display");
            let legacy_key = "sk-trae-0123456789abcdef0123456789abcdef";
            write_settings_api_key(&guard.home, legacy_key);

            let record = store.verify(legacy_key).unwrap();
            assert_eq!(
                format!("{}••••••••{}", record.prefix, record.suffix),
                "sk-trae-0123••••••••cdef"
            );
        }

        // 短 legacy Key：前缀已覆盖整串 ⇒ 后缀必须为空（否则等于把整串拼两遍）。
        let (guard, store) = isolated("legacy-short");
        write_settings_api_key(&guard.home, "short");
        let short = store.verify("short").unwrap();
        assert_eq!(short.prefix, "short");
        assert_eq!(short.suffix, "", "≤12 字符的 legacy Key 不该有后缀");
    }

    /// ★ 新 Key 的 `suffix` 恰好 4 位、且**就是明文的末 4 位**（供用户核对）。
    ///
    /// 与 WorkBuddy 侧 `apikey.rs` 的同类断言同形；4 位不足以还原 32 位 secret，
    /// 所以「明文以 suffix 结尾」是**必然**而非泄露。
    #[test]
    fn new_key_suffix_is_the_last_four_of_the_plaintext() {
        let (_guard, store) = isolated("suffix");
        let (record, plaintext) = store
            .create("suffix".to_string(), TraeVariant::Trae)
            .unwrap();
        assert_eq!(record.suffix.chars().count(), 4, "suffix 应恰好 4 位");
        assert!(
            plaintext.ends_with(&record.suffix),
            "suffix 就是明文末 4 位（供用户核对）"
        );
        // 脱敏出口必须带上它 —— 否则前端拼不出 `prefix••••••••suffix`。
        assert_eq!(record.masked()["suffix"], json!(record.suffix));
    }

    #[test]
    fn creating_a_new_key_materializes_legacy_and_keeps_it_valid() {
        let (guard, store) = isolated("materialize");
        let legacy_key = "sk-trae-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        write_settings_api_key(&guard.home, legacy_key);

        let (_record, new_plaintext) = store
            .create("新 Key".to_string(), TraeVariant::Trae)
            .unwrap();

        // 旧 Key 仍有效（legacy 一并物化落盘）。
        assert!(
            store.verify(legacy_key).is_some(),
            "新建 Key 后旧 Key 不得失效"
        );
        assert!(
            store.verify(&new_plaintext).is_some(),
            "新 Key 必须立即可用"
        );

        // 磁盘上应同时存在 legacy 记录与新记录。
        let on_disk = std::fs::read_to_string(store.path()).unwrap();
        assert!(
            on_disk.contains("legacy"),
            "legacy 记录必须被物化: {on_disk}"
        );
        assert!(!on_disk.contains(legacy_key), "磁盘不得出现明文：{on_disk}");
    }

    #[test]
    fn revoking_legacy_makes_it_invalid() {
        let (guard, store) = isolated("revoke-legacy");
        let legacy_key = "sk-trae-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        write_settings_api_key(&guard.home, legacy_key);
        assert!(store.verify(legacy_key).is_some());

        store.revoke("legacy").expect("吊销 legacy 记录");
        assert!(
            store.verify(legacy_key).is_none(),
            "吊销后旧 Key 必须失效（以文件为准）"
        );
        assert!(store
            .list()
            .iter()
            .any(|record| record.id == "legacy" && record.is_revoked()));
    }

    /// ★★ 吊销并**删除**最后一把 legacy Key 后，旧 Key 不得复活（2026-12-07 评审 P1）。
    ///
    /// 复活路径：`delete` 把台账写成 `[]` → 旧 `load()` 见「空」回落 `settings.json` →
    /// 又合成一把 `revoked_at = None` 的 legacy 记录 ⇒ 已删除的 Key 重新可用。
    /// 修复后「空数组」是权威状态；同一实例与重启（新实例）都必须拒绝。
    #[test]
    fn deleting_the_last_legacy_key_does_not_resurrect_it() {
        let (guard, store) = isolated("legacy-delete");
        let legacy_key = "sk-trae-dddddddddddddddddddddddddddddddd";
        write_settings_api_key(&guard.home, legacy_key);
        assert!(
            store.verify(legacy_key).is_some(),
            "前置：legacy Key 应可用"
        );

        store.revoke("legacy").expect("吊销 legacy 记录");
        store.delete("legacy").expect("删除 legacy 记录");
        assert!(store.list().is_empty(), "台账应为空数组");
        assert_eq!(
            std::fs::read_to_string(store.path()).unwrap().trim(),
            "[]",
            "删除最后一把 Key 后落盘必须是空数组（不是文件缺失）"
        );

        assert!(
            store.verify(legacy_key).is_none(),
            "删除后旧 Key 必须失效（不得从 settings.apiKey 复活）"
        );
        // 模拟重启：新实例读同一份台账，结论必须一致。
        let restarted = TraeApiKeyStore::new(store.path().to_path_buf());
        assert!(
            restarted.verify(legacy_key).is_none(),
            "重启后旧 Key 仍必须失效"
        );
        assert!(restarted.list().is_empty(), "重启后台账仍应为空");
    }

    /// 空数组是权威状态：即使 `settings.apiKey` 还在，也不得回落。
    #[test]
    fn empty_ledger_file_is_authoritative_over_settings_api_key() {
        let (guard, store) = isolated("legacy-empty-file");
        let legacy_key = "sk-trae-ffffffffffffffffffffffffffffffff";
        write_settings_api_key(&guard.home, legacy_key);
        std::fs::write(store.path(), "[]").unwrap();

        assert!(store.verify(legacy_key).is_none(), "空台账不得回落旧 Key");
        assert!(store.list().is_empty());
    }

    /// 损坏的台账必须**拒绝鉴权**，而不是回落成「legacy 有效」。
    #[test]
    fn corrupt_ledger_rejects_auth_instead_of_falling_back() {
        let (guard, store) = isolated("legacy-corrupt");
        let legacy_key = "sk-trae-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
        write_settings_api_key(&guard.home, legacy_key);
        std::fs::write(store.path(), "{ not a key ledger").unwrap();

        assert!(
            store.verify(legacy_key).is_none(),
            "损坏台账不得回落 legacy（否则损坏=旧 Key 有效）"
        );
        assert!(store.list().is_empty());
        // 读路径不产生副作用：文件保持原样，便于用户手工修复。
        assert_eq!(
            std::fs::read_to_string(store.path()).unwrap(),
            "{ not a key ledger"
        );
    }

    #[test]
    fn plaintext_never_touches_disk() {
        let (_guard, store) = isolated("noplaintext");
        let (_record, plaintext) = store
            .create("k".to_string(), TraeVariant::TraeWork)
            .unwrap();
        let on_disk = std::fs::read_to_string(store.path()).unwrap();
        assert!(!on_disk.contains(&plaintext), "磁盘不得出现明文：{on_disk}");
        assert!(
            plaintext.starts_with("sk-trae-") && plaintext.len() == "sk-trae-".len() + 32,
            "明文形态应为 sk-trae-<32hex>：{plaintext}"
        );
    }

    #[test]
    fn variant_serializes_to_underscore_ids() {
        let (_guard, store) = isolated("variant-ser");
        let (work, _) = store
            .create("工作".to_string(), TraeVariant::TraeWork)
            .unwrap();
        let (cn, _) = store.create("国内".to_string(), TraeVariant::Trae).unwrap();
        let on_disk = std::fs::read_to_string(store.path()).unwrap();

        assert_eq!(work.variant, TraeVariant::TraeWork);
        assert_eq!(cn.variant, TraeVariant::Trae);
        // 必须是 as_str() 的下划线形态，而不是派生 serde 的 "traework"/"traecn"。
        assert!(on_disk.contains("\"trae_work\""), "{on_disk}");
        assert!(on_disk.contains("\"trae_cn\""), "{on_disk}");
        assert!(
            !on_disk.contains("\"traework\"") && !on_disk.contains("\"traecn\""),
            "不得使用派生 serde 的小写形态：{on_disk}"
        );

        // 读回后 variant 不丢。
        let reloaded = store.list();
        assert_eq!(
            reloaded.iter().find(|r| r.id == work.id).unwrap().variant,
            TraeVariant::TraeWork
        );
        assert_eq!(
            reloaded.iter().find(|r| r.id == cn.id).unwrap().variant,
            TraeVariant::Trae
        );
    }

    #[test]
    fn missing_variant_key_defaults_to_traework() {
        // 老键库文件里没有 variant 键 → 读出即 TraeWork（零回归前提 1）。
        let (guard, store) = isolated("missing-variant");
        let legacy_hash = sha256_hex("sk-trae-cccccccccccccccccccccccccccccccc");
        let raw = serde_json::json!([{
            "id": "old",
            "name": "旧记录",
            "prefix": "sk-trae-cccc",
            "hash": legacy_hash,
            "createdAt": 1,
            "revokedAt": null,
        }]);
        std::fs::write(store.path(), raw.to_string()).unwrap();
        // 隔离目录里没有 settings.json，确保走的是文件而非 legacy 回落。
        let _ = guard.home;
        let record = store
            .verify("sk-trae-cccccccccccccccccccccccccccccccc")
            .unwrap();
        assert_eq!(
            record.variant,
            TraeVariant::default(),
            "缺 variant 字段须回落默认变体"
        );
    }

    #[test]
    fn unknown_variant_falls_back_to_default() {
        let (_guard, store) = isolated("unknown-variant");
        let raw = serde_json::json!([{
            "id": "x",
            "name": "x",
            "variant": "doubao",
            "prefix": "sk-trae-0000",
            "hash": sha256_hex("k"),
            "createdAt": 1,
            "revokedAt": null,
        }]);
        std::fs::write(store.path(), raw.to_string()).unwrap();
        let record = &store.list()[0];
        assert_eq!(record.variant, TraeVariant::default(), "未知变体应回落默认");
    }

    #[test]
    fn verify_rejects_one_byte_and_wrong_length() {
        let (_guard, store) = isolated("verify");
        let (_record, plaintext) = store.create("k".to_string(), TraeVariant::Trae).unwrap();
        let mut different = plaintext.clone().into_bytes();
        let last = different.len() - 1;
        different[last] = if different[last] == b'0' { b'1' } else { b'0' };
        assert!(store
            .verify(&String::from_utf8(different).unwrap())
            .is_none());
        assert!(store.verify("x").is_none());
        assert!(store.verify("").is_none());
    }

    #[test]
    fn delete_requires_revoke_first() {
        let (_guard, store) = isolated("delete");
        let (record, _) = store
            .create("k".to_string(), TraeVariant::TraeWork)
            .unwrap();
        assert!(store.delete(&record.id).is_err(), "未吊销不得删除");
        store.revoke(&record.id).unwrap();
        store.delete(&record.id).unwrap();
        assert!(store.list().is_empty());
    }

    #[test]
    fn revoke_and_delete_unknown_are_rejected() {
        let (_guard, store) = isolated("unknown-op");
        assert_eq!(store.revoke("missing"), Err("API Key 不存在".to_string()));
        assert_eq!(store.delete("missing"), Err("API Key 不存在".to_string()));
        assert_eq!(store.restore("missing"), Err("API Key 不存在".to_string()));
    }

    #[test]
    fn restore_revives_revoked_and_rejects_active() {
        let (_guard, store) = isolated("restore");
        let (record, plaintext) = store.create("恢复".to_string(), TraeVariant::Trae).unwrap();

        // 未吊销 ⇒ 无需恢复（响亮失败，不静默成功）。
        assert_eq!(
            store.restore(&record.id),
            Err("该 API Key 未吊销，无需恢复".to_string())
        );

        store.revoke(&record.id).unwrap();
        assert!(store.verify(&plaintext).is_none(), "已吊销 Key 应拒绝");

        store.restore(&record.id).unwrap();
        // ★ 判据锚在**行为**上：恢复 = Key 重新可用（只看 `revoked_at` 会永远绿）。
        assert!(
            store.verify(&plaintext).is_some(),
            "恢复后 Key 必须重新可用"
        );
        let after = store
            .list()
            .into_iter()
            .find(|item| item.id == record.id)
            .expect("恢复不应删除记录");
        assert!(!after.is_revoked());
        assert_eq!(after.variant, record.variant, "恢复不得改动归属程序位");
        assert_eq!(after.hash, record.hash, "恢复不得改动 hash");
    }

    /// ★ 恢复一把不得连带恢复另一把（错的实现常写成「无条件全清 `revoked_at`」）。
    #[test]
    fn restore_touches_only_the_target_key() {
        let (_guard, store) = isolated("restore-scope");
        let (first, first_plaintext) = store
            .create("first".to_string(), TraeVariant::Trae)
            .unwrap();
        let (second, second_plaintext) = store
            .create("second".to_string(), TraeVariant::TraeWork)
            .unwrap();
        store.revoke(&first.id).unwrap();
        store.revoke(&second.id).unwrap();

        store.restore(&first.id).unwrap();
        assert!(
            store.verify(&first_plaintext).is_some(),
            "被恢复的 Key 应可用"
        );
        assert!(
            store.verify(&second_plaintext).is_none(),
            "另一把必须仍是吊销态"
        );
    }

    /// ★ legacy **仅在内存里合成**：一次失败的 `restore` 不得把 legacy 顺手物化落盘。
    ///
    /// 与 `revoke` / `delete`（通过闸门后必然 `save`）不同，恢复失败的路径**不能在
    /// 用户磁盘上留下副作用** —— 否则用户只是点错一次，键库文件就被凭空创建。
    #[test]
    fn restore_on_legacy_only_state_does_not_materialize_the_file() {
        let (guard, store) = isolated("restore-legacy-nofile");
        write_settings_api_key(&guard.home, "sk-trae-dddddddddddddddddddddddddddddddd");
        assert!(!store.path().exists(), "键库文件此时不应存在");

        assert_eq!(
            store.restore("legacy"),
            Err("该 API Key 未吊销，无需恢复".to_string())
        );
        assert!(
            !store.path().exists(),
            "失败的恢复不得创建 / 改写用户的键库文件"
        );
    }

    #[test]
    fn legacy_ledger_without_policy_fields_reads_as_before() {
        // 老台账：无策略七件套 ⇒ 默认「不限额 + 全部账号」= 改造前行为。
        // ★ Trae 台账落盘是 **camelCase**（struct 上有 `rename_all = "camelCase"`，
        //   与 WB 侧相反 —— WB 落 snake_case、只在 masked 里转 camelCase）。
        //   用错形态测的就不是真台账。
        let legacy = serde_json::json!([{
            "id": "old", "name": "old", "variant": "trae_work", "prefix": "sk-trae-a1b2",
            "suffix": "9f3c", "hash": "h", "createdAt": 1, "revokedAt": null,
            "lastUsedAt": null
        }]);
        let records: Vec<TraeApiKeyRecord> = serde_json::from_value(legacy).unwrap();
        let record = &records[0];
        assert_eq!(record.quota_mode, QuotaMode::Unlimited);
        assert_eq!(record.scope_mode, ScopeMode::All);
        assert!(record.scope_accounts.is_empty());
        assert_eq!(
            crate::apikey::quota_verdict_for_policy(&record.policy(), u64::MAX),
            crate::apikey::QuotaVerdict::Ok,
            "老 Key 不得被限额"
        );
    }

    #[test]
    fn update_policy_writes_and_normalizes_like_the_wb_side() {
        let (_guard, store) = isolated("policy");
        let (record, _) = store
            .create("p".to_string(), TraeVariant::default())
            .unwrap();

        // 空白名单 ⇒ 拒绝（与 WB 侧同一规则）。
        assert!(store
            .update_policy(
                &record.id,
                KeyPolicy {
                    quota_mode: QuotaMode::Limited,
                    quota_limit: 10,
                    quota_unit: QuotaUnit::Request,
                    quota_period: QuotaPeriod::Daily,
                    scope_mode: ScopeMode::Selected,
                    scope_accounts: vec![],
                    scope_groups: vec![],
                }
            )
            .is_err());

        store
            .update_policy(
                &record.id,
                KeyPolicy {
                    quota_mode: QuotaMode::Limited,
                    quota_limit: 500,
                    quota_unit: QuotaUnit::Token,
                    quota_period: QuotaPeriod::Monthly,
                    scope_mode: ScopeMode::Selected,
                    scope_accounts: vec!["u1".into()],
                    scope_groups: vec![],
                },
            )
            .unwrap();
        let after = store
            .list()
            .into_iter()
            .find(|r| r.id == record.id)
            .unwrap();
        assert_eq!(after.quota_limit, 500);
        assert_eq!(after.quota_period, QuotaPeriod::Monthly);
        assert_eq!(after.scope_accounts, vec!["u1".to_string()]);
        // 不动身份字段。
        assert_eq!(after.hash, record.hash);
        assert_eq!(after.variant, record.variant);

        // 矛盾归一：不限额 ⇒ 清上限。
        store
            .update_policy(
                &record.id,
                KeyPolicy {
                    quota_mode: QuotaMode::Unlimited,
                    quota_limit: 999,
                    quota_unit: QuotaUnit::Token,
                    quota_period: QuotaPeriod::None,
                    scope_mode: ScopeMode::All,
                    scope_accounts: vec!["u1".into()],
                    scope_groups: vec![],
                },
            )
            .unwrap();
        let normalized = store
            .list()
            .into_iter()
            .find(|r| r.id == record.id)
            .unwrap();
        assert_eq!(normalized.quota_limit, 0);
        assert!(normalized.scope_accounts.is_empty());
    }

    #[test]
    fn masked_is_explicit_non_secret_whitelist() {
        let (_guard, store) = isolated("masked");
        let (record, plaintext) = store
            .create("masked".to_string(), TraeVariant::Trae)
            .unwrap();
        let masked = record.masked();
        let object = masked.as_object().unwrap();
        let fields: std::collections::BTreeSet<&str> = object.keys().map(String::as_str).collect();
        let expected: std::collections::BTreeSet<&str> = [
            "id",
            "name",
            "variant",
            "prefix",
            "suffix",
            "createdAt",
            "revokedAt",
            "revoked",
            "lastUsedAt",
            // ★ issue #76：策略七件套也进掩码视图（与 WB 侧同款显式白名单）。
            //   前端共用一套 `KeyPolicy` 类型 ⇒ 两边掩码形态必须一致。
            "quotaMode",
            "quotaLimit",
            "quotaUnit",
            "quotaPeriod",
            "scopeMode",
            "scopeAccounts",
            "scopeGroups",
        ]
        .into_iter()
        .collect();
        assert_eq!(fields, expected);
        assert!(!object.contains_key("hash"));
        assert!(!masked.to_string().contains(&record.hash));
        assert!(!masked.to_string().contains(&plaintext));
        assert_eq!(masked["variant"], json!("trae_cn"));
        assert_eq!(masked["revoked"], json!(false));
    }

    #[test]
    fn list_response_and_create_response_shapes_are_pinned() {
        let (_guard, store) = isolated("responses");
        let list = list_response(&store);
        assert!(list.get("keys").unwrap().is_array());

        let created = create_response(&store, "新".to_string(), TraeVariant::TraeWork).unwrap();
        let object = created.as_object().unwrap();
        let fields: std::collections::BTreeSet<&str> = object.keys().map(String::as_str).collect();
        let expected: std::collections::BTreeSet<&str> =
            ["ok", "key", "record"].into_iter().collect();
        assert_eq!(fields, expected);

        // list_response 必须反映刚创建的 Key。
        let list = list_response(&store);
        assert_eq!(list["keys"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn two_instances_share_state_via_disk() {
        let (_guard, store) = isolated("shared");
        let second = TraeApiKeyStore::new(store.path().to_path_buf());
        let (_record, plaintext) = store
            .create("shared".to_string(), TraeVariant::TraeWork)
            .unwrap();
        assert!(
            second.verify(&plaintext).is_some(),
            "另一实例应能看到新建 Key"
        );
    }

    #[test]
    fn touch_is_throttled_for_recent_use() {
        let (_guard, store) = isolated("touch");
        let (record, _) = store
            .create("touch".to_string(), TraeVariant::TraeWork)
            .unwrap();
        store.touch(&record.id);
        let first = store
            .list()
            .into_iter()
            .find(|item| item.id == record.id)
            .unwrap()
            .last_used_at;
        assert!(first.is_some());
        store.touch(&record.id);
        let second = store
            .list()
            .into_iter()
            .find(|item| item.id == record.id)
            .unwrap()
            .last_used_at;
        assert_eq!(second, first, "60 秒内不得重复写盘");
    }

    /// ★★ 写操作必须与**备份导入**共用同一把闸门（2026-12-05 安全审计 P1）。
    ///
    /// ## 现场形态
    ///
    /// 备份导入走 `backup_sections::write_json_section`（core 直接写
    /// `trae/api_gateway_keys.json`），管理面走本存储的 `revoke`。两边各持一个
    /// `Mutex` 时它们**并行**：导入读到「吊销前」的整库快照，落盘把刚写的
    /// `revoked_at` 抹掉 —— 已吊销的 Key 复活，且两边都返回成功。
    ///
    /// ## 为什么判据是「闸门被占时 revoke 必须等待」
    ///
    /// 「并发跑一遍再看结果」无法稳定复现（谁先落盘取决于调度）。而「同路径闸门被
    /// 占住 ⇒ 写操作不得完成」是共用锁的**充要机械保证**：锁在 ⇒ 两段临界区不可能重叠。
    ///
    /// 可证伪：删掉 `revoke` 里的 `let _guard = self.guard();` ⇒ 第一条断言红。
    #[test]
    fn revoke_waits_for_the_shared_file_gate() {
        let (_guard, store) = isolated("gate");
        let (record, _) = store
            .create("并发".to_string(), TraeVariant::TraeWork)
            .unwrap();
        let store = std::sync::Arc::new(store);
        let path = store.path().to_path_buf();
        let (tx, rx) = std::sync::mpsc::channel();

        buddy_switch_core::modules::file_gate::with_lock(&path, || {
            let store = store.clone();
            let id = record.id.clone();
            let tx = tx.clone();
            std::thread::spawn(move || {
                let outcome = store.revoke(&id);
                let _ = tx.send(outcome.is_ok());
            });
            assert!(
                rx.recv_timeout(std::time::Duration::from_millis(150))
                    .is_err(),
                "同路径闸门被占时 revoke 必须等待 —— 说明它没和备份导入共用一把锁"
            );
        });

        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(5)),
            Ok(true),
            "闸门释放后吊销必须成功"
        );
    }

    /// ★★ 台账损坏时写路径必须**拒绝写入**（不覆盖原文件），而不是容错成空表再整库覆盖。
    ///
    /// 改造前 `create` 走 `load()`（损坏 ⇒ 空表）→ push → save：一次 JSON 损坏就永久
    /// 抹掉全部旧 Key。可证伪：把写路径改回 `self.load()` ⇒ 本用例红。
    #[test]
    fn corrupt_ledger_is_never_overwritten_by_writes() {
        let (_guard, store) = isolated("corrupt");
        let path = store.path().to_path_buf();
        let corrupt = r#"[{"id":"broken","name":"x""#;
        std::fs::write(&path, corrupt).unwrap();

        let error = store
            .create("新".to_string(), TraeVariant::TraeWork)
            .expect_err("台账损坏时 create 必须失败，不能覆盖原文件");
        assert!(error.contains("损坏"), "错误要可读地点明台账损坏：{error}");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            corrupt,
            "失败的 create 不得改写原台账"
        );

        for error in [
            store.revoke("any").unwrap_err(),
            store.restore("any").unwrap_err(),
            store.delete("any").unwrap_err(),
            store
                .update_policy("any", KeyPolicy::default())
                .unwrap_err(),
        ] {
            assert!(
                error.contains("损坏"),
                "写操作应报台账损坏而不是「Key 不存在」：{error}"
            );
        }
        // touch / ensure_api_key：损坏时不得覆盖原文件（ensure 也不得凭空造新明文）
        store.touch("any");
        assert!(
            crate::trae::ensure_api_key(&store).is_none(),
            "台账损坏时 ensure_api_key 不得凭空生成新 Key"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), corrupt);
    }
}
