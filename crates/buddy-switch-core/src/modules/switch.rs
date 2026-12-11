//! 账号切换：备份 → 关进程 → 复制会话（可选）→ 写认证 → 启动（可选，`restart`）。
//!
//! ★ 关闭客户端是**写入前置条件**：运行中的客户端会监视认证文件，在它活着时写入
//! 会被判「存储被篡改」并登出。`restart` 只决定写完要不要重新拉起，不决定是否关闭。
//!
//! 对照 server.py `switch_account`。切换过程中通过进度回调向前端推送实时进度，
//! 避免界面长时间无反馈被误认为卡死。core 不依赖 Tauri，进度回调由宿主适配
//! （桌面端转发为 `switch-progress` 事件，HTTP 端写入轮询/SSE）。
//!
//! **region 化**：新增 [`switch_account_for`]；旧 CN 签名保留为薄包装。

use serde_json::{json, Value};
use std::time::{Duration, Instant};

use crate::modules::account;
use crate::modules::auth_file;
use crate::modules::process::{close_workbuddy_for, launch_workbuddy_for};
use crate::modules::region::Region;
use crate::modules::session;

/// 切换进度回调（宿主注入，如 Tauri `app.emit` 或 HTTP 进度缓存）。
pub type ProgressFn = Box<dyn Fn(&str) + Send + Sync>;

/// 切换账号（CN）。copy_session_ids 非空时按路径 B 复制勾选会话（新 id，云端可同步）。
pub fn switch_account(
    progress_fn: Option<&ProgressFn>,
    account_id: &str,
    restart: bool,
    copy_session_ids: &[String],
) -> Result<Value, String> {
    switch_account_for(
        Region::Cn,
        progress_fn,
        account_id,
        restart,
        copy_session_ids,
    )
}

/// 按 region 切换账号；会话复制的源版本与切换目标版本相同。
pub fn switch_account_for(
    region: Region,
    progress_fn: Option<&ProgressFn>,
    account_id: &str,
    restart: bool,
    copy_session_ids: &[String],
) -> Result<Value, String> {
    switch_account_cross(
        region,
        region,
        progress_fn,
        account_id,
        restart,
        copy_session_ids,
    )
}

/// 跨版本切换：`source_region` 的当前登录账号是会话复制的**源**，`region` 是切换目标。
///
/// 只有会话复制关心源版本 —— 记忆与连接器迁移走 `migrate_account_data_cross`，
/// 由调用方单独传源 region（见 [`crate::modules::migrate`]）。
///
/// ## 关于旧的 `share_sessions`「全体转移」参数（2026-09-28 移除）
///
/// 该参数是 Python 版遗留的兼容位，Rust 版**从未实现**：原实现是「当它为真时，往**成功的**
/// 报告里塞一个 `sessionShare: {error: …}`」。这比没有更坏 —— 调用方看到 `ok: true` 会以为
/// 切换（含会话转移）都成功了。且经全仓核查，它**没有任何调用方**：前端 `api.ts` 只有类型声明、
/// 无一处传值；无测试、无文档引用。⇒ 按「不保留死代码」整条移除，而非改成静默 no-op。
/// 若日后确需「全体转移」，应按新需求重新设计，不要复活这个半成品。
pub fn switch_account_cross(
    region: Region,
    source_region: Region,
    progress_fn: Option<&ProgressFn>,
    account_id: &str,
    restart: bool,
    copy_session_ids: &[String],
) -> Result<Value, String> {
    switch_account_cross_with_process(
        &real_process_ops(),
        region,
        source_region,
        progress_fn,
        account_id,
        restart,
        copy_session_ids,
    )
}

/// 进程「关闭 / 启动」的注入点：生产实现就是 [`close_workbuddy_for`] /
/// [`launch_workbuddy_for`]；单测注入假实现，避免 `cargo test` 在本机关掉真实客户端。
struct ProcessOps {
    close: fn(Region) -> Result<(), String>,
    launch: fn(Region, Option<&dyn Fn(&str)>) -> Result<(), String>,
}

fn real_process_ops() -> ProcessOps {
    ProcessOps {
        close: |region| close_workbuddy_for(region, 20),
        launch: |region, progress| launch_workbuddy_for(region, progress),
    }
}

/// [`switch_account_cross`] 的完整形态（进程操作可注入）。
///
/// 关闭是写入的**前置条件**，不是重启的附赠：客户端未运行时关闭是 no-op；
/// 关闭失败则**原地返回**，认证文件一个字节都不改。`restart` 只决定写完要不要拉起。
fn switch_account_cross_with_process(
    process: &ProcessOps,
    region: Region,
    source_region: Region,
    progress_fn: Option<&ProgressFn>,
    account_id: &str,
    restart: bool,
    copy_session_ids: &[String],
) -> Result<Value, String> {
    // 一次切换 = 一个操作编号。日志行都带它，交错操作（连点 / 双宿主并发）可区分。
    let op = crate::modules::operation_log::Operation::start("wb-switch", region.as_str());
    let result = switch_account_cross_inner(
        process,
        region,
        source_region,
        progress_fn,
        account_id,
        restart,
        copy_session_ids,
        &op,
    );
    match &result {
        Ok(_) => op.finish("ok"),
        // 失败行带最后一个阶段（含 rollback），恢复结果已在错误文案里。
        Err(error) => op.fail("failed", error),
    }
    result
}

fn switch_account_cross_inner(
    process: &ProcessOps,
    region: Region,
    source_region: Region,
    progress_fn: Option<&ProgressFn>,
    account_id: &str,
    restart: bool,
    copy_session_ids: &[String],
    op: &crate::modules::operation_log::Operation,
) -> Result<Value, String> {
    let progress = |message: &str| {
        eprintln!("[switch] progress: {message}");
        if let Some(p) = progress_fn {
            p(message);
        }
    };

    progress("开始切换账号…");
    op.stage("locate_account");
    let mut acc = account::find_account_for(region, account_id)
        .ok_or_else(|| format!("账号不存在: {account_id}"))?;
    /* ★ 切换会整体覆盖认证文件：先把**当前文件**里更新的一代抄回账号库。
    不先抄回，客户端手里最新的 refresh token 只留在备份里 —— 下次切回该账号
    会拿账号库的旧一代去刷新，被上游判「已轮换」并登出（2026-12-07 真机验证现场）。 */
    crate::modules::refresh::capture_current_auth_file(region);
    if let Some(latest) = account::find_account_for(region, account_id) {
        acc = latest;
    }
    let target_uid = acc
        .get("uid")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    op.stage("backup_auth");
    // 读不到时按存在处理，避免把备份失败误当成原本未登录而删除旧文件。
    let pre_switch_auth_present = auth_file::auth_file_path_for(region)
        .try_exists()
        .unwrap_or(true);
    let backup = auth_file::backup_auth_file_for(region);

    /* ★ 关闭客户端是**写入前置条件**，与「要不要重开」无关（2026-12-07 评审 P1）：
    运行中的客户端会监视认证文件，在它活着时写入会被判「存储被篡改」并登出。
    `restart` 只决定写完要不要拉起客户端。关闭失败 ⇒ 直接返回，认证文件不改。 */
    progress("正在关闭 WorkBuddy…");
    op.stage("close_client");
    (process.close)(region)?;

    let mut copy_report: Option<Value> = None;
    // 客户端已停止 ⇒ 数据库可以安全写入，会话复制不再依赖 restart。
    if !copy_session_ids.is_empty() {
        op.stage("copy_sessions");
        // 逐会话进度直接透传：正文复制是 GB 级 I/O，切成 (i/N) 步进
        // 才能让用户知道「还在动」，而不是盯着一行消息以为卡死。
        copy_report = session::copy_sessions_for_switch_cross(
            source_region,
            region,
            progress_fn.map(|f| f.as_ref()),
            &acc,
            copy_session_ids,
        );
    }
    // ★ 记下切换前的「已登出」状态：写新登录态会清掉 `.logged-out`，失败回滚必须
    //   原样还原。只抄回旧认证文件、却把标记删掉，会把「客户端已登出」变成
    //   「残留文件被当成已登录」（评审 P2，2026-12-11）。
    let pre_switch_marker = auth_file::logout_marker_snapshot_for(region);
    progress("正在写入认证文件…");
    op.stage("write_auth");
    auth_file::write_account_to_auth_file_for(region, &acc)?;
    // ★ 记录「最近使用」：切换即代表该账号被**实际使用**（时间戳口径与账号库既有
    // `createdAt` / `refreshedAt` 一致）。写入失败**不阻断**切换 —— 认证文件已写好、
    // 账号已被用上，一条本地记账失败不该把整个切换判为失败（故忽略错误，不 `?`）。
    let _ = account::touch_last_used_for(region, account_id);
    if restart {
        progress("正在启动 WorkBuddy…");
        op.stage("launch_client");
        let launch_at = std::time::SystemTime::now();
        if let Err(error) = (process.launch)(region, Some(&progress)) {
            /* 启动报错**不保证进程没起来**（例如 macOS 客户端启动较晚、未满足连续
            存活检查而超时）。运行中的客户端会在存储变化后再次清掉回滚文件，因此
            必须与下面「验证失败」分支同一顺序：关闭 → 回滚 → 启动 → 复核原账号
            （评审 P2，2026-12-07）。 */
            progress("客户端启动失败，正在回滚…");
            op.stage("rollback");
            let original_uid = backup_account_uid(backup.as_deref());
            let close = (process.close)(region);
            let rollback = match &close {
                Ok(()) => rollback_auth_file(
                    region,
                    backup.as_deref(),
                    pre_switch_auth_present,
                    pre_switch_marker.as_deref(),
                ),
                Err(close_error) => Err(format!(
                    "无法关闭客户端（{close_error}），未回写切换前的认证文件"
                )),
            };
            let relaunch_at = std::time::SystemTime::now();
            let relaunch = if rollback.is_ok() {
                (process.launch)(region, Some(&progress)).err()
            } else {
                None
            };
            let verify_rollback = match (&rollback, &relaunch, original_uid.as_deref()) {
                (Ok(()), None, Some(uid)) if !uid.is_empty() && pre_switch_marker.is_none() => {
                    verify_client_session(region, uid, relaunch_at).err()
                }
                _ => None,
            };
            let mut message = error;
            match (rollback, relaunch) {
                (Ok(()), None) => match verify_rollback {
                    None if pre_switch_marker.is_some() => {
                        message.push_str("；已关闭客户端、恢复切换前的「已登出」状态并重新启动")
                    }
                    None => message.push_str("；已关闭客户端、恢复切换前的登录态并重新启动"),
                    Some(verify_error) => message.push_str(&format!(
                        "；已恢复切换前的认证文件并重新启动，但客户端未回到原账号：{verify_error}"
                    )),
                },
                (Ok(()), Some(relaunch_error)) => message.push_str(&format!(
                    "；已恢复切换前的认证文件，但重新启动客户端失败: {relaunch_error}"
                )),
                (Err(note), _) => message.push_str(&format!("；{note}")),
            }
            return Err(message);
        }
        progress("正在确认客户端登录态…");
        op.stage("verify_session");
        if let Err(reason) = verify_client_session(region, &target_uid, launch_at) {
            /* 客户端没守住这份登录态：必须**先关掉再回写**。
            运行中的客户端会监视认证文件，直接回滚会被它再次清除，却对外报告
            「已恢复」（评审 P2，2026-12-07）。顺序固定为：关闭 → 回滚 → 启动 →
            复核原账号。 */
            progress("客户端未保持登录，正在回滚…");
            op.stage("rollback");
            let original_uid = backup_account_uid(backup.as_deref());
            let close = (process.close)(region);
            let rollback = match &close {
                Ok(()) => rollback_auth_file(
                    region,
                    backup.as_deref(),
                    pre_switch_auth_present,
                    pre_switch_marker.as_deref(),
                ),
                Err(error) => Err(format!("无法关闭客户端（{error}），未回写切换前的认证文件")),
            };
            let relaunch_at = std::time::SystemTime::now();
            let relaunch = if rollback.is_ok() {
                (process.launch)(region, Some(&progress)).err()
            } else {
                None
            };
            // 复核「原账号确实回来了」：认证文件 uid 与切换前一致，且没有新的登出标记。
            // 切换前本来就是「已登出」时没有原账号可复核，跳过（状态已按标记还原）。
            let verify_rollback = match (&rollback, &relaunch, original_uid.as_deref()) {
                (Ok(()), None, Some(uid)) if !uid.is_empty() && pre_switch_marker.is_none() => {
                    verify_client_session(region, uid, relaunch_at).err()
                }
                _ => None,
            };
            let mut message = format!("切换后客户端未能保持登录（{reason}）");
            match (rollback, relaunch) {
                (Ok(()), None) => match verify_rollback {
                    None if pre_switch_marker.is_some() => {
                        message.push_str("；已关闭客户端、恢复切换前的「已登出」状态并重新启动")
                    }
                    None => message.push_str("；已关闭客户端、恢复切换前的登录态并重新启动"),
                    Some(verify_error) => message.push_str(&format!(
                        "；已恢复切换前的认证文件并重新启动，但客户端未回到原账号：{verify_error}"
                    )),
                },
                (Ok(()), Some(relaunch_error)) => message.push_str(&format!(
                    "；已恢复切换前的认证文件，但重新启动客户端失败: {relaunch_error}"
                )),
                (Err(note), _) => message.push_str(&format!("；{note}")),
            }
            return Err(message);
        }
    }
    progress("切换完成");

    let mut result = json!({
        "ok": true,
        "account": account::account_display_name(&acc),
        "backup": backup.map(|p| p.to_string_lossy().to_string()),
    });
    if let Some(c) = copy_report {
        result["sessionCopy"] = c;
    }
    Ok(result)
}

/// 回滚认证文件及登出标记；原文件不存在时撤销新文件，备份失败时保留现状并报错。
///
/// 标记不能无条件清掉（评审 P2，2026-12-11）：切换前客户端已登出时，备份里只有
/// 残留认证文件，清掉标记会让「已登出」变回「残留文件 = 已登录」。`snapshot` 由
/// [`auth_file::logout_marker_snapshot_for`] 在写入前取得。
fn rollback_auth_file(
    region: Region,
    backup: Option<&std::path::Path>,
    pre_switch_auth_present: bool,
    pre_switch_marker: Option<&[u8]>,
) -> Result<(), String> {
    let path = auth_file::auth_file_path_for(region);
    match backup {
        Some(backup) => {
            std::fs::copy(backup, &path).map_err(|error| format!("恢复认证文件失败: {error}"))?;
        }
        None if pre_switch_auth_present => {
            return Err("没有可用的切换前认证文件备份".to_string());
        }
        None => match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("删除本轮新建的认证文件失败: {error}")),
        },
    }
    auth_file::restore_logout_marker_at(&path, pre_switch_marker)?;
    Ok(())
}

/// 切换前备份里的账号 uid（回滚后复核「原账号确实回来了」用；读不出 ⇒ `None`）。
fn backup_account_uid(backup: Option<&std::path::Path>) -> Option<String> {
    let text = std::fs::read_to_string(backup?).ok()?;
    let doc: Value = serde_json::from_str(&text).ok()?;
    doc.pointer("/account/uid")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// 启动后的复查（最多等 5 秒）：认证文件仍是目标账号，且没有新的登出标记。
///
/// 客户端判定会话失效时会**删除认证文件并写登出标记**；这两种情况都必须拦住，
/// 否则用户看到的是「切换成功」，下一次打开客户端却是登录页。
fn verify_client_session(
    region: Region,
    expected_uid: &str,
    since: std::time::SystemTime,
) -> Result<(), String> {
    if expected_uid.is_empty() {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match auth_file::read_auth_file_for(region) {
            Some(doc) => {
                let uid = doc
                    .pointer("/account/uid")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if uid != expected_uid {
                    return Err(format!("客户端启动后登录账号已变化（{uid}）"));
                }
            }
            None => return Err("客户端启动后认证文件已不存在".to_string()),
        }
        if let Ok(meta) = auth_file::logout_marker_path_for(region).metadata() {
            if meta.modified().is_ok_and(|modified| modified >= since) {
                return Err("客户端判定登录会话已失效（出现登出标记）".to_string());
            }
        }
        if Instant::now() >= deadline {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Mutex, MutexGuard};

    /// 串行化所有改 `BUDDY_SWITCH_HOME` 的用例（env 是进程级全局状态）。
    static ENV_LOCK: Mutex<()> = Mutex::new(());
    static CLOSE_CALLS: AtomicUsize = AtomicUsize::new(0);
    static LAUNCH_CALLS: AtomicUsize = AtomicUsize::new(0);
    static CLOSE_FAILS: AtomicBool = AtomicBool::new(false);
    static LAUNCH_FAILS: AtomicBool = AtomicBool::new(false);
    static AUTH_AT_CLOSE: Mutex<Option<String>> = Mutex::new(None);

    const OLD_AUTH: &str = r#"{"account":{"uid":"uid-old"},"auth":{"accessToken":"TOKEN_OLD","domain":"www.codebuddy.cn"},"marker":"OLD"}"#;
    const TARGET_ACCOUNT: &str = r#"[
  {
    "id": "acc-1",
    "uid": "uid-1",
    "nickname": "Target",
    "email": "target@example.com",
    "access_token": "TOKEN_NEW",
    "refresh_token": "REFRESH_NEW",
    "token_type": "Bearer",
    "domain": "www.codebuddy.cn"
  }
]"#;

    /// 把 home 指向隔离目录，并在 drop 时恢复 env 与清理目录。
    struct IsolatedHome {
        _lock: MutexGuard<'static, ()>,
        previous: Option<std::ffi::OsString>,
        dir: PathBuf,
    }

    impl IsolatedHome {
        fn new(label: &str) -> Self {
            let lock = ENV_LOCK
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let previous = std::env::var_os(crate::modules::config::BUDDY_SWITCH_HOME_ENV);
            let dir = std::env::temp_dir().join(format!(
                "buddy-switch-switch-{label}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join(".buddy-switch")).expect("创建隔离目录");
            std::env::set_var(crate::modules::config::BUDDY_SWITCH_HOME_ENV, &dir);
            Self {
                _lock: lock,
                previous,
                dir,
            }
        }

        fn path(&self) -> &std::path::Path {
            &self.dir
        }
    }

    impl Drop for IsolatedHome {
        fn drop(&mut self) {
            match self.previous.take() {
                Some(value) => {
                    std::env::set_var(crate::modules::config::BUDDY_SWITCH_HOME_ENV, value)
                }
                None => std::env::remove_var(crate::modules::config::BUDDY_SWITCH_HOME_ENV),
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// 目标账号库 + 一份「切换前」的认证文件。
    fn seed_fixture(home: &std::path::Path) {
        std::fs::write(
            home.join(".buddy-switch").join("accounts.json"),
            TARGET_ACCOUNT,
        )
        .expect("写入账号库");
        let auth = auth_file::auth_file_path_for(Region::Cn);
        std::fs::create_dir_all(auth.parent().expect("认证文件目录")).expect("创建认证目录");
        std::fs::write(&auth, OLD_AUTH).expect("写入切换前认证文件");
    }

    fn reset_recording() {
        CLOSE_CALLS.store(0, Ordering::SeqCst);
        LAUNCH_CALLS.store(0, Ordering::SeqCst);
        CLOSE_FAILS.store(false, Ordering::SeqCst);
        LAUNCH_FAILS.store(false, Ordering::SeqCst);
        *AUTH_AT_CLOSE.lock().unwrap() = None;
    }

    /// 假关闭：记录「关闭那一刻」认证文件的内容，供断言关闭发生在写入之前。
    fn fake_close(region: Region) -> Result<(), String> {
        CLOSE_CALLS.fetch_add(1, Ordering::SeqCst);
        let snapshot = std::fs::read_to_string(auth_file::auth_file_path_for(region)).ok();
        *AUTH_AT_CLOSE.lock().unwrap() = snapshot;
        if CLOSE_FAILS.load(Ordering::SeqCst) {
            return Err("模拟关闭失败".to_string());
        }
        Ok(())
    }

    /// 假启动：「失败一次」语义 —— 回滚会再拉起一次，第二次成功才能走到
    /// 「恢复切换前的登录态并重新启动」这一档文案。
    fn fake_launch(_region: Region, _progress: Option<&dyn Fn(&str)>) -> Result<(), String> {
        LAUNCH_CALLS.fetch_add(1, Ordering::SeqCst);
        if LAUNCH_FAILS.swap(false, Ordering::SeqCst) {
            return Err("模拟启动失败".to_string());
        }
        Ok(())
    }

    fn fake_ops() -> ProcessOps {
        ProcessOps {
            close: fake_close,
            launch: fake_launch,
        }
    }

    /// ★★ `restart=false` 只是「不重开」，**不是**「不关闭」：写认证文件前必须先关客户端。
    ///
    /// 可证伪：把关闭重新塞回 `if restart` 里 ⇒ 关闭时读到的是新令牌（或 CLOSE_CALLS=0），
    /// 两条断言同时变红。这正是「运行中写入触发客户端登出」的回归护栏。
    #[test]
    fn restart_false_still_closes_before_writing_auth_file() {
        let home = IsolatedHome::new("restart-false-close");
        seed_fixture(home.path());
        reset_recording();

        let report = switch_account_cross_with_process(
            &fake_ops(),
            Region::Cn,
            Region::Cn,
            None,
            "acc-1",
            false,
            &[],
        )
        .expect("restart=false 的切换应成功");
        assert_eq!(report["ok"], json!(true));

        assert_eq!(CLOSE_CALLS.load(Ordering::SeqCst), 1, "写前必须关闭客户端");
        let at_close = AUTH_AT_CLOSE
            .lock()
            .unwrap()
            .clone()
            .expect("关闭时应能读到旧的认证文件");
        assert!(
            at_close.contains("TOKEN_OLD"),
            "关闭必须发生在写入之前（关闭时已看到新令牌 = 顺序错了）: {at_close}"
        );
        let after = std::fs::read_to_string(auth_file::auth_file_path_for(Region::Cn)).unwrap();
        assert!(
            after.contains("TOKEN_NEW"),
            "认证文件应换成目标账号: {after}"
        );
        assert_eq!(
            LAUNCH_CALLS.load(Ordering::SeqCst),
            0,
            "restart=false 不得拉起客户端"
        );
    }

    /// 关闭失败 ⇒ **原地返回**：认证文件与启动动作都不发生。
    ///
    /// 可证伪：把 `(process.close)(region)?` 的 `?` 去掉（或把关闭挪到写入之后）⇒ 断言红。
    #[test]
    fn close_failure_leaves_auth_file_untouched_and_never_launches() {
        let home = IsolatedHome::new("close-failure");
        seed_fixture(home.path());
        reset_recording();
        CLOSE_FAILS.store(true, Ordering::SeqCst);

        let error = switch_account_cross_with_process(
            &fake_ops(),
            Region::Cn,
            Region::Cn,
            None,
            "acc-1",
            false,
            &[],
        )
        .expect_err("关闭失败时切换必须失败");
        assert!(
            error.contains("模拟关闭失败"),
            "错误应透传关闭失败: {error}"
        );
        assert_eq!(CLOSE_CALLS.load(Ordering::SeqCst), 1);
        assert_eq!(
            std::fs::read_to_string(auth_file::auth_file_path_for(Region::Cn)).unwrap(),
            OLD_AUTH,
            "关闭失败时认证文件必须保持原样"
        );
        assert_eq!(
            LAUNCH_CALLS.load(Ordering::SeqCst),
            0,
            "失败路径不得拉起客户端"
        );
    }

    /// ★ 切换前客户端是「已登出」（残留认证文件 + `.logged-out`）时，失败回滚必须
    /// 还原**登出状态**，而不是只抄回文件、把标记删掉（那会变成「残留文件 = 已登录」；
    /// 评审 P2，2026-12-11）。
    ///
    /// 可证伪：回滚里恢复成无条件 `remove_file(marker)` ⇒ 标记断言红，且错误文案
    /// 会谎称「恢复切换前的登录态」。
    #[test]
    fn rollback_restores_the_pre_switch_logged_out_marker() {
        let home = IsolatedHome::new("rollback-logged-out");
        seed_fixture(home.path());
        reset_recording();
        let marker = auth_file::logout_marker_path_for(Region::Cn);
        let marker_bytes = br#"{"reason":"user_logout"}"#;
        std::fs::write(&marker, marker_bytes).expect("写入切换前的登出标记");
        LAUNCH_FAILS.store(true, Ordering::SeqCst);

        let error = switch_account_cross_with_process(
            &fake_ops(),
            Region::Cn,
            Region::Cn,
            None,
            "acc-1",
            true,
            &[],
        )
        .expect_err("启动失败时切换必须失败");
        assert!(
            error.contains("模拟启动失败"),
            "错误应透传启动失败: {error}"
        );
        assert!(
            error.contains("已登出"),
            "切换前就是已登出状态时，文案必须照实说: {error}"
        );
        assert_eq!(
            std::fs::read_to_string(auth_file::auth_file_path_for(Region::Cn)).unwrap(),
            OLD_AUTH,
            "认证文件必须回到切换前内容"
        );
        assert_eq!(
            std::fs::read(&marker).expect("回滚必须恢复登出标记"),
            marker_bytes,
            "登出标记必须原样还原（内容含客户端写入的 reason）"
        );
    }

    /// 标记恢复失败时，回滚不得把仅恢复认证文件报成已恢复原状态。
    #[test]
    fn rollback_reports_a_logout_marker_restore_failure() {
        let home = IsolatedHome::new("rollback-marker-failure");
        seed_fixture(home.path());
        let backup = home.path().join("auth-before-switch.info");
        std::fs::write(&backup, OLD_AUTH).expect("写入切换前备份");
        let marker = auth_file::logout_marker_path_for(Region::Cn);
        std::fs::create_dir(&marker).expect("用目录模拟无法写入的登出标记");

        let error = rollback_auth_file(Region::Cn, Some(&backup), true, Some(b"logged-out"))
            .expect_err("标记无法恢复时回滚必须失败");
        assert!(error.contains("恢复切换前的登出标记失败"), "{error}");
        assert_eq!(
            std::fs::read_to_string(auth_file::auth_file_path_for(Region::Cn)).unwrap(),
            OLD_AUTH,
            "认证文件已恢复也不能掩盖标记恢复失败"
        );
    }

    /// 原本只有新版登出标记时，失败回滚应删掉本轮认证文件并在原目录还原标记。
    #[test]
    fn rollback_restores_logged_out_state_without_an_auth_backup() {
        let home = IsolatedHome::new("rollback-without-auth");
        seed_fixture(home.path());
        reset_recording();
        let auth = home.path().join(".workbuddy/auth/workbuddy-desktop.info");
        let marker = auth.with_file_name("workbuddy-desktop.info.logged-out");
        std::fs::create_dir_all(marker.parent().unwrap()).expect("创建新版认证目录");
        let marker_bytes = b"original-logout-token";
        std::fs::write(&marker, marker_bytes).expect("写入切换前的登出标记");
        assert!(!auth.exists(), "切换前没有新版认证文件");
        LAUNCH_FAILS.store(true, Ordering::SeqCst);

        let error = switch_account_cross_with_process(
            &fake_ops(),
            Region::Cn,
            Region::Cn,
            None,
            "acc-1",
            true,
            &[],
        )
        .expect_err("启动失败时切换必须失败");
        assert!(error.contains("恢复切换前的「已登出」状态"), "{error}");
        assert!(!auth.exists(), "本轮新建的认证文件应被撤销");
        assert_eq!(
            std::fs::read(&marker).expect("标记应在新版目录原样恢复"),
            marker_bytes
        );
        assert_eq!(auth_file::auth_file_path_for(Region::Cn), auth);
        assert!(auth_file::read_auth_file_for(Region::Cn).is_none());
    }

    /// 原文件存在但备份失败时，回滚不能把它当成原本未登录而删除。
    #[test]
    fn rollback_keeps_auth_when_existing_file_has_no_backup() {
        let home = IsolatedHome::new("rollback-missing-backup");
        seed_fixture(home.path());
        let auth = auth_file::auth_file_path_for(Region::Cn);

        let error = rollback_auth_file(Region::Cn, None, true, Some(b"logged-out"))
            .expect_err("原文件存在但没有备份时回滚必须报错");
        assert!(error.contains("没有可用的切换前认证文件备份"), "{error}");
        assert_eq!(std::fs::read_to_string(&auth).unwrap(), OLD_AUTH);
        assert!(
            !auth_file::logout_marker_path_for(Region::Cn).exists(),
            "不能恢复认证文件时，标记也不得冒充已回滚"
        );
    }

    #[test]
    fn switch_account_missing_id_returns_before_auth_side_effects() {
        let missing_id = "switch-test-account-that-does-not-exist";
        let error = switch_account(None, missing_id, false, &[]).unwrap_err();
        assert!(error.contains("账号不存在"));
        assert!(error.contains(missing_id));
        // This deliberately does not prove the CN wrapper's Region::Cn binding:
        // proving that requires distinct CN/Global fixture stores, while a found
        // account would write the real auth file. That boundary belongs to an
        // isolated HOME integration test.
    }
}
