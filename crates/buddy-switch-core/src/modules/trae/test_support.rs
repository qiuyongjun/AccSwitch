//! Trae 模块的**测试专用**环境隔离与 fixture 构造。
//!
//! 本模块只在 `cfg(test)` 下编译，生产代码零引用。
//!
//! ## 为什么环境隔离实现在 `buddy-switch-testkit`
//!
//! lib 的 `#[cfg(test)]` 模块对 `tests/*.rs` **不可见**：集成测试是独立 crate，
//! 链接的是不启用 `cfg(test)` 的那份库。要让单元测试与集成测试共用**同一把锁**
//! 与同一套临时环境，实现只能放在普通 crate 里（本仓库即 `buddy-switch-testkit`）。
//! 本模块只保留 Trae 专属的部分：设备凭证 fixture。
//!
//! ## 为什么必须集中在一处（而不是各测试模块各写一份）
//!
//! 「改进程级环境变量」是本仓库最容易写出**假绿**与**随机红**的地方：
//! 常见的三种错法都会让失败在**别的**用例里冒出来，极难定位：
//!
//! 1. **少拿一次锁** —— 别的用例正在读环境，读到一半被改掉；
//! 2. **还原与删目录的顺序反了** —— 变量继续指向一个已不存在的目录，
//!    后续用例吃一次「已忽略」警告并**静默回落真实 home**；
//! 3. **只隔离其中一个变量** —— 隔离了 home 却没隔离 `APPDATA`，
//!    于是用例读到真机的 Trae 数据目录（真机上恰好有数据时「碰巧」通过）。
//!
//! 因此只保留这一份实现：**新用例一律用 [`TempEnv`]，不要再手写 `set_var` 序列。**
//!
//! ## 与 [`crate::modules::trae::icube::test_support`] 的分工
//!
//! 那边造的是**文件内容**（tc 信封、合成密钥对）；
//! 这边管的是**环境**（把进程指向临时目录）。两者组合使用。

use std::path::PathBuf;

/// 隔离后的临时环境：`BUDDY_SWITCH_HOME` 与 `APPDATA` 都指向本实例私有目录。
///
/// 环境变量与目录清理由 [`buddy_switch_testkit::TempEnv`] 负责（drop 时先还原变量、
/// 再删目录）；本类型只额外负责「要不要铺 Trae 设备凭证」。
pub(crate) struct TempEnv {
    inner: buddy_switch_testkit::TempEnv,
}

impl TempEnv {
    /// 隔离 home 与 `APPDATA`，并铺一份合成**设备凭证** fixture。
    ///
    /// 覆盖两条产品线的**全部候选目录**（各给不同 `deviceId`），
    /// 供需要 `iCubeAuthInfo://icube-dc:*` 的用例使用（如 OAuth 发起登录）。
    pub(crate) fn with_device_fixture() -> Self {
        let inner = buddy_switch_testkit::TempEnv::new();
        crate::modules::trae::icube::test_support::write_synthetic_user_data(&inner.appdata());
        Self { inner }
    }

    /// 隔离 home 与 `APPDATA`，不铺任何 fixture（由调用方自行铺）。
    ///
    /// 调用方将 [`TempEnv::appdata`] 作为「客户端 userData 的父目录」使用：
    /// 在其中建 `<产品线目录>/User/globalStorage/storage.json` 即可。
    ///
    /// 与 [`TempEnv::appdata`] 不同，本函数不限平台：仅隔离 home 的用例
    /// （Trae 账号库与台账读写）在 Linux / macOS 上同样需要执行。此处曾受
    /// `#[cfg(windows)]` 约束，而三处调用点无对应 cfg，导致 `cargo test` 在 macOS 上
    /// 以 `E0599` 编译失败，整个测试 target 不可用。
    pub(crate) fn empty() -> Self {
        Self {
            inner: buddy_switch_testkit::TempEnv::new(),
        }
    }

    /// 本次用例私有的「客户端 userData 父目录」（= 临时 `APPDATA`）。
    #[cfg(windows)]
    pub(crate) fn appdata(&self) -> PathBuf {
        self.inner.appdata()
    }

    /// 本次用例私有的 home（`BUDDY_SWITCH_HOME` 当前指向它）。
    #[allow(dead_code)] // 目前只有集成测试夹具读它；保留以便单元测试按需取用。
    pub(crate) fn home(&self) -> PathBuf {
        self.inner.home()
    }
}
