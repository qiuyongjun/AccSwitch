//! 全局备份的**分区表**（表驱动）：一个可备份内容类型 = 一行。
//!
//! ## 为什么是表驱动（§1.11 / §4.2）
//!
//! 导出面板的分区勾选、导入的逐分区合并都从**同一张表**读，因此：
//!
//! - **新增可备份内容类型 = 加一行**（不用改 UI、不用改导出/导入编排）；
//! - 导出与导入**不会各写一份**（那正是本仓反复踩过的「两套实现漂移」）。
//!
//! 表本体只有一份（[`backup_sections`]），`backup.rs` 的导出组装与（T02 的）导入
//! 合并都遍历它。
//!
//! ## 分区与作用域的关系
//!
//! 每个分区都按 [`Scope`] 读（`read(scope)`）：账号 / 配置 / 网关都各自落在某个
//! 作用域的库或文件里。WorkBuddy 与 Trae 的差异**收敛在本文件的 read/merge 实现里**，
//! 不散落到导出/导入编排 —— 编排只认「遍历 SCOPES × 遍历分区表」。

use serde_json::{json, Value};

use crate::modules::account;
use crate::modules::config;
use crate::modules::export_import::{
    merge_import_record, ConflictPolicy, MergeOutcome, TokenPolicy,
};
use crate::modules::product::{
    require_qoder_region, require_trae_region, require_wb_region, Product, Scope,
};
use crate::modules::qoder;
use crate::modules::region::catalog_cache_file;
use crate::modules::trae;

/// 单个分区合并后的计数（供导入预览 / 结果逐 scope 汇总）。
///
/// 与前端 `ImportPreviewScopeRow`（`{ scope, added, overwritten, skipped, conflicts }`）
/// 同源：`conflicts` 是「命中 uid 且策略需用户裁决」的数量。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SectionCounts {
    /// 新增（追加为新记录）。
    pub added: usize,
    /// 覆盖（命中 uid 且覆盖本地）。
    pub overwritten: usize,
    /// 跳过（命中 uid 且保留本地；或按策略不计入）。
    pub skipped: usize,
    /// 冲突（命中 uid，需用户裁决；本期批量策略下恒 0）。
    pub conflicts: usize,
}

/// 一个可备份分区：id / 怎么读 / 怎么合并 / 怎么回写。
///
/// - `read`：导出时按作用域读出该分区的 JSON（缺失 / 损坏时给安全空值，**不报错**）；
/// - `merge`：导入时把导入文件里的该分区合并进本地（策略由 [`ConflictPolicy`] 决定）；
/// - `write`：把合并后的结果**回写**本地存储（T02 导入需要；导出不调用它）。
///
/// ⚠️ 三个函数指针都是**唯一实现**：导出、导入都从这里取，**禁止**在编排里另写一份。
///
/// ## 为什么 `merge` 与 `write` 分开（而不是让 `merge` 直接落盘）
///
/// `merge` 收的是**内存里的 `Value`**（导出、导入、以及导入**预览**都用它）：预览要求
/// 「**只读、不写盘**」（§1.7 的安全阀），若 `merge` 自己落盘，预览就会真的改数据。
/// 因此把「算」与「写」拆开：预览只 `merge` 到本地数据的一份**副本**上、丢弃；导入才
/// 在 `merge` 之后调 `write` 落盘。
pub struct BackupSectionSpec {
    /// 分区 id，同时也是 envelope 里该分区的键名：`"accounts" | "config" | "gateway"`。
    pub id: &'static str,
    /// 读出该作用域下本分区的数据。
    pub read: fn(scope: Scope) -> Result<Value, String>,
    /// 把导入数据合并进本地数据（**纯内存**），返回计数。
    ///
    /// ⚠️ 必须带 `scope`：账号记录的身份键**随产品不同**（WorkBuddy/Qoder 是 `uid`，
    /// Trae 是 `UserID`），合并实现没有 scope 就只能用错键、把同源账号当成新账号追加。
    pub merge: fn(
        scope: Scope,
        local: &mut Value,
        incoming: &Value,
        policy: ConflictPolicy,
    ) -> SectionCounts,
    /// 把合并后的分区数据**回写**本地存储。
    pub write: fn(scope: Scope, merged: &Value) -> Result<(), String>,
    /// ★ 事务化的「读 → 合并 → 写」（**账号分区专有**）。
    ///
    /// ## 为什么 `read` / `merge` / `write` 三个指针不够（2026-12-05 安全审计 P1）
    ///
    /// 三个指针是**三次独立调用**，中间没有互斥。后台令牌刷新也在同一份账号库上做
    /// 「读整库 → 换一条 → 写整库」：导入线程读完之后、写之前，刷新线程刚落盘的新 token
    /// 会被导入线程的旧快照整份覆盖 —— 两边都返回成功，用户看到的是「导入成功但账号掉线」。
    ///
    /// 所以账号分区把这三步收进**同一个账号事务**（`with_accounts_txn`），配置 / 网关
    /// 是各自独立的小文件、没有「读整库改一条」语义 ⇒ `None`（走上面三步）。
    pub merge_commit:
        Option<fn(scope: Scope, incoming: &Value, policy: ConflictPolicy) -> Result<SectionCounts, String>>,
    /// ★ 事务化的「整份替换」（**恢复语义**）：把来件直接写成该分区的现状。
    ///
    /// 恢复不是合并：`Overwrite` 合并只会覆盖**同名键**，备份里没有的本地记录会留下 ——
    /// 于是「导入 B → 恢复导入前快照」得到的仍是 A+B，撤销从未真正发生。
    /// `None` ⇒ 该分区用 `write` 直写（配置 / 网关）。
    pub replace_commit: Option<fn(scope: Scope, incoming: &Value) -> Result<SectionCounts, String>>,
}

/// ★ 分区表本体（**唯一**）：导出面板与导入合并都从它读。
///
/// 顺序即 UI 展示顺序与 envelope 内的键顺序：`accounts` / `config` / `gateway`。
pub fn backup_sections() -> &'static [BackupSectionSpec] {
    &[
        BackupSectionSpec {
            id: "accounts",
            read: read_accounts,
            merge: merge_accounts,
            write: write_accounts,
            merge_commit: Some(merge_accounts_committed),
            replace_commit: Some(replace_accounts_committed),
        },
        BackupSectionSpec {
            id: "config",
            read: read_config,
            merge: merge_object_section,
            write: write_config,
            merge_commit: None,
            replace_commit: None,
        },
        BackupSectionSpec {
            id: "gateway",
            read: read_gateway,
            merge: merge_object_section,
            write: write_gateway,
            merge_commit: None,
            replace_commit: None,
        },
    ]
}

/// 按 id 取分区（找不到返回 `None`；调用方决定如何处理未知 id）。
pub fn section_by_id(id: &str) -> Option<&'static BackupSectionSpec> {
    backup_sections().iter().find(|spec| spec.id == id)
}

// ---------------------------------------------------------------------------
// 读：账号 / 配置 / 网关
// ---------------------------------------------------------------------------

/// 读账号记录（持久化形态，snake_case）。
///
/// - WorkBuddy：`accounts[.global].json` 的记录数组（`access_token` / `refresh_token`…）；
/// - Trae：`checkin_accounts.json` 的记录数组（`UserID` / `jwt` / `refresh_token`…）。
///
/// 记录字段**必须**是持久化形态（不是线上 camelCase），否则导入端按 uid 去重会取不到键。
fn read_accounts(scope: Scope) -> Result<Value, String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            Ok(serde_json::to_value(account::load_accounts_for(region))
                .unwrap_or_else(|_| Value::Array(vec![])))
        }
        Product::Trae => {
            let region = require_trae_region(scope)?;
            let accounts = trae::account::load_accounts_for_region(region).accounts;
            Ok(serde_json::to_value(accounts).unwrap_or_else(|_| Value::Array(vec![])))
        }
        Product::Qoder => {
            let region = require_qoder_region(scope)?;
            let accounts = qoder::account::load_accounts_for(region).accounts;
            Ok(serde_json::to_value(accounts).unwrap_or_else(|_| Value::Array(vec![])))
        }
    }
}

/// 读配置。
///
/// - WorkBuddy：签到 / 旅行 / 轮换 / 切换四项配置（与 §1.2 的 `config` 子键同源）；
/// - Trae：Trae 侧设置（`trae/settings.json`）。
///
/// ⚠️ 这些配置是**应用级单份**（不按 region 分家），因此同一平台的两个作用域读到的
/// 内容相同 —— 这是既有事实，不做去重（备份按作用域分组是契约要求）。
fn read_config(scope: Scope) -> Result<Value, String> {
    match scope.product() {
        Product::Workbuddy => Ok(json!({
            "checkin": config::load_checkin_config(),
            "travel": config::load_travel_config(),
            "autoRotate": config::load_auto_rotate_config(),
            "switch": config::load_switch_config(),
        })),
        Product::Trae => Ok(serde_json::to_value(trae::settings::load()).unwrap_or(Value::Null)),
        // Qoder 侧设置目前是**纯文件**（无强类型 struct），直接读回原样即可。
        Product::Qoder => Ok(read_json_file(&qoder::paths::settings_file())),
    }
}

/// 读网关分区。
///
/// - WorkBuddy：`gateway_config.json` + `gateway_keys.json` + 该 region 的模型目录缓存；
/// - Trae：`trae/api_gateway.json` + `trae/api_gateway_keys.json`（Trae 网关模型清单
///   随客户端刷新，不入备份，给 `null`）。
///
/// 网关文件是**应用级单份**（不按 region 分家），故两版内容相同；模型目录缓存按 region
/// 分家，故读该作用域对应的 region。
fn read_gateway(scope: Scope) -> Result<Value, String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            Ok(json!({
                "config": read_json_file(&config::gateway_config_file()),
                "keys": read_json_file(&config::gateway_keys_file()),
                "models": read_json_file(&catalog_cache_file(region)),
            }))
        }
        Product::Trae => Ok(json!({
            "config": read_json_file(&trae::paths::api_gateway_file()),
            "keys": read_json_file(&trae::paths::api_gateway_keys_file()),
            "models": Value::Null,
        })),
        // Qoder 的模型清单三层优先级里，只有**本机客户端目录缓存**在客户端侧（只读、不入备份），
        // 另两层由网关现取 ⇒ 与 Trae 同款给 `null`。
        Product::Qoder => Ok(json!({
            "config": read_json_file(&qoder::paths::gateway_config_file()),
            "keys": read_json_file(&qoder::paths::gateway_keys_file()),
            "models": Value::Null,
        })),
    }
}

/// 读一个 JSON 文件；缺失 / 不可读 / 非法 JSON 一律给 `Null`（**不报错**）。
///
/// 备份是「尽可能多地带走」，某个分区文件缺失不该让整份导出失败 —— 缺失即空。
fn read_json_file(path: &std::path::Path) -> Value {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

// ---------------------------------------------------------------------------
// 合并：账号 / 通用对象分区
// ---------------------------------------------------------------------------

/// 合并账号分区：逐条走**该产品自己的**合并实现。
///
/// ⚠️ **不重写内层**：账号级导入与全局备份共用同一套合并语义，差异只在策略参数。
/// 全局备份用 `TokenPolicy::Allow`（不含凭据的备份全是无 token 记录，`Require` 会一条都导不进）。
fn merge_accounts(
    scope: Scope,
    local: &mut Value,
    incoming: &Value,
    policy: ConflictPolicy,
) -> SectionCounts {
    let incoming_items = incoming.as_array().cloned().unwrap_or_default();
    match scope.product() {
        Product::Trae => merge_trae_accounts(local, &incoming_items, policy),
        Product::Workbuddy | Product::Qoder => {
            merge_generic_accounts(local, &incoming_items, policy)
        }
    }
}

/// ★ 事务化合并（导入落盘用）：读 → 合并 → 写在**同一个账号事务**里。
///
/// 可证伪：把 `import_backup` 改回「三次独立调用 read/merge/write」⇒ 与后台刷新的
/// 读改写交错时，刷新刚落盘的 token 会被导入线程的旧快照整份覆盖（丢更新）。
fn merge_accounts_committed(
    scope: Scope,
    incoming: &Value,
    policy: ConflictPolicy,
) -> Result<SectionCounts, String> {
    in_accounts_txn(scope, || {
        let mut local = read_accounts_for_write(scope)?;
        let counts = merge_accounts(scope, &mut local, incoming, policy);
        write_accounts(scope, &local)?;
        Ok(counts)
    })
}

/// 写路径的账号读：WorkBuddy 走**严格读**（库损坏 ⇒ 报错，不拿空库覆盖）。
///
/// Trae / Qoder 的读函数本身就是各自写事务的入口（`*_checked_for` + `ensure_unchanged`），
/// 这里沿用 `read_accounts`（导出用的那份）即可 —— 由它们自己的事务负责一致性。
fn read_accounts_for_write(scope: Scope) -> Result<Value, String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            Ok(Value::Array(account::load_accounts_checked_for(region)?))
        }
        _ => read_accounts(scope),
    }
}

/// ★ 事务化替换（**恢复**语义）：把来件整体写成该分区的现状，不保留本地多余记录。
///
/// 为什么不能复用 `Overwrite` 合并：合并只覆盖**同名键**，备份里没有的本地记录会留下，
/// 于是「导入 B → 恢复导入前快照」得到的仍是 A+B —— 撤销没有真正发生（P1）。
///
/// 失败即关闭：来件不是数组 ⇒ 报错（**绝不**用空表把账号库抹掉）。
fn replace_accounts_committed(scope: Scope, incoming: &Value) -> Result<SectionCounts, String> {
    let Some(items) = incoming.as_array() else {
        return Err("账号分区应为数组，已拒绝整份替换".to_string());
    };
    in_accounts_txn(scope, || {
        write_accounts(scope, incoming)?;
        Ok(SectionCounts {
            // 恢复是「整份替换」：写入的每一条都算覆盖，不存在「新增 / 跳过」。
            overwritten: items.len(),
            ..Default::default()
        })
    })
}

/// 在该作用域对应账号库的**写事务**内执行 `f`（三条产品线各自的实现）。
///
/// 统一在一个入口收口：`backup.rs` 的导入 / 恢复编排只认 scope，不需要知道
/// 「WB 的事务在 account 模块、Trae/Qoder 在各自 account 模块」。
fn in_accounts_txn<T>(scope: Scope, f: impl FnMut() -> Result<T, String>) -> Result<T, String> {
    match scope.product() {
        Product::Workbuddy => account::with_accounts_txn(require_wb_region(scope)?, f),
        Product::Trae => trae::account::accounts_txn_region(require_trae_region(scope)?, f),
        Product::Qoder => qoder::account::accounts_txn(require_qoder_region(scope)?, f),
    }
}

/// Trae 账号合并：身份键取 `UserID`（缺失时从 JWT 现算），并保留 Trae 专有的
/// 「缺乏 ≠ 清空」字段规则。
///
/// ## 为什么不能走通用合并（2026-11-13 用户报障）
///
/// 通用合并按 `uid` 取身份键，而 Trae 记录里**没有** `uid` —— 于是每条导入记录都
/// 匹配不到本地账号，无论选「覆盖」还是「保留本地」都当成新账号追加 ⇒ 同账号多份、
/// 且多出来的那份没有登录态快照（切换必然失败）。
fn merge_trae_accounts(
    local: &mut Value,
    incoming: &[Value],
    policy: ConflictPolicy,
) -> SectionCounts {
    let items = local.as_array().cloned();
    let Some(items) = items else {
        return merge_generic_accounts(local, incoming, policy);
    };
    let Ok(mut accounts) =
        serde_json::from_value::<Vec<trae::account::RawAccount>>(Value::Array(items))
    else {
        // 本地库形状异常：退回通用合并（宁可多一行，也不能把本地账号换成空表）。
        return merge_generic_accounts(local, incoming, policy);
    };
    let mut counts = SectionCounts::default();
    for item in incoming {
        match trae::export_import::merge_import_record(
            &mut accounts,
            item,
            policy,
            TokenPolicy::Allow,
        ) {
            MergeOutcome::Appended => counts.added += 1,
            MergeOutcome::Overwritten => counts.overwritten += 1,
            // KeepBoth 会「增行」：计入新增。
            MergeOutcome::KeptBoth => counts.added += 1,
            MergeOutcome::KeptLocal | MergeOutcome::Skipped => counts.skipped += 1,
        }
    }
    // 「覆盖」语义下顺手清掉历史遗留的同 uid 多份：第一条是刚被覆盖的记录，
    // 其余是旧版导入（按 `uid` 取键，永远匹配不到 Trae 记录）留下的残影。
    if matches!(policy, ConflictPolicy::Overwrite) {
        trae::account::drop_duplicate_accounts(&mut accounts);
    }
    *local = serde_json::to_value(&accounts).unwrap_or_else(|_| Value::Array(vec![]));
    counts
}

/// 通用账号合并（WorkBuddy / Qoder）：逐条走**唯一合并出口** [`merge_import_record`]。
fn merge_generic_accounts(
    local: &mut Value,
    incoming: &[Value],
    policy: ConflictPolicy,
) -> SectionCounts {
    let mut counts = SectionCounts::default();
    let mut accounts = local.as_array().cloned().unwrap_or_default();
    for item in incoming {
        match merge_import_record(&mut accounts, item, policy, TokenPolicy::Allow) {
            MergeOutcome::Appended => counts.added += 1,
            MergeOutcome::Overwritten => counts.overwritten += 1,
            // KeepBoth 会「增行」：计入新增。
            MergeOutcome::KeptBoth => counts.added += 1,
            MergeOutcome::KeptLocal => counts.skipped += 1,
            MergeOutcome::Skipped => counts.skipped += 1,
        }
    }
    *local = Value::Array(accounts);
    counts
}

/// 合并「对象型」分区（配置 / 网关）：按 [`ConflictPolicy`] 逐**顶层键**合并。
///
/// - 本地没有的键 ⇒ 新增（`added`）；
/// - 本地已有的键 ⇒ 依策略：保留本地（`skipped`）/ 覆盖（`overwritten`）。
///
/// 只做**顶层键**合并：配置与网关都是「一组子对象」，逐子对象整体替换即可，不必递归到
/// 叶子（递归会制造「半新半旧」的中间态，反而更难解释）。
fn merge_object_section(
    _scope: Scope,
    local: &mut Value,
    incoming: &Value,
    policy: ConflictPolicy,
) -> SectionCounts {
    let mut counts = SectionCounts::default();
    let Some(incoming_map) = incoming.as_object() else {
        return counts;
    };
    let Some(local_map) = local.as_object_mut() else {
        return counts;
    };
    for (key, value) in incoming_map {
        if local_map.contains_key(key) {
            match policy {
                ConflictPolicy::KeepLocal | ConflictPolicy::Ask => counts.skipped += 1,
                ConflictPolicy::Overwrite | ConflictPolicy::KeepBoth => {
                    local_map.insert(key.clone(), value.clone());
                    counts.overwritten += 1;
                }
            }
        } else {
            local_map.insert(key.clone(), value.clone());
            counts.added += 1;
        }
    }
    counts
}

// ---------------------------------------------------------------------------
// 写：账号 / 配置 / 网关（T02 · 导入落盘）
// ---------------------------------------------------------------------------

/// 回写账号分区（合并结果）。
///
/// - WorkBuddy：`accounts[.global].json` 整体回存；
/// - Trae：**必须整体回存 `AccountsFile`**（不得字面重建容器，否则 `device_bindings`
///   被清空 —— 见 `trae::account::AccountsFile` 的不变式 I-1）。故先读回容器、只替换
///   `accounts` 字段。
fn write_accounts(scope: Scope, merged: &Value) -> Result<(), String> {
    let items = merged.as_array().cloned().unwrap_or_default();
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            account::save_accounts_for(region, &items)
                .map_err(|error| format!("保存账号库失败：{error}"))
        }
        Product::Trae => {
            let region = require_trae_region(scope)?;
            let mut file = trae::account::load_accounts_for_region(region);
            file.accounts = serde_json::from_value(Value::Array(items))
                .map_err(|error| format!("导入的账号记录形状不合法：{error}"))?;
            trae::account::save_accounts_for_region(region, &file)
        }
        Product::Qoder => {
            let region = require_qoder_region(scope)?;
            // ⚠️ 与 Trae 同款：**先读回容器、只替换 `accounts` 字段**，不字面重建
            // （将来容器上加字段时不会被清空）。
            let mut file = qoder::account::load_accounts_checked_for(region)?;
            file.accounts = serde_json::from_value(Value::Array(items))
                .map_err(|error| format!("导入的账号记录形状不合法：{error}"))?;
            qoder::account::save_accounts_for(region, &file)
        }
    }
}

/// 回写配置分区。
///
/// - WorkBuddy：签到 / 旅行 / 轮换 / 切换四项，各自走其既有 `save_*`（只保留已知字段）；
/// - Trae：整体写入 `trae/settings.json`（反序列化成 `TraeSettings` 再存）。
///
/// 只写**来件里出现过的子项**：备份文件可能只含部分配置，缺的子项保持本地不变
/// （避免用「没带这个键」抹掉用户当前配置）。
fn write_config(scope: Scope, merged: &Value) -> Result<(), String> {
    match scope.product() {
        Product::Workbuddy => {
            if let Some(value) = merged.get("checkin") {
                config::save_checkin_config(value)
                    .map_err(|error| format!("保存签到配置失败：{error}"))?;
            }
            if let Some(value) = merged.get("travel") {
                config::save_travel_config(value)
                    .map_err(|error| format!("保存旅行配置失败：{error}"))?;
            }
            if let Some(value) = merged.get("autoRotate") {
                config::save_auto_rotate_config(value)
                    .map_err(|error| format!("保存轮换配置失败：{error}"))?;
            }
            if let Some(value) = merged.get("switch") {
                config::save_switch_config(value)
                    .map_err(|error| format!("保存切换配置失败：{error}"))?;
            }
            Ok(())
        }
        Product::Trae => {
            let settings: trae::settings::TraeSettings = serde_json::from_value(merged.clone())
                .map_err(|error| format!("Trae 设置形状不合法：{error}"))?;
            trae::settings::save(&settings)
        }
        Product::Qoder => write_json_section(Some(merged), &qoder::paths::settings_file()),
    }
}

/// 回写网关分区。
///
/// - WorkBuddy：`gateway_config.json` + `gateway_keys.json` + 该 region 的模型目录缓存；
/// - Trae：`trae/api_gateway.json` + `trae/api_gateway_keys.json`（Trae 网关模型清单不入备份）。
///
/// ⚠️ 网关 Key 文件只存 `sha256` 哈希 + 前缀（**无明文**，见 `ApiKeyStore`），因此入备份
/// 不构成凭据泄露；`null`（备份里该子项为空）一律**跳过**，不用空值抹掉本地。
fn write_gateway(scope: Scope, merged: &Value) -> Result<(), String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            write_json_section(merged.get("config"), &config::gateway_config_file())?;
            write_json_section(merged.get("keys"), &config::gateway_keys_file())?;
            write_json_section(merged.get("models"), &catalog_cache_file(region))?;
            Ok(())
        }
        Product::Trae => {
            write_json_section(merged.get("config"), &trae::paths::api_gateway_file())?;
            write_json_section(merged.get("keys"), &trae::paths::api_gateway_keys_file())?;
            Ok(())
        }
        Product::Qoder => {
            write_json_section(merged.get("config"), &qoder::paths::gateway_config_file())?;
            write_json_section(merged.get("keys"), &qoder::paths::gateway_keys_file())?;
            Ok(())
        }
    }
}

/// 把一个 JSON 子项原子写入指定文件；`None` / `null` ⇒ 跳过（不用空值抹掉本地）。
fn write_json_section(value: Option<&Value>, path: &std::path::Path) -> Result<(), String> {
    let Some(value) = value else {
        return Ok(());
    };
    if value.is_null() {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建目录失败：{error}"))?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    config::atomic_write(path, &text).map_err(|error| format!("写入失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn section_table_covers_the_three_declared_sections_in_order() {
        let ids: Vec<&str> = backup_sections().iter().map(|spec| spec.id).collect();
        assert_eq!(ids, vec!["accounts", "config", "gateway"]);
        assert!(section_by_id("accounts").is_some());
        assert!(section_by_id("nope").is_none());
    }

    /// `merge_accounts` 用 `TokenPolicy::Allow`：**无 token 的记录也能合入**。
    ///
    /// 可证伪：若这里误用 `Require`（账号级语义），不含凭据的备份会一条都导不进，
    /// 「需重新登录」场景整条失效。
    #[test]
    fn merge_accounts_accepts_records_without_tokens() {
        let mut local = json!([]);
        let incoming = json!([{ "uid": "u1", "nickname": "甲" }]);
        let counts = merge_accounts(
            Scope::WbCn,
            &mut local,
            &incoming,
            ConflictPolicy::KeepLocal,
        );
        assert_eq!(counts.added, 1);
        assert_eq!(local.as_array().unwrap().len(), 1);
    }

    /// 默认 `KeepLocal`：命中 uid ⇒ 保留本地、不覆盖、不增行（幂等的核心）。
    #[test]
    fn merge_accounts_keep_local_skips_same_uid() {
        let mut local = json!([{ "uid": "u1", "nickname": "本地", "access_token": "t" }]);
        let incoming = json!([{ "uid": "u1", "nickname": "导入" }]);
        let counts = merge_accounts(
            Scope::WbCn,
            &mut local,
            &incoming,
            ConflictPolicy::KeepLocal,
        );
        assert_eq!(counts.skipped, 1);
        assert_eq!(local.as_array().unwrap().len(), 1);
        assert_eq!(local[0]["nickname"], "本地");
    }

    /// `KeepBoth` 是唯一「增行」策略：命中 uid 也追加为新记录。
    #[test]
    fn merge_accounts_keep_both_appends_new_row() {
        let mut local = json!([{ "uid": "u1", "id": "a1", "nickname": "本地" }]);
        let incoming = json!([{ "uid": "u1", "nickname": "导入" }]);
        let counts = merge_accounts(Scope::WbCn, &mut local, &incoming, ConflictPolicy::KeepBoth);
        assert_eq!(counts.added, 1);
        assert_eq!(local.as_array().unwrap().len(), 2, "KeepBoth 必须增行");
    }

    /// ★ Trae 记录的身份键是 `UserID`（不是 `uid`）：全局备份「覆盖」必须命中同源账号，
    /// 并顺手清掉历史遗留的同 uid 多份。
    ///
    /// 可证伪：让 Trae 走通用合并 ⇒ 两条 QYJ 都留 ⇒ 本用例红（真实报障现场）。
    #[test]
    fn merge_trae_accounts_overwrite_matches_user_id_and_drops_duplicates() {
        let mut local = json!([
            { "UserID": "u1", "name": "本地新", "jwt": "jwt-new", "updated_at": "2026-11-11T00:00:00" },
            { "UserID": "u1", "name": "本地旧", "jwt": "jwt-old", "updated_at": "2026-11-01T00:00:00" }
        ]);
        let incoming = json!([{ "UserID": "u1", "name": "导入", "jwt": "jwt-imported" }]);
        let counts = merge_accounts(
            Scope::TraeCn,
            &mut local,
            &incoming,
            ConflictPolicy::Overwrite,
        );
        assert_eq!(counts.overwritten, 1, "同 UserID 必须按覆盖处理");
        let accounts = local.as_array().unwrap();
        assert_eq!(accounts.len(), 1, "覆盖后不得残留同 uid 的第二份");
        assert_eq!(accounts[0]["name"], "导入");
        assert_eq!(accounts[0]["jwt"], "jwt-imported");
        assert_eq!(
            accounts[0]["updated_at"], "2026-11-11T00:00:00",
            "导入记录缺 updated_at 时保留本地值"
        );
    }

    #[test]
    fn merge_object_section_adds_and_overwrites_per_policy() {
        let mut local = json!({ "checkin": { "enabled": true } });
        let incoming = json!({ "checkin": { "enabled": false }, "travel": { "enabled": true } });

        let counts = merge_object_section(
            Scope::WbCn,
            &mut local,
            &incoming,
            ConflictPolicy::Overwrite,
        );
        assert_eq!(counts.added, 1, "travel 是新增");
        assert_eq!(counts.overwritten, 1, "checkin 被覆盖");
        assert_eq!(local["checkin"]["enabled"], json!(false));
        assert_eq!(local["travel"]["enabled"], json!(true));

        let mut local = json!({ "checkin": { "enabled": true } });
        let counts = merge_object_section(
            Scope::WbCn,
            &mut local,
            &incoming,
            ConflictPolicy::KeepLocal,
        );
        assert_eq!(counts.skipped, 1);
        assert_eq!(counts.added, 1);
        assert_eq!(local["checkin"]["enabled"], json!(true), "保留本地");
    }
}
