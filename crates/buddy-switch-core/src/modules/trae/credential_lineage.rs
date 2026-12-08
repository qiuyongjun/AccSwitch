//! 凭据代次谱系：记录「哪一代凭据由谁、从哪一代推进而来」。
//!
//! ## 为什么不能只比 `exp`
//!
//! `exp` 只能比较**同一条登录会话**内两代令牌的新旧。一旦出现第二条链
//! （OAuth 重登、外机导入），两条链的 `exp` 可以任意交错：拿两边 `exp`
//! 相减选“更新”的那个，等于在两份互不继承的会话之间掷骰子。
//! 代次判定因此以**凭据谱系**为准：
//!
//! - 指纹相同 ⇒ 同一代凭据；
//! - 指纹不同但存在祖先关系 ⇒ 可判定方向（旧代 / 后代，**与 `exp` 无关**）；
//! - 两条链根节点来源不同（OAuth / 导入 / 手动）⇒ 不同登录会话，不按 `exp` 排序；
//! - 谱系未知（升级前历史数据、客户端观测到的链）⇒ 回落 `exp` 比较。
//!
//! ## 指纹口径（完整凭据组）
//!
//! `SHA-256(归一化 JWT ‖ 0x1F ‖ refresh token)`。**必须包含 refresh token**：
//! 相同 JWT 配不同 refresh token 是两组材料（轮换后 JWT 未变时尤其如此），
//! 只比 JWT 会把「只换了续期材料」的两组判成同一代，快照更新被跳过、
//! 切换继续恢复旧续期材料。设备身份不参与指纹：refresh token 本身已绑定
//! 签发它的设备，设备配套由写入路径单独校验（见 `snapshot_update`）。
//!
//! ## 写入纪律
//!
//! - 只在**凭据被推进**的写路径上登记（续期回写、采纳快照/实时目录、OAuth 登录、
//!   导入、手动添加），不在只读渲染时登记；
//! - 续期登记的前驱是**实际发起 exchange 的那份材料**，不是「被覆盖的账号库记录」；
//!   采纳/导入不是血缘续期，登记为**链根**（`predecessor = None`）；
//! - 登记是 **best-effort**：失败只留日志，绝不影响主写入（谱系缺失时判定
//!   会回落到 `exp` 比较，即改造前的行为）；
//! - 每个账号只保留最近 [`MAX_GENERATIONS_PER_USER`] 代，防止文件无限增长。
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::modules::trae::jwt;
use crate::modules::trae::paths;
use crate::modules::trae::store;
use crate::modules::trae::variant::TraeVariant;

/// 每个账号保留的最大代次数（超出后丢最旧的）。
const MAX_GENERATIONS_PER_USER: usize = 32;

/// 祖先链的最大回溯深度（防御环形数据）。
const MAX_CHAIN_DEPTH: usize = 64;

/// 指纹分隔符（JWT 与 refresh token 之间；两者都不含该字节）。
const FINGERPRINT_SEP: u8 = 0x1f;

/// 「链根来源」里属于**硬会话边界**的取值：这些来源代表用户显式开启的新会话，
/// 与既有链互不继承。客户端观测到的采纳链（`adopt:…`）不在此列 ——
/// 它们是同一条客户端会话的相继代，谱系未知时允许按 `exp` 回落。
const HARD_ROOT_SOURCES: &[&str] = &["oauth", "import", "manual", "local-import"];

/// 一代凭据的登记记录（不含任何令牌原文，只有指纹与元数据）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct CredentialGeneration {
    /// 所属账号。
    pub user_id: String,
    /// 凭据组指纹（见 [`fingerprint`]）。
    pub fingerprint: String,
    /// 上一代的指纹；`None` = 本代是一条新链的起点（OAuth 重登 / 导入 / 采纳）。
    #[serde(default)]
    pub predecessor: Option<String>,
    /// 产生本代的来源（`exchange` / `adopt:snapshot` / `probe` / `oauth` / `import` …）。
    #[serde(default)]
    pub source: String,
    /// 本代令牌的 JWT `exp`（诊断用）。
    #[serde(default)]
    pub token_exp: Option<i64>,
    /// 本代 refresh token 的到期时间（续期响应带回时才有）。
    #[serde(default)]
    pub refresh_exp: Option<i64>,
    /// 本代 refresh token 的指纹（检测「JWT 与 RT 不是成套凭据」的历史遗留）。
    #[serde(default)]
    pub refresh_fp: Option<String>,
    /// 登记时刻（ISO）。
    pub recorded_at: String,
}

/// 谱系文件（按区域分家，落在 `trae/credential_lineage[.global].json`）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct CredentialLineageFile {
    #[serde(default)]
    pub generations: Vec<CredentialGeneration>,
}

/// 两个凭据组之间的代次关系（分类、采纳选择、事务内复核共用这一套规则）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SourceOrder {
    /// 同一组凭据。
    Same,
    /// 来源比账号库新（后代，或谱系未知且 `exp` 更晚）。
    Newer,
    /// 来源比账号库旧。
    Older,
    /// 两条硬会话边界不同的链，互不继承。
    Divergent,
    /// 无法判定（谱系未知且 `exp` 无法比较/相等）。
    Unknown,
}

/// 凭据组指纹：归一化 JWT + refresh token 的 SHA-256（hex）。
///
/// 归一化复用 [`jwt::normalize`]：账号库里可能存 `Cloud-IDE-JWT <token>`，
/// 快照信封里是裸 token —— 不归一化会把同一代认成两代。
pub(crate) fn fingerprint(token: &str, refresh_token: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(jwt::normalize(token).as_bytes());
    hasher.update([FINGERPRINT_SEP]);
    hasher.update(
        refresh_token
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .unwrap_or("")
            .as_bytes(),
    );
    format!("{:x}", hasher.finalize())
}

/// refresh token 的单独指纹（只用于「同一 RT 是否与多个 JWT 成对出现」的检测）。
pub(crate) fn refresh_fingerprint(refresh_token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(refresh_token.trim().as_bytes());
    format!("{:x}", hasher.finalize())
}

/// 一次只读加载的谱系快照（分类判定用；`read_json` 容错，坏文件不阻断渲染）。
pub(crate) struct LineageSnapshot {
    file: CredentialLineageFile,
}

impl LineageSnapshot {
    pub(crate) fn load_for(variant: TraeVariant) -> Self {
        Self {
            file: store::read_json(&paths::credential_lineage_file_for(variant)),
        }
    }

    /// 测试构造：直接喂一组登记记录。
    #[cfg(test)]
    pub(crate) fn from_records(records: Vec<CredentialGeneration>) -> Self {
        Self {
            file: CredentialLineageFile {
                generations: records,
            },
        }
    }

    /// 该指纹是否在本账号的谱系里出现过。
    pub(crate) fn knows(&self, user_id: &str, fingerprint: &str) -> bool {
        self.find(user_id, fingerprint).is_some()
    }

    fn find(&self, user_id: &str, fingerprint: &str) -> Option<&CredentialGeneration> {
        self.file
            .generations
            .iter()
            .find(|record| record.user_id == user_id && record.fingerprint == fingerprint)
    }

    /// `ancestor` 是否是 `descendant` 的祖先（沿 `predecessor` 链回溯）。
    ///
    /// 任一侧不在谱系里、或链断在未登记的节点 ⇒ `false`（**不猜**）。
    pub(crate) fn is_ancestor(&self, user_id: &str, ancestor: &str, descendant: &str) -> bool {
        if ancestor.is_empty() || descendant.is_empty() || ancestor == descendant {
            return false;
        }
        let mut current = descendant;
        for _ in 0..MAX_CHAIN_DEPTH {
            let Some(record) = self.find(user_id, current) else {
                return false;
            };
            let Some(predecessor) = record.predecessor.as_deref() else {
                return false;
            };
            if predecessor == ancestor {
                return true;
            }
            current = predecessor;
        }
        false
    }

    /// 该指纹所在链的**根节点来源**（沿前驱链回溯到 `predecessor = None` 的节点）。
    pub(crate) fn chain_root_source(&self, user_id: &str, fingerprint: &str) -> Option<String> {
        let mut current = fingerprint;
        for _ in 0..MAX_CHAIN_DEPTH {
            let record = self.find(user_id, current)?;
            match record.predecessor.as_deref() {
                Some(predecessor) => current = predecessor,
                None => return Some(record.source.clone()),
            }
        }
        None
    }

    /// 该代登记过的 refresh token 到期时间（没有则 `None`）。
    pub(crate) fn refresh_exp_for(&self, user_id: &str, fingerprint: &str) -> Option<i64> {
        self.find(user_id, fingerprint)
            .and_then(|record| record.refresh_exp)
    }

    /// 该凭据组的 refresh token 是否**曾与另一个 JWT** 成对登记过。
    ///
    /// 命中说明这对 `(JWT, RT)` 不是成套凭据（历史「只导入 JWT、保留旧 RT」的遗留），
    /// 写进快照会得到一组从未存在过的材料。注意：同一 RT 跨代复用（上游不轮换）
    /// 是**正常**形态——因此只在「当前这一对本身没登记过」时才判为可疑。
    pub(crate) fn refresh_pair_conflict(
        &self,
        user_id: &str,
        pair_fingerprint: &str,
        refresh_fingerprint: &str,
    ) -> bool {
        self.file.generations.iter().any(|record| {
            record.user_id == user_id
                && record.fingerprint != pair_fingerprint
                && record.refresh_fp.as_deref() == Some(refresh_fingerprint)
        })
    }

    /// **唯一**的「来源 vs 账号库」代次判定（分类、采纳选择、事务内复核共用）。
    ///
    /// 规则顺序：
    /// 1. 指纹相同 ⇒ `Same`；
    /// 2. 谱系里存在祖先关系 ⇒ `Newer` / `Older`（**不看 `exp`**：后代可以 `exp`
    ///    相等或更早，例如上游不按序延长到期时间）；
    /// 3. 两侧都登记过、互不为祖先，且任一条链的根是**硬会话边界**
    ///    （OAuth 重登 / 导入 / 手动）⇒ `Divergent`；
    /// 4. 其余（谱系未知，或两条客户端观测链）⇒ 按 `exp` 回落。
    pub(crate) fn order_source(
        &self,
        user_id: &str,
        source_fp: &str,
        source_exp: Option<i64>,
        account_fp: &str,
        account_exp: Option<i64>,
    ) -> SourceOrder {
        if source_fp == account_fp {
            return SourceOrder::Same;
        }
        if self.is_ancestor(user_id, account_fp, source_fp) {
            return SourceOrder::Newer;
        }
        if self.is_ancestor(user_id, source_fp, account_fp) {
            return SourceOrder::Older;
        }
        if self.knows(user_id, source_fp) && self.knows(user_id, account_fp) {
            let hard = |fingerprint: &str| {
                self.chain_root_source(user_id, fingerprint)
                    .is_some_and(|source| HARD_ROOT_SOURCES.contains(&source.as_str()))
            };
            if hard(source_fp) || hard(account_fp) {
                return SourceOrder::Divergent;
            }
        }
        match (source_exp, account_exp) {
            (Some(source), Some(account)) if source > account => SourceOrder::Newer,
            (Some(source), Some(account)) if source < account => SourceOrder::Older,
            _ => SourceOrder::Unknown,
        }
    }
}

/// 登记一代新凭据（幂等：同一指纹重复登记直接跳过）。
///
/// `predecessor` 是**实际发起本次续期**的那份材料的指纹；采纳 / 导入 / OAuth
/// 登录等非血缘推进传 `None`（链根）。
pub(crate) fn record_for(
    variant: TraeVariant,
    user_id: &str,
    fingerprint: &str,
    predecessor: Option<&str>,
    source: &str,
    token_exp: Option<i64>,
    refresh_fp: Option<&str>,
) -> Result<(), String> {
    let user_id = user_id.trim();
    if user_id.is_empty() || fingerprint.is_empty() {
        return Ok(());
    }
    let path = paths::credential_lineage_file_for(variant);
    let mut file = store::read_json_checked::<CredentialLineageFile>(&path)?.unwrap_or_default();
    let refresh_fp = refresh_fp
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(existing) = file
        .generations
        .iter_mut()
        .find(|record| record.user_id == user_id && record.fingerprint == fingerprint)
    {
        // 幂等：已登记则跳过；旧记录缺 refresh 指纹时顺手补齐（检测成套性要用）。
        if existing.refresh_fp.is_none() {
            if let Some(refresh_fp) = refresh_fp {
                existing.refresh_fp = Some(refresh_fp);
                store::write_json(&path, &file)?;
            }
        }
        return Ok(());
    }
    let predecessor = predecessor
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != fingerprint);
    file.generations.push(CredentialGeneration {
        user_id: user_id.to_string(),
        fingerprint: fingerprint.to_string(),
        predecessor: predecessor.map(str::to_string),
        source: source.to_string(),
        token_exp,
        refresh_exp: None,
        refresh_fp,
        recorded_at: store::now_iso(),
    });
    prune_user(&mut file, user_id);
    store::write_json(&path, &file)
}

/// 给**已登记**的一代补充 refresh token 到期时间（续期响应带回后调用）。
///
/// 该指纹尚未登记时静默跳过：谱系登记永远晚于主写入，不能因为
/// 「这次没赶上登记」而让续期报错。
pub(crate) fn record_refresh_expiry(
    variant: TraeVariant,
    user_id: &str,
    fingerprint: &str,
    refresh_exp: i64,
) -> Result<(), String> {
    let path = paths::credential_lineage_file_for(variant);
    let mut file = store::read_json_checked::<CredentialLineageFile>(&path)?.unwrap_or_default();
    let Some(record) = file
        .generations
        .iter_mut()
        .find(|record| record.user_id == user_id && record.fingerprint == fingerprint)
    else {
        return Ok(());
    };
    if record.refresh_exp == Some(refresh_exp) {
        return Ok(());
    }
    record.refresh_exp = Some(refresh_exp);
    store::write_json(&path, &file)
}

/// 每个账号只保留最近 `MAX_GENERATIONS_PER_USER` 代（丢弃最旧的登记）。
fn prune_user(file: &mut CredentialLineageFile, user_id: &str) {
    let mut indexes: Vec<usize> = file
        .generations
        .iter()
        .enumerate()
        .filter(|(_, record)| record.user_id == user_id)
        .map(|(index, _)| index)
        .collect();
    if indexes.len() <= MAX_GENERATIONS_PER_USER {
        return;
    }
    let drop_count = indexes.len() - MAX_GENERATIONS_PER_USER;
    indexes.truncate(drop_count);
    // 倒序删除，之前的索引不会因前面的删除而位移。
    for index in indexes.into_iter().rev() {
        file.generations.remove(index);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::trae::test_support::TempEnv;

    fn fp(token: &str) -> String {
        fingerprint(token, None)
    }

    fn record_for_test(
        uid: &str,
        token: &str,
        predecessor: Option<&str>,
        exp: Option<i64>,
    ) -> Result<(), String> {
        record_for(
            TraeVariant::TraeWork,
            uid,
            &fp(token),
            predecessor.map(fp).as_deref(),
            "test",
            exp,
            None,
        )
    }

    /// 「JWT 与 RT 不是成套凭据」检测：同一 RT 与**另一个** JWT 成对登记过才算可疑；
    /// 当前这一对已登记、或该 RT 首次出现，都不算。
    #[test]
    fn refresh_pair_conflict_detects_mixed_pairs_only() {
        let _env = TempEnv::empty();
        let uid = "u-mixed";
        let old_rt_fp = refresh_fingerprint("drt-old");
        record_for(
            TraeVariant::TraeWork,
            uid,
            &fingerprint("old-jwt", Some("drt-old")),
            None,
            "local-import",
            Some(100),
            Some(&old_rt_fp),
        )
        .expect("登记旧代");
        let lineage = LineageSnapshot::load_for(TraeVariant::TraeWork);
        // 新 JWT + 旧 RT 拼成的一对（未登记）⇒ 可疑。
        assert!(lineage.refresh_pair_conflict(
            uid,
            &fingerprint("new-jwt", Some("drt-old")),
            &old_rt_fp
        ));
        // 已登记的那一对本身不算冲突（续期可能不轮换 RT）。
        assert!(!lineage.refresh_pair_conflict(
            uid,
            &fingerprint("old-jwt", Some("drt-old")),
            &old_rt_fp
        ));
        // 全新的 RT ⇒ 不冲突。
        assert!(!lineage.refresh_pair_conflict(
            uid,
            &fingerprint("new-jwt", Some("drt-new")),
            &refresh_fingerprint("drt-new")
        ));
    }

    /// 指纹覆盖完整凭据组：JWT 相同但 refresh token 不同 ⇒ 不同指纹；
    /// 前缀 / 空白归一后必须相等。
    #[test]
    fn fingerprint_covers_jwt_and_refresh_token() {
        assert_eq!(
            fingerprint("tok-a", Some("rt-1")),
            fingerprint("Cloud-IDE-JWT tok-a", Some(" rt-1 "))
        );
        assert_eq!(
            fingerprint(" tok-a\n", None),
            fingerprint("tok-a", Some(""))
        );
        assert_ne!(
            fingerprint("tok-a", Some("rt-1")),
            fingerprint("tok-b", Some("rt-1"))
        );
        assert_ne!(
            fingerprint("tok-a", Some("rt-1")),
            fingerprint("tok-a", Some("rt-2")),
            "只轮换 refresh token 也必须算新的一代"
        );
        assert_eq!(fingerprint("tok-a", None).len(), 64);
    }

    /// 链式登记后祖先关系可判定；旁系链（两条根）互不为祖先。
    #[test]
    fn ancestry_walks_registered_chain_and_stops_at_roots() {
        let _env = TempEnv::empty();
        let uid = "u-lineage";
        record_for_test(uid, "g1", None, Some(100)).expect("登记 g1");
        record_for_test(uid, "g2", Some("g1"), Some(200)).expect("登记 g2");
        record_for_test(uid, "g3", Some("g2"), Some(300)).expect("登记 g3");
        // 另一条独立会话链
        record_for_test(uid, "x1", None, Some(250)).expect("登记 x1");

        let snapshot = LineageSnapshot::load_for(TraeVariant::TraeWork);
        assert!(snapshot.knows(uid, &fp("g2")));
        assert!(snapshot.is_ancestor(uid, &fp("g1"), &fp("g3")));
        assert!(snapshot.is_ancestor(uid, &fp("g2"), &fp("g3")));
        assert!(!snapshot.is_ancestor(uid, &fp("g3"), &fp("g1")));
        assert!(!snapshot.is_ancestor(uid, &fp("x1"), &fp("g3")));
        assert!(!snapshot.is_ancestor(uid, &fp("g1"), &fp("x1")));
        // 未登记的指纹一律「不认识」。
        assert!(!snapshot.knows(uid, &fp("never-seen")));
        // 账号维度隔离：别的 uid 看不到这条链。
        assert!(!snapshot.knows("u-other", &fp("g1")));
    }

    /// 重复登记同一代是幂等的；登记不产生令牌原文。
    #[test]
    fn record_is_idempotent_and_stores_no_token_text() {
        let _env = TempEnv::empty();
        let uid = "u-idem";
        record_for_test(uid, "g1", None, Some(100)).expect("首次登记");
        record_for_test(uid, "g1", Some("g0"), Some(100)).expect("重复登记");
        let text =
            std::fs::read_to_string(paths::credential_lineage_file_for(TraeVariant::TraeWork))
                .expect("谱系文件应存在");
        assert_eq!(text.matches(&fp("g1")).count(), 1);
        assert!(!text.contains("\"g1\"") && !text.contains("g1"));
    }

    /// 单账号超过上限时丢最旧的代次，其他账号不受影响。
    #[test]
    fn prune_keeps_latest_generations_per_user() {
        let _env = TempEnv::empty();
        let uid = "u-prune";
        for index in 0..(MAX_GENERATIONS_PER_USER + 5) {
            let token = format!("tok-{index}");
            let previous = (index > 0).then(|| format!("tok-{}", index - 1));
            record_for_test(uid, &token, previous.as_deref(), Some(100 + index as i64))
                .expect("登记");
        }
        record_for_test("u-bystander", "other", None, None).expect("旁证账号");

        let snapshot = LineageSnapshot::load_for(TraeVariant::TraeWork);
        assert!(!snapshot.knows(uid, &fp("tok-0")), "最旧的代次应被剪掉");
        assert!(
            snapshot.knows(uid, &fp(&format!("tok-{}", MAX_GENERATIONS_PER_USER + 4))),
            "最新的代次必须保留"
        );
        assert!(snapshot.knows("u-bystander", &fp("other")));
    }

    /// 统一代次规则：后代即使 `exp` 相等或更早也判 Newer/Older（P2-8）。
    #[test]
    fn order_source_uses_lineage_before_exp() {
        let uid = "u-order";
        let lineage = LineageSnapshot::from_records(vec![
            generation(uid, "old", None, "test"),
            generation(uid, "new", Some("old"), "exchange"),
        ]);
        // 后代 exp 更早 / 相等：仍然 Newer。
        assert_eq!(
            lineage.order_source(uid, &fp("new"), Some(100), &fp("old"), Some(200)),
            SourceOrder::Newer
        );
        assert_eq!(
            lineage.order_source(uid, &fp("new"), Some(200), &fp("old"), Some(200)),
            SourceOrder::Newer
        );
        assert_eq!(
            lineage.order_source(uid, &fp("old"), Some(200), &fp("new"), Some(100)),
            SourceOrder::Older
        );
        assert_eq!(
            lineage.order_source(uid, &fp("new"), Some(100), &fp("new"), Some(999)),
            SourceOrder::Same
        );
    }

    /// 硬会话边界（OAuth/导入/手动）互不继承 ⇒ Divergent，不看 `exp`；
    /// 两条客户端观测链（软根）谱系未知 ⇒ 按 `exp` 回落。
    #[test]
    fn order_source_distinguishes_hard_roots_from_observed_chains() {
        let uid = "u-roots";
        let oauth_vs_observed = LineageSnapshot::from_records(vec![
            generation(uid, "older-client-gen", None, "adopt:snapshot"),
            generation(uid, "fresh-oauth", None, "oauth"),
        ]);
        assert_eq!(
            oauth_vs_observed.order_source(
                uid,
                &fp("fresh-oauth"),
                Some(300),
                &fp("older-client-gen"),
                Some(100)
            ),
            SourceOrder::Divergent
        );
        // 两条 adopt 根：按 exp 回落（同一客户端会话的常见形态）。
        let two_observed = LineageSnapshot::from_records(vec![
            generation(uid, "g1", None, "adopt:snapshot"),
            generation(uid, "g2", None, "adopt:live"),
        ]);
        assert_eq!(
            two_observed.order_source(uid, &fp("g2"), Some(300), &fp("g1"), Some(100)),
            SourceOrder::Newer
        );
        // 完全未知 ⇒ exp 相等时 Unknown（由上层回落 classify → Current）。
        assert_eq!(
            two_observed.order_source(uid, &fp("never"), Some(100), &fp("g1"), Some(100)),
            SourceOrder::Unknown
        );
    }

    fn generation(
        uid: &str,
        token: &str,
        predecessor: Option<&str>,
        source: &str,
    ) -> CredentialGeneration {
        CredentialGeneration {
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
}
