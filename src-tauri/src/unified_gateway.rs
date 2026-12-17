//! 桌面宿主（Tauri）的**统一网关**接入（第三个产品线，默认 `127.0.0.1:57892`）。
//!
//! 与 [`crate::gateway`]（WorkBuddy 57891）/ [`crate::trae_gateway`]（Trae 57894）/
//! [`crate::qoder_gateway`]（Qoder 57895）平行，**各持一个泛型 [`GatewayHost`]** ——
//! 四个监听入口、四个端口、四套 Key 库。
//!
//! ⚠️ 「第三个产品线」说的是**数据/策略**维度（WB / Trae / Qoder 之后的第四个入口）；
//! 端口分工上它是**第四个监听**。`src-tauri/src/lib.rs` 的 `setup` 必须有四段
//! `spawn + apply()` —— 只 `manage` 不 `apply` 会让开关「看起来开着、实际没监听」
//! （issue #52，统一网关就曾漏了这一段）。
//!
//! ## 为什么必须是独立端口
//!
//! `unified::router()` 挂的 `/v1/models` / `/v1/chat/completions` 与两个既有网关**逐字相同**，
//! axum 的同路径 `merge` 会**运行期 panic**（不是编译期）。故它只能走自己的端口；
//! 桌面端只经 `/api/unified-gateway/*` 走管理面。
//!
//! ## 与两个既有宿主的差异：**不持有账号池相关状态**
//!
//! 统一网关的状态里只有「配置 + 统一密钥库」（见 `unified::state` 模块头）——
//! 账号池与模型目录属于两个既有产品线的进程内单例，它只是**借用**。
//! ⇒ 因此本模块不需要任何「池同步 / 目录刷新」的托管逻辑，比另两个宿主更薄。

use std::sync::Mutex;

use buddy_switch_gateway::unified::{
    UnifiedGateway, UnifiedGatewayConfig, UnifiedGatewayState,
};
use buddy_switch_gateway::{GatewayHost, GatewayProduct};

/// 进程内共享的统一网关状态（惰性初始化，读一次配置）。
///
/// 独立监听与管理面复用**同一份**状态 ⇒ 监听 57892 上的真实请求与配置改动互相可见。
pub fn shared_state() -> UnifiedGatewayState {
    <UnifiedGateway as GatewayProduct>::shared_state()
}

/// 保存配置并应用独立监听：先应用成功再落盘；失败恢复旧配置与旧监听。
///
/// **整段串行**：全程持有 [`UnifiedGatewayRuntime::apply_lock`]（见 `gateway.rs` 同名说明）。
/// 只锁 `apply` 时，并发保存中失败方的回滚会覆盖成功方已写入的结果。
pub async fn save_config_and_apply(
    runtime: &UnifiedGatewayRuntime,
    parsed: UnifiedGatewayConfig,
) -> Result<Option<String>, String> {
    let _save_serial = runtime.apply_lock.lock().await;
    let state = shared_state();
    let previous = state.config_snapshot().await;
    state.set_config(parsed.clone()).await;
    let applied = match runtime.apply_locked().await {
        Ok(addr) => parsed.save().map(|()| addr),
        Err(error) => Err(error),
    };
    match applied {
        Ok(addr) => Ok(addr),
        Err(error) => {
            state.set_config(previous).await;
            let rollback = runtime.apply_locked().await;
            Err(crate::gateway::rollback_listener_error(error, rollback))
        }
    }
}

/// 独立监听生命周期（Tauri managed state）。
///
/// ## 为什么用 `std::sync::Mutex`（而非 `tokio::sync::Mutex`）
///
/// 与 [`crate::gateway::GatewayRuntime`] 同款：状态查询命令是**同步**的，需要同步读
/// `is_running` / `addr`。为**不跨 `await` 持有 std 锁**，`apply` 先把 [`GatewayHost`]
/// **整体取出**（`mem::take`），在锁外 `await` 之后再放回。
pub struct UnifiedGatewayRuntime {
    host: Mutex<GatewayHost<UnifiedGateway>>,
    /// 串行化 `apply`（**必须跨 `await` 持有** ⇒ 用 `tokio::sync::Mutex`）。
    ///
    /// 「取出 → `await` → 放回」本身**不可重入**：两条并发的 `apply`（保存配置的命令
    /// 与设置页的「重启监听」同时触发）会各自取走一个宿主 —— 第二个取到的是
    /// `mem::take` 留下的**空宿主** —— 各自起监听，然后分别放回：
    ///
    /// ```text
    /// apply#1 取走 H1（含已启动的监听句柄）→ 启动中
    /// apply#2 取走 default（空）→ 启动出自己的监听 H2 → 放回 H2
    /// apply#1 放回 H1 ⇒ H2 被 Drop，刚启动成功的监听**随之停止**
    /// ```
    ///
    /// 于是「启动成功」的回执与实际状态不一致。用一把**异步**互斥把整段串行化
    /// （与 [`crate::gateway::GatewayRuntime`] 同一套修法，2026-12-05 安全审计 P2）。
    ///
    /// 同一把锁还罩住整段保存 / 回滚事务（2026-12-17 评审 P2）：只锁 `apply` 会让
    /// 并发保存各自读到旧配置，失败方的回滚覆盖成功方已落盘的结果。
    apply_lock: tokio::sync::Mutex<()>,
}

impl Default for UnifiedGatewayRuntime {
    fn default() -> Self {
        Self {
            host: Mutex::new(GatewayHost::new()),
            apply_lock: tokio::sync::Mutex::new(()),
        }
    }
}

impl UnifiedGatewayRuntime {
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
    /// 用 [`shared_state`] 起监听，使独立监听与管理面共享同一份配置与密钥库。
    /// ★ 起不来**不阻断**另两个入口（三个入口互不牵连）。
    pub async fn apply(&self) -> Result<Option<String>, String> {
        // ★ 并发调用会排队（见 `apply_lock`），不会互相覆盖宿主。
        let _serial = self.apply_lock.lock().await;
        self.apply_locked().await
    }

    /// 要求调用方已持有 `apply_lock` 的 `apply`（供整段保存事务复用）。
    async fn apply_locked(&self) -> Result<Option<String>, String> {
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
    fn take_host(&self) -> GatewayHost<UnifiedGateway> {
        std::mem::take(&mut *self.host.lock().unwrap())
    }

    /// 放回宿主（与 [`UnifiedGatewayRuntime::take_host`] 配对）。
    fn put_host(&self, host: GatewayHost<UnifiedGateway>) {
        *self.host.lock().unwrap() = host;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{assert_apply_serialized, isolated_home, ENV_LOCK};

    /// ★★ 并发 `apply` 必须在 `apply_lock` 后**串行**（2026-12-05 安全审计 P2）。
    ///
    /// 统一侧与 WB 侧是同一套「取出 → await → 放回」形态：两条并发 `apply` 各自
    /// 取走一个宿主（后者拿到 `mem::take` 留下的空宿主），后放回者把先放回者的监听
    /// 句柄整体覆盖 —— 先启动成功的网关就此停止，而回执仍说「已启动」。
    ///
    /// 判据与可证伪性见 [`assert_apply_serialized`]。
    #[tokio::test]
    async fn apply_waits_while_the_apply_lock_is_held() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let home = isolated_home("apply-lock-unified");
        // enabled=false：万一锁失效，apply 也只会走到「未启用即返回」，不真的绑端口。
        let config = home.join(".buddy-switch").join("gateway_unified.json");
        std::fs::create_dir_all(config.parent().expect("父目录")).expect("建配置目录");
        std::fs::write(&config, r#"{"enabled":false}"#).expect("写隔离配置");

        let runtime = UnifiedGatewayRuntime::new();
        assert_apply_serialized(runtime.apply_lock(), || runtime.apply()).await;
    }

    /// ★★ 整段保存事务必须在同一把锁后**串行**（2026-12-17 评审 P2）。
    #[tokio::test]
    async fn save_waits_while_the_apply_lock_is_held() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let _home = isolated_home("save-lock-unified");
        let runtime = UnifiedGatewayRuntime::new();
        let disabled = UnifiedGatewayConfig {
            enabled: false,
            ..Default::default()
        };
        assert_apply_serialized(runtime.apply_lock(), || {
            save_config_and_apply(&runtime, disabled.clone())
        })
        .await;
    }

    /// 回滚旧监听也失败：错误必须包含「恢复旧监听失败」，不能吞掉回滚错误。
    #[tokio::test]
    async fn save_config_reports_rollback_listener_failure() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let _home = isolated_home("save-rollback-error-unified");
        let runtime = UnifiedGatewayRuntime::new();
        let state = shared_state();
        let mut previous = state.config_snapshot().await;
        previous.enabled = true;
        previous.bind_addr = "not-an-ip-old".to_string();
        previous.port = 0;
        state.set_config(previous.clone()).await;

        let broken = UnifiedGatewayConfig {
            enabled: true,
            bind_addr: "not-an-ip-new".to_string(),
            port: 0,
            ..Default::default()
        };
        let error = save_config_and_apply(&runtime, broken)
            .await
            .expect_err("新旧地址都非法时必须失败");
        assert!(error.contains("监听地址无效"), "error: {error}");
        assert!(error.contains("恢复旧监听失败"), "error: {error}");
        let current = state.config_snapshot().await;
        assert_eq!(current.bind_addr, "not-an-ip-old", "共享配置应回滚到旧值");

        let mut clean = previous;
        clean.enabled = false;
        clean.bind_addr = "127.0.0.1".to_string();
        clean.port = 0;
        state.set_config(clean).await;
    }
}
