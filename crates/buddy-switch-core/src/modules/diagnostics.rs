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
    let mut roots = vec![config::home_dir(), config::store_dir()];
    if let Some(home) = dirs::home_dir() {
        roots.push(home);
    }
    roots.retain(|path| !path.as_os_str().is_empty());
    // 长路径先替换：先抹 `…/portable` 才不会留下 `D:\…` 残片。
    roots.sort_by_key(|path| std::cmp::Reverse(path.as_os_str().len()));
    roots.dedup();
    roots
}

/// 单行脱敏 + 截断：去掉换行、脱敏凭据（值 + 字段名）、把路径根替换为 `~`、限制字符数。
fn sanitize_error_line(scope: &str, message: &str, roots: &[std::path::PathBuf]) -> String {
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
    truncate_chars(&scrub_error_text(&body), MAX_ERROR_LINE_CHARS)
}

/// 字段名脱敏后的中性标记（唯一写法，测试按它断言）。
const CREDENTIAL_FIELD_MASK: &str = "[已隐去凭据字段]";

/// 凭据字段名之后的形态。
enum CredentialTail {
    /// 赋值且值可**可靠界定**：抹掉 `[value_start, value_end)`。
    Range(usize, usize),
    /// 只是被提及（后面不是 `=` / `:`）—— 没有附带值。
    NotAssigned,
    /// 是赋值形态，但值无法可靠界定（引号未闭合等）。
    Unresolved,
}

/// 诊断包出站脱敏：**值**与**字段名**一起处理（2026-12-09 复核 P1）。
///
/// 规则（顺序即优先级）：
/// 1. 能可靠界定值 ⇒ 值 → `<redacted>`、字段名 → 中性标记；
/// 2. 只是被提及（后面不是赋值）⇒ 只隐藏字段名；
/// 3. 是赋值但值无法可靠界定（引号未闭合等）⇒ 保留**规范键名**（不是原文大小写，
///    确保区分大小写的最终扫描一定命中），让 `export_diagnostic` 拒绝导出 ——
///    fail-closed，绝不漏令牌。
///
/// 为什么不能只隐藏字段名：运行日志的 `redact` 只覆盖自己的参数名表，
/// `personal_token` / camelCase 变体的**值**会原样留在日志里；字段名一遮，
/// 最终扫描就再也发现不了它（2026-12-09 复核 P1 的真实复现）。
fn scrub_error_text(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;

    loop {
        // 在所有凭据键的出现位置里取**最靠前**的一个（左侧需为边界）。
        // 同时带上**规范键名**：Unresolved 时要用它保证最终扫描（区分大小写）一定能命中。
        let mut best: Option<(usize, usize, &'static str, CredentialTail)> = None;
        for &key in CREDENTIAL_KEYS {
            let needle = key.to_ascii_lowercase();
            let mut search = cursor;
            while let Some(found) = lower[search..].find(needle.as_str()) {
                let start = search + found;
                let end = start + needle.len();
                search = end;
                // 左侧边界：`my_access_token=` 不是 `access_token=`。
                if start > 0 {
                    let prev = lower.as_bytes()[start - 1];
                    if prev.is_ascii_alphanumeric() || prev == b'_' {
                        continue;
                    }
                }
                if best
                    .as_ref()
                    .map(|(current, _, _, _)| start < *current)
                    .unwrap_or(true)
                {
                    best = Some((start, end, key, credential_tail(text, end)));
                }
            }
        }

        let Some((key_start, key_end, canonical_key, tail)) = best else {
            out.push_str(&text[cursor..]);
            return out;
        };
        out.push_str(&text[cursor..key_start]);
        match tail {
            CredentialTail::Range(value_start, value_end) if value_end > value_start => {
                out.push_str(CREDENTIAL_FIELD_MASK);
                out.push_str(&text[key_end..value_start]);
                out.push_str(runtime_log::REDACTED);
                cursor = value_end;
            }
            // 空值 / 只是被提及：没有可泄露的值，字段名照常隐藏。
            CredentialTail::Range(..) | CredentialTail::NotAssigned => {
                out.push_str(CREDENTIAL_FIELD_MASK);
                cursor = key_end;
            }
            // ★ fail-closed：无法可靠界定值 ⇒ 保留**规范键名**，让最终扫描拒绝导出。
            //   不能原样保留原文大小写：`contains_credential_key` 区分大小写，
            //   `PERSONAL_TOKEN` 会绕过拒绝导出的保护（2026-12-09 复核 P1）。
            CredentialTail::Unresolved => {
                out.push_str(canonical_key);
                cursor = key_end;
            }
        }
    }
}

/// 从字段名末尾开始识别赋值形态，返回值的处理方式。
///
/// 支持完整 ASCII 空白（含**制表符**）、普通引号，以及 Debug 转储里**整体转义**的
/// `\"…\"`（结构引号前多一个反斜杠）；转义层次无法可靠解析时判
/// [`CredentialTail::Unresolved`]，由最终扫描拒绝导出。
fn credential_tail(text: &str, from: usize) -> CredentialTail {
    let bytes = text.as_bytes();
    let mut index = from;
    // 跳过字段名后的结构噪音：空白、引号，以及整体转义后的 `\"`。
    loop {
        if index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        } else if index + 1 < bytes.len()
            && bytes[index] == b'\\'
            && matches!(bytes[index + 1], b'"' | b'\'')
        {
            index += 2;
        } else if index < bytes.len() && matches!(bytes[index], b'"' | b'\'') {
            index += 1;
        } else {
            break;
        }
    }
    if index >= bytes.len() {
        // 字段名后没有内容：只是被提及。
        return CredentialTail::NotAssigned;
    }
    if !matches!(bytes[index], b'=' | b':') {
        // ★ 后跟反斜杠 = 更深的转义层次，无法归类 ⇒ **拒绝导出**，
        //   不能退回 NotAssigned 只隐藏字段名（那会把值留下，2026-12-09 复核 P1）。
        //   普通正文里的「字段名 + 文字」（如「personal_token 缺失」）仍是 NotAssigned。
        return if bytes[index] == b'\\' {
            CredentialTail::Unresolved
        } else {
            CredentialTail::NotAssigned
        };
    }
    let mut value_start = index + 1;
    // ★ 完整空白：制表符也是合法 JSON 空白，漏掉它就会把值原样留下。
    while value_start < bytes.len() && bytes[value_start].is_ascii_whitespace() {
        value_start += 1;
    }
    if value_start >= bytes.len() {
        // `personal_token=` 后没有内容：没有可泄露的值。
        return CredentialTail::NotAssigned;
    }
    match bytes[value_start] {
        // ★ 整体转义的引号值：`\"pt-…\"`。闭合候选后面必须紧跟结构分隔符；
        //   否则可能是更深的转义 / 值内转义引号，判不可靠。
        b'\\'
            if value_start + 1 < bytes.len() && matches!(bytes[value_start + 1], b'"' | b'\'') =>
        {
            let quote = bytes[value_start + 1];
            let inner_start = value_start + 2;
            let mut scan = inner_start;
            while scan < bytes.len() {
                if bytes[scan] == b'\\' {
                    if scan + 1 < bytes.len() && bytes[scan + 1] == quote {
                        return close_quoted_value(inner_start, scan, scan + 2, bytes);
                    }
                    scan += 2; // 其它转义字符
                } else if bytes[scan] == quote {
                    return close_quoted_value(inner_start, scan, scan + 1, bytes);
                } else {
                    scan += 1;
                }
            }
            CredentialTail::Unresolved
        }
        // 普通引号包裹：抹引号内内容、保留配对引号；`\"` 这类转义不提前终止。
        quote @ (b'"' | b'\'') => {
            let inner_start = value_start + 1;
            let mut scan = inner_start;
            while scan < bytes.len() {
                match bytes[scan] {
                    b'\\' => scan += 2, // 跳过转义字符
                    byte if byte == quote => {
                        return close_quoted_value(inner_start, scan, scan + 1, bytes);
                    }
                    _ => scan += 1,
                }
            }
            // 引号未闭合：无法可靠界定到哪里结束 ⇒ 交给最终扫描拒绝导出。
            CredentialTail::Unresolved
        }
        // 裸值 / 结构化值（Debug 的 `Some(...)`、JSON 数组 / 对象）：
        // 必须整体界定，不能停在第一个引号（2026-12-09 复核 P1）。
        _ => parse_bare_value(text, value_start),
    }
}

/// 裸值 / 结构化值的界定。
///
/// - 普通裸值：抹到空白或结构分隔符为止；
/// - 以开括号开头（JSON 数组 / 对象）或「标识符 + 开括号」（`Some(...)` /
///   `Account {...}`）：找到配平闭括号，**整段**抹掉 —— 只擦前缀会把内部令牌留下；
/// - 括号不配平 / 裸值里出现转义：无法可靠界定 ⇒ [`CredentialTail::Unresolved`]，
///   由最终扫描拒绝导出。
fn parse_bare_value(text: &str, value_start: usize) -> CredentialTail {
    let bytes = text.as_bytes();
    if matches!(bytes[value_start], b'(' | b'[' | b'{') {
        return structured_range(bytes, value_start, value_start);
    }
    let mut index = value_start;
    while index < bytes.len() {
        match bytes[index] {
            b'(' | b'[' | b'{' => return structured_range(bytes, value_start, index),
            byte if byte.is_ascii_whitespace() => {
                // `Some (...)` / `Account {...}`：标识符与开括号之间允许空白。
                let mut look = index;
                while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                    look += 1;
                }
                if look < bytes.len() && matches!(bytes[look], b'(' | b'[' | b'{') {
                    return structured_range(bytes, value_start, look);
                }
                return CredentialTail::Range(value_start, index);
            }
            byte if matches!(byte, b'&' | b'"' | b'\'' | b',' | b';' | b'}' | b']' | b')') => {
                return CredentialTail::Range(value_start, index);
            }
            // 裸值里出现转义：无法可靠界定到哪里结束 ⇒ 拒绝导出。
            b'\\' => return CredentialTail::Unresolved,
            _ => index += 1,
        }
    }
    CredentialTail::Range(value_start, bytes.len())
}

/// 从 `open` 处的开括号开始找配平的闭括号，返回**包含整个结构**的值区间。
///
/// 括号配对跳过引号字符串（含 `\` 转义）；任何不配平都判 `Unresolved`。
fn structured_range(bytes: &[u8], value_start: usize, open: usize) -> CredentialTail {
    let mut stack: Vec<u8> = Vec::new();
    let mut index = open;
    while index < bytes.len() {
        match bytes[index] {
            // 引号字符串：跳过内部内容（转义不参与括号配对）。
            quote @ (b'"' | b'\'') => {
                index += 1;
                while index < bytes.len() {
                    match bytes[index] {
                        b'\\' => index += 2,
                        byte if byte == quote => {
                            index += 1;
                            break;
                        }
                        _ => index += 1,
                    }
                }
            }
            b'(' | b'[' | b'{' => {
                stack.push(bytes[index]);
                index += 1;
            }
            b')' | b']' | b'}' => {
                let expected = match bytes[index] {
                    b')' => b'(',
                    b']' => b'[',
                    _ => b'{',
                };
                if stack.pop() != Some(expected) {
                    return CredentialTail::Unresolved;
                }
                index += 1;
                if stack.is_empty() {
                    return CredentialTail::Range(value_start, index);
                }
            }
            _ => index += 1,
        }
    }
    CredentialTail::Unresolved
}

/// 引号值的闭合判定：闭合位置之后必须是结构分隔符 / 行尾，否则不可靠。
///
/// 反例：整体转义的字符串里，值内的 `\"` 会被误当成闭合引号 —— 闭合后若还有
/// 普通字符（令牌剩余部分），说明这个引号不是结构边界，必须拒绝导出。
fn close_quoted_value(
    inner_start: usize,
    inner_end: usize,
    after_close: usize,
    bytes: &[u8],
) -> CredentialTail {
    let closed = after_close >= bytes.len() || is_value_delimiter(bytes[after_close]);
    if closed {
        CredentialTail::Range(inner_start, inner_end)
    } else {
        CredentialTail::Unresolved
    }
}

/// 值之后允许出现的结构分隔符（闭合引号 / 裸值的边界）。
fn is_value_delimiter(byte: u8) -> bool {
    byte.is_ascii_whitespace()
        || matches!(byte, b'&' | b'"' | b'\'' | b',' | b';' | b'}' | b']' | b')')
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

    /// ★ 2026-12-09 复核 P2：错误摘要里的**凭据字段名**必须被抹掉，同时保留失败原因。
    ///
    /// 反例（改坏会红）：去掉 `scrub_error_text` 的字段名处理 ⇒ 摘要含 `access_token`，
    /// `contains_credential_key` 命中。
    #[test]
    fn error_summary_scrubs_credential_field_names() {
        let line = sanitize_error_line(
            "switch",
            "写入失败 access_token=<redacted> refresh_token=<redacted> jwt=<redacted>",
            &[],
        );
        assert_eq!(
            contains_credential_key(&line),
            None,
            "已脱敏日志的字段名不得进入摘要：{line}"
        );
        assert!(
            line.contains("写入失败"),
            "非敏感信息必须保留（诊断价值）：{line}"
        );
        assert!(line.contains("<redacted>"), "值脱敏标记应保留：{line}");
    }

    /// ★ 2026-12-09 复核 P1：**值必须先脱敏** —— 只抹字段名会把令牌原样留下
    /// （`personal_token=pt-…` → `[已隐去凭据字段]=pt-…`，且能通过最终扫描）。
    ///
    /// 覆盖运行日志漏掉的名称：`personal_token`（下划线前边界不命中）与 camelCase。
    #[test]
    fn error_summary_scrubs_credential_values_before_hiding_field_names() {
        let line = sanitize_error_line(
            "test",
            r#"请求失败 personal_token=pt-live-123 refreshToken=rt-live-456 accessToken=at-live-789 "access_token":"json-secret""#,
            &[],
        );
        for secret in ["pt-live-123", "rt-live-456", "at-live-789", "json-secret"] {
            assert!(
                !line.contains(secret),
                "凭据值 {secret} 不得进入摘要：{line}"
            );
        }
        assert_eq!(
            contains_credential_key(&line),
            None,
            "字段名也必须抹掉：{line}"
        );
        assert!(line.contains("请求失败"), "非敏感信息必须保留：{line}");
    }

    /// ★ 2026-12-09 复核 P1：**制表符与转义**不得让值脱敏漏掉。
    ///
    /// 真实形态：合法 JSON 里冒号后可以跟 `\t`（`{"personal_token":\t"pt-…"}`），
    /// 只跳过普通空格会把令牌原样留下；引号内的 `\"` 也不能提前终止扫描。
    ///
    /// 反例：把 `credential_tail` 的空白判据退回 `== b' '` ⇒ 第一条断言变红。
    #[test]
    fn error_summary_scrubs_credential_values_with_tabs_and_escapes() {
        let line = sanitize_error_line(
            "test",
            "{\"personal_token\":\t\"pt-tab-secret\", \"refreshToken\": \"rt-esc\\\"secret\"}",
            &[],
        );
        for secret in ["pt-tab-secret", "rt-esc"] {
            assert!(
                !line.contains(secret),
                "凭据值 {secret} 不得进入摘要：{line}"
            );
        }
        assert_eq!(
            contains_credential_key(&line),
            None,
            "字段名也必须抹掉：{line}"
        );
        assert!(line.contains("{"), "非敏感结构应保留：{line}");
    }

    /// ★ 2026-12-09 复核 P1：值无法可靠界定（引号未闭合）时，**保留字段名**让最终
    /// 全文扫描拒绝导出 —— 宁可整份诊断包导不出，也不能把未知内容带出去（fail-closed）。
    ///
    /// 反例：把 `CredentialTail::Unresolved` 也当成「隐藏字段名」处理 ⇒ 摘要里只剩
    /// 无法识别的明文，`contains_credential_key` 不再命中，本用例变红。
    #[test]
    fn unparseable_credential_value_keeps_export_blocked() {
        let line = sanitize_error_line("test", "personal_token:\"pt-unterminated", &[]);
        assert!(
            contains_credential_key(&line).is_some(),
            "无法可靠脱敏时必须保留字段名，由最终扫描拒绝导出：{line}"
        );
    }

    /// ★ 2026-12-09 复核 P1：Debug 转储里**整体转义**的 JSON
    /// （`\"personal_token\":\"pt-…\"`）必须照常脱敏，不能因反斜杠退回「只是提及」。
    ///
    /// 反例：`credential_tail` 不识别结构引号前的 `\` ⇒ NotAssigned ⇒ 只隐藏字段名、
    /// 令牌原样留下，本用例第一条断言变红。
    #[test]
    fn error_summary_scrubs_whole_escaped_json_credentials() {
        let line = sanitize_error_line(
            "test",
            r#"请求失败 body={\"personal_token\":\"pt-escaped-secret\",\"region\":\"cn\"}"#,
            &[],
        );
        assert!(
            !line.contains("pt-escaped-secret"),
            "整体转义的令牌不得留下：{line}"
        );
        assert_eq!(
            contains_credential_key(&line),
            None,
            "字段名也必须抹掉：{line}"
        );
        assert!(line.contains("region"), "非敏感字段应保留：{line}");
    }

    /// ★ 2026-12-09 复核 P1：无法解析时保留的必须是**规范键名**。
    ///
    /// 最终扫描 `contains_credential_key` 区分大小写：若原样保留用户的 `PERSONAL_TOKEN`，
    /// 拒绝导出的保护会被绕过，明文令牌照样进诊断包。反例：Unresolved 分支回退成
    /// `&text[key_start..key_end]` ⇒ 本用例变红。
    #[test]
    fn unresolved_uppercase_credential_still_blocks_export() {
        let line = sanitize_error_line("test", "PERSONAL_TOKEN:\"pt-unterminated", &[]);
        assert!(
            line.contains("personal_token"),
            "必须以规范键名保留（最终扫描区分大小写）：{line}"
        );
        assert!(
            contains_credential_key(&line).is_some(),
            "大写字段名同样必须阻止导出：{line}"
        );
    }

    /// ★ 2026-12-09 复核 P1：结构化 / 包装值必须**整体**脱敏。
    ///
    /// Debug 的 `Some("pt-…")`、JSON 数组、JSON 对象都在此列：只擦掉包装前缀
    /// （`Some(` 或 `[` / `{` 之前）会让内部令牌原样留下，而字段名已被隐藏、
    /// 最终扫描放行。反例：`parse_bare_value` 退回「停在第一个引号」⇒ 本用例变红。
    #[test]
    fn error_summary_scrubs_wrapped_and_structured_credential_values() {
        let line = sanitize_error_line(
            "test",
            r#"A personal_token: Some("pt-wrapped") B refreshToken: ["rt-array","x"] C accessToken: {"token":"at-object"} D"#,
            &[],
        );
        for secret in ["pt-wrapped", "rt-array", "at-object"] {
            assert!(
                !line.contains(secret),
                "结构化凭据值 {secret} 不得留下：{line}"
            );
        }
        assert_eq!(
            contains_credential_key(&line),
            None,
            "字段名也必须抹掉：{line}"
        );
        assert!(
            line.contains("A ") && line.contains(" D"),
            "非敏感文本应保留：{line}"
        );
    }

    /// ★ 结构化值括号不配平 ⇒ 无法可靠界定 ⇒ 保留规范键名让最终扫描拒绝导出。
    #[test]
    fn unparseable_structured_credential_keeps_export_blocked() {
        let line = sanitize_error_line("test", "personal_token: Some(\"pt-unclosed\"", &[]);
        assert!(
            contains_credential_key(&line).is_some(),
            "括号不配平时必须拒绝导出：{line}"
        );
    }

    /// ★ 端到端：近期 ERROR 日志含 `access_token=<redacted>` 时，诊断包仍可导出，
    /// 且产出的全文仍然 0 命中凭据键（最终安全校验不放宽）。
    ///
    /// 反例：去掉摘要层的字段名剥离 ⇒ `export_diagnostic` 返回
    /// 「诊断包包含疑似凭据字段…」而不是 `Ok`。
    #[test]
    fn export_diagnostic_survives_redacted_credential_field_names() {
        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-diagnostics-redacted-")
            .tempdir()
            .expect("建临时目录");
        let _guard = crate::modules::config::HomeOverrideGuard::set(dir.path());
        let _ = runtime_log::clear();

        // 运行日志写入时会做值脱敏，但**保留字段名** —— 这正是此前导不出的形态。
        runtime_log::error(
            "test",
            "写入失败 access_token=<redacted> refresh_token=<redacted>",
        );

        let text = export_diagnostic().expect("已脱敏字段名不得阻止诊断包导出");
        assert_eq!(
            contains_credential_key(&text),
            None,
            "诊断包全文不得出现凭据键：{text}"
        );
        assert!(text.contains("写入失败"), "失败原因本身必须保留：{text}");
    }

    /// ★ 端到端（复核 P1 的原始复现）：ERROR 日志里合法 JSON 的
    /// `"personal_token":\t"pt-…"`（冒号后是**制表符**）必须被脱敏，
    /// 诊断包可正常导出且全文既无令牌、也无凭据键。
    ///
    /// 反例：`credential_tail` 只跳过普通空格 ⇒ 令牌原样进入诊断包，本用例变红。
    #[test]
    fn export_diagnostic_scrubs_tab_separated_credential_values() {
        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-diagnostics-tab-")
            .tempdir()
            .expect("建临时目录");
        let _guard = crate::modules::config::HomeOverrideGuard::set(dir.path());
        let _ = runtime_log::clear();

        runtime_log::error(
            "test",
            "JSON 解析失败：{\"personal_token\":\t\"pt-live-tab-secret\"}",
        );

        let text = export_diagnostic().expect("制表符分隔的凭据值不得阻止导出");
        assert!(
            !text.contains("pt-live-tab-secret"),
            "令牌不得进入诊断包：{text}"
        );
        assert_eq!(
            contains_credential_key(&text),
            None,
            "诊断包全文不得出现凭据键：{text}"
        );
    }

    /// ★ 端到端（复核 P1 的原始复现）：Debug 转储里**整体转义**的 JSON
    /// （`\"personal_token\":\"pt-…\"`）必须被脱敏，诊断包可导出且全文无令牌。
    ///
    /// 反例：结构引号前的 `\` 不被识别 ⇒ 令牌原样进入诊断包，本用例变红。
    #[test]
    fn export_diagnostic_scrubs_whole_escaped_json_credentials() {
        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-diagnostics-escaped-")
            .tempdir()
            .expect("建临时目录");
        let _guard = crate::modules::config::HomeOverrideGuard::set(dir.path());
        let _ = runtime_log::clear();

        runtime_log::error(
            "test",
            r#"请求失败 body={\"personal_token\":\"pt-escaped-live\",\"region\":\"cn\"}"#,
        );

        let text = export_diagnostic().expect("整体转义的凭据值不得阻止导出");
        assert!(
            !text.contains("pt-escaped-live"),
            "令牌不得进入诊断包：{text}"
        );
        assert_eq!(
            contains_credential_key(&text),
            None,
            "诊断包全文不得出现凭据键：{text}"
        );
    }

    /// ★ 端到端（复核 P1 的原始复现）：Debug 包装值 `personal_token: Some("pt-…")`
    /// 必须整体脱敏，诊断包可导出且全文无令牌。
    ///
    /// 反例：只擦 `Some(` 前缀 ⇒ 令牌原样进入诊断包，本用例变红。
    #[test]
    fn export_diagnostic_scrubs_wrapped_credential_values() {
        let dir = tempfile::Builder::new()
            .prefix("buddy-switch-diagnostics-wrapped-")
            .tempdir()
            .expect("建临时目录");
        let _guard = crate::modules::config::HomeOverrideGuard::set(dir.path());
        let _ = runtime_log::clear();

        runtime_log::error(
            "test",
            r#"解析失败 personal_token: Some("pt-wrapped-live")"#,
        );

        let text = export_diagnostic().expect("包装值里的令牌不得阻止导出");
        assert!(
            !text.contains("pt-wrapped-live"),
            "令牌不得进入诊断包：{text}"
        );
        assert_eq!(
            contains_credential_key(&text),
            None,
            "诊断包全文不得出现凭据键：{text}"
        );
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
