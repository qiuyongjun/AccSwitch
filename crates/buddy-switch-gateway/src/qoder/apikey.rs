//! Qoder 网关的多 API Key 存储（`sk-qoder-` 前缀 + **归属区域** + 三态动作）。
//!
//! 与 Trae 侧（`trae/apikey.rs`）**同款结构**：明文不落库、只存 `sha256`；
//! `prefix` / `suffix` 供脱敏展示（`prefix••••••••suffix`，**不含省略号**）；三态动作
//! **吊销 → 恢复 → 删除**，且**已吊销的行必须同时给「恢复 + 删除」两个出口**
//! （两平台同形的产品纪律 —— 只给删除会让「误吊销」只能靠删号重来）。
//!
//! ## 前缀为什么是 `sk-qoder-`（2026-10-17 改）
//!
//! 四条产品线的 Key 前缀是**同一族**，看一眼就知道该配哪个地址：
//! `sk-wb-`（WorkBuddy）· `sk-trae-`（Trae）· **`sk-qoder-`（Qoder）** · `sk-uni-`（统一网关）。
//! 原先 Qoder 用短前缀 `qd-`，与另外三条不成族——用户手里一把 `qd-…` 的 Key
//! 无从判断它属于哪个网关，AI 工具的「按前缀认提供商」规则也匹配不上。
//!
//! ⚠️ **兼容**：校验只比对 `sha256(完整明文)`，**不看前缀** ⇒ 老 `qd-…` Key
//! 升级后照常可用（改名前创建的记录原样留在磁盘上）；只有**新创建**的 Key 用新前缀。
//!
//! ## 与 Trae 侧的**两处刻意差异**
//!
//! 1. **绑定 `region` 而不是程序位**：Qoder 没有程序位轴（一个区域一本账号库、一套端点），
//!    网关按区域选池 ⇒ Key 归属就是区域。
//! 2. **没有 legacy 回落**：Qoder 网关是新增产品线，不存在「设置里的旧 apiKey」可迁 ——
//!    不照搬 Trae 的 `settings.api_key` 合成回落（那会把别人的历史包袱搬进来）。

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use buddy_switch_core::modules::qoder::region::QoderRegion;

/* ★ issue #76：策略类型**直接复用** WorkBuddy 侧那一套（`crate::apikey`）。
三条产品线的 Key 策略语义完全相同，各定义一份必然漂移。
鉴权比较也复用同一份实现（常量时间比较 + sha256），安全属性只定义一次。 */
use crate::apikey::{
    constant_time_eq, sha256_hex, KeyPolicy, QuotaMode, QuotaPeriod, QuotaUnit, ScopeMode,
};

/// 新 Key 的前缀字面量（创建时 `sk-qoder-<secret 前 4 位>`）。
///
/// 与 `sk-wb-` / `sk-trae-` / `sk-uni-` 同族；改这里只影响**新建**的 Key。
pub const KEY_PREFIX: &str = "sk-qoder-";

/// 明文 Key 的密钥段长度（32 位十六进制，与另三条产品线一致）。
const SECRET_HEX_LEN: usize = 32;

/// 区域 ↔ 字符串（磁盘 / 线上形状 `"cn"` / `"global"`；与 `QoderRegion::as_str` 一致）。
fn region_as_str<S: serde::Serializer>(
    region: &QoderRegion,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(region.as_str())
}

fn region_from_str<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<QoderRegion, D::Error> {
    let raw = String::deserialize(deserializer)?;
    Ok(QoderRegion::parse(&raw).unwrap_or_default())
}

/// 单条 Qoder API Key（明文不落库）。**含归属区域**。
///
/// 磁盘 / 线上形状为 camelCase（`createdAt` / `revokedAt` / `lastUsedAt`），
/// 前端类型逐字对齐。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QoderApiKeyRecord {
    pub id: String,
    pub name: String,
    /// 归属区域；缺省 = [`QoderRegion::default`]（国内版）。
    #[serde(
        default,
        serialize_with = "region_as_str",
        deserialize_with = "region_from_str"
    )]
    pub region: QoderRegion,
    /// 前缀（脱敏展示用），如 `sk-qoder-a1b2`。⚠️ **不含省略号**。
    pub prefix: String,
    /// 尾部 4 位（如 `9f3c`）。列表显示 `prefix••••••••suffix`。
    #[serde(default)]
    pub suffix: String,
    /// `sha256(hex)` of 完整明文 Key。
    pub hash: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    /* ── 策略（issue #76）—— 与 WB / Trae 侧同形同义，全 `#[serde(default)]`
    ⇒ 老台账零迁移（读出来 = 改造前行为：不限额 + 全部账号）。 ── */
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
    #[serde(default)]
    pub scope_accounts: Vec<String>,
    #[serde(default)]
    pub scope_groups: Vec<String>,
}

impl QoderApiKeyRecord {
    /// 脱敏展示（**不含 hash**，可安全下发到前端）。
    pub fn masked(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "region": self.region.as_str(),
            "prefix": self.prefix,
            "suffix": self.suffix,
            "createdAt": self.created_at,
            "revokedAt": self.revoked_at,
            "revoked": self.revoked_at.is_some(),
            "lastUsedAt": self.last_used_at,
            /* 策略七件套（issue #76）—— 与 WB / Trae 侧同形，前端共用一套构件。 */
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

    pub fn is_revoked(&self) -> bool {
        self.revoked_at.is_some()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn random_id() -> String {
    // 新 Key 的 id 与 secret 都来自 UUID（v4）：id 不泄密，secret 是 32 位十六进制。
    uuid::Uuid::new_v4().simple().to_string()
}

/// 读写 `qoder/gateway_keys.json` 的多 Key 存储。
///
/// **无进程内缓存**：每次操作都读盘 —— 独立监听与宿主路由两份实例创建即可见、
/// 吊销即时生效（与 Trae / WB 侧同一纪律）。
pub struct QoderApiKeyStore {
    path: PathBuf,
    /// 写闸门：保护「整库读改写」这一段（`Mutex` 不可重入，写操作**不得互相调用**）。
    ///
    /// ## 为什么必须有（2026-12-05 安全审计 P1）
    ///
    /// 与 WB / Trae 侧同形：写操作都是「整库 `load()` → 改 → 整库 `save()`」，
    /// 没有互斥时 `touch`（每请求）与 `revoke`（安全操作）会互相整份覆盖 ——
    /// 已吊销的 Key 被 `touch` 的旧快照「复活」，且两边都返回成功。
    ///
    /// 闸门来自 [`buddy_switch_core::modules::file_gate`]（**按路径**分键的全局表）：
    /// 备份导入会直接写同一个 `qoder/api_gateway_keys.json`，两边必须拿同一把锁。
    gate: std::sync::Arc<std::sync::Mutex<()>>,
}

impl QoderApiKeyStore {
    /// 新建存储（不读取文件；每次操作实时读盘）。
    pub fn new(path: PathBuf) -> Self {
        let gate = buddy_switch_core::modules::file_gate::gate_for(&path);
        Self { path, gate }
    }

    /// 取写闸门（中毒视为可用）。
    fn guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.gate
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// 存储文件路径（供诊断/展示）。
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    /// 读取 Key 列表（文件缺失 / 损坏 ⇒ 空表）—— 只供展示与鉴权（空表 = 全部拒绝）。
    pub fn load(&self) -> Vec<QoderApiKeyRecord> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str::<Vec<QoderApiKeyRecord>>(&text).unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    }

    /// 读账本并区分「不存在 / 可读 / 损坏」—— **所有写路径的唯一入口**。
    ///
    /// 损坏时 `load()` 容错成空表只可给展示与鉴权；写路径若也走它，`create` 会
    /// 「空表 + 新记录」整库覆盖 ⇒ 永久抹掉全部旧 Key。
    fn load_checked(&self) -> Result<Vec<QoderApiKeyRecord>, String> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str::<Vec<QoderApiKeyRecord>>(&text).map_err(|error| {
                format!(
                    "Qoder API Key 台账损坏，已拒绝写入以免覆盖原数据（{}）：{error}",
                    self.path.display()
                )
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(format!(
                "读取 Qoder API Key 台账失败，已拒绝写入以免覆盖原数据（{}）：{error}",
                self.path.display()
            )),
        }
    }

    fn save(&self, records: &[QoderApiKeyRecord]) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let text = serde_json::to_string_pretty(records).map_err(|error| error.to_string())?;
        buddy_switch_core::modules::config::atomic_write(&self.path, &text)
            .map_err(|error| error.to_string())
    }

    /// 创建一把新 Key：返回 `(记录, 明文)` —— **明文只在这一刻出现一次**。
    pub fn create(
        &self,
        name: String,
        region: QoderRegion,
    ) -> Result<(QoderApiKeyRecord, String), String> {
        let _guard = self.guard();
        // 明文形态与另三条产品线逐字同族：`sk-qoder-` + 32 位 hex。
        let secret = format!("{KEY_PREFIX}{}", &random_id()[..SECRET_HEX_LEN]);
        let record = QoderApiKeyRecord {
            id: random_id(),
            name: if name.trim().is_empty() {
                "未命名 Key".to_string()
            } else {
                name.trim().to_string()
            },
            region,
            prefix: format!(
                "{KEY_PREFIX}{}",
                &secret[KEY_PREFIX.len()..KEY_PREFIX.len() + 4]
            ),
            suffix: secret.chars().skip(secret.chars().count() - 4).collect(),
            hash: sha256_hex(&secret),
            created_at: now_ms(),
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
        Ok((record, secret))
    }

    /// 校验一把明文 Key：命中且未吊销 ⇒ 记录，并**顺手 touch** `lastUsedAt`。
    pub fn verify(&self, presented: &str) -> Option<QoderApiKeyRecord> {
        let trimmed = presented.trim();
        if trimmed.is_empty() {
            return None;
        }
        let digest = sha256_hex(trimmed);
        let records = self.load();
        let record = records.iter().find(|record| {
            constant_time_eq(record.hash.as_bytes(), digest.as_bytes()) && !record.is_revoked()
        })?;
        self.touch(&record.id);
        Some(record.clone())
    }

    /// 记录一次使用（写盘失败**忽略** —— 使用时间戳是统计信息，不能阻断请求）。
    pub fn touch(&self, id: &str) {
        let _guard = self.guard();
        // 损坏 / 不可读 ⇒ 跳过（不覆盖原台账；使用时间是统计信息，不该阻断请求）。
        let mut records = match self.load_checked() {
            Ok(records) => records,
            Err(error) => {
                eprintln!("[qoder-gateway] {error}（跳过 lastUsedAt 回写）");
                return;
            }
        };
        if let Some(record) = records.iter_mut().find(|record| record.id == id) {
            record.last_used_at = Some(now_ms());
            let _ = self.save(&records);
        }
    }

    /// 吊销（置 `revoked_at`；已吊销 ⇒ 可读错误）。
    /// 更新策略（配额 + 账号范围）。**不动** id / hash / 吊销态 / region。
    ///
    /// 与 WB / Trae 侧**同一套规则**（复用 `KeyPolicy::normalized`）。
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
        let record = records
            .iter_mut()
            .find(|record| record.id == id)
            .ok_or_else(|| "找不到该 Key".to_string())?;
        if record.is_revoked() {
            return Err("该 Key 已是吊销状态".to_string());
        }
        record.revoked_at = Some(now_ms());
        self.save(&records)
    }

    /// 恢复吊销（清 `revoked_at`；未吊销 ⇒ 可读错误）。
    pub fn restore(&self, id: &str) -> Result<(), String> {
        let _guard = self.guard();
        let mut records = self.load_checked()?;
        let record = records
            .iter_mut()
            .find(|record| record.id == id)
            .ok_or_else(|| "找不到该 Key".to_string())?;
        if !record.is_revoked() {
            return Err("该 Key 未被吊销，无需恢复".to_string());
        }
        record.revoked_at = None;
        self.save(&records)
    }

    /// 删除（**仅已吊销可删** —— 未吊销必须先吊销，防误删在用凭据）。
    pub fn delete(&self, id: &str) -> Result<(), String> {
        let _guard = self.guard();
        let records = self.load_checked()?;
        let record = records
            .iter()
            .find(|record| record.id == id)
            .ok_or_else(|| "找不到该 Key".to_string())?;
        if !record.is_revoked() {
            return Err("只能删除已吊销的 Key：请先吊销，再删除".to_string());
        }
        let remaining: Vec<QoderApiKeyRecord> = records
            .into_iter()
            .filter(|record| record.id != id)
            .collect();
        self.save(&remaining)
    }

    /// 列表（脱敏）。
    pub fn list(&self) -> Vec<Value> {
        self.load().iter().map(QoderApiKeyRecord::masked).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (QoderApiKeyStore, PathBuf) {
        let path = std::env::temp_dir().join(format!("qoder-keys-test-{}.json", random_id()));
        (QoderApiKeyStore::new(path.clone()), path)
    }

    /// 三态动作的合同：吊销 → 恢复 → 删除；未吊销不可删；记录里**永远没有明文**。
    ///
    /// 变异：把 `delete` 的「仅已吊销可删」守卫删掉 ⇒ 本测试红。
    #[test]
    fn key_lifecycle_three_states_and_no_plaintext_on_disk() {
        let (store, path) = temp_store();
        let (record, secret) = store.create("测试".into(), QoderRegion::Cn).unwrap();
        assert!(secret.starts_with(KEY_PREFIX), "{secret}");
        assert!(record.prefix.starts_with(KEY_PREFIX));

        // 明文**不落盘**：磁盘文件里不得出现 secret 本体。
        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains(&secret), "磁盘出现明文 Key");

        // 校验通过 + touch 生效。
        assert!(store.verify(&secret).is_some());
        assert!(store.load()[0].last_used_at.is_some());

        // 未吊销不可删。
        assert!(store.delete(&record.id).is_err());
        // 吊销（幂等保护）→ 校验失败。
        store.revoke(&record.id).unwrap();
        assert!(store.revoke(&record.id).is_err());
        assert!(store.verify(&secret).is_none(), "吊销后必须拒绝");
        // 恢复 → 又能用。
        store.restore(&record.id).unwrap();
        assert!(store.verify(&secret).is_some());
        assert!(store.restore(&record.id).is_err(), "未吊销无需恢复");
        // 吊销 → 删除。
        store.revoke(&record.id).unwrap();
        store.delete(&record.id).unwrap();
        assert!(store.load().is_empty());

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn legacy_ledger_without_policy_fields_reads_as_before() {
        // Qoder 台账落盘是 camelCase（struct 上有 `rename_all`，与 WB 相反）。
        let legacy = serde_json::json!([{
            "id": "old", "name": "old", "region": "cn", "prefix": "sk-qoder-a1b2",
            "suffix": "9f3c", "hash": "h", "createdAt": 1, "revokedAt": null,
            "lastUsedAt": null
        }]);
        let records: Vec<QoderApiKeyRecord> = serde_json::from_value(legacy).unwrap();
        let record = &records[0];
        assert_eq!(record.quota_mode, QuotaMode::Unlimited);
        assert_eq!(record.scope_mode, ScopeMode::All);
        assert_eq!(
            crate::apikey::quota_verdict_for_policy(&record.policy(), u64::MAX),
            crate::apikey::QuotaVerdict::Ok,
            "老 Key 不得被限额"
        );
    }

    #[test]
    fn update_policy_writes_and_normalizes_like_the_other_lines() {
        let (store, path) = temp_store();
        let (record, _) = store.create("p".into(), QoderRegion::Cn).unwrap();

        // 空白名单 ⇒ 拒绝（三条产品线同一规则）。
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
                    quota_limit: 300,
                    quota_unit: QuotaUnit::Token,
                    quota_period: QuotaPeriod::Weekly,
                    scope_mode: ScopeMode::Selected,
                    scope_accounts: vec!["u1".into()],
                    scope_groups: vec!["g1".into()],
                },
            )
            .unwrap();
        // ★ Qoder 的 `list()` 返回的是**掩码视图**（`Vec<Value>`，camelCase），
        //   不是记录本体 ⇒ 断言按 JSON 键读（与前端看到的形态一致，反而是更好的验收）。
        let after = store
            .list()
            .into_iter()
            .find(|row| row["id"] == serde_json::json!(record.id))
            .unwrap();
        assert_eq!(after["quotaLimit"], serde_json::json!(300));
        assert_eq!(after["quotaPeriod"], serde_json::json!("weekly"));
        assert_eq!(after["scopeGroups"], serde_json::json!(["g1"]));
        assert!(after.get("hash").is_none(), "掩码视图不得带 hash");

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
            .find(|row| row["id"] == serde_json::json!(record.id))
            .unwrap();
        assert_eq!(normalized["quotaLimit"], serde_json::json!(0));
        assert_eq!(normalized["scopeAccounts"], serde_json::json!([]));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn masked_never_contains_hash_or_secret() {
        let (store, path) = temp_store();
        let (_record, secret) = store.create("m".into(), QoderRegion::Global).unwrap();
        let list = store.list();
        let text = serde_json::to_string(&list).unwrap();
        assert!(!text.contains(&secret));
        assert!(!text.contains("hash"), "脱敏列表不得带 hash 字段");
        assert_eq!(list[0]["region"], "global");
        assert!(list[0]["prefix"].as_str().unwrap().starts_with(KEY_PREFIX));
        let _ = std::fs::remove_file(&path);
    }

    /// 明文形态与另三条产品线**同族**：`sk-qoder-` + 32 位 hex。
    ///
    /// 变异：把 `KEY_PREFIX` 改回 `qd-`，或把 hex 段长度改回 28 ⇒ 本条红。
    #[test]
    fn plaintext_shape_matches_the_other_product_lines() {
        let (store, path) = temp_store();
        let (record, secret) = store.create("shape".into(), QoderRegion::Cn).unwrap();
        assert!(
            secret.starts_with("sk-qoder-"),
            "前缀应为 sk-qoder-：{secret}"
        );
        assert_eq!(
            secret.len(),
            "sk-qoder-".len() + SECRET_HEX_LEN,
            "明文长度应为前缀 + 32 位 hex：{secret}"
        );
        let hex = &secret["sk-qoder-".len()..];
        assert!(
            hex.chars().all(|c| c.is_ascii_hexdigit()),
            "密钥段必须是十六进制：{hex}"
        );
        assert_eq!(
            record.prefix,
            format!("sk-qoder-{}", &hex[..4]),
            "展示前缀 = 前缀 + 密钥段前 4 位"
        );
        let _ = std::fs::remove_file(&path);
    }

    /// 改前缀**不废老 Key**：校验只比 `sha256(完整明文)`、不看前缀
    /// ⇒ 磁盘上既有的 `qd-…` 记录升级后照常通过。
    #[test]
    fn legacy_qd_keys_still_verify_after_the_prefix_change() {
        let (store, path) = temp_store();
        let legacy = "qd-0123456789abcdef0123456789abcd";
        let record = QoderApiKeyRecord {
            id: "legacy-1".to_string(),
            name: "老 Key".to_string(),
            region: QoderRegion::Cn,
            prefix: "qd-0123".to_string(),
            suffix: "abcd".to_string(),
            hash: sha256_hex(legacy),
            created_at: 0,
            revoked_at: None,
            last_used_at: None,
            // 策略默认值（测试构造点也要给全 —— 缺字段是编译错，不是运行期）。
            quota_mode: QuotaMode::Unlimited,
            quota_limit: 0,
            quota_unit: QuotaUnit::Token,
            quota_period: QuotaPeriod::None,
            scope_mode: ScopeMode::All,
            scope_accounts: Vec::new(),
            scope_groups: Vec::new(),
        };
        let text = serde_json::to_string_pretty(&vec![record]).unwrap();
        std::fs::write(&path, text).unwrap();

        assert!(store.verify(legacy).is_some(), "老的 qd- Key 必须继续可用");
        assert!(store
            .verify("qd-ffffffffffffffffffffffffffffffff")
            .is_none());
        let _ = std::fs::remove_file(&path);
    }

    /// ★★ 写操作必须与**备份导入**共用同一把闸门（2026-12-05 安全审计 P1）。
    ///
    /// 判据与 Trae 侧同构：备份导入走 `backup_sections::write_json_section` 直写
    /// 同一个 `qoder/api_gateway_keys.json`。同路径闸门被占时 `revoke` 必须等待 ——
    /// 否则导入能把「吊销前」的整库快照写回去，已吊销的 Key 复活。
    ///
    /// 可证伪：删掉 `revoke` 里的 `let _guard = self.guard();` ⇒ 第一条断言红。
    #[test]
    fn revoke_waits_for_the_shared_file_gate() {
        let (store, path) = temp_store();
        let (record, _secret) = store.create("并发".into(), QoderRegion::Cn).unwrap();
        let store = std::sync::Arc::new(store);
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
        let _ = std::fs::remove_file(&path);
    }

    /// ★★ 台账损坏时写路径必须**拒绝写入**（不覆盖原文件），而不是容错成空表再整库覆盖。
    ///
    /// 改造前 `create` 走 `load()`（损坏 ⇒ 空表）→ push → save：一次 JSON 损坏就永久
    /// 抹掉全部旧 Key。可证伪：把写路径改回 `self.load()` ⇒ 本用例红。
    #[test]
    fn corrupt_ledger_is_never_overwritten_by_writes() {
        let (store, path) = temp_store();
        let corrupt = r#"[{"id":"broken","name":"x""#;
        std::fs::write(&path, corrupt).unwrap();

        let error = store
            .create("新".into(), QoderRegion::Cn)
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
                "写操作应报台账损坏而不是「找不到该 Key」：{error}"
            );
        }
        // touch 是统计信息：损坏时静默跳过，但同样不得覆盖原文件
        store.touch("any");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), corrupt);
        let _ = std::fs::remove_file(&path);
    }
}
