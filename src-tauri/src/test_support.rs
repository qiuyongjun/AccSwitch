//! 宿主层测试的**公共夹具**（仅 `cfg(test)`）。
//!
//! ## 为什么需要它
//!
//! 四个网关宿主（WB / Trae / Qoder / 统一）各有一条「并发 `apply` 必须串行」的回归
//! 用例，它们都要把 `BUDDY_SWITCH_HOME` 指到隔离目录 —— 而 **env 是进程级全局状态**：
//! 四条用例并行跑时，A 设的 home 会被 B 覆盖，A 读到的配置来自 B 的目录。
//!
//! 症状是**间歇性**的（有时绿、有时红），比稳定红更难查。所以：
//!
//! 1. 所有改 env 的用例先拿 [`ENV_LOCK`]（同一线程内不要嵌套取，`Mutex` 不可重入）；
//! 2. 隔离目录用 [`isolated_home`] 建（进程 id + 纳秒 + tag ⇒ 互不撞车）。

use std::path::PathBuf;

/// 串行化所有改 `BUDDY_SWITCH_HOME` 的用例。
pub static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 建一个隔离的 home 目录，并把 `BUDDY_SWITCH_HOME` 指过去。
///
/// 返回的路径即 home 根（网关配置在 `<home>/.buddy-switch/` 下）。
pub fn isolated_home(tag: &str) -> PathBuf {
    let home = std::env::temp_dir().join(format!(
        "accswitch-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("epoch")
            .as_nanos()
    ));
    std::fs::create_dir_all(home.join(".buddy-switch")).expect("建隔离目录");
    std::env::set_var(
        buddy_switch_core::modules::config::BUDDY_SWITCH_HOME_ENV,
        &home,
    );
    home
}

/// 断言「闸门被占时 `apply` 必须等待」，并做一条阴性对照（释放后必须能完成）。
///
/// ## 为什么判据是「等待」而不是「并发跑完看结果」
///
/// 「并发跑两把 apply 再看谁活着」在 Windows 上**测不住**：mio 的 listener 默认带
/// SO_REUSEADDR，两个宿主可以同时绑同一端口且都「成功」，外部连接仍然通 ——
/// 竞态的可见症状（哪个句柄被 Drop）无法从端口行为区分。而「闸门被占时必须等待」
/// 是串行化的**充要机械保证**：锁在 ⇒ 不会有两把宿主同时在飞 ⇒ 互不覆盖。
///
/// 调用方必须已经把配置写成 `enabled=false`：万一锁失效，`apply` 也只会走到
/// 「未启用即返回」，不会真的绑端口。
pub async fn assert_apply_serialized<'a, F, Fut>(gate: &tokio::sync::Mutex<()>, mut apply: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<Option<String>, String>> + 'a,
{
    // ① 占住闸门 ⇒ 并发的 apply 必须等待，150ms 内不得完成。
    {
        let _gate = gate.lock().await;
        let raced = tokio::time::timeout(std::time::Duration::from_millis(150), apply()).await;
        assert!(
            raced.is_err(),
            "闸门被占用时 apply 不得完成 —— 串行化失效（apply_lock 被移除？）"
        );
    }

    // ② 阴性对照：闸门释放后 apply 必须能完成（enabled=false ⇒ Ok(None)）。
    let finished = tokio::time::timeout(std::time::Duration::from_millis(2000), apply()).await;
    match finished {
        Err(_) => panic!("闸门释放后 apply 应能完成"),
        Ok(Err(error)) => panic!("隔离配置下 apply 不应报错：{error}"),
        Ok(Ok(addr)) => assert_eq!(addr, None, "enabled=false ⇒ 不启动监听"),
    }
}
