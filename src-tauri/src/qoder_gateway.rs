//! 桌面宿主（Tauri）的 **Qoder** 网关接入：独立监听句柄 + 进程内共享状态。
//!
//! 与 [`crate::trae_gateway`] **同构**（各持一个泛型
//! [`GatewayHost`](buddy_switch_gateway::GatewayHost)，只是产品线参数不同：
//! [`TraeGateway`](buddy_switch_gateway::trae::TraeGateway) vs
//! [`QoderGateway`](buddy_switch_gateway::qoder::QoderGateway)）。
//!
//! ## 与另两个网关的两处差异
//!
//! 1. **一个监听、两个区域**：区域由请求所用 API Key 的归属决定，两个区域的账号池
//!    各自独立（`qoder/accounts.{cn,global}.json`）⇒ 本句柄持有的是**整个网关**的
//!    生命周期，「看哪个区域」只是管理命令的入参。
//! 2. 凭据形态是 **COSY 签名**（非 JWT / 非信封），上游是 Qoder 官方 openapi
//!    （国内 `qoder.com.cn` / 国际 `qoder.com` 各一组候选主机）。
//!
//! ⚠️ 三个平台各持一个 router、各自端口（Qoder 57895 / Trae 57894 / WorkBuddy 57891），
//! **绝不 merge**（axum 同路径 merge 会 panic）。

use std::sync::Mutex;

use buddy_switch_gateway::qoder::{QoderGateway, QoderGatewayConfig, QoderGatewayState};
use buddy_switch_gateway::{GatewayHost, GatewayProduct};

/// 进程内共享的 Qoder 网关状态（惰性初始化，读一次配置）。
///
/// 独立监听与管理命令复用**同一份**状态，因此「API 服务」页看到的请求日志、
/// 账号池与真实打进来的请求完全一致。
pub fn shared_state() -> QoderGatewayState {
    <QoderGateway as GatewayProduct>::shared_state()
}

/// 保存配置并应用独立监听：先应用成功再落盘；失败恢复旧配置与旧监听。
///
/// **整段串行**：全程持有 [`QoderGatewayRuntime::apply_lock`]（见 `gateway.rs` 同名说明）。
/// 只锁 `apply` 时，并发保存中失败方的回滚会覆盖成功方已写入的结果。
pub async fn save_config_and_apply(
    runtime: &QoderGatewayRuntime,
    parsed: QoderGatewayConfig,
) -> Result<Option<String>, String> {
    let _save_serial = runtime.apply_lock.lock().await;
    let state = shared_state();
    let previous = state.config.read().await.clone();
    *state.config.write().await = parsed.clone();
    let applied = match runtime.apply_locked().await {
        Ok(addr) => parsed.save().map(|()| addr),
        Err(error) => Err(error),
    };
    match applied {
        Ok(addr) => {
            state.log.set_keep(parsed.log_keep);
            state.log.set_log_bodies(parsed.log_bodies);
            Ok(addr)
        }
        Err(error) => {
            *state.config.write().await = previous;
            let rollback = runtime.apply_locked().await;
            Err(crate::gateway::rollback_listener_error(error, rollback))
        }
    }
}

/// 独立监听生命周期（Tauri managed state）。
///
/// 锁策略与 [`crate::trae_gateway::TraeGatewayRuntime`] 同款
/// （`std::sync::Mutex` + 锁外 `await`，因 `qoder_gateway_status` 需同步读运行态）。
pub struct QoderGatewayRuntime {
    host: Mutex<GatewayHost<QoderGateway>>,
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

impl Default for QoderGatewayRuntime {
    fn default() -> Self {
        Self {
            host: Mutex::new(GatewayHost::new()),
            apply_lock: tokio::sync::Mutex::new(()),
        }
    }
}

impl QoderGatewayRuntime {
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
    fn take_host(&self) -> GatewayHost<QoderGateway> {
        std::mem::take(&mut *self.host.lock().unwrap())
    }

    /// 放回宿主（与 [`QoderGatewayRuntime::take_host`] 配对）。
    fn put_host(&self, host: GatewayHost<QoderGateway>) {
        *self.host.lock().unwrap() = host;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{assert_apply_serialized, isolated_home, ENV_LOCK};

    /// ★★ 并发 `apply` 必须在 `apply_lock` 后**串行**（2026-12-05 安全审计 P2）。
    ///
    /// Qoder侧与 WB 侧是同一套「取出 → await → 放回」形态：两条并发 `apply` 各自
    /// 取走一个宿主（后者拿到 `mem::take` 留下的空宿主），后放回者把先放回者的监听
    /// 句柄整体覆盖 —— 先启动成功的网关就此停止，而回执仍说「已启动」。
    ///
    /// 判据与可证伪性见 [`assert_apply_serialized`]。
    #[tokio::test]
    async fn apply_waits_while_the_apply_lock_is_held() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let home = isolated_home("apply-lock-qoder");
        // enabled=false：万一锁失效，apply 也只会走到「未启用即返回」，不真的绑端口。
        let config = home.join(".buddy-switch").join("qoder/gateway_config.json");
        std::fs::create_dir_all(config.parent().expect("父目录")).expect("建配置目录");
        std::fs::write(&config, r#"{"enabled":false}"#).expect("写隔离配置");

        let runtime = QoderGatewayRuntime::new();
        assert_apply_serialized(runtime.apply_lock(), || runtime.apply()).await;
    }

    /// ★★ 整段保存事务必须在同一把锁后**串行**（2026-12-17 评审 P2）。
    #[tokio::test]
    async fn save_waits_while_the_apply_lock_is_held() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let _home = isolated_home("save-lock-qoder");
        let runtime = QoderGatewayRuntime::new();
        let disabled = QoderGatewayConfig {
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
        let _home = isolated_home("save-rollback-error-qoder");
        let runtime = QoderGatewayRuntime::new();
        let state = shared_state();
        {
            let mut previous = state.config.write().await;
            previous.enabled = true;
            previous.bind_addr = "not-an-ip-old".to_string();
            previous.port = 0;
        }
        let broken = QoderGatewayConfig {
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
        let current = state.config.read().await.clone();
        assert_eq!(current.bind_addr, "not-an-ip-old", "共享配置应回滚到旧值");
        let mut clean = state.config.write().await;
        clean.enabled = false;
        clean.bind_addr = "127.0.0.1".to_string();
        clean.port = 0;
    }
}
