//! 按**文件路径**分键的进程内写闸门（跨模块共用）。
//!
//! ## 为什么需要第二套锁（`accounts_txn` 之外）
//!
//! `accounts_txn` 的闸门是**账号库专用**的：它的语义是「整库读改写 + 跨进程乐观重试」，
//! 只有账号模块的写函数会进。而 2026-12-05 安全审计暴露的另一类竞争**跨模块**：
//!
//! ```text
//! 备份导入：write_json_section(trae/api_gateway_keys.json)   ← core 直接写文件
//! 管理面：  TraeApiKeyStore::revoke(id)                     ← gateway 的读改写
//! ```
//!
//! 两边写的是**同一个文件**，却各持各的锁（甚至一边根本没有锁）：备份导入读到的是
//! 「吊销前」的快照，落盘时把刚写的 `revoked_at` 整份覆盖 —— 已吊销的 Key 复活。
//! 这正是「密钥防复活」在备份路径上的漏口。
//!
//! ## 设计取舍
//!
//! - **键 = 规范化后的绝对路径**：两处调用点都从 `paths::*_file()` 取路径，值相同 ⇒
//!   天然共用一把锁，不需要在调用方维护「哪个文件归哪把锁」的映射表；
//! - **只做进程内互斥**：与 `accounts_txn` 同一取舍 —— 桌面端与 WebUI 两个进程同时写
//!   仍有微秒级窗口，但该场景没有真实使用路径（管理面只在独立监听/管理页操作）；
//! - **不提供 RAII 守卫**：守卫的生命周期由调用方闭包决定，闭包式 API 让「锁在
//!   `await` 之后才释放」这类错误**写不出来**（本仓的写路径全是同步的）。
//!
//! ⚠️ 闭包里**不得**再对同一路径取锁：`std::sync::Mutex` 不可重入，会自锁。
//! 需要嵌套时把外层锁拆掉（`accounts_txn` 用 thread-local 深度计数解决的是它自己那层）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

fn lock_table() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取某文件路径的写闸门（条目**永不摘除**：路径是闭集，数量有上界）。
pub fn gate_for(path: &Path) -> Arc<Mutex<()>> {
    let mut table = lock_table()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    table
        .entry(path.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// 在某个文件的写闸门内执行 `f`（中毒视为可用：锁保护的是「写盘不互相覆盖」，
/// 不是共享内存的不变式）。
pub fn with_lock<T>(path: &Path, f: impl FnOnce() -> T) -> T {
    let gate = gate_for(path);
    let _guard = gate.lock().unwrap_or_else(|poison| poison.into_inner());
    f()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 同一路径必须拿到**同一把**闸门（否则两个调用点各锁各的，等于没锁）。
    #[test]
    fn same_path_shares_one_gate() {
        let path = PathBuf::from("/tmp/buddy-switch-file-gate-same.json");
        assert!(Arc::ptr_eq(&gate_for(&path), &gate_for(&path)));
    }

    #[test]
    fn different_paths_use_different_gates() {
        let a = PathBuf::from("/tmp/buddy-switch-file-gate-a.json");
        let b = PathBuf::from("/tmp/buddy-switch-file-gate-b.json");
        assert!(!Arc::ptr_eq(&gate_for(&a), &gate_for(&b)));
    }

    /// ★ 核心回归：闸门被占时，另一个线程的同路径 `with_lock` 必须**等**。
    ///
    /// 可证伪：把 `with_lock` 改成直接执行 `f()`（不取锁）⇒ 第二条断言红。
    #[test]
    fn with_lock_serializes_concurrent_writers() {
        let path = PathBuf::from("/tmp/buddy-switch-file-gate-serialize.json");
        let concurrent = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));

        let handles: Vec<_> = (0..4)
            .map(|_| {
                let path = path.clone();
                let concurrent = concurrent.clone();
                let peak = peak.clone();
                std::thread::spawn(move || {
                    with_lock(&path, || {
                        let now = concurrent.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(10));
                        concurrent.fetch_sub(1, Ordering::SeqCst);
                    });
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("线程不应 panic");
        }
        assert_eq!(
            peak.load(Ordering::SeqCst),
            1,
            "同一路径的临界区不得重叠（闸门失效）"
        );
    }
}
