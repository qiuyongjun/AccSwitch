//! 操作关联日志的行为基线（E07）。
//!
//! 断言的是**可解析性**而不是日志文案：每行必须同时带 `op` / `kind` / `scope` /
//! `event` / `stage` / `elapsed_ms` / `result`，且交错的两个操作不会串行。
//!
//! 这些用例走真实 `runtime_log`（隔离 HOME），因此也顺带验证了「日志失败不影响
//! 业务」：操作对象不返回错误，写盘由 runtime_log 内部吞错。

mod common;

use buddy_switch_core::modules::operation_log::Operation;
use buddy_switch_core::modules::runtime_log;
use common::TempEnv;

/// 读出隔离 HOME 下的全部运行日志文本。
fn read_logs() -> String {
    let dir = runtime_log::logs_dir();
    let mut text = String::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return text;
    };
    for entry in entries.flatten() {
        if let Ok(content) = std::fs::read_to_string(entry.path()) {
            text.push_str(&content);
        }
    }
    text
}

fn lines_of<'a>(text: &'a str, id: &str) -> Vec<&'a str> {
    let needle = format!("op={id}");
    text.lines().filter(|line| line.contains(&needle)).collect()
}

#[test]
fn interleaved_operations_are_distinguishable_by_id() {
    let _env = TempEnv::new();

    let switching = Operation::start("wb-switch", "cn");
    let importing = Operation::start("backup-import", "global");
    switching.stage("close_client");
    importing.stage("parse_envelope");
    switching.finish("ok");
    importing.fail("failed", "账号不存在");

    let text = read_logs();
    let switch_lines = lines_of(&text, switching.id());
    let import_lines = lines_of(&text, importing.id());

    assert_eq!(switch_lines.len(), 3, "start / stage / finish 各一行");
    assert!(switch_lines
        .iter()
        .all(|line| line.contains("kind=wb-switch") && line.contains("scope=cn")));
    assert!(switch_lines.iter().any(|line| line.contains("event=start")));
    assert!(switch_lines
        .iter()
        .any(|line| line.contains("event=stage") && line.contains("stage=close_client")));
    assert!(switch_lines
        .iter()
        .any(|line| line.contains("event=finish") && line.contains("result=ok")));
    assert!(switch_lines.iter().all(|line| line.contains("elapsed_ms=")));

    assert!(import_lines
        .iter()
        .any(|line| line.contains("kind=backup-import") && line.contains("scope=global")));
    // 失败行必须带**最后一个阶段**与错误文本，才能定位到「哪一步 + 恢复结果」。
    assert!(import_lines
        .iter()
        .any(|line| { line.contains("event=fail") && line.contains("stage=parse_envelope") }));
    assert!(import_lines
        .iter()
        .any(|line| line.contains("error=账号不存在")));
    // 失败必须是 ERROR 级：诊断包只读 ERROR，INFO 会让「接口失败」在诊断包里消失。
    assert!(
        import_lines
            .iter()
            .any(|line| line.contains(" ERROR ") && line.contains("event=fail")),
        "失败行必须以 ERROR 级别落盘"
    );

    // 与诊断摘要同一条读取路径：按 ERROR 过滤必须能拿到这次失败。
    let errors = runtime_log::read(&serde_json::json!({ "level": "error", "limit": 50 }));
    let messages = errors
        .get("entries")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.get("message").and_then(serde_json::Value::as_str))
        .collect::<Vec<_>>();
    assert!(
        messages
            .iter()
            .any(|message| message.contains(importing.id())),
        "诊断摘要（ERROR 级）必须读到本次失败：{messages:?}"
    );

    // 交错不串行：切换的行里不得出现导入的阶段，反之亦然。
    assert!(!switch_lines
        .iter()
        .any(|line| line.contains("parse_envelope")));
    assert!(!import_lines
        .iter()
        .any(|line| line.contains("close_client")));
}

#[test]
fn failure_logs_redact_credentials_and_reuse_host_ids() {
    let _env = TempEnv::new();

    // 宿主已有请求编号时必须复用，不能生成第二个 id。
    let op = Operation::with_id("req-42", "backup-import", "global");
    assert_eq!(op.id(), "req-42");
    op.stage("import_scopes");
    // 合成凭据：Bearer / token= / password= 三种都要被 runtime_log 脱敏。
    op.fail(
        "failed",
        "写入失败 Bearer abc.def.ghi token=SYNTHETIC_SECRET password=SYNTHETIC_PW",
    );

    let text = read_logs();
    let lines = lines_of(&text, "req-42");
    assert!(!lines.is_empty(), "复用编号应出现在日志里");
    assert!(lines
        .iter()
        .any(|line| line.contains("stage=import_scopes")));
    for secret in ["SYNTHETIC_SECRET", "SYNTHETIC_PW", "abc.def.ghi"] {
        assert!(!text.contains(secret), "合成凭据 {secret} 不得出现在日志中");
    }
}
