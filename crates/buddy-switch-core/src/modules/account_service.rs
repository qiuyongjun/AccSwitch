//! 账号写操作的**跨宿主服务层**（E06 试点：备注）。
//!
//! ## 为什么需要它
//!
//! `account_remark` 在桌面端（`src-tauri/src/commands.rs`）与 webui
//! （`crates/buddy-switch-server/src/api.rs`）各写了一遍：scope 解析、空 id 校验、
//! 平台分支、区域 → Trae 变体映射、Qoder 拒答，逐行同构。任何一侧漏改（例如新增一个
//! 平台、或某天把「空备注 = 清空」改成「空备注 = 保留」），两端行为就会分叉，而
//! **两边都能编译、门禁也能过**。
//!
//! 本模块把这段逻辑收成**一个函数**，两个宿主只做「取参数 → 调它 → 映射成各自的
//! 返回形态」。HTTP 契约、Tauri 命令名、原子写与错误文案都不在这里改。
//!
//! ## 边界
//!
//! - **只服务 WorkBuddy / Trae**：Qoder 有独立的 `qoder_*` 命令族，不能回落
//!   （把 Qoder 的请求静默打到 WorkBuddy 账号库上，比报错坏得多）。
//! - 账号定位、字段级更新、原子写仍由各平台的既有实现负责；本函数不直接碰文件。
//! - 空备注语义 = **清空**（WB 传 `None`，Trae 传 `Some("")`，两者在各自实现里等价）。

use serde_json::Value;

use crate::modules::account;
use crate::modules::product::{
    require_trae_region, require_wb_region, resolve_scope_param, Product,
};
use crate::modules::trae;
use crate::modules::trae::region::TraeRegion;
use crate::modules::trae::variant::TraeVariant;

/// 设置账号备注（按 `scope` 决定平台与区域）。
///
/// 返回该账号的**脱敏元数据**（WB）或**全量账号视图**（Trae）—— 与两个宿主改造前
/// 的返回结构逐字一致：WB 命令返回 `meta`，Trae 命令返回 `{ accounts: [...] }`。
pub fn set_remark(scope: &str, account_id: &str, remark: Option<&str>) -> Result<Value, String> {
    let scope = resolve_scope_param(Some(scope))?;
    if account_id.trim().is_empty() {
        return Err("缺少 accountId".to_string());
    }

    match scope.product() {
        Product::Workbuddy => {
            account::set_account_remark_for(require_wb_region(scope)?, account_id, remark)
        }
        Product::Trae => {
            let variant = trae_variant_of_region(require_trae_region(scope)?);
            // Trae 侧「缺 remark ⇒ 清空」：与 `trae_set_account_remark` 的契约一致。
            let remark = remark.unwrap_or_default();
            trae::handlers::set_remark_for(variant, account_id, Some(remark))
        }
        Product::Qoder => Err(qoder_scope_not_applicable().to_string()),
    }
}

/// Qoder 作用域的**可诊断**拒答。
///
/// 文案与桌面端改造前逐字一致；webui 改造前的尾句写的是 `/api/qoder/*`，统一后
/// 两端只会看到这一份（这正是「非法 scope 结果相同」的要求）。
fn qoder_scope_not_applicable() -> &'static str {
    "该端点只服务 WorkBuddy / Trae 作用域，不支持 Qoder —— \
     Qoder 的账号管理请用 Qoder 分区自己的命令（qoder_*）。"
}

/// 区域 → Trae 主程序变体。
///
/// ★ 必须给**合并版**：老程序线（`TraeWork` / `Global`）的客户端已被官方合并卸载，
/// 给旧变体会让操作落到一个不存在的账号库（issue #28）。
fn trae_variant_of_region(region: TraeRegion) -> TraeVariant {
    match region {
        TraeRegion::Cn => TraeVariant::TraeMerged,
        TraeRegion::Global => TraeVariant::GlobalTraeMerged,
    }
}
