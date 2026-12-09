//! ★ 诊断包导出（Q1：WB 侧危险操作区的「导出诊断包」）。
//!
//! ## 它是什么
//!
//! 一份**给排查用**的 JSON 快照：版本 / 平台 / 各数据源是否可读 / 网关配置**摘要**
//! （脱敏）/ 近期错误摘要。用户把它发给维护者或贴进 issue，**不必手工截多条界面**。
//!
//! ## ★ 凭据红线（复用备份的那一套，不另立标准）
//!
//! 诊断包是要**发给别人**的产物 ⇒ 与 [`crate::modules::backup::CREDENTIAL_KEYS`]
//! **同一套键集**、**同一个搜索函数** [`contains_credential_key`]：
//!
//! - 实现层：递归剥离（复用 `strip_credentials` 的同一份键集）；
//! - 验收层：产出后当**纯文本**搜这组键 ⇒ **必须 0 命中**，否则**返回错误而不是发出**。
//!
//! ⚠️ 刻意**不**打包会话正文（`projects/**/*.jsonl`）：它含用户真实项目路径与对话内容
//! （`MEMORY-10` 红线：展示层不把全路径抛到界面），对定位本工具自身的问题也没有帮助。
//!
//! ## 为什么放在 core 而不是 Trae 侧
//!
//! Q1 的原型要求 WB 侧也有危险操作区。WB 与 Trae 是**平行的两个 Product**
//! （`product.rs::WB_SPEC` / `TRAE_SPEC`），不是超集关系 ⇒ 各有各的危险面：
//! Trae 的是「重置客户端设备标识」（改 Trae 自己的文件），WB 的是本模块。

use serde_json::{json, Map, Value};

use crate::modules::backup::{contains_credential_key, CREDENTIAL_KEYS};
use crate::modules::config;
use crate::modules::runtime_log;

/// 诊断包类型标识（前端据此识别，勿与备份 envelope 混用）。
pub const DIAGNOSTIC_KIND: &str = "buddy-switch-diagnostic";

/// 采集一份诊断包（**只读**：不写任何用户数据）。
///
/// 返回可直接落盘的 JSON 文本。**失败即 `Err`**：宁可不出文件，也不发出一份
/// 含凭据的诊断包。
pub fn export_diagnostic() -> Result<String, String> {
    let bundle = json!({
        "kind": DIAGNOSTIC_KIND,
        "generatedAt": config::now_ms(),
        "app": app_info(),
        "dataSources": data_sources(),
        "gateway": gateway_summary(),
        "recentErrors": recent_errors(),
    });

    let text = serde_json::to_string_pretty(&bundle)
        .map_err(|error| format!("诊断包序列化失败：{error}"))?;

    // ★ 验收闸门：产出后当**纯文本**搜凭据键，命中即拒绝发出（fail-closed）。
    //   这与 `backup` 的验收搜索**共用同一个函数**，杜绝判据漂移。
    if let Some(hit) = contains_credential_key(&text) {
        return Err(format!(
            "诊断包包含疑似凭据字段（{hit}），已阻止导出。请把该字段报给维护者。"
        ));
    }

    Ok(text)
}

/// 版本 / 平台信息（无敏感数据）。
fn app_info() -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "family": std::env::consts::FAMILY,
    })
}

/// **有 / 无**两态，不给具体数值：诊断只需回答「这条链读得到吗」。
fn probe(label: &str, path: std::path::PathBuf) -> Value {
    json!({
        "label": label,
        "available": path.is_dir(),
    })
}

/// 各数据源可读性。⚠️ 只报 `available`，**不报行数 / 大小 / 路径**（路径含用户名）。
fn data_sources() -> Value {
    let home = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
    let mut sources = Map::new();
    sources.insert(
        "workbuddyCnProjects".to_string(),
        probe("WorkBuddy 国内版会话目录", home.join(".workbuddy/projects")),
    );
    sources.insert(
        "workbuddyGlobalProjects".to_string(),
        probe(
            "WorkBuddy 国际版会话目录",
            home.join(".workbuddy-ai/projects"),
        ),
    );
    sources.insert(
        "workbuddyCnAuth".to_string(),
        probe("WorkBuddy 国内版认证目录", home.join(".workbuddy")),
    );
    sources.insert(
        "toolDataDir".to_string(),
        probe("本工具数据目录", home.join(".buddy-switch")),
    );
    sources.insert(
        "gatewayLogs".to_string(),
        probe(
            "网关请求日志",
            crate::modules::region::gateway_config_file().with_file_name("gateway_logs.json"),
        ),
    );
    Value::Object(sources)
}

/// 网关配置**摘要**：只取非敏感字段，且逐个剥离凭据键。
///
/// ⚠️ 不整份塞 `gateway_config.json` —— 它可能含 `apiKeys` / 代理 `user:pass@`
/// （`update` 代理那类）。这里**白名单取字段**，不是「全取再删几个」。
fn gateway_summary() -> Value {
    let path = crate::modules::region::gateway_config_file();
    let raw = std::fs::read_to_string(&path).ok();
    let Some(raw) = raw else {
        return json!({ "available": false });
    };
    let Ok(mut config) = serde_json::from_str::<Value>(&raw) else {
        return json!({ "available": true, "parseable": false });
    };
    scrub_credentials(&mut config);

    // 白名单：只保留这些诊断确实用得上的字段。
    const SAFE_FIELDS: &[&str] = &[
        "enabled",
        "port",
        "logKeep",
        "log_keep",
        "logBodies",
        "proxyMode",
        "domains",
        "region",
    ];
    let mut safe = Map::new();
    for field in SAFE_FIELDS {
        if let Some(value) = config.get(*field) {
            safe.insert((*field).to_string(), value.clone());
        }
    }
    // `domains` 若是数组，逐项过一遍剥离（防其中夹带凭据 URL）。
    if let Some(Value::Array(items)) = safe.get_mut("domains") {
        for item in items.iter_mut() {
            scrub_credentials(item);
        }
    }
    json!({ "available": true, "parseable": true, "config": Value::Object(safe) })
}

/// 按 [`CREDENTIAL_KEYS`] 递归剥离（与 `backup::strip_credentials` 同一份键集）。
fn scrub_credentials(value: &mut Value) {
    match value {
        Value::Object(map) => {
            if map.contains_key("$wbEncrypted") {
                *value = Value::Null;
                return;
            }
            for key in CREDENTIAL_KEYS {
                map.remove(*key);
            }
            for (_, child) in map.iter_mut() {
                scrub_credentials(child);
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                scrub_credentials(item);
            }
        }
        _ => {}
    }
}

/// 诊断包里错误摘要的上限：**有界**是硬约束（这份文件会被贴进 issue / 邮件）。
const MAX_ERROR_LINES: usize = 8;
const MAX_ERROR_LINE_CHARS: usize = 240;
const MAX_ERROR_TOTAL_CHARS: usize = 1_600;

/// 近期错误摘要：只读运行日志的 ERROR 级，**白名单取字段**。
///
/// 只保留 `scope` 与 `message`，并把用户家目录替换成 `~` —— 诊断包是**发给别人**
/// 的产物，与运行日志「本机保留全路径」的规则相反。
fn recent_errors() -> Value {
    let snapshot = runtime_log::read(&json!({ "level": "error", "limit": MAX_ERROR_LINES }));
    let roots = sanitize_roots();
    let mut lines: Vec<Value> = Vec::new();
    let mut used = 0usize;

    for entry in snapshot
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let scope = entry.get("scope").and_then(Value::as_str).unwrap_or("");
        let message = entry.get("message").and_then(Value::as_str).unwrap_or("");
        if message.is_empty() {
            continue;
        }
        let line = sanitize_error_line(scope, message, &roots);
        if line.is_empty() {
            continue;
        }
        let cost = line.chars().count();
        if used + cost > MAX_ERROR_TOTAL_CHARS {
            break;
        }
        used += cost;
        lines.push(Value::String(line));
    }

    json!({ "available": true, "count": lines.len(), "lines": lines })
}

/// 诊断包里需要抹掉的路径根：系统家目录、工具家目录（`BUDDY_SWITCH_HOME`）、
/// 实际数据目录。后者可能是 `D:\CustomerA\portable`，不在系统家目录下。
fn sanitize_roots() -> Vec<std::path::PathBuf> {
    let mut roots = vec![
        config::home_dir(),
        config::store_dir(),
    ];
    if let Some(home) = dirs::home_dir() {
        roots.push(home);
    }
    roots.retain(|path| !path.as_os_str().is_empty());
    // 长路径先替换：先抹 `…/portable` 才不会留下 `D:\…` 残片。
    roots.sort_by_key(|path| std::cmp::Reverse(path.as_os_str().len()));
    roots.dedup();
    roots
}

/// 单行脱敏 + 截断：去掉换行、把路径根替换为 `~`、限制字符数。
fn sanitize_error_line(
    scope: &str,
    message: &str,
    roots: &[std::path::PathBuf],
) -> String {
    let mut text = message.replace(['\r', '\n'], " ");
    for root in roots {
        let raw = root.to_string_lossy();
        let base = raw.trim_end_matches(['/', '\\']);
        if base.is_empty() {
            continue;
        }
        // 同一路径可能以 `/` 或 `\` 出现（`BUDDY_SWITCH_HOME` 可写 `D:/CustomerA/...`），
        // 三种写法都替换。
        let mut variants = vec![
            base.to_string(),
            base.replace('\\', "/"),
            base.replace('/', "\\"),
        ];
        variants.sort_by_key(|value| std::cmp::Reverse(value.len()));
        variants.dedup();
        for variant in variants {
            text = text.replace(&variant, "~");
        }
    }
    let scope = scope.trim();
    let body = if scope.is_empty() {
        text
    } else {
        format!("[{scope}] {text}")
    };
    truncate_chars(&body, MAX_ERROR_LINE_CHARS)
}

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit).collect();
    out.push('…');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ★ 诊断包**不得**含任何凭据键（当纯文本搜，与导出验收同一判据）。
    #[test]
    fn diagnostic_bundle_text_has_no_credential_keys() {
        let text = export_diagnostic().expect("诊断包应可导出");
        assert_eq!(
            contains_credential_key(&text),
            None,
            "诊断包出现凭据键 —— 绝不可发给他人"
        );
    }

    /// 诊断包**只读**：除时间戳外，两次导出必须逐字节一致（证明无写入、无随机字段）。
    #[test]
    fn diagnostic_bundle_is_read_only_and_idempotent() {
        // 本用例读进程级 HOME / 网关配置：必须与「改 HOME 的用例」串行，
        // 否则并行跑时会读到别人临时改过的家目录（曾因此 flaky）。
        let _env = crate::modules::config::env_lock();
        // `generatedAt` 是时间戳；`recentErrors` 是运行日志的时间窗快照 ——
        // 并行用例可能恰好在两次导出之间写入一条错误，导致本用例假红。
        // 错误摘要的**有界性与脱敏**由 `error_summary_strips_home_and_is_bounded` 单独钉。
        let strip_volatile = |text: &str| -> Value {
            let mut value: Value = serde_json::from_str(text).expect("诊断包应是合法 JSON");
            let object = value.as_object_mut().unwrap();
            object.remove("generatedAt");
            object.remove("recentErrors");
            value
        };
        let first = strip_volatile(&export_diagnostic().expect("首次导出"));
        let second = strip_volatile(&export_diagnostic().expect("二次导出"));
        assert_eq!(
            first, second,
            "除时间戳外两次导出应一致（证明无写入、无随机字段漂移）"
        );
    }

    /// 错误摘要：所有路径根（系统家目录 + 自定义数据目录）都必须替换成 `~`，
    /// 且单行有界、无换行。
    #[test]
    fn error_summary_strips_home_and_is_bounded() {
        let system = std::path::Path::new(r"C:\Users\perf-user");
        let portable = std::path::Path::new(r"D:\CustomerA\portable");
        let forward = system.display().to_string().replace('\\', "/");
        let message = format!(
            r"失败于 {}\.buddy-switch 与 {}/.buddy-switch 与 {}\logs：{}",
            system.display(),
            forward,
            portable.display(),
            "x".repeat(500)
        );

        let line = sanitize_error_line(
            "switch",
            &message,
            &[portable.to_path_buf(), system.to_path_buf()],
        );
        assert!(
            !line.contains("perf-user"),
            "诊断包不得出现用户名 / 家目录：{line}"
        );
        assert!(
            !line.contains("CustomerA"),
            "BUDDY_SWITCH_HOME 指向的自定义目录也必须脱敏：{line}"
        );
        assert!(line.contains('~'), "路径根应被替换成 ~：{line}");
        assert!(
            line.chars().count() <= MAX_ERROR_LINE_CHARS + 1,
            "单行应有界（含省略号）"
        );
        assert!(!line.contains('\n'), "摘要是逐行格式，不得含换行");
    }

    /// 路径根集合必须包含**配置的数据目录**，而不只是系统家目录。
    ///
    /// 反例（改坏会红）：`sanitize_roots` 只取 `dirs::home_dir()` ⇒
    /// `BUDDY_SWITCH_HOME=D:\CustomerA\portable` 时，该目录下的错误路径不会被抹掉。
    #[test]
    fn sanitize_roots_include_configured_data_dir() {
        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-diagnostics-roots-")
            .tempdir()
            .expect("建临时目录");
        // `HomeOverrideGuard::set()` 内部已经持有 env 锁，外面不要再 `env_lock()`（会自锁）。
        let _guard = crate::modules::config::HomeOverrideGuard::set(dir.path());

        let roots = sanitize_roots();
        assert!(
            roots.contains(&crate::modules::config::home_dir()),
            "必须包含 BUDDY_SWITCH_HOME：{roots:?}"
        );
        assert!(
            roots.contains(&crate::modules::config::store_dir()),
            "必须包含实际数据目录：{roots:?}"
        );
    }

    /// 剥离是**递归**的：嵌套在数组 / 对象里的凭据同样拿不到。
    #[test]
    fn scrub_removes_nested_credentials() {
        let mut value = json!({
            "outer": { "access_token": "A", "keep": 1 },
            "list": [{ "jwt": "J", "keep": 2 }, { "refreshToken": "R" }],
        });
        scrub_credentials(&mut value);
        assert_eq!(
            contains_credential_key(&value.to_string()),
            None,
            "嵌套凭据未被剥离：{value}"
        );
        assert_eq!(value["outer"]["keep"], json!(1), "非敏感字段须保留");
        assert_eq!(value["list"][0]["keep"], json!(2), "非敏感字段须保留");
    }
}
