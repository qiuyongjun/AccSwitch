//! 登录态操作的**跨进程互斥**（桌面端 ↔ 后台 server）。
//!
//! ## 为什么需要
//!
//! [`super::profile::profile_op_lock`] 只是**进程内**互斥：桌面端正在切换 /
//! 保存时，另一个进程（`buddy-switch-server` 的后台维护）仍可能同时恢复 / 保存
//! 同一份客户端登录态 —— 两个整目录复制交错，后写者把前者的结果覆盖成半份状态。
//!
//! ## 实现：操作系统文件锁（不是「加锁文件 + pid/TTL」）
//!
//! 租约文件 `profiles[_<variant>]/.profile_op_lease.json` 上取**OS 独占锁**
//! （Windows `LockFileEx` / Unix `flock`，经标准库 `File::try_lock`）：
//!
//! - **进程死亡锁自动释放**：不存在「崩溃残留要在 TTL 后才可接管」的窗口，
//!   也不需要任何 pid 存活探测；
//! - **接管不可再抢**：早期「判断失效 → 删除 → 重建」的方案里，两个进程可以
//!   先后删除同一个路径，后者把前者刚建的新租约也删掉（评审 P1，2026-12-08）。
//!   OS 锁由内核仲裁，不存在这种交错；
//! - 文件内容只作**诊断**（pid / 时间 / 操作名），不参与仲裁。
//!
//! ## 同进程可重入
//!
//! 进程内用引用计数记账（`保存 → 采纳 → 收敛` 会嵌套获取）；同一个 OS 锁
//! 只开一个文件句柄，嵌套方共享同一把锁，最后一个持有者释放时句柄关闭、
//! 锁随之释放。**不删除锁文件**（Windows 不允许删除被打开的文件；文件本身
//! 也无状态，留着无害）。
//!
//! ## 纪律
//!
//! - 先拿进程锁、再拿租约（顺序固定，避免两个进程互等）；
//! - 租约守护靠 `Drop` 释放，持有期间**不要**跨 `.await` 持有（与进程锁同）；
//! - 拿不到就**失败或跳过本轮**，绝不排队等待（会把 UI / 后台循环拖死）。
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use crate::modules::trae::paths;
use crate::modules::trae::variant::TraeVariant;

#[derive(Debug, Serialize, Deserialize)]
struct LeaseContent {
    pid: u32,
    started_at: i64,
    op: String,
}

/// 进程内持有的租约：引用计数 + 承载 OS 锁的文件句柄。
struct OwnedLease {
    count: usize,
    /// 只为**持有文件句柄**（锁随句柄关闭而释放）；不读取内容，故带下划线。
    _file: Arc<std::fs::File>,
}

fn owned_leases() -> &'static Mutex<HashMap<&'static str, OwnedLease>> {
    static OWNED: OnceLock<Mutex<HashMap<&'static str, OwnedLease>>> = OnceLock::new();
    OWNED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 租约守护：最后一个进程内持有者 `Drop` 时关闭句柄（OS 锁随之释放）。
pub(crate) struct ProfileLease {
    variant: TraeVariant,
}

impl Drop for ProfileLease {
    fn drop(&mut self) {
        let mut owned = owned_leases()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        let key = self.variant.as_str();
        let remaining = owned.get_mut(key).map(|entry| {
            entry.count = entry.count.saturating_sub(1);
            entry.count
        });
        if matches!(remaining, Some(0) | None) {
            // 移除条目 ⇒ Arc<File> 关闭 ⇒ OS 锁释放。
            owned.remove(key);
        }
    }
}

fn lease_path(variant: TraeVariant) -> PathBuf {
    paths::profiles_dir_for(variant).join(".profile_op_lease.json")
}

/// 尝试获取租约。`Ok(Some)` = 拿到；`Ok(None)` = 另一个活着的进程持有。
pub(crate) fn try_acquire(variant: TraeVariant, op: &str) -> Result<Option<ProfileLease>, String> {
    let key = variant.as_str();

    // 同进程重入：引用计数 +1，共享同一个 OS 锁句柄。
    {
        let mut owned = owned_leases()
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(entry) = owned.get_mut(key) {
            entry.count += 1;
            return Ok(Some(ProfileLease { variant }));
        }
    }

    let path = lease_path(variant);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建租约目录失败: {error}"))?;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| format!("打开租约文件失败: {error}"))?;
    match file.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
        Err(std::fs::TryLockError::Error(error)) => {
            return Err(format!("加锁登录态租约失败: {error}"));
        }
    }
    // 诊断内容：写失败不影响持锁（仲裁只看 OS 锁）。
    {
        use std::io::{Seek, SeekFrom, Write};
        let content = LeaseContent {
            pid: std::process::id(),
            started_at: chrono::Utc::now().timestamp(),
            op: op.to_string(),
        };
        let text = serde_json::to_string(&content).unwrap_or_default();
        let mut handle = &file;
        let _ = handle.set_len(0);
        let _ = handle.seek(SeekFrom::Start(0));
        let _ = handle.write_all(text.as_bytes());
    }
    owned_leases()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(
            key,
            OwnedLease {
                count: 1,
                _file: Arc::new(file),
            },
        );
    Ok(Some(ProfileLease { variant }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modules::trae::test_support::TempEnv;

    /// 嵌套获取共享同一把 OS 锁；全部释放前，独立句柄加不上锁。
    #[test]
    fn lease_is_reentrant_and_holds_an_os_lock() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        let outer = try_acquire(variant, "outer")
            .expect("外层获取")
            .expect("外层应成功");
        let inner = try_acquire(variant, "inner")
            .expect("内层获取")
            .expect("内层应成功");

        // 外部独立句柄：锁仍被持有 ⇒ WouldBlock。
        let path = lease_path(variant);
        let probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .expect("打开租约文件");
        assert!(
            matches!(probe.try_lock(), Err(std::fs::TryLockError::WouldBlock)),
            "持有期间独立句柄必须加锁失败"
        );
        drop(probe);

        drop(inner);
        // 内层释放不影响外层：仍加不上。
        let probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .expect("打开租约文件");
        assert!(matches!(
            probe.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        drop(probe);

        drop(outer);
        // 全部释放 ⇒ OS 锁释放，独立句柄可加锁。
        let probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .expect("打开租约文件");
        assert!(probe.try_lock().is_ok(), "全部释放后锁必须已释放");
        let _ = probe.unlock();
    }

    /// **双进程**互斥：父进程持有租约时，子进程探测必须拿到 `None`。
    ///
    /// 子进程 = 当前测试二进制自身（`--exact` 只跑本探针），继承父进程的
    /// 临时 home —— 这是可控顺序的真实跨进程验证（评审 P1，2026-12-08）。
    #[test]
    fn cross_process_holder_blocks_the_child_process() {
        let _env = TempEnv::empty();
        let variant = TraeVariant::TraeWork;
        let lease = try_acquire(variant, "parent")
            .expect("父进程获取")
            .expect("父进程应成功");

        let exe = std::env::current_exe().expect("测试二进制路径");
        let output = std::process::Command::new(exe)
            .args([
                "--exact",
                "modules::trae::profile_lease::tests::lease_child_probe",
                "--test-threads=1",
            ])
            .env("BS_LEASE_CHILD", "1")
            .output()
            .expect("启动子进程");
        drop(lease);

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "子进程必须拿不到被父进程持有的租约；stdout={stdout} stderr={stderr}"
        );
    }

    /// 子进程探针：仅在 `BS_LEASE_CHILD=1` 时生效（平时是空测试）。
    #[test]
    fn lease_child_probe() {
        if std::env::var("BS_LEASE_CHILD").is_err() {
            return;
        }
        match try_acquire(TraeVariant::TraeWork, "child") {
            Ok(None) => {}
            Ok(Some(_)) => panic!("子进程不应拿到被父进程持有的租约"),
            Err(error) => panic!("子进程获取租约出错: {error}"),
        }
    }
}
