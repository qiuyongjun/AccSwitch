//! P12 · 业务请求转发的**路径白名单**（本地路由路线）。
//!
//! ## 为什么需要白名单
//!
//! 「本地路由」下，客户端把 **base URL** 指向本机网关（明文 `http`），
//! 于是**网关会收到本该发给上游的业务请求**。网关**只应转发已知的业务路径**，
//! 其余一律**明确拒绝**（404）—— **不静默、不猜测**。
//!
//! ## ★ 与 cc-switch「最小侵入」同精神
//!
//! cc-switch 只替换目标工具配置里的**关键字段**（endpoint/key/model），其余原样保留。
//! 本白名单同源：**只转发列出的路径前缀**，其它路径**不碰**。
//!
//! ## ★ 绝不劫持（D29 红线，不变）
//!
//! 本模块**只做「路径是否在册」的判定** —— **没有任何** hosts / DNS / 透明代理写路径。
//! 网关是**客户端自愿指向**的本地服务，不是系统级拦截。
//!
//! ## 已知范围（实测）
//!
//! 前缀取自本仓既有的业务 API 常量（`config.rs`）：
//! `CHECKIN_API_PREFIX` = `/v2/billing/meter`、`TRAVEL_API_PREFIX` = `/activity/growth/buddy/travel`，
//! 外加 WorkBuddy 业务域基址下的 `/v2/plugin`（`WORKBUDDY_API_PREFIX`）。

/// 允许转发的**业务路径前缀**（**顺序即 UI 展示顺序**）。
///
/// ⚠️ 加新前缀 = 在**本表**加一行 + 在面板白名单表里同步（面板从后端读，故只改这里）。
pub const BIZ_PATH_PREFIXES: &[&str] = &[
    // 签到 / 积分计量（`config.rs` 的 `CHECKIN_API_PREFIX`）。
    "/v2/billing/",
    // 业务插件接口（`config.rs` 的 `WORKBUDDY_API_PREFIX`）。
    "/v2/plugin/",
    // 自动旅行（`config.rs` 的 `TRAVEL_API_PREFIX` 的域内前缀）。
    "/activity/",
];

/// 百分号解码的**最大层数**。
///
/// RFC 3986 只允许一次编码，但「编两次」是绕过前缀检查的经典手法：
/// `%252e` 解一层是 `%2e`、再解一层才是 `.`。本仓的判定发生在 `uri.path()`
/// （仍是原始编码形态），而下游的 HTTP 客户端会把 `%2e%2e` 归一化成 `..` 并解析掉
/// 点段 —— 只查原始串等于**没查**。故这里解到不动点为止。
const MAX_DECODE_LAYERS: usize = 4;

/// 该路径是否在**业务白名单**内（**fail-closed**：不在册即 `false`）。
///
/// ⚠️ 判据是**前缀匹配**且**要求路径以 `/` 开头** —— 空串、相对路径、
/// 带 `..` 的穿越尝试一律 `false`。
///
/// ★ **每解一层编码就复检一次**（2026-12-09 安全修复）：`/v2/billing/%252e%252e/admin`
/// 原始串不含 `..`，能过朴素的前缀检查，但下游归一化后实际请求的是 `/admin`，
/// 且**携带账号凭据**。所以判据不是「原始串看起来干净」，而是
/// **「无论解几层，解出来的每一层都干净」**；解不动点后仍要满足前缀。
pub fn is_allowed_path(path: &str) -> bool {
    let mut current = path.to_string();
    for _ in 0..MAX_DECODE_LAYERS {
        if !is_plain_path(&current) {
            return false;
        }
        match percent_decode(&current) {
            // 非法转义 / 非 UTF-8 ⇒ 说不清它最终会变成什么，一律拒绝。
            None => return false,
            Some(next) => {
                if next == current {
                    return BIZ_PATH_PREFIXES
                        .iter()
                        .any(|prefix| current.starts_with(prefix));
                }
                current = next;
            }
        }
    }
    // 解了 4 层还在变：构造性嵌套编码，拒绝（正常业务路径不存在这种形态）。
    false
}

/// 单层字符串的**结构**检查（编码已解开的那一层）。
///
/// 拒绝任何穿越尝试（`..` / `//` / `\`）与控制字符 —— 白名单是「确知安全」的清单，
/// 不该靠下游归一化兜底。`\` 也要拒：部分解析器把它当 `/`（Windows 路径语义）。
///
/// ⚠️ `?` / `#` 同样拒绝（2026-12-20 审查）：路径经 axum 解码后会被拼进上游 URL，
/// 未拒时 `%3F` / `%23` 解码出的分隔符能把「白名单内的前缀」变成任意 query / fragment
/// （真实业务路径只含路径段，查询串走单独的 `RawQuery` 透传）。
fn is_plain_path(path: &str) -> bool {
    if !path.starts_with('/') {
        return false;
    }
    if path.contains("..")
        || path.contains("//")
        || path.contains('\\')
        || path.contains('?')
        || path.contains('#')
    {
        return false;
    }
    !path.chars().any(char::is_control)
}

/// 解开**一层**百分号编码；非法转义或解码后不是合法 UTF-8 ⇒ `None`。
fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = hex_value(*bytes.get(index + 1)?)?;
            let low = hex_value(*bytes.get(index + 2)?)?;
            out.push((high << 4) | low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_known_business_paths() {
        assert!(is_allowed_path("/v2/billing/meter/daily-checkin"));
        assert!(is_allowed_path("/v2/plugin/user/credits"));
        assert!(is_allowed_path("/activity/growth/buddy/travel/status"));
    }

    #[test]
    fn rejects_unknown_paths_fail_closed() {
        assert!(
            !is_allowed_path("/v2/chat/completions"),
            "LLM 路径不走业务白名单"
        );
        assert!(!is_allowed_path("/admin/secret"));
        assert!(!is_allowed_path(""), "空路径必须拒绝");
        assert!(!is_allowed_path("v2/billing/meter"), "相对路径必须拒绝");
    }

    #[test]
    fn rejects_traversal_attempts() {
        assert!(!is_allowed_path("/v2/billing/../../etc/passwd"));
        assert!(
            !is_allowed_path("/v2//billing/meter"),
            "双斜杠必须拒绝（不靠归一化兜底）"
        );
        assert!(
            !is_allowed_path("/v2/billing/meter\\..\\admin"),
            "反斜杠必须拒绝"
        );
    }

    /// ★ 2026-12-09 安全修复：**编码后的穿越**必须与明文穿越同等拒绝。
    ///
    /// 可证伪：把 `is_allowed_path` 退回「只查原始串」，本用例整组变红 ——
    /// 原始串里没有 `..`，朴素前缀检查会放行，而下游归一化后实际打的是 `/admin`。
    #[test]
    fn rejects_percent_encoded_traversal() {
        // 单层编码：`%2e%2e` = `..`
        assert!(!is_allowed_path("/v2/billing/%2e%2e/%2e%2e/admin"));
        assert!(
            !is_allowed_path("/v2/billing/%2E%2E/admin"),
            "大写十六进制同样拒绝"
        );
        // 双层编码：解一层还剩 `%2e`，只解一次的实现会漏
        assert!(!is_allowed_path("/v2/billing/%252e%252e/%252e%252e/admin"));
        // 编码斜杠拼出的双斜杠 / 绝对路径
        assert!(!is_allowed_path("/v2/plugin/%2f%2fadmin"));
        assert!(!is_allowed_path("/v2/billing/meter%2f%2e%2e%2fadmin"));
        // 编码反斜杠
        assert!(!is_allowed_path("/v2/billing/%5c..%5cadmin"));
    }

    /// 合法路径即使带编码也照常放行（不能为了防穿越把正常业务打死）。
    #[test]
    fn allows_encoded_but_harmless_paths() {
        assert!(is_allowed_path("/v2/plugin/user/%E4%B8%AD%E6%96%87"));
        assert!(is_allowed_path("/v2/billing/meter/daily-checkin%20retry"));
    }

    /// ★ 编码后的 `?` / `#` 也必须拒绝：解码后它们会成为上游 URL 的查询串 / 片段分隔符，
    /// 把「白名单前缀内的路径」变成另一条请求（2026-12-20 审查）。
    #[test]
    fn rejects_encoded_query_and_fragment_delimiters() {
        assert!(!is_allowed_path("/activity/growth/heatmap%3Ffoo=bar"));
        assert!(!is_allowed_path("/activity/growth/heatmap%23frag"));
        assert!(!is_allowed_path("/v2/billing/%253Fencoded-twice"));
        assert!(
            !is_allowed_path("/v2/plugin/x?raw-query"),
            "未编码的 ? 也不该出现在路径里（查询串走单独的 RawQuery 透传）"
        );
    }

    /// 非法转义一律 fail-closed（说不清它最终会变成什么，就不放行）。
    #[test]
    fn rejects_malformed_escapes() {
        assert!(!is_allowed_path("/v2/billing/100%"));
        assert!(!is_allowed_path("/v2/billing/%zz"));
        assert!(!is_allowed_path("/v2/billing/%2"));
    }
}
