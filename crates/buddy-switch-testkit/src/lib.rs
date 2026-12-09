//! 测试专用的**进程级环境隔离**夹具。
//!
//! ## 为什么独立成一个 crate
//!
//! lib 的 `#[cfg(test)]` 模块对 `tests/*.rs` **不可见**：集成测试是独立 crate，
//! 链接的是不启用 `cfg(test)` 的那份库。因此「单元测试共用一份 `TempEnv`、
//! 集成测试也共用同一份」这件事，只能靠一个**普通的**（非 `cfg(test)`）crate 实现。
//!
//! 本 crate 只出现在各 crate 的 `dev-dependencies` 里，正式产物零引用。
//!
//! ## 为什么必须集中在一处（而不是各测试模块各写一份）
//!
//! 「改进程级环境变量」是本仓库最容易写出**假绿**与**随机红**的地方。常见的三种错法
//! 都会让失败在**别的**用例里冒出来，极难定位：
//!
//! 1. **少拿一次锁** —— 别的用例正在读环境，读到一半被改掉；
//! 2. **还原与删目录的顺序反了** —— 变量继续指向一个已不存在的目录，
//!    后续用例吃一次「已忽略」警告并**静默回落真实 home**；
//! 3. **只隔离其中一个变量** —— 隔离了 home 却没隔离 `APPDATA`，
//!    于是用例读到真机的客户端数据目录（真机上恰好有数据时「碰巧」通过）。
//!
//! ## 锁的作用范围（重要）
//!
//! [`env_lock`] 是**本 crate 内的一份 `static`**：同一个测试二进制里的所有使用者
//! 互斥，但 `tests/*.rs` 每个文件各起一个进程，**跨文件不互斥**。跨二进制的串行
//! 仍依赖仓库根 `.cargo/config.toml` 的 `RUST_TEST_THREADS=1`。

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// 数据目录覆盖变量（与 `buddy-switch-core` 的 `BUDDY_SWITCH_HOME_ENV` 同值）。
pub const HOME_ENV: &str = "BUDDY_SWITCH_HOME";

/// Windows 客户端的 userData 父目录。
pub const APPDATA_ENV: &str = "APPDATA";

/// 进程级环境变量的唯一互斥锁。
static ENV_LOCK: Mutex<()> = Mutex::new(());

/// 取环境锁。
///
/// 中毒（某个持锁用例 panic）时沿用原 guard：环境变量在 panic 路径上由
/// `Drop` 还原，锁本身没有需要保护的不变量。
pub fn env_lock() -> MutexGuard<'static, ()> {
    ENV_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 把 home 覆盖指向某个目录，并在 drop 时**恢复原值**。
///
/// 只改不还原是这里最容易犯的错：`set_var` 到临时目录、结束时只删目录不删变量，
/// 于是变量继续指向一个**已不存在的目录**，后续所有测试都吃一次
/// 「已忽略：必须是一个已存在的目录」的警告并回落真实 home。
pub struct HomeOverrideGuard {
    _lock: MutexGuard<'static, ()>,
    previous: Option<OsString>,
}

impl HomeOverrideGuard {
    /// 取锁并把 [`HOME_ENV`] 指向 `dir`（调用方需保证 `dir` 已存在，
    /// 否则 core 的 `validate_home_override` 会忽略它）。
    pub fn set(dir: &Path) -> Self {
        let lock = env_lock();
        let previous = std::env::var_os(HOME_ENV);
        std::env::set_var(HOME_ENV, dir);
        Self {
            _lock: lock,
            previous,
        }
    }
}

impl Drop for HomeOverrideGuard {
    fn drop(&mut self) {
        match self.previous.take() {
            Some(value) => std::env::set_var(HOME_ENV, value),
            None => std::env::remove_var(HOME_ENV),
        }
    }
}

/// 隔离后的临时环境：`BUDDY_SWITCH_HOME` 与 `APPDATA` 都指向本实例私有目录。
///
/// drop 时**先还原两个变量、再删临时目录**（顺序不可反，理由见模块文档）：
/// `Drop::drop` 先执行，其中的还原语句把变量指回原值；随后字段按声明顺序析构，
/// [`TempDir`] 才真正删目录。
pub struct TempEnv {
    /// 目录本体。声明在最前，但只在本类型的 `Drop::drop` **返回之后**才清理。
    dir: tempfile::TempDir,
    previous_home: Option<OsString>,
    previous_appdata: Option<OsString>,
    /// 只为持有锁；不直接读取，故带下划线前缀。
    _lock: MutexGuard<'static, ()>,
}

impl TempEnv {
    /// 隔离 home 与 `APPDATA`，并把两个目录建好（由调用方自行铺 fixture）。
    pub fn new() -> Self {
        // ★ 只取**一把**锁：`Mutex` 非可重入，若这里再构造 `HomeOverrideGuard`
        //   （它内部也取同一把锁）会自锁。下面直接改两个变量，效果等价。
        let lock = env_lock();

        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-test-")
            .tempdir()
            .expect("测试临时目录应能创建");
        let home = dir.path().join("home");
        let appdata = dir.path().join("appdata");
        std::fs::create_dir_all(&home).expect("临时 home 应能创建");
        std::fs::create_dir_all(&appdata).expect("临时 appdata 应能创建");

        let previous_home = std::env::var_os(HOME_ENV);
        let previous_appdata = std::env::var_os(APPDATA_ENV);
        // 两者共用同一份「当前环境」，必须一起隔离 —— 只隔离一个会读到真机数据。
        std::env::set_var(HOME_ENV, &home);
        std::env::set_var(APPDATA_ENV, &appdata);

        Self {
            dir,
            previous_home,
            previous_appdata,
            _lock: lock,
        }
    }

    /// 本次用例私有的根目录。
    pub fn root(&self) -> &Path {
        self.dir.path()
    }

    /// 本次用例私有的 home（`BUDDY_SWITCH_HOME` 当前指向它）。
    pub fn home(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    /// 本次用例私有的「客户端 userData 父目录」（= 临时 `APPDATA`）。
    ///
    /// 调用方将其中建 `<产品线目录>/User/globalStorage/storage.json` 之类的 fixture。
    pub fn appdata(&self) -> PathBuf {
        self.dir.path().join("appdata")
    }
}

impl Default for TempEnv {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for TempEnv {
    fn drop(&mut self) {
        match self.previous_home.take() {
            Some(value) => std::env::set_var(HOME_ENV, value),
            None => std::env::remove_var(HOME_ENV),
        }
        match self.previous_appdata.take() {
            Some(value) => std::env::set_var(APPDATA_ENV, value),
            None => std::env::remove_var(APPDATA_ENV),
        }
        // 目录由 `self.dir` 在本次 `drop` 返回后清理：变量已先还原。
    }
}
