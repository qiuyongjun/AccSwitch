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

use serde_json::{json, Map, Value};

use crate::modules::account;
use crate::modules::accounts_txn;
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
/// - `read`：导出 / 快照时按作用域读出该分区的 JSON；**账号分区严格读**（库损坏 /
///   读取失败 ⇒ `Err`，中止备份），配置 / 网关子文件缺失给安全空值（不报错）；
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
    pub merge_commit: Option<
        fn(scope: Scope, incoming: &Value, policy: ConflictPolicy) -> Result<SectionCounts, String>,
    >,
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
            // ★ 逐子文件「锁内读 → 合并 → 写」：与设置页 / 签到 / 轮换的写函数共用
            //   同一把路径闸门，丢更新窗口关闭（ACCOUNTS-TXN §4.4 第一步）。
            merge_commit: Some(merge_config_committed),
            replace_commit: None,
        },
        BackupSectionSpec {
            id: "gateway",
            read: read_gateway,
            merge: merge_object_section,
            write: write_gateway,
            // ★ 逐子文件「锁内读 → 合并 → 写」：`*_keys.json` 与各网关的 `ApiKeyStore`
            //   共用同一把路径闸门，整段读改写才真正互斥（否则已吊销的 Key 会被
            //   导入的旧快照复活）。
            merge_commit: Some(merge_gateway_committed),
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
/// - WorkBuddy / Qoder：`accounts[.global].json` 的记录数组（`access_token` /
///   `refresh_token`…）；
/// - Trae：**容器** `{ "accounts": […], "deviceBindings": { uid: deviceId } }` ——
///   见 [`trae_payload`]。
///
/// 记录字段**必须**是持久化形态（不是线上 camelCase），否则导入端按 uid 去重会取不到键。
///
/// ★ **严格读（fail-closed）**：账号库损坏 / 读取失败一律 `Err`，不得回落成空数组。
/// 导出与自动备份走严格读（`build_envelope`）：若这里容错返回空数组，一份「账号为空」的
/// 备份就会被写盘，之后恢复它会把原本正常的账号库清空。
/// 导入 / 恢复前的补偿快照走 `AccountReadMode::SkipUnreadable`：读取失败时省略该账号分区
/// （不写空数组），既不阻断损坏场景下的恢复，也避免回滚时用空账号覆盖已恢复的数据。
/// 文件不存在（首次使用 / 新机器）仍由各 `*_checked_*` 视为空库，不报错。
/// 账号库文件**存在但为空**（或读取失败）⇒ `Err`；文件不存在（首次使用 / 新机器）
/// 仍返回 `Ok`，由后续 `*_checked_*` 读处理为空库。
///
/// 为什么单独检查：Trae / Qoder 的 `read_text_checked` 把「文件存在但内容为空白」
/// 视作 `Ok(None)`（等价于文件不存在）⇒ 空文件会被读成空库；若快照照此写盘，之后恢复
/// 同样会清空账号。备份是安全网，宁可拒绝也不能把截断文件当成「没有账号」。
fn ensure_accounts_file_not_blank(label: &str, path: &std::path::Path) -> Result<(), String> {
    match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Err(format!(
            "读取 {label} 账号库失败，已中止备份：账号库文件为空（{}）",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "读取 {label} 账号库失败，已中止备份（{}）：{error}",
            path.display()
        )),
    }
}

fn read_accounts(scope: Scope) -> Result<Value, String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            ensure_accounts_file_not_blank(
                "WorkBuddy",
                &crate::modules::region::accounts_file_for(region),
            )?;
            let accounts = account::load_accounts_checked_for(region)
                .map_err(|error| format!("读取 WorkBuddy 账号库失败，已中止备份：{error}"))?;
            serde_json::to_value(accounts)
                .map_err(|error| format!("序列化 WorkBuddy 账号记录失败：{error}"))
        }
        Product::Trae => {
            let region = require_trae_region(scope)?;
            ensure_accounts_file_not_blank("Trae", &trae::paths::accounts_file_for_region(region))?;
            let file = trae::account::load_accounts_checked_for_region(region)
                .map_err(|error| format!("读取 Trae 账号库失败，已中止备份：{error}"))?;
            Ok(trae_payload(&file))
        }
        Product::Qoder => {
            let region = require_qoder_region(scope)?;
            ensure_accounts_file_not_blank("Qoder", &qoder::paths::accounts_file_for(region))?;
            let accounts = qoder::account::load_accounts_checked_for(region)
                .map_err(|error| format!("读取 Qoder 账号库失败，已中止备份：{error}"))?
                .accounts;
            serde_json::to_value(accounts)
                .map_err(|error| format!("序列化 Qoder 账号记录失败：{error}"))
        }
    }
}

/// ★ Trae 账号分区的持久化形态：**容器**，不是裸数组。
///
/// ## 为什么把 `device_bindings` 放进分区载荷（2026-12-05 安全审计 P1）
///
/// 绑定与账号同库同事务（`trae::account::AccountsFile` 的不变式 I-1），它是**续期**的
/// 前提：签名必须用「这个账号当初登录/导入时那台设备」的私钥，用错会被服务端拒绝
/// （20403/20405）。
///
/// 只带账号、不带绑定的快照**恢复不回去**：
///
/// ```text
/// 快照 A：a1 → dev-1
/// 导入 B：a1 的记录被覆盖（或账号级导入换了绑定）⇒ 现状 a1 → dev-2
/// 恢复 A：账号记录回来了，绑定仍是 dev-2 ⇒ 续期用错设备，账号「在但用不了」
/// ```
///
/// 因此快照必须**同时**保存 `accounts` 与 `device_bindings`。形状选容器（而不是把
/// 绑定塞进每条记录）沿用 G-b 的理由：绑定是**本机**状态，不该跟着账号记录走 ——
/// 塞进记录会被「给另一台机器导入」的文件带出去（`export_backup` 会在导出时剥掉，
/// 见 `backup::strip_local_state`）。
///
/// 兼容旧形态：纯数组仍然能读（旧备份 / 账号级导出），此时绑定视为「未携带」，
/// 写回时保持本地不变（绝不用「没带」抹掉本机绑定）。
fn trae_payload(file: &trae::account::AccountsFile) -> Value {
    json!({
        "accounts": file.accounts,
        // 空表给 `null`（读侧视同「未携带」，见 `trae_parts`）：键始终在，形状稳定；
        // 值不带任何设备标识，等于没有绑定。导出路径还会整体剥掉这个键。
        "deviceBindings": if file.device_bindings.is_empty() {
            Value::Null
        } else {
            serde_json::to_value(&file.device_bindings).unwrap_or(Value::Null)
        },
    })
}

/// 分区载荷里的**账号记录数组**（容器形态取 `accounts`，裸数组原样返回）。
///
/// 供「只关心账号、不关心本机绑定」的调用方使用：
///
/// - 云同步（[`crate::modules::cloud_sync`]）：只搬账号 —— 绑定是本机设备身份，
///   上传到云端等于把 deviceId 交给另一台机器；
/// - 导入预览的「需重新登录」统计（`backup::count_needs_relogin`）。
///
/// ⚠️ **不要**用它写回：写路径必须保留容器（否则 `device_bindings` 被清空）。
pub fn accounts_of(value: &Value) -> &[Value] {
    if let Some(items) = value.as_array() {
        return items;
    }
    value
        .get("accounts")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// 拆开 Trae 账号分区载荷：`(账号数组, 绑定表)`。
///
/// - 纯数组 ⇒ `(数组, None)`（旧形态：**未携带**绑定，调用方不得据此清空本地绑定）；
/// - 容器 ⇒ `(accounts, deviceBindings)`（绑定为 `Null` / 缺失同样是 `None`）；
/// - 其它形状 ⇒ `None`（调用方报错，绝不拿空表覆盖）。
fn trae_parts(value: &Value) -> Option<(Vec<Value>, Option<Value>)> {
    if let Some(items) = value.as_array() {
        return Some((items.clone(), None));
    }
    let object = value.as_object()?;
    let items = object.get("accounts")?.as_array()?.clone();
    let bindings = object
        .get("deviceBindings")
        .filter(|value| value.is_object())
        .cloned();
    Some((items, bindings))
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

/// 导入合并专用：读一个 JSON 值，**缺失 = `Null`**，损坏 = **明确报错**。
///
/// 与 [`read_json_file`] 的唯一差别：读失败 / 非法 JSON 不再静默给 `Null`。
/// 后者在合并路径上会被当成「空文件」直接覆盖 —— 用户的坏文件被**整份抹掉**，
/// 而界面上只显示「导入成功」（2026-12-09 修复）。
///
/// ⚠️ 不限定对象形态：`gateway_keys.json` 是**数组**，由调用方决定形状要求。
fn read_json_file_for_merge(path: &std::path::Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|error| {
            format!(
                "{} 不是合法 JSON（{error}）。请先修复或删除该文件再导入。",
                path.display()
            )
        }),
        // 缺失不是错误：新机器上这些都是「可新增项」，由 `merge_object_section` 的
        // 「`null` 等于缺失」规则计成 `added`。
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(error) => Err(format!("读取 {} 失败：{error}", path.display())),
    }
}

/// 要求「顶层是对象」的版本（Qoder `settings.json` 按顶层键合并，数组没有键）。
fn read_json_object_for_merge(path: &std::path::Path) -> Result<Value, String> {
    let value = read_json_file_for_merge(path)?;
    if value.is_null() {
        return Ok(json!({}));
    }
    if !value.is_object() {
        return Err(format!(
            "{} 不是 JSON 对象 —— 无法按顶层键合并。",
            path.display()
        ));
    }
    Ok(value)
}

/// 预览前置：该分区**将要被合并**的本地文件必须可读（损坏即报错）。
///
/// ## 为什么预览也要查（2026-12-09 审查 F1）
///
/// 导入在锁内用 [`read_json_file_for_merge`] 读，损坏直接失败；预览若沿用
/// [`read_json_file`] 的「读不到 = `null`」，就会把损坏文件算成「可新增」，
/// 于是预览承诺「将新增 2 项」、导入却报错 —— 预览是安全阀，数不准就是假承诺。
///
/// 只查**来件真的会碰**的文件（与 `merge_gateway_committed` / Qoder 设置分支同口径）：
/// - 网关分区：来件里出现且非 `null` 的子项才查对应文件；
/// - 配置分区：只有 Qoder 的设置是「纯文件、损坏即错」，WB / Trae 由 `load_*` 兜底。
///
/// ⚠️ Qoder 设置必须按**导入的同一形状判据**检查：导入走
/// [`read_json_object_for_merge`]（顶层必须是对象），预览若只查「能否解析」，
/// `[]` / `42` 这类合法 JSON 就会预览通过、导入才失败（2026-12-09 复核 P2）。
pub fn ensure_section_files_readable(
    scope: Scope,
    section: &str,
    incoming: &Value,
) -> Result<(), String> {
    match section {
        "gateway" => {
            let Some(incoming_map) = incoming.as_object() else {
                return Ok(());
            };
            for (key, path) in gateway_files(scope)? {
                let Some(path) = path else { continue };
                // 来件没有这一项 / 明确给 `null` ⇒ 导入不会碰它，不必检查。
                if matches!(incoming_map.get(key), Some(value) if !value.is_null()) {
                    read_json_file_for_merge(&path)?;
                }
            }
            Ok(())
        }
        "config" if scope.product() == Product::Qoder => {
            let has_any = incoming
                .as_object()
                .map(|map| !map.is_empty())
                .unwrap_or(false);
            if has_any {
                // ★ 与导入**逐字同判据**（2026-12-09 复核 P2）：`[]` / 数字也是合法
                //   JSON，但导入按顶层键合并、要求对象 —— 预览必须提前报同一个错，
                //   否则账号分区已落盘、配置分区才失败。
                read_json_object_for_merge(&qoder::paths::settings_file())?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// 网关分区各子项 → 落盘文件（`None` = 该产品线没有这一项）。
///
/// ## 为什么需要这张小表（2026-12-05 安全审计 P1 收尾）
///
/// 网关的每个子文件都是**独立的读改写单元**（`gateway_keys.json` 等），并且同时被
/// 各网关的 `ApiKeyStore` 以「整库读改写」写。备份导入若沿用「整段 read → 合并 →
/// 整段 write」，两步之间没有互斥：
///
/// ```text
/// 导入读到 k1 revoked_at=None
/// 用户点「吊销」→ 存储写盘 revoked_at=Now
/// 导入写回它那份旧快照 ⇒ 已吊销的 Key 复活（两边都返回成功）
/// ```
///
/// 所以合并必须**逐文件**「锁内读 → 合并 → 锁内写」，见 [`merge_gateway_committed`]。
fn gateway_files(scope: Scope) -> Result<Vec<(&'static str, Option<std::path::PathBuf>)>, String> {
    Ok(match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            vec![
                ("config", Some(config::gateway_config_file())),
                ("keys", Some(config::gateway_keys_file())),
                ("models", Some(catalog_cache_file(region))),
            ]
        }
        // Trae 网关模型清单随客户端刷新，不入备份。
        Product::Trae => vec![
            ("config", Some(trae::paths::api_gateway_file())),
            ("keys", Some(trae::paths::api_gateway_keys_file())),
            ("models", None),
        ],
        // Qoder 的模型清单三层优先级里，只有**本机客户端目录缓存**在客户端侧
        // （只读、不入备份），另两层由网关现取 ⇒ 与 Trae 同款。
        Product::Qoder => vec![
            ("config", Some(qoder::paths::gateway_config_file())),
            ("keys", Some(qoder::paths::gateway_keys_file())),
            ("models", None),
        ],
    })
}

/// 网关分区**预览用**的来件：只保留该作用域真的有落盘文件、且值非 `null` 的子项。
///
/// 与 [`merge_gateway_committed`] 的「遍历 + 跳过」规则逐字一致：
/// - `gateway_files(scope)` 里路径为 `None` 的子项（Trae / Qoder 的 `models`）导入不写；
/// - 值为 `null` 的子项导入直接跳过（「备份里没有这一项」）。
///
/// 少了这层过滤，正常备份里的 `models: null` 会被 [`merge_object_section`] 计成「新增」，
/// 而实际导入什么都不做 —— 预览与执行分叉（2026-12-09 复核 P2）。
pub(crate) fn gateway_preview_payload(scope: Scope, incoming: &Value) -> Result<Value, String> {
    let Some(incoming_map) = incoming.as_object() else {
        // 形状不对：导入同样一项都不写，原样交给合并函数（它会返回空计数）。
        return Ok(incoming.clone());
    };
    let mut out = Map::new();
    for (key, path) in gateway_files(scope)? {
        if path.is_none() {
            continue;
        }
        let Some(value) = incoming_map.get(key) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        out.insert(key.to_string(), value.clone());
    }
    Ok(Value::Object(out))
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
    match scope.product() {
        Product::Trae => merge_trae_accounts(local, incoming, policy),
        Product::Workbuddy | Product::Qoder => {
            let incoming_items = incoming.as_array().cloned().unwrap_or_default();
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

/// 写路径的账号读：**一律严格读**（库损坏 ⇒ 报错，不拿空库覆盖）。
///
/// 三条产品线都走各自的 `*_checked_for`：
///
/// - 它们是「写路径专用」的读：解析失败返回 `Err`，而不是回落空库；
/// - 它们顺带把原文登记进账号事务（`accounts_txn::record_read`）—— 这是写前乐观校验
///   （`ensure_unchanged`）的**唯一基准**。用容错读意味着「没有基准」⇒ 跨进程冲突检测
///   直接失效，别的进程刚落盘的令牌会被本次整库写回静默覆盖（2026-12-05 安全审计 P1）。
fn read_accounts_for_write(scope: Scope) -> Result<Value, String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            Ok(Value::Array(account::load_accounts_checked_for(region)?))
        }
        Product::Trae => {
            let region = require_trae_region(scope)?;
            Ok(trae_payload(
                &trae::account::load_accounts_checked_for_region(region)?,
            ))
        }
        Product::Qoder => {
            let region = require_qoder_region(scope)?;
            let accounts = qoder::account::load_accounts_checked_for(region)?.accounts;
            Ok(serde_json::to_value(accounts).unwrap_or_else(|_| Value::Array(vec![])))
        }
    }
}

/// ★ 事务化替换（**恢复**语义）：把来件整体写成该分区的现状，不保留本地多余记录。
///
/// 为什么不能复用 `Overwrite` 合并：合并只覆盖**同名键**，备份里没有的本地记录会留下，
/// 于是「导入 B → 恢复导入前快照」得到的仍是 A+B —— 撤销没有真正发生（P1）。
///
/// 失败即关闭：来件既不是数组、也不是 Trae 的容器形态 ⇒ 报错（**绝不**用空表把账号库抹掉）。
fn replace_accounts_committed(scope: Scope, incoming: &Value) -> Result<SectionCounts, String> {
    // Trae 的来件是容器（`accounts` + `deviceBindings`），WB / Qoder 是裸数组 ——
    // 两条形状都要认，否则「恢复」会在 Trae 上直接报「应为数组」而整条不可用。
    let items = match scope.product() {
        Product::Trae => match trae_parts(incoming) {
            Some((items, _)) => items,
            None => return Err("Trae 账号分区应为容器（accounts 数组），已拒绝整份替换".into()),
        },
        Product::Workbuddy | Product::Qoder => match incoming.as_array() {
            Some(items) => items.clone(),
            None => return Err("账号分区应为数组，已拒绝整份替换".to_string()),
        },
    };
    in_accounts_txn(scope, || {
        // ★ 先做一次**严格读**：它同时是写前乐观校验的基准（`ensure_unchanged` 靠它
        //   发现「读到之后别的进程改过」）。恢复是「整份替换」，最不能接受的就是
        //   把另一个进程刚落盘的账号 / 令牌无声抹掉。
        read_accounts_for_write(scope)?;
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
    incoming: &Value,
    policy: ConflictPolicy,
) -> SectionCounts {
    let Some((local_items, mut bindings)) = trae_parts(local) else {
        // 本地库形状异常：退回通用合并（宁可多一行，也不能把本地账号换成空表）。
        let incoming_items = incoming.as_array().cloned().unwrap_or_default();
        return merge_generic_accounts(local, &incoming_items, policy);
    };
    let Ok(mut accounts) =
        serde_json::from_value::<Vec<trae::account::RawAccount>>(Value::Array(local_items))
    else {
        // 本地库形状异常：退回通用合并（宁可多一行，也不能把本地账号换成空表）。
        let incoming_items = incoming.as_array().cloned().unwrap_or_default();
        return merge_generic_accounts(local, &incoming_items, policy);
    };
    // 来件可能是容器（本机快照）或裸数组（旧备份 / 账号级导出）。
    let incoming_items = match trae_parts(incoming) {
        Some((items, incoming_bindings)) => {
            /* ★ 来件**携带**绑定（本机快照）且策略是覆盖 ⇒ 绑定也跟着覆盖。
            绑定与账号是同一份状态的两半：账号换了、绑定还留着旧的，续期就会用错设备
            （20403）。`KeepLocal` 则一条都不动 —— 用户明确说了「本地优先」。 */
            if matches!(policy, ConflictPolicy::Overwrite | ConflictPolicy::KeepBoth) {
                if let Some(incoming_bindings) = incoming_bindings {
                    bindings = Some(match (bindings, incoming_bindings) {
                        (Some(Value::Object(mut local)), Value::Object(incoming)) => {
                            local.extend(incoming);
                            Value::Object(local)
                        }
                        (_, incoming) => incoming,
                    });
                }
            }
            items
        }
        // 形状不认识 ⇒ 不猜：按「没有可导入的账号」处理（计数为 0，本地原样保留）。
        None => Vec::new(),
    };
    let mut counts = SectionCounts::default();
    for item in &incoming_items {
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
    *local = json!({
        "accounts": accounts,
        "deviceBindings": bindings.unwrap_or(Value::Null),
    });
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
///
/// ## ★ `null` 一律当「不存在」（2026-12-09 修复）
///
/// [`read_json_file`] 用 `Null` 表示「文件不存在」。原实现把它当**已存在**的值：
/// 新机器导入时 `gateway.config` / `gateway.keys` 这些子项全是 `null` ⇒ 在默认的
/// `KeepLocal` 下**整体跳过**，用户以为导进来了，实际网关配置 / 密钥 / 模型一条没进。
///
/// 现在两条规则统一为「`null` 等于缺失」：根节点为 `null` ⇒ 视为空对象；
/// 某个键的值为 `null` ⇒ 视为该键不存在（计 `added`）。预览（在 `read` 的副本上
/// dry-run）与真实导入共用本函数，因此**两处计数天然一致**。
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
    if local.is_null() {
        *local = Value::Object(Map::new());
    }
    let Some(local_map) = local.as_object_mut() else {
        return counts;
    };
    for (key, value) in incoming_map {
        match local_map.get(key) {
            Some(existing) if !existing.is_null() => match policy {
                ConflictPolicy::KeepLocal | ConflictPolicy::Ask => counts.skipped += 1,
                ConflictPolicy::Overwrite | ConflictPolicy::KeepBoth => {
                    local_map.insert(key.clone(), value.clone());
                    counts.overwritten += 1;
                }
            },
            _ => {
                local_map.insert(key.clone(), value.clone());
                counts.added += 1;
            }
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
///   被清空 —— 见 `trae::account::AccountsFile` 的不变式 I-1）。故先**严格读**回容器、
///   只替换 `accounts`（来件携带绑定时一并替换 —— 恢复语义，见 [`trae_payload`]）。
/// - Qoder：同 Trae 的「先读容器、只换 `accounts`」，但容器上没有绑定。
fn write_accounts(scope: Scope, merged: &Value) -> Result<(), String> {
    match scope.product() {
        Product::Workbuddy => {
            let region = require_wb_region(scope)?;
            let Some(items) = merged.as_array() else {
                return Err("WorkBuddy 账号分区应为数组，已拒绝写入".to_string());
            };
            account::save_accounts_for(region, items)
                .map_err(|error| accounts_txn::io_error_message(error, "保存账号库失败"))
        }
        Product::Trae => {
            let region = require_trae_region(scope)?;
            let Some((items, bindings)) = trae_parts(merged) else {
                return Err("Trae 账号分区应为容器（accounts 数组），已拒绝写入".to_string());
            };
            // ★ 严格读**但不登记读基准**：库里损坏 ⇒ 报错（否则紧随的 save 会把
            //   用户剩下的账号与全部设备绑定一起抹掉）；同时不覆盖事务里第一次读到的
            //   原文 —— 否则写前乐观校验（`ensure_unchanged`）再也发现不了「读到之后
            //   别的进程改过」，跨进程冲突重试直接失效（2026-12-05 安全审计 P1）。
            let mut file = trae::account::load_accounts_container_for_region(region)?;
            file.accounts = serde_json::from_value(Value::Array(items))
                .map_err(|error| format!("导入的账号记录形状不合法：{error}"))?;
            // 来件**未携带**绑定（旧备份 / 导出给他人）⇒ 保持本机绑定不变。
            if let Some(bindings) = bindings {
                file.device_bindings = serde_json::from_value(bindings)
                    .map_err(|error| format!("设备绑定形状不合法：{error}"))?;
            }
            trae::account::save_accounts_for_region(region, &file)
        }
        Product::Qoder => {
            let region = require_qoder_region(scope)?;
            let Some(items) = merged.as_array() else {
                return Err("Qoder 账号分区应为数组，已拒绝写入".to_string());
            };
            // ⚠️ 与 Trae 同款：**先读回容器、只替换 `accounts` 字段**，不字面重建
            // （将来容器上加字段时不会被清空）。且用**不登记读基准**的那一版 ——
            // 否则事务里第一次读到的原文被刷新，跨进程冲突检测失效。
            let mut file = qoder::account::load_accounts_container_for(region)?;
            file.accounts = serde_json::from_value(Value::Array(items.clone()))
                .map_err(|error| format!("导入的账号记录形状不合法：{error}"))?;
            qoder::account::save_accounts_for(region, &file)
        }
    }
}

/// 回写配置分区（**恢复 / 整份替换**路径；导入合并走 [`merge_config_committed`]）。
///
/// - WorkBuddy：签到 / 旅行 / 轮换 / 切换四项，各自走其既有 `save_*`（只保留已知字段）；
/// - Trae：整体写入 `trae/settings.json`（反序列化成 `TraeSettings` 再存）。
///
/// 只写**来件里出现过的子项**：备份文件可能只含部分配置，缺的子项保持本地不变
/// （避免用「没带这个键」抹掉用户当前配置）。
///
/// ## 闸门
///
/// 各写函数现在都持 [`crate::modules::file_gate`] 的同路径闸门
/// （WB 四个 `save_*` / Trae `settings::save` / Qoder `write_json_section`）——
/// 本函数逐个调用即可，**不要**在外层再包一层同路径的 `with_lock`（不可重入）。
/// 导入合并为什么必须逐文件「锁内读 → 合并 → 写」见 [`merge_config_committed`]。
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

/// ★ 网关分区的**事务化合并**：逐子文件「锁内读 → 合并 → 写」。
///
/// 为什么不能沿用三步（read / merge / write）：那三步之间没有互斥，而 `*_keys.json`
/// 同时被各网关的 `ApiKeyStore` 以「整库读改写」写 —— 备份读到「吊销前」的快照，
/// 落盘时把刚写的 `revoked_at` 抹掉，**已吊销的 Key 复活**（2026-12-05 安全审计 P1）。
/// 逐文件持闸门做完整段读改写，窗口才真正关掉。
///
/// 合并粒度**与分区级完全一致**（每个子文件整体算一项，策略决定覆盖 / 保留），
/// 否则预览计数与实际导入会对不上。
fn merge_gateway_committed(
    scope: Scope,
    incoming: &Value,
    policy: ConflictPolicy,
) -> Result<SectionCounts, String> {
    let Some(incoming_map) = incoming.as_object() else {
        // 形状不对 ⇒ 一项都不写（与 `merge_object_section` 的宽容口径一致）。
        return Ok(SectionCounts::default());
    };
    let mut total = SectionCounts::default();
    for (key, path) in gateway_files(scope)? {
        let Some(path) = path else { continue };
        let Some(value) = incoming_map.get(key) else {
            continue;
        };
        if value.is_null() {
            // 备份里没有这一项 ⇒ 跳过，不用空值抹掉本地。
            continue;
        }
        let counts = merge_json_file(scope, &path, value, policy)?;
        total.added += counts.added;
        total.overwritten += counts.overwritten;
        total.skipped += counts.skipped;
        total.conflicts += counts.conflicts;
    }
    Ok(total)
}

/// 单个 JSON 文件的「锁内读 → 合并 → 写」。
///
/// 把「文件内容」包成一个单键对象再交给 [`merge_object_section`]：这样合并粒度
/// （整体一项）、计数口径、`null` 跳过规则全部与分区级共用同一份实现 —— 不另写一套。
/// 文件缺失时 `local` 为 `Null`（键仍在），与分区级 `read_gateway` 给出 `null` 的口径
/// **逐字一致** ⇒ 预览计数与实际导入不会因为「文件在不在」而分叉。
fn merge_json_file(
    scope: Scope,
    path: &std::path::Path,
    incoming: &Value,
    policy: ConflictPolicy,
) -> Result<SectionCounts, String> {
    crate::modules::file_gate::with_lock(path, || {
        // ★ 锁内**重读**：锁外读到的那份可能已经被管理面改过（这正是本函数存在的理由）。
        // ★ 缺失 = `Null`（按新增计），损坏 = 明确报错 —— 见 [`read_json_file_for_merge`]。
        let local = read_json_file_for_merge(path)?;
        let mut holder = json!({ "v": local });
        let incoming_holder = json!({ "v": incoming });
        let counts = merge_object_section(scope, &mut holder, &incoming_holder, policy);
        if counts.added + counts.overwritten > 0 {
            write_json_locked(path, &holder["v"])?;
        }
        Ok(counts)
    })
}

/// ★ 配置分区的**事务化合并**：逐子文件「锁内读 → 合并 → 锁内写」。
///
/// 与 [`merge_gateway_committed`] 同构。旧实现是「编排层读 → 合并 → 整份写回」，
/// 而设置页 / 签到 / 轮换的写函数不持锁：两者交错时，导入会把读到的旧快照整份写回，
/// 用户刚改的一项设置消失（`docs/specs/ACCOUNTS-TXN.md` §4.4）。
///
/// - WB：四个子项**各自一个文件** ⇒ 只写来件里出现的子项，其余文件一个字节都不碰；
/// - Trae / Qoder：各一份设置文件 ⇒ 锁内读现值、按顶层键合并、再写。
fn merge_config_committed(
    scope: Scope,
    incoming: &Value,
    policy: ConflictPolicy,
) -> Result<SectionCounts, String> {
    let Some(incoming_map) = incoming.as_object() else {
        // 形状不对 ⇒ 一项都不写（与 `merge_gateway_committed` 的宽容口径一致）。
        return Ok(SectionCounts::default());
    };
    match scope.product() {
        Product::Workbuddy => {
            // 表驱动：键 ↔ 文件 ↔ 读现值 ↔ 持锁写（`*_locked` 不取锁，见 helper 注释）。
            let files: Vec<(
                &'static str,
                std::path::PathBuf,
                fn() -> Value,
                fn(&Value) -> Result<(), String>,
            )> = vec![
                (
                    "checkin",
                    config::checkin_config_file(),
                    config::load_checkin_config,
                    |merged| {
                        config::save_checkin_config_locked(merged)
                            .map_err(|error| format!("保存签到配置失败：{error}"))
                    },
                ),
                (
                    "travel",
                    config::travel_config_file(),
                    config::load_travel_config,
                    |merged| {
                        config::save_travel_config_locked(merged)
                            .map_err(|error| format!("保存旅行配置失败：{error}"))
                    },
                ),
                (
                    "autoRotate",
                    config::auto_rotate_config_file(),
                    config::load_auto_rotate_config,
                    |merged| {
                        config::save_auto_rotate_config_locked(merged)
                            .map_err(|error| format!("保存轮换配置失败：{error}"))
                    },
                ),
                (
                    "switch",
                    config::switch_config_file(),
                    config::load_switch_config,
                    |merged| {
                        config::save_switch_config_locked(merged)
                            .map_err(|error| format!("保存切换配置失败：{error}"))
                    },
                ),
            ];
            let mut total = SectionCounts::default();
            for (key, path, read, write) in files {
                let Some(value) = incoming_map.get(key) else {
                    continue;
                };
                if value.is_null() {
                    // 备份里没有这一项 ⇒ 跳过，不用空值抹掉本地。
                    continue;
                }
                let counts = merge_config_json_file(scope, &path, value, policy, read, write)?;
                total.added += counts.added;
                total.overwritten += counts.overwritten;
                total.skipped += counts.skipped;
                total.conflicts += counts.conflicts;
            }
            Ok(total)
        }
        Product::Trae => {
            let path = trae::paths::settings_file();
            // ★ 与预览**逐字同口径**：对设置对象的**顶层键**合并（计数按键数），
            //   只是把「读现值」挪进了闸门内。
            crate::modules::file_gate::with_lock(&path, || {
                let mut local = serde_json::to_value(trae::settings::load()).unwrap_or(Value::Null);
                let counts = merge_object_section(scope, &mut local, incoming, policy);
                if counts.added + counts.overwritten > 0 {
                    let settings: trae::settings::TraeSettings = serde_json::from_value(local)
                        .map_err(|error| format!("Trae 设置形状不合法：{error}"))?;
                    trae::settings::save_locked(&settings)?;
                }
                Ok(counts)
            })
        }
        Product::Qoder => {
            let path = qoder::paths::settings_file();
            crate::modules::file_gate::with_lock(&path, || {
                // ★ 缺失 = `{}`（首次恢复要能把文件**建出来**），损坏 = 明确报错。
                let mut local = read_json_object_for_merge(&path)?;
                let counts = merge_object_section(scope, &mut local, incoming, policy);
                if counts.added + counts.overwritten > 0 {
                    write_json_locked(&path, &local)?;
                }
                Ok(counts)
            })
        }
    }
}

/// 单个配置文件（或子配置文件）的「锁内读 → 合并 → 写」。
///
/// `write` **必须**是不取锁的版本（调用方已持同路径闸门；`file_gate` 不可重入）。
fn merge_config_json_file(
    scope: Scope,
    path: &std::path::Path,
    incoming: &Value,
    policy: ConflictPolicy,
    read: impl FnOnce() -> Value,
    write: impl FnOnce(&Value) -> Result<(), String>,
) -> Result<SectionCounts, String> {
    crate::modules::file_gate::with_lock(path, || {
        // ★ 锁内**重读**：锁外读到的那份可能已经被设置页改过（这正是本函数存在的理由）。
        let mut holder = json!({ "v": read() });
        let incoming_holder = json!({ "v": incoming });
        let counts = merge_object_section(scope, &mut holder, &incoming_holder, policy);
        if counts.added + counts.overwritten > 0 {
            write(&holder["v"])?;
        }
        Ok(counts)
    })
}

/// 把一个 JSON 子项原子写入指定文件；`None` / `null` ⇒ 跳过（不用空值抹掉本地）。
///
/// ★ 持 [`file_gate`] 的同路径闸门：这些文件（`gateway_keys.json` / `*_api_gateway_keys.json`）
/// 同时被各网关的 `ApiKeyStore` 以「整份读改写」写。两边各锁各的等于没锁 ——
/// 备份导入会把「吊销前」的快照写回去，已吊销的 Key 复活（2026-12-05 安全审计 P1）。
fn write_json_section(value: Option<&Value>, path: &std::path::Path) -> Result<(), String> {
    let Some(value) = value else {
        return Ok(());
    };
    if value.is_null() {
        return Ok(());
    }
    crate::modules::file_gate::with_lock(path, || write_json_locked(path, value))
}

/// [`write_json_section`] 的**不取锁**版本（调用方必须已持同路径闸门）。
fn write_json_locked(path: &std::path::Path, value: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建目录失败：{error}"))?;
    }
    config::atomic_write(path, &text).map_err(|error| format!("写入失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /// 隔离的 home（`BUDDY_SWITCH_HOME`）+ 目录守卫。`TempDir` 由调用方持有到用例结束。
    fn isolated_home(name: &str) -> (tempfile::TempDir, crate::modules::config::HomeOverrideGuard) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("buddy-switch-sections-{name}-"))
            .tempdir()
            .expect("建临时目录");
        let guard = crate::modules::config::HomeOverrideGuard::set(dir.path());
        (dir, guard)
    }

    /// 往某 Trae 区域的账号库写一份「账号 + 绑定」。
    fn write_trae_library(
        region: trae::region::TraeRegion,
        accounts: Vec<Value>,
        bindings: &[(&str, &str)],
    ) {
        let mut file = trae::account::AccountsFile::default();
        file.accounts = serde_json::from_value(Value::Array(accounts)).expect("账号形状");
        for (uid, device) in bindings {
            file.device_bindings
                .insert((*uid).to_string(), (*device).to_string());
        }
        trae::account::save_accounts_for_region(region, &file).expect("写账号库");
    }

    fn read_trae_library(region: trae::region::TraeRegion) -> trae::account::AccountsFile {
        trae::account::load_accounts_for_region(region)
    }

    fn trae_account(uid: &str, jwt: &str) -> Value {
        json!({ "UserID": uid, "name": uid, "jwt": jwt })
    }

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
    /// ⚠️ 合并结果是**容器**（`{ accounts, deviceBindings }`）—— 账号数组在
    /// `["accounts"]` 下，不再是顶层数组（见 [`trae_payload`]）。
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
        let accounts = local["accounts"].as_array().expect("合并结果是容器");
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

    /// ★ 2026-12-09 修复：`null`（= 文件不存在）必须算「可新增项」，不能算「已有值」。
    ///
    /// 可证伪：把 `merge_object_section` 的判据退回 `contains_key`，本用例变红 ——
    /// 新机器导入时 `gateway.config` / `gateway.keys` 全被记成 `skipped`，
    /// 默认 `KeepLocal` 下一条都写不进去。
    #[test]
    fn merge_object_section_treats_null_as_missing() {
        // 根节点为 null（整个文件不存在）。
        let mut local = Value::Null;
        let incoming = json!({ "checkin": { "enabled": true } });
        let counts = merge_object_section(
            Scope::WbCn,
            &mut local,
            &incoming,
            ConflictPolicy::KeepLocal,
        );
        assert_eq!(counts.added, 1, "空文件导入应计新增");
        assert_eq!(local["checkin"]["enabled"], json!(true));

        // 逐键为 null（网关分区里某个子文件不存在）。
        let mut local = json!({ "config": null, "keys": { "k1": {} } });
        let incoming = json!({ "config": { "enabled": true }, "keys": { "k2": {} } });
        let counts = merge_object_section(
            Scope::WbCn,
            &mut local,
            &incoming,
            ConflictPolicy::KeepLocal,
        );
        assert_eq!(counts.added, 1, "null 子项按新增处理");
        assert_eq!(counts.skipped, 1, "真实存在的子项仍按策略跳过");
        assert_eq!(local["config"]["enabled"], json!(true));
        assert!(local["keys"].get("k2").is_none(), "跳过项不得写入");
    }

    /// 缺失文件 ⇒ 空对象；损坏文件 ⇒ 明确报错（不许静默当空覆盖）。
    #[test]
    fn read_json_object_for_merge_separates_missing_from_corrupt() {
        let dir = std::env::temp_dir().join(format!("accswitch-merge-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let missing = dir.join("missing.json");
        assert_eq!(
            read_json_object_for_merge(&missing).unwrap(),
            json!({}),
            "文件不存在应视为空对象"
        );

        let corrupt = dir.join("corrupt.json");
        std::fs::write(&corrupt, "{ not json").unwrap();
        assert!(
            read_json_object_for_merge(&corrupt).is_err(),
            "损坏文件必须报错，不能当空对象覆盖"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// ★★ 恢复必须把**设备绑定**一起还原（2026-12-05 安全审计 P1）。
    ///
    /// 现场形态：快照时刻 `a1 → dev-1`；导入之后 `a1 → dev-2` 且多出一个 `b1`。
    /// 只还原账号的话，`a1` 回来了但绑定还是 `dev-2` —— 续期用错设备私钥，
    /// 服务端回 20403/20405，账号「在但用不了」。
    ///
    /// 可证伪：
    /// - `read_accounts` 退回裸数组（快照不携带绑定）⇒ 绑定停在 `dev-2` ⇒ 红；
    /// - `write_accounts` 忽略来件的 `deviceBindings` ⇒ 同上 ⇒ 红。
    #[test]
    fn trae_restore_replaces_accounts_and_device_bindings() {
        let (_dir, _guard) = isolated_home("trae-restore");
        let region = trae::region::TraeRegion::Cn;

        write_trae_library(
            region,
            vec![trae_account("a1", "jwt-1")],
            &[("a1", "dev-1")],
        );
        // 快照：导入前的整份状态（账号 + 绑定）。
        let snapshot = read_accounts(Scope::TraeCn).expect("读快照");

        // 导入：a1 被覆盖、b1 新增，绑定也随之变化。
        write_trae_library(
            region,
            vec![trae_account("a1", "jwt-2"), trae_account("b1", "jwt-b")],
            &[("a1", "dev-2"), ("b1", "dev-3")],
        );

        replace_accounts_committed(Scope::TraeCn, &snapshot).expect("恢复应成功");

        let after = read_trae_library(region);
        let uids: Vec<String> = after
            .accounts
            .iter()
            .map(trae::account::resolve_user_id)
            .collect();
        assert_eq!(uids, vec!["a1".to_string()], "导入新增的 b1 必须被撤销");
        assert_eq!(
            after.device_bindings.get("a1").map(String::as_str),
            Some("dev-1"),
            "绑定必须回到快照时刻的那台设备（否则续期用错私钥）"
        );
        assert!(
            !after.device_bindings.contains_key("b1"),
            "被撤销账号的绑定不得残留"
        );
    }

    /// ★★ 写回**不得刷新**读基准，否则跨进程冲突检测失效（2026-12-05 安全审计收尾）。
    ///
    /// 现场：事务内 `read_accounts_for_write` 登记了原文 → 别的进程在「读」与「写」之间
    /// 落盘 → 若写回时又用 `load_accounts_checked_for_region`（会**再登记一次**），
    /// 基准就被刷新成「此刻」⇒ `ensure_unchanged` 永远相等 ⇒ 冲突发现不了，
    /// 对方的写入被本次整库写回静默覆盖（症状：导入成功但账号掉线）。
    ///
    /// 可证伪：把 `write_accounts` 的 Trae 分支改回 `load_accounts_checked_for_region`
    /// ⇒ 冲突不再触发 ⇒ 本用例拿到 `Ok` 而不是「反复修改」错误。
    #[test]
    fn trae_write_detects_a_concurrent_writer() {
        let (_dir, _guard) = isolated_home("trae-conflict");
        let region = trae::region::TraeRegion::Cn;
        write_trae_library(
            region,
            vec![trae_account("a1", "jwt-1")],
            &[("a1", "dev-1")],
        );
        let path = trae::paths::accounts_file_for_region(region);

        // 每一轮都写入**不同**的内容：否则事务重跑时「外部写入」与上一轮逐字相同，
        // 基准恰好等于现状 ⇒ 第二轮不再冲突，测试会被重试机制掩盖。
        let round = std::sync::atomic::AtomicUsize::new(0);
        let error = in_accounts_txn(Scope::TraeCn, || {
            let local = read_accounts_for_write(Scope::TraeCn)?;
            // 另一个进程在读到之后、写回之前落盘（直接写文件，绕开本进程的闸门）。
            let nth = round.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let other = trae::account::AccountsFile {
                accounts: serde_json::from_value(Value::Array(vec![trae_account(
                    &format!("a-other-{nth}"),
                    "jwt-other",
                )]))
                .expect("账号形状"),
                device_bindings: HashMap::new(),
            };
            std::fs::write(&path, serde_json::to_string(&other).expect("序列化")).expect("写盘");
            write_accounts(Scope::TraeCn, &local)?;
            Ok(())
        })
        .expect_err("写前乐观校验必须发现冲突");

        assert!(
            error.contains("反复修改"),
            "冲突必须让事务重跑（最终报「反复修改」），实际：{error}"
        );
    }

    /// ★ 导入（合并语义）**不得**动本机绑定：来件没带绑定 ⇒ 一条都不变。
    ///
    /// 可证伪：让 `write_accounts` 在来件缺 `deviceBindings` 时写空表 ⇒ 红
    /// （那正是「一次导入把全部设备绑定清空」的现场）。
    #[test]
    fn trae_merge_without_bindings_keeps_local_bindings() {
        let (_dir, _guard) = isolated_home("trae-merge-keep");
        let region = trae::region::TraeRegion::Cn;
        write_trae_library(
            region,
            vec![trae_account("a1", "jwt-1")],
            &[("a1", "dev-1")],
        );

        // 旧形态备份：裸数组（不含绑定）。
        let incoming = json!([trae_account("b1", "jwt-b")]);
        let counts = merge_accounts_committed(Scope::TraeCn, &incoming, ConflictPolicy::KeepLocal)
            .expect("导入应成功");
        assert_eq!(counts.added, 1);

        let after = read_trae_library(region);
        assert_eq!(after.accounts.len(), 2);
        assert_eq!(
            after.device_bindings.get("a1").map(String::as_str),
            Some("dev-1"),
            "来件没带绑定 ⇒ 本机绑定必须原样保留"
        );
    }

    /// ★★ 库损坏 ⇒ 导入**报错**，且**一个字节都不写**（2026-12-05 安全审计 P1）。
    ///
    /// 现场形态：容错读把损坏当成空库，随后的整库 save 把用户剩下的账号全抹掉 ——
    /// 「导入一个文件」变成了「清空账号库」。
    ///
    /// 可证伪：把 `read_accounts_for_write` 的 Trae 分支改回 `read_accounts`（容错读）
    /// ⇒ 返回 `Ok` 且文件被覆盖 ⇒ 两条断言都红。
    #[test]
    fn trae_import_refuses_to_overwrite_a_corrupt_library() {
        let (_dir, _guard) = isolated_home("trae-corrupt");
        let path = trae::paths::accounts_file_for_region(trae::region::TraeRegion::Cn);
        std::fs::create_dir_all(path.parent().expect("父目录")).expect("建目录");
        let broken = "{ this is not json";
        std::fs::write(&path, broken).expect("写坏库");

        let incoming = json!([trae_account("a1", "jwt-1")]);
        let error = merge_accounts_committed(Scope::TraeCn, &incoming, ConflictPolicy::KeepLocal)
            .expect_err("损坏的库必须拒绝写入");
        assert!(
            error.contains("失败") || error.contains("损坏") || error.contains("解析"),
            "错误应指明库不可读：{error}"
        );
        assert_eq!(
            std::fs::read_to_string(&path).expect("读回"),
            broken,
            "拒绝写入时不得改动原文件（哪怕是空库）"
        );
    }

    /// ★ Trae 账号分区在 envelope 里是**容器**：导出给他人时必须剥掉 `deviceBindings`
    /// （本机设备身份不出门），但本地快照仍然保真。
    #[test]
    fn trae_export_strips_device_bindings_but_snapshot_keeps_them() {
        let (_dir, _guard) = isolated_home("trae-export");
        write_trae_library(
            trae::region::TraeRegion::Cn,
            vec![trae_account("a1", "jwt-1")],
            &[("a1", "dev-1")],
        );

        let exported = crate::modules::backup::export_backup(
            &crate::modules::backup::BackupSelection::default(),
        )
        .expect("导出");
        let accounts = &exported["scopes"]["trae-cn"]["accounts"];
        assert!(
            accounts.get("deviceBindings").is_none(),
            "导出文件不得携带本机设备绑定：{accounts}"
        );
        assert!(
            accounts["accounts"].is_array(),
            "账号数组仍在（容器形态不变）：{accounts}"
        );

        // 本地快照（`build_envelope` 全量、不剥）必须保真。
        let snapshot = read_accounts(Scope::TraeCn).expect("读快照");
        assert_eq!(
            snapshot["deviceBindings"]["a1"],
            json!("dev-1"),
            "本地快照必须带上绑定，否则恢复不回去"
        );
    }

    /// ★★ 网关分区的合并必须与**管理面共用同一把闸门**（2026-12-05 安全审计 P1）。
    ///
    /// 现场：备份导入直接写 `gateway_keys.json`（core 侧），管理面走 `ApiKeyStore`
    /// 的读改写。两边各持一个 `Mutex` 时它们并行 —— 导入读到「吊销前」的整库快照，
    /// 落盘把刚写的 `revoked_at` 抹掉，已吊销的 Key 复活。
    ///
    /// 判据：闸门被占时合并**必须等待**（共用锁的充要机械保证）。
    /// 可证伪：把 `merge_json_file` 的 `with_lock` 去掉 ⇒ 第一条断言红。
    #[test]
    fn gateway_merge_waits_for_the_shared_file_gate() {
        let (_dir, _guard) = isolated_home("gateway-gate");
        let keys_path = config::gateway_keys_file();
        std::fs::create_dir_all(keys_path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&keys_path, "[]").expect("写初始账本");

        let incoming = json!({ "keys": [{ "id": "k1", "hash": "h" }] });
        let (tx, rx) = std::sync::mpsc::channel();

        crate::modules::file_gate::with_lock(&keys_path, || {
            let incoming = incoming.clone();
            let tx = tx.clone();
            std::thread::spawn(move || {
                let outcome =
                    merge_gateway_committed(Scope::WbCn, &incoming, ConflictPolicy::Overwrite);
                let _ = tx.send(outcome.is_ok());
            });
            assert!(
                rx.recv_timeout(std::time::Duration::from_millis(150))
                    .is_err(),
                "闸门被占时网关合并必须等待 —— 说明它没和管理面共用一把锁"
            );
        });

        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_secs(5)),
            Ok(true),
            "闸门释放后合并必须成功"
        );
        // 合并结果真的落盘了（否则「等待」可能只是因为整段没做事）。
        let written = read_json_file(&keys_path);
        assert_eq!(written[0]["id"], json!("k1"));
    }

    /// ★ 网关分区的**预览计数必须等于导入计数**（预览是安全阀，数不准就是假承诺）。
    ///
    /// 可证伪：把 `merge_json_file` 的「单键包装」改成「按文件顶层键逐键合并」⇒
    /// 导入侧会多算（`gateway_keys.json` 里每个 key 各计一次）⇒ 两条断言分叉。
    #[test]
    fn gateway_preview_and_import_agree_on_counts() {
        let (_dir, _guard) = isolated_home("gateway-counts");
        let keys_path = config::gateway_keys_file();
        std::fs::create_dir_all(keys_path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&keys_path, r#"[{ "id": "old", "hash": "h0" }]"#).expect("写初始账本");

        let text = json!({
            "kind": "buddy-switch-backup",
            "formatVersion": 1,
            "scopes": { "wb-cn": { "gateway": { "keys": [{ "id": "k1", "hash": "h1" }] } } },
        })
        .to_string();

        let preview =
            crate::modules::backup::preview_import_backup(&text, ConflictPolicy::Overwrite)
                .expect("预览");
        let row = preview["scopes"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["scope"] == json!("wb-cn")))
            .expect("wb-cn 行");
        let (preview_overwritten, preview_skipped) = (
            row["overwritten"].as_u64().unwrap_or(0),
            row["skipped"].as_u64().unwrap_or(0),
        );

        let imported = crate::modules::backup::import_backup(
            &text,
            ConflictPolicy::Overwrite,
            &Default::default(),
            &[],
        )
        .expect("导入");
        let row = imported["perScope"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["scope"] == json!("wb-cn")))
            .expect("wb-cn 行");
        assert_eq!(
            row["overwritten"].as_u64().unwrap_or(0),
            preview_overwritten
        );
        assert_eq!(row["skipped"].as_u64().unwrap_or(0), preview_skipped);
        assert_eq!(preview_overwritten, 1, "网关的 keys 子项算一项");
        assert_eq!(read_json_file(&keys_path)[0]["id"], json!("k1"));
    }

    /// ★ 2026-12-09 复核 P2：Trae / Qoder 正常备份里的 `models: null` 不得被预览计成新增。
    ///
    /// 实际导入（[`merge_gateway_committed`]）跳过 `null`，且这两个产品的 `models`
    /// 根本没有落盘文件；预览若直接交给 `merge_object_section` 会多算一项。
    ///
    /// 可证伪：去掉预览里的 [`gateway_preview_payload`] ⇒ 预览 `added` 比导入多 1。
    #[test]
    fn gateway_preview_ignores_null_and_fileless_subitems_like_import() {
        let (_dir, _guard) = isolated_home("gateway-null-models");
        let text = json!({
            "kind": "buddy-switch-backup",
            "formatVersion": 1,
            "scopes": {
                "trae-cn": {
                    "gateway": {
                        "config": { "enabled": true },
                        "keys": [{ "id": "k1", "hash": "h1" }],
                        "models": null,
                    },
                },
            },
        })
        .to_string();

        let preview =
            crate::modules::backup::preview_import_backup(&text, ConflictPolicy::KeepLocal)
                .expect("预览");
        let preview_row = preview["scopes"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["scope"] == json!("trae-cn")))
            .expect("trae-cn 行");
        let preview_added = preview_row["added"].as_u64().unwrap_or(0);

        let imported = crate::modules::backup::import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &Default::default(),
            &[],
        )
        .expect("导入");
        let import_row = imported["perScope"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["scope"] == json!("trae-cn")))
            .expect("trae-cn 行");

        assert_eq!(
            import_row["added"].as_u64().unwrap_or(0),
            preview_added,
            "预览与导入的新增计数必须一致：{preview_row} vs {import_row}"
        );
        assert_eq!(
            preview_added, 2,
            "config + keys 两项；models 为 null 不得计入"
        );
    }

    /// ★ 2026-12-09 修复的**端到端**回归：新机器（网关文件全不存在）导入时，
    /// 默认 `KeepLocal` 也必须把网关配置与密钥**建出来**。
    ///
    /// 与 [`merge_object_section_treats_null_as_missing`] 的区别：那条只验合并函数，
    /// 这条验「读 → 合并 → 写」整条路径（`write_json_locked` 建目录 / 落盘）。
    ///
    /// 可证伪：把 `merge_object_section` 的判据退回 `contains_key`，本用例在
    /// `added` 与「文件是否存在」两处变红。
    #[test]
    fn gateway_import_creates_files_on_a_new_machine() {
        let (_dir, _guard) = isolated_home("gateway-new-machine");
        let keys_path = config::gateway_keys_file();
        let config_path = config::gateway_config_file();
        assert!(
            !keys_path.exists() && !config_path.exists(),
            "前置：新机器上这两个文件都不存在"
        );

        let incoming = json!({
            "config": { "enabled": true },
            "keys": [{ "id": "k1", "hash": "h1" }],
        });
        let counts = merge_gateway_committed(Scope::WbCn, &incoming, ConflictPolicy::KeepLocal)
            .expect("新机器导入应成功");

        assert_eq!(counts.added, 2, "两个子项都应是新增");
        assert_eq!(counts.skipped, 0, "「文件不存在」不得算「本地已有」");
        assert_eq!(read_json_file(&keys_path)[0]["id"], json!("k1"));
        assert_eq!(read_json_file(&config_path)["enabled"], json!(true));
    }

    /// ★ 2026-12-09 修复的端到端回归：Qoder `settings.json` 不存在时，
    /// 恢复（选「覆盖」）必须把文件**创建出来**，而不是静默什么都不做。
    #[test]
    fn qoder_settings_restore_creates_the_file_on_a_new_machine() {
        let (_dir, _guard) = isolated_home("qoder-settings-new");
        let path = qoder::paths::settings_file();
        assert!(!path.exists(), "前置：设置文件不存在");

        let incoming = json!({ "theme": "dark" });
        let counts = merge_config_committed(Scope::QoderCn, &incoming, ConflictPolicy::Overwrite)
            .expect("首次恢复应成功");

        assert_eq!(counts.added, 1, "缺失文件上的设置项应计新增");
        assert_eq!(
            read_json_file(&path)["theme"],
            json!("dark"),
            "文件必须真的被创建并写入"
        );
    }

    /// ★ 2026-12-09 审查 F1：本地文件损坏时，**预览与导入必须同时报错**。
    ///
    /// 可证伪：把 `preview_import_backup` 里的 `ensure_section_files_readable` 去掉，
    /// 预览会按「空文件」返回 `added = 1`，而导入失败 —— 两者分叉，预览变成假承诺。
    #[test]
    fn preview_and_import_both_refuse_a_corrupt_local_file() {
        let (_dir, _guard) = isolated_home("preview-corrupt");
        let keys_path = config::gateway_keys_file();
        std::fs::create_dir_all(keys_path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&keys_path, "{ broken").expect("写坏文件");

        let text = json!({
            "kind": "buddy-switch-backup",
            "formatVersion": 1,
            "scopes": { "wb-cn": { "gateway": { "keys": [{ "id": "k1", "hash": "h1" }] } } },
        })
        .to_string();

        let preview_error =
            crate::modules::backup::preview_import_backup(&text, ConflictPolicy::KeepLocal)
                .expect_err("损坏文件必须让预览报错，而不是按空文件计数");
        assert!(preview_error.contains("不是合法 JSON"), "{preview_error}");

        let summary = crate::modules::backup::import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &Default::default(),
            &[],
        )
        .expect("导入编排本身应返回汇总（失败记在分区内）");
        assert_eq!(summary["failed"], json!(1), "该分区应计失败");

        // 坏文件不得被覆盖：用户还有机会自己修。
        assert_eq!(
            std::fs::read_to_string(&keys_path).unwrap(),
            "{ broken",
            "损坏文件不能被导入静默抹掉"
        );
    }

    /// ★ 2026-12-09 复核 P2：Qoder `settings.json` 是**合法 JSON 但顶层不是对象**
    /// （`[]` / 数字）时，预览必须与导入报同一个错。
    ///
    /// 此前预览只查「能否解析」⇒ 数组能过；导入要求顶层对象 ⇒ 账号分区先落盘、
    /// 配置分区才失败。可证伪：把 `ensure_section_files_readable` 的 Qoder 分支退回
    /// `read_json_file_for_merge`，预览会返回 `Ok`，本用例第一条断言变红。
    #[test]
    fn preview_refuses_non_object_qoder_settings_like_import() {
        let (_dir, _guard) = isolated_home("preview-qoder-nonobject");
        let path = qoder::paths::settings_file();
        std::fs::create_dir_all(path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&path, "[]").expect("写数组设置");

        let text = json!({
            "kind": "buddy-switch-backup",
            "formatVersion": 1,
            "scopes": { "qoder-cn": { "config": { "theme": "dark" } } },
        })
        .to_string();

        let preview_error =
            crate::modules::backup::preview_import_backup(&text, ConflictPolicy::KeepLocal)
                .expect_err("非对象设置必须让预览报错");
        assert!(preview_error.contains("不是 JSON 对象"), "{preview_error}");

        let summary = crate::modules::backup::import_backup(
            &text,
            ConflictPolicy::KeepLocal,
            &Default::default(),
            &[],
        )
        .expect("导入编排本身应返回汇总（失败记在分区内）");
        assert_eq!(summary["failed"], json!(1), "该分区应计失败：{summary}");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "[]",
            "非对象设置不得被导入覆盖"
        );
    }

    /// 预览只检查**用户勾选**的分区：未选分区的本地文件坏了，不该拦住「只导账号」。
    ///
    /// 反例（改坏会红）：去掉 `preview_import_backup_for` 里的 `wanted_section` 过滤
    /// ⇒ 这次预览会因为损坏的 `gateway_keys.json` 整体报错，而真实导入本来就会跳过网关分区。
    #[test]
    fn preview_only_checks_selected_sections() {
        let (_dir, _guard) = isolated_home("preview-selected");
        let keys_path = config::gateway_keys_file();
        std::fs::create_dir_all(keys_path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&keys_path, "{ broken").expect("写坏文件");

        let text = json!({
            "kind": "buddy-switch-backup",
            "formatVersion": 1,
            "scopes": {
                "wb-cn": {
                    "accounts": [{ "id": "a1", "uid": "u1", "access_token": "AT" }],
                    "gateway": { "keys": [{ "id": "k1", "hash": "h1" }] },
                },
            },
        })
        .to_string();

        let selection: crate::modules::backup::BackupSelection = serde_json::from_value(json!({
            "scopes": { "wb-cn": { "accounts": true, "config": false, "gateway": false } },
        }))
        .expect("构造选择");

        let preview = crate::modules::backup::preview_import_backup_for(
            &text,
            ConflictPolicy::KeepLocal,
            &selection,
            &[],
        )
        .expect("只勾账号时不得检查网关文件");
        assert_eq!(preview["scopes"][0]["added"], json!(1), "{preview}");
        assert_eq!(
            preview["scopes"].as_array().map(Vec::len),
            Some(1),
            "只应出现被预检的 scope"
        );

        // scope 过滤同口径：限定到另一个 scope ⇒ 不检查任何本地文件，也不出行。
        let preview = crate::modules::backup::preview_import_backup_for(
            &text,
            ConflictPolicy::KeepLocal,
            &selection,
            &["trae-cn".to_string()],
        )
        .expect("scope 不在预检范围内");
        assert_eq!(preview["scopes"].as_array().map(Vec::len), Some(0));
    }

    /// ★ ACCOUNTS-TXN §4.4 第一步的回归：配置导入不再把旧快照整份写回。
    ///
    /// 场景：B 在设置页改了「签到」；A 只导入「旅行」配置。
    /// 旧实现（`read_config` 全量 → merge → `write_config` 全量）会把 B 的签到改动
    /// 覆盖回读到的旧值；现在逐子文件「锁内读 → 合并 → 写」，来件里没有 `checkin`
    /// ⇒ 签到文件一个字节都不写。
    ///
    /// 可证伪：把 `merge_config_committed` 改回「read_config → merge → write_config」
    /// 的三步形态 ⇒ 本用例红。
    #[test]
    fn config_import_no_longer_clobbers_an_unrelated_section() {
        let (_dir, _guard) = isolated_home("config-txn");
        // B：用户在设置页改签到（t1）
        crate::modules::config::save_checkin_config(&json!({ "enabled": false })).expect("save");
        assert_eq!(
            crate::modules::config::load_checkin_config()["enabled"],
            json!(false)
        );
        // A：只导入旅行配置（t2）
        let incoming = json!({ "travel": { "enabled": false } });
        let counts = merge_config_committed(Scope::WbCn, &incoming, ConflictPolicy::Overwrite)
            .expect("import");
        assert_eq!(counts.overwritten, 1, "只应写来件里出现的 travel 一项");
        assert_eq!(
            crate::modules::config::load_checkin_config()["enabled"],
            json!(false),
            "导入未涉及的子项必须保留用户现值（旧实现会整份写回）"
        );
        assert_eq!(
            crate::modules::config::load_travel_config()["enabled"],
            json!(false)
        );
    }

    /// 绑定表在内存里的形态是 `HashMap`；这里顺手钉住「空表不写键」的兼容形状。
    #[test]
    fn trae_payload_omits_bindings_when_empty() {
        let file = trae::account::AccountsFile {
            accounts: Vec::new(),
            device_bindings: HashMap::new(),
        };
        assert_eq!(trae_payload(&file)["deviceBindings"], Value::Null);
    }

    /// ★ 2026-12-15 回归：账号库损坏 / 读取失败时，分区读必须报错，**绝不回落空数组**。
    ///
    /// 可证伪：把 `read_accounts` 改回容错读 ⇒ 返回 `Ok(空数组)`，本用例变红；
    /// 随后自动备份 / 导入前快照就会把「空账号库」写进备份，恢复时清空原本正常的账号。
    #[test]
    fn read_accounts_is_strict_and_refuses_corrupt_libraries() {
        let (_dir, _guard) = isolated_home("strict-accounts-read");
        let paths = [
            crate::modules::region::accounts_file_for(crate::modules::region::Region::Cn),
            trae::paths::accounts_file_for_region(trae::region::TraeRegion::Cn),
            qoder::paths::accounts_file_for(qoder::region::QoderRegion::Cn),
        ];
        for path in &paths {
            std::fs::create_dir_all(path.parent().expect("父目录")).expect("建目录");
            std::fs::write(path, "{ this is not json").expect("写坏库");
        }

        for (scope, label) in [
            (Scope::WbCn, "WorkBuddy"),
            (Scope::TraeCn, "Trae"),
            (Scope::QoderCn, "Qoder"),
        ] {
            let error = read_accounts(scope).expect_err(&format!("{label} 损坏库必须报错"));
            assert!(
                error.contains(label)
                    && (error.contains("失败") || error.contains("损坏") || error.contains("解析")),
                "{label} 的错误应说明读取失败，而非静默空库：{error}"
            );
        }

        // 文件存在但为空 / 只有空白：Trae/Qoder 的通用读会把空白当「文件不存在」，
        // 备份读必须额外拒绝 —— 否则截断后的空文件仍会变成「账号为空」的备份。
        for path in &paths {
            std::fs::write(path, "   \n").expect("写空白库");
        }
        for (scope, label) in [
            (Scope::WbCn, "WorkBuddy"),
            (Scope::TraeCn, "Trae"),
            (Scope::QoderCn, "Qoder"),
        ] {
            let error = read_accounts(scope).expect_err(&format!("{label} 空白库必须报错"));
            assert!(
                error.contains(label) && error.contains("为空"),
                "{label} 的错误应指明账号库为空：{error}"
            );
        }
    }

    /// ★ 2026-12-15 回归：自动备份遇损坏账号库中止；导入 / 恢复前的补偿快照
    /// 则跳过不可读的账号分区（不写空数组），让恢复入口不被本机损坏阻断。
    ///
    /// 可证伪：`read_accounts` 退回容错读 ⇒ `auto_backup` 会成功写出账号为空的备份文件；
    /// 补偿快照改回严格读 ⇒ `snapshot_before_import` 报错，恢复被整体阻断。
    #[test]
    fn auto_backup_aborts_while_pre_import_snapshot_skips_unreadable_accounts() {
        let (_dir, _guard) = isolated_home("strict-snapshot");
        let path = crate::modules::region::accounts_file_for(crate::modules::region::Region::Cn);
        std::fs::create_dir_all(path.parent().expect("父目录")).expect("建目录");
        std::fs::write(&path, "[] trailing garbage").expect("写坏库");

        let backup_error =
            crate::modules::backup::auto_backup().expect_err("损坏账号库必须中止自动备份");
        assert!(
            backup_error.contains("WorkBuddy") && backup_error.contains("失败"),
            "错误应指明账号库不可读：{backup_error}"
        );
        assert!(
            crate::modules::config::managed_backup_files().is_empty(),
            "中止时不得留下自动备份文件"
        );

        let snapshot_path = crate::modules::backup::snapshot_before_import()
            .expect("损坏账号库不得阻断导入 / 恢复前的补偿快照");
        let snapshot: Value = serde_json::from_str(
            &std::fs::read_to_string(&snapshot_path).expect("读回补偿快照"),
        )
        .expect("解析补偿快照");
        assert!(
            snapshot["scopes"]["wb-cn"].get("accounts").is_none(),
            "不可读账号分区必须被跳过而不是写成空数组：{snapshot}"
        );
        assert!(
            snapshot["scopes"]["wb-cn"].get("config").is_some(),
            "同作用域的其它分区仍应进入补偿快照：{snapshot}"
        );
        assert_eq!(
            std::fs::read_to_string(&path).expect("读回"),
            "[] trailing garbage",
            "读取失败时不得改动原账号库"
        );
    }
}
