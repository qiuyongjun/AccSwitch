//! 桌面宿主（Tauri）的 WorkBuddy 网关接入（P5 §2.4 泛化）。
//!
//! - [`shared_state`]：进程内共享的 [`GatewayState`]（配置 / Key / 日志一致）。
//! - [`GatewayRuntime`]：由 `app.manage(...)` 托管，负责独立监听生命周期。
//!   独立监听与命令层复用**同一份** [`shared_state`]（E4），因此桌面端发出到
//!   57891 的真实请求日志 / 目录刷新结果都能在管理页看到。
//!
//! 生命周期逻辑由网关 crate 的泛型
//! [`GatewayHost<WbGateway>`](buddy_switch_gateway::GatewayHost) 提供；本模块只负责
//! Tauri 侧的托管与锁策略（见 [`GatewayRuntime`]）。
//!
//! ⚠️ 与 [`crate::trae_gateway`] **各持一个 `GatewayHost`**、各自端口
//! （WorkBuddy 57891 / Trae 57894）—— **绝不**把两个平台的路由合并（axum 同路径 merge
//! 会 panic，见 [`buddy_switch_gateway::GatewayProduct`]）。

use std::sync::Mutex;

use buddy_switch_gateway::{GatewayHost, GatewayProduct, GatewayState, WbGateway};

/// 进程内共享的网关状态（惰性初始化，读一次配置）。
pub fn shared_state() -> GatewayState {
    <WbGateway as GatewayProduct>::shared_state()
}

/// 独立监听生命周期（Tauri managed state）。
///
/// ## 为什么用 `std::sync::Mutex`（而非 `tokio::sync::Mutex`）
///
/// `gateway_status` 是**同步命令**，需要**同步**读 [`GatewayRuntime::is_running`] /
/// [`GatewayRuntime::addr`]。为**不跨 `await` 持有 std 锁**，`apply` 先把
/// [`GatewayHost`] **整体取出**（`mem::take`），在锁外 `await` 之后再放回。
///
/// ## ★ 为什么还要一把 `apply_lock`（2026-12-05 安全审计 P2）
///
/// 「取出 → `await` → 放回」本身**不可重入**：两条并发的 `apply`（例如保存配置的
/// 命令与设置页的「重启监听」同时触发）会各自取走一个宿主 —— 第二个取到的是
/// `mem::take` 留下的**空宿主** —— 各自起监听，然后分别放回：
///
/// ```text
/// apply#1 取走 H1（含已启动的监听句柄）→ 启动中
/// apply#2 取走 default（空）→ 启动出自己的监听 H2 → 放回 H2
/// apply#1 放回 H1 ⇒ H2 被 Drop，刚启动成功的监听**随之停止**
/// ```
///
/// 于是「启动成功」的回执与实际状态不一致。用一把**异步**互斥把整段串行化：
/// 第二个 `apply` 在第一段放回之后才开始「取 → 启动 → 放回」。
pub struct GatewayRuntime {
    host: Mutex<GatewayHost<WbGateway>>,
    /// 串行化 `apply`（**必须跨 `await` 持有** ⇒ 用 `tokio::sync::Mutex`）。
    apply_lock: tokio::sync::Mutex<()>,
}

impl Default for GatewayRuntime {
    fn default() -> Self {
        Self {
            host: Mutex::new(GatewayHost::new()),
            apply_lock: tokio::sync::Mutex::new(()),
        }
    }
}

impl GatewayRuntime {
    /// 新建（未启动）。
    pub fn new() -> Self {
        Self::default()
    }

    /// 测试专用：拿 `apply` 的串行闸门（`test_support::assert_apply_serialized` 用）。
    #[cfg(test)]
    pub(crate) fn apply_lock(&self) -> &tokio::sync::Mutex<()> {
        &self.apply_lock
    }

    /// 按当前配置启动 / 重启独立监听。返回实际监听地址；未启用时返回 `None`。
    ///
    /// **共享状态（E4）**：用 [`shared_state`] 起监听，使独立监听与管理面共享同一份
    /// 请求日志 / Key 库 / 目录缓存（`save_gateway_config` 会把配置同步写回该状态）。
    ///
    /// **串行**：并发调用会排队（见 [`GatewayRuntime`] 的竞态说明），不会互相覆盖宿主。
    pub async fn apply(&self) -> Result<Option<String>, String> {
        let _serial = self.apply_lock.lock().await;
        let mut host = self.take_host();
        let result = host.start().await;
        self.put_host(host);
        result
    }

    /// 是否运行中。
    pub fn is_running(&self) -> bool {
        self.host.lock().unwrap().is_running()
    }

    /// 运行中的监听地址。
    pub fn addr(&self) -> Option<String> {
        self.host.lock().unwrap().addr()
    }

    /// 取出宿主（在**锁外** `await` 用；[`GatewayHost`] 实现了 `Default`）。
    fn take_host(&self) -> GatewayHost<WbGateway> {
        std::mem::take(&mut *self.host.lock().unwrap())
    }

    /// 放回宿主（与 [`GatewayRuntime::take_host`] 配对）。
    fn put_host(&self, host: GatewayHost<WbGateway>) {
        *self.host.lock().unwrap() = host;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{assert_apply_serialized, isolated_home, ENV_LOCK};

    /// ★★ 并发 `apply` 必须在 [`GatewayRuntime::apply_lock`] 后**串行**（2026-12-05 安全审计 P2）。
    ///
    /// 现场形态与判据见该字段的文档与 [`assert_apply_serialized`]。
    ///
    /// 可证伪（变异已验证）：删掉 `apply` 里的 `let _serial = …` ⇒ 第一条断言红。
    #[tokio::test]
    async fn apply_waits_while_the_apply_lock_is_held() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let home = isolated_home("apply-lock-wb");
        // enabled=false：万一锁失效，apply 也只会走到「未启用即返回」，不真的绑端口。
        std::fs::write(
            home.join(".buddy-switch").join("gateway_config.json"),
            r#"{"enabled":false}"#,
        )
        .expect("写隔离配置");

        let runtime = GatewayRuntime::new();
        assert_apply_serialized(runtime.apply_lock(), || runtime.apply()).await;
    }
}
