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

use buddy_switch_gateway::{GatewayConfig, GatewayHost, GatewayProduct, GatewayState, WbGateway};

/// 进程内共享的网关状态（惰性初始化，读一次配置）。
pub fn shared_state() -> GatewayState {
    <WbGateway as GatewayProduct>::shared_state()
}

/// 保存失败后回滚旧监听的结果：恢复旧监听也失败时必须把两段错误一起返回，
/// 不能只报第一次保存失败而让调用方以为旧网关仍在运行。
pub(crate) fn rollback_listener_error(
    error: String,
    rollback: Result<Option<String>, String>,
) -> String {
    match rollback {
        Ok(_) => error,
        Err(rollback_error) => format!("{error}；恢复旧监听失败: {rollback_error}"),
    }
}

/// 保存配置并应用独立监听：监听相关字段变化时先应用、成功后再落盘；
/// 任一步失败恢复旧配置并重新应用旧监听，磁盘不会留下错误配置。
///
/// 纯策略改动（如 `max_context`）不重启监听，直接落盘并同步共享状态。
///
/// **整段串行**：从读取旧配置到应用、落盘或回滚的全程都持有 [`GatewayRuntime::apply_lock`]。
/// 若只锁 `apply`，两条并发保存会各自读到同一份旧配置；失败方回滚时会把成功方刚写入的
/// 共享状态与磁盘配置一并覆盖，导致磁盘配置与实际监听不一致。
pub async fn save_config_and_apply(
    runtime: &GatewayRuntime,
    parsed: GatewayConfig,
) -> Result<Option<String>, String> {
    let _save_serial = runtime.apply_lock.lock().await;
    let state = shared_state();
    let previous = state.config.read().await.clone();
    let listener_changed = previous.enabled != parsed.enabled
        || previous.bind_addr != parsed.bind_addr
        || previous.port != parsed.port
        || previous.allow_non_loopback != parsed.allow_non_loopback;

    if !listener_changed {
        parsed.save()?;
        *state.config.write().await = parsed.clone();
        state.log.set_keep(parsed.log_keep);
        state.log.set_log_bodies(parsed.log_bodies);
        return Ok(runtime.addr());
    }

    // `GatewayHost::start` 会先停旧监听再绑定新地址：绑定失败时旧网关已经被停掉，
    // 所以失败必须恢复旧配置并重新 apply，旧监听才会重新起来。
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
            Err(rollback_listener_error(error, rollback))
        }
    }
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
///
/// ## ★ 同一把锁还要罩住整段「保存配置」事务（2026-12-17 评审 P2）
///
/// 保存流程是「读旧配置 → 写共享状态 → `apply` → 落盘；失败则回滚旧配置并 `apply`」。
/// 只在 `apply` 内加锁时，两条并发保存仍会各自读到旧配置：A 成功落盘后，B 的 `apply`
/// 失败并回滚，会把 A 已写入的共享状态与磁盘配置一起改回旧值，造成「磁盘是一个版本、
/// 监听是另一个版本」。因此 [`save_config_and_apply`] 全程持有本锁，并在锁内调用
/// [`GatewayRuntime::apply_locked`]（不能调 `apply`，会重复加锁）。
pub struct GatewayRuntime {
    host: Mutex<GatewayHost<WbGateway>>,
    /// 串行化 `apply` 与整段保存 / 回滚事务（**必须跨 `await` 持有** ⇒ 用 `tokio::sync::Mutex`）。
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
        self.apply_locked().await
    }

    /// 与 [`GatewayRuntime::apply`] 相同，但要求调用方**已持有** `apply_lock`。
    ///
    /// 供 [`save_config_and_apply`] 在整段保存事务内复用；其他调用方请用 `apply`。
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

    /// ★★ 整段保存事务必须在同一把锁后**串行**（2026-12-17 评审 P2）。
    ///
    /// 只锁 `apply` 时，两条并发保存会各自读到旧配置；失败方回滚覆盖成功方结果。
    /// 这里沿用 [`assert_apply_serialized`] 的机械判据：闸门被占时保存不得完成，
    /// 释放后 `enabled=false` 的保存应成功返回 `Ok(None)`。
    #[tokio::test]
    async fn save_waits_while_the_apply_lock_is_held() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let _home = isolated_home("save-lock-wb");
        let runtime = GatewayRuntime::new();
        let disabled = GatewayConfig {
            enabled: false,
            ..Default::default()
        };
        assert_apply_serialized(runtime.apply_lock(), || {
            save_config_and_apply(&runtime, disabled.clone())
        })
        .await;
    }

    /// 端口/监听应用失败时：错误配置不得落盘，旧配置与旧监听必须恢复。
    #[tokio::test]
    async fn save_config_rolls_back_state_and_listener_when_apply_fails() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let home = isolated_home("save-rollback-wb");
        let config_file = home.join(".buddy-switch").join("gateway_config.json");
        let runtime = GatewayRuntime::new();

        // port=0 由系统分配空闲端口；先让网关真实跑起来。
        let running = GatewayConfig {
            enabled: true,
            bind_addr: "127.0.0.1".to_string(),
            port: 0,
            ..Default::default()
        };
        assert!(save_config_and_apply(&runtime, running.clone())
            .await
            .expect("启动旧监听")
            .is_some());
        assert!(runtime.is_running());
        let before = std::fs::read_to_string(&config_file).expect("读配置");

        // 非法监听地址 ⇒ apply 失败。
        let broken = GatewayConfig {
            bind_addr: "not-an-ip".to_string(),
            ..running
        };
        let error = save_config_and_apply(&runtime, broken)
            .await
            .expect_err("非法地址必须失败");
        assert!(error.contains("监听地址无效"), "error: {error}");

        assert_eq!(
            std::fs::read_to_string(&config_file).expect("读配置"),
            before,
            "失败保存不得改写磁盘配置"
        );
        let current = shared_state().config.read().await.clone();
        assert!(current.enabled, "共享配置应回滚到旧值");
        assert_eq!(current.bind_addr, "127.0.0.1");
        assert_eq!(current.port, 0);
        assert!(runtime.is_running(), "回滚后旧监听应重新启动");

        let stopped = GatewayConfig {
            enabled: false,
            ..Default::default()
        };
        save_config_and_apply(&runtime, stopped)
            .await
            .expect("清理监听");
    }

    /// 回滚旧监听也失败：错误必须包含「恢复旧监听失败」，不能吞掉回滚错误。
    #[tokio::test]
    async fn save_config_reports_rollback_listener_failure() {
        let _env = ENV_LOCK.lock().unwrap_or_else(|poison| poison.into_inner());
        let _home = isolated_home("save-rollback-error-wb");
        let runtime = GatewayRuntime::new();
        let state = shared_state();
        {
            // 旧配置本身已无法应用（模拟旧地址 / 旧端口在失败保存后也恢复不了）。
            let mut previous = state.config.write().await;
            previous.enabled = true;
            previous.bind_addr = "not-an-ip-old".to_string();
            previous.port = 0;
        }

        // 新旧地址都非法：新配置应用失败，回滚旧配置时重新 apply 也失败。
        let broken = GatewayConfig {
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

        // 清理：恢复禁用配置，避免影响其它用例。
        let mut clean = state.config.write().await;
        clean.enabled = false;
        clean.bind_addr = "127.0.0.1".to_string();
        clean.port = 0;
    }
}
