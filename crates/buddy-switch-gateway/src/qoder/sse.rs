//! Qoder 信封流 → 下游帧：**SSE 转发**（逐帧解包）与**聚合**（非流式）。
//!
//! ## 上游帧形态（见 `core::modules::qoder::api::unwrap_envelope_line`）
//!
//! ```text
//! data:{"headers":{…},"body":"<内层 OpenAI chunk>","statusCodeValue":200}
//! data:{"body":"[DONE]"}
//! event:finish{…}   ← 计时元数据（忽略）
//! ```
//!
//! ## 两条硬约束（与 Trae / WorkBuddy 两侧同一条纪律）
//!
//! 1. **绝不悬挂连接**：无论上游正常结束、中途断流、还是报错，都必须补发
//!    `data: [DONE]` —— VS Code 系客户端会一直等到它为止。
//!    但「补 [DONE]」不等于「把失败伪装成正常结束」：上游**读取失败**会先发一条
//!    `error` 帧（`type = "transport_error"`）再补 `[DONE]`，否则非流式聚合会把
//!    截断的回答当成成功返回（评审 P2，2026-12-07）。
//! 2. **`stream: false` 也走上游的流式**：上游只有 SSE 端点；非流式请求由
//!    [`aggregate`] 在本地折叠成单个 `chat.completion`。

use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use axum::body::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::{json, Map, Value};

use buddy_switch_core::modules::qoder::api::{self, ChatFrame};

/// 一行是否含 `[DONE]` 哨兵（转发层不需要精确判断，聚合层走结构化解包）。
fn process_line(line: &str) -> (Vec<Bytes>, bool) {
    match api::unwrap_envelope_line(line) {
        ChatFrame::Skip => (Vec::new(), false),
        ChatFrame::Chunk(cleaned) => (vec![Bytes::from(format!("data: {cleaned}\n\n"))], false),
        ChatFrame::Done => (Vec::new(), true),
        ChatFrame::UpstreamError { status, detail } => {
            /* 错误帧带**可操作信息**（状态码 + 上游详情）再收尾 —— 只补 [DONE] 会让
            客户端把「上游 429」显示成「回答就这么短」。

            ★ 排队（`10605` / `isQueued`）必须单独措辞 + 429：上游把它塞在 403 信封里，
            原样报「上游错误（HTTP 403）」会让人以为账号/凭据出了问题（实测真机就是
            403 + `{"code":"10605","isQueued":true}`）。 */
            let queued = super::pool::queue_signal(&detail);
            // ⚠️ 缺口（2026-11-02）：上游此处还有 `super::risk::note_queued()`，把排队
            //   计入 `/health` 的风控遥测（`risk.{queued,rateLimited,rejected}`）。
            //   `risk` 模块属上游 4dc3a0b，本分支未移植 ⇒ 这里不计。
            let frame = if queued {
                json!({
                    "error": {
                        "message": super::pool::queue_message(&detail),
                        "type": "upstream_queued",
                        "code": 429,
                    }
                })
            } else {
                json!({
                    "error": {
                        "message": format!("上游错误（HTTP {status}）：{detail}"),
                        "type": "upstream_error",
                        "code": status,
                    }
                })
            };
            (vec![Bytes::from(format!("data: {frame}\n\n"))], true)
        }
    }
}

/// 把上游字节流适配为**下游 OpenAI SSE 字节流**（逐帧解包 + [DONE] 兜底）。
pub struct QoderOpenAiStream<S> {
    inner: Pin<Box<S>>,
    buffer: Vec<u8>,
    pending: VecDeque<Bytes>,
    upstream_done: bool,
    done_sent: bool,
    terminated: bool,
}

impl<S> QoderOpenAiStream<S> {
    pub fn new(inner: S) -> Self {
        Self {
            inner: Box::pin(inner),
            buffer: Vec::new(),
            pending: VecDeque::new(),
            upstream_done: false,
            done_sent: false,
            terminated: false,
        }
    }

    fn drain_lines(&mut self) {
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let text = String::from_utf8_lossy(&line);
            let (frames, done) = process_line(&text);
            self.pending.extend(frames);
            if done {
                self.upstream_done = true;
            }
        }
    }

    fn push_done(&mut self) {
        if !self.done_sent {
            self.pending
                .push_back(Bytes::from_static(b"data: [DONE]\n\n"));
            self.done_sent = true;
        }
    }
}

impl<S, E> Stream for QoderOpenAiStream<S>
where
    S: Stream<Item = Result<Bytes, E>>,
    E: std::fmt::Debug,
{
    type Item = Result<Bytes, io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if let Some(frame) = this.pending.pop_front() {
                return Poll::Ready(Some(Ok(frame)));
            }
            if this.terminated {
                return Poll::Ready(None);
            }
            if this.upstream_done {
                this.push_done();
                this.terminated = true;
                continue;
            }
            match this.inner.as_mut().poll_next(cx) {
                Poll::Ready(Some(Ok(chunk))) => {
                    this.buffer.extend_from_slice(&chunk);
                    this.drain_lines();
                }
                Poll::Ready(Some(Err(error))) => {
                    /* ★ 传输错误**不得吞掉**（2026-12-07 评审 P2）：只置 `upstream_done`
                    会让聚合层把截断的回答当成正常结束 —— 非流式返回 200 的残缺内容、
                    账本也记 200。统一转成 OpenAI 形状的 `error` 帧（与上游错误帧同形）：
                    · 流式：客户端收到明确的 error 事件（Anthropic / Responses 转换器同源处理）；
                    · 非流式：`aggregate` 置 `upstream_error` ⇒ 路由返回 502；
                    · 账本：`UsageTapStream` 从错误帧取详情 ⇒ 记 502 + 原因。 */
                    let frame = json!({
                        "error": {
                            "message": format!("上游连接中断: {error:?}"),
                            "type": "transport_error",
                            "code": 502,
                        }
                    });
                    this.pending
                        .push_back(Bytes::from(format!("data: {frame}\n\n")));
                    this.upstream_done = true;
                }
                Poll::Ready(None) => {
                    // 上游自然结束：处理残余缓冲（末行可能没有换行）。
                    if !this.buffer.is_empty() {
                        let text = String::from_utf8_lossy(&this.buffer).into_owned();
                        this.buffer.clear();
                        let (frames, done) = process_line(&text);
                        this.pending.extend(frames);
                        if done {
                            this.upstream_done = true;
                        }
                    }
                    if this.upstream_done {
                        this.push_done();
                        this.terminated = true;
                    } else {
                        // 没见到 [DONE] 就断了（或末尾就是最后一帧）——补上，绝不悬挂。
                        this.upstream_done = true;
                    }
                }
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

/// 非流式聚合结果。
#[derive(Debug, Default, Clone)]
pub struct AggregatedChat {
    pub id: Option<String>,
    pub model: Option<String>,
    pub created: Option<i64>,
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<Value>,
    pub finish_reason: String,
    pub usage: Option<Value>,
    /// 上游中途报错时的可读信息（与 `content` 并存时以错误为准）。
    pub upstream_error: Option<String>,
}

/// 把上游信封流折叠成一个 `chat.completion` 数据（与官方客户端语义对齐）。
///
/// - `content` 支持字符串或 parts 数组两种 delta 形态；
/// - `tool_calls` 按 `index` 归并（分片到达的参数做字符串拼接）；
/// - `reasoning_content` 单独收集（不进正文）；
/// - **泄漏回声回读**：上游没给结构化 `tool_calls` 但正文恰好是
///   `[assistant 请求调用工具]` + JSON 数组形态 ⇒ 还原为结构化并清空正文
///   （严格整段识别，见 `core::modules::qoder::api::parse_leaked_tool_calls`）。
pub async fn aggregate<S, E>(
    upstream: S,
    allowed_tool_names: Option<&std::collections::HashSet<String>>,
) -> AggregatedChat
where
    S: Stream<Item = Result<Bytes, E>>,
    E: std::fmt::Debug,
{
    let mut out = AggregatedChat {
        finish_reason: "stop".to_string(),
        ..Default::default()
    };
    let mut tool_map: std::collections::BTreeMap<i64, Map<String, Value>> =
        std::collections::BTreeMap::new();
    let stream = QoderOpenAiStream::new(upstream);
    futures_util::pin_mut!(stream);

    while let Some(item) = stream.next().await {
        let Ok(frame) = item else { break };
        let text = String::from_utf8_lossy(&frame);
        let Some(data) = text.strip_prefix("data: ") else {
            continue;
        };
        let data = data.trim();
        if data == "[DONE]" {
            break;
        }
        let Ok(chunk) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        if let Some(error) = chunk.get("error") {
            out.upstream_error = Some(
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("上游错误")
                    .to_string(),
            );
            continue;
        }
        if let Some(id) = chunk.get("id").and_then(Value::as_str) {
            out.id = Some(id.to_string());
        }
        if let Some(model) = chunk.get("model").and_then(Value::as_str) {
            out.model = Some(model.to_string());
        }
        if let Some(created) = chunk.get("created").and_then(Value::as_i64) {
            out.created = Some(created);
        }
        if let Some(usage) = chunk.get("usage") {
            if !usage.is_null() {
                out.usage = Some(usage.clone());
            }
        }
        let Some(choices) = chunk.get("choices").and_then(Value::as_array) else {
            continue;
        };
        for choice in choices {
            if let Some(delta) = choice.get("delta") {
                match delta.get("content") {
                    Some(Value::String(text)) => out.content.push_str(text),
                    Some(Value::Array(parts)) => {
                        for part in parts {
                            match part {
                                Value::String(text) => out.content.push_str(text),
                                Value::Object(object) => {
                                    if let Some(text) = object.get("text").and_then(Value::as_str) {
                                        out.content.push_str(text);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
                if let Some(reasoning) = delta.get("reasoning_content").and_then(Value::as_str) {
                    out.reasoning.push_str(reasoning);
                }
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let index = call
                            .get("index")
                            .and_then(Value::as_i64)
                            .unwrap_or(tool_map.len() as i64);
                        let entry = tool_map.entry(index).or_insert_with(|| {
                            let mut map = Map::new();
                            map.insert(
                                "id".into(),
                                call.get("id").cloned().unwrap_or_else(|| {
                                    Value::String(format!("call_{}", uuid::Uuid::new_v4().simple()))
                                }),
                            );
                            map.insert(
                                "type".into(),
                                Value::String(
                                    call.get("type")
                                        .and_then(Value::as_str)
                                        .unwrap_or("function")
                                        .to_string(),
                                ),
                            );
                            map.insert("function".into(), json!({"name": "", "arguments": ""}));
                            map
                        });
                        if let Some(id) = call.get("id").and_then(Value::as_str) {
                            entry.insert("id".into(), Value::String(id.to_string()));
                        }
                        if let Some(function) = call.get("function") {
                            let slot = entry
                                .get_mut("function")
                                .and_then(Value::as_object_mut)
                                .expect("function 槽位已在上面建立");
                            if let Some(name) = function.get("name").and_then(Value::as_str) {
                                let current = slot
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                slot.insert(
                                    "name".into(),
                                    Value::String(format!("{current}{name}")),
                                );
                            }
                            if let Some(arguments) =
                                function.get("arguments").and_then(Value::as_str)
                            {
                                let current = slot
                                    .get("arguments")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                slot.insert(
                                    "arguments".into(),
                                    Value::String(format!("{current}{arguments}")),
                                );
                            }
                        }
                    }
                }
                if let Some(function_call) = delta.get("function_call") {
                    if function_call.get("name").and_then(Value::as_str).is_some() {
                        let entry = tool_map.entry(0).or_insert_with(|| {
                            json!({
                                "id": format!("call_{}", uuid::Uuid::new_v4().simple()),
                                "type": "function",
                                "function": {"name": "", "arguments": ""},
                            })
                            .as_object()
                            .cloned()
                            .unwrap_or_default()
                        });
                        let slot = entry
                            .get_mut("function")
                            .and_then(Value::as_object_mut)
                            .expect("function 槽位已在上面建立");
                        if let Some(name) = function_call.get("name").and_then(Value::as_str) {
                            slot.insert("name".into(), Value::String(name.to_string()));
                        }
                        if let Some(arguments) =
                            function_call.get("arguments").and_then(Value::as_str)
                        {
                            let current = slot
                                .get("arguments")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            slot.insert(
                                "arguments".into(),
                                Value::String(format!("{current}{arguments}")),
                            );
                        }
                    }
                }
            }
            if let Some(finish) = choice.get("finish_reason").and_then(Value::as_str) {
                out.finish_reason = finish.to_string();
            }
        }
    }

    out.tool_calls = tool_map.into_values().map(Value::Object).collect();

    // 泄漏回声回读：只在**没有**结构化调用、且正文非空时尝试（严格整段识别）。
    if out.tool_calls.is_empty() && !out.content.is_empty() {
        let (recovered, cleaned) = api::parse_leaked_tool_calls(&out.content, allowed_tool_names);
        if let Some(calls) = recovered {
            out.tool_calls = calls;
            out.content = cleaned;
            if out.finish_reason == "stop" {
                out.finish_reason = "tool_calls".to_string();
            }
        }
    }
    out
}

/// 旁路取 `usage` / 上游错误的流适配器：逐帧透传，顺手把含 `usage` 或 `error`
/// 的 chunk 记进槽位。
///
/// **必须挂在 Anthropic 转换之前**（转换后帧是 Anthropic 事件，取不到 OpenAI 的
/// `usage` 字段）。放在流链里而不是放进消费循环 —— 两种入口（OpenAI / Anthropic）
/// 共用同一条链，取数自然同源。
///
/// ★ 错误槽位是「故障不隐身」的一半：流式请求的账本在**流结束**时才落，若上游中途
/// 发了错误帧而我们只记 200，日志就会显示「200 + 0 token + 无错误」——正是
/// issue #46 里最难排查的那种形态。
pub struct UsageTapStream<S> {
    inner: S,
    slot: std::sync::Arc<std::sync::Mutex<Option<Value>>>,
    error_slot: std::sync::Arc<std::sync::Mutex<Option<String>>>,
}

impl<S> UsageTapStream<S> {
    pub fn new(
        inner: S,
        slot: std::sync::Arc<std::sync::Mutex<Option<Value>>>,
        error_slot: std::sync::Arc<std::sync::Mutex<Option<String>>>,
    ) -> Self {
        Self {
            inner,
            slot,
            error_slot,
        }
    }
}

/// 从一帧下游数据里解析 `usage` / `error`（不含这两个键的帧直接跳过）。
fn tap_frame(
    frame: &Bytes,
    slot: &std::sync::Mutex<Option<Value>>,
    error_slot: &std::sync::Mutex<Option<String>>,
) {
    let Ok(text) = std::str::from_utf8(frame) else {
        return;
    };
    let Some(data) = text.strip_prefix("data: ") else {
        return;
    };
    let data = data.trim();
    if data == "[DONE]" || !(data.contains("usage") || data.contains("error")) {
        return;
    }
    if let Ok(chunk) = serde_json::from_str::<Value>(data) {
        // 错误帧（`{"error":{"message":…}}`）单独留痕：客户端已经收到它，账本也要记。
        if let Some(error) = chunk.get("error") {
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string());
            if let Ok(mut guard) = error_slot.lock() {
                if guard.is_none() {
                    *guard = Some(message.chars().take(400).collect());
                }
            }
        }
        if let Some(usage) = chunk.get("usage") {
            if !usage.is_null() {
                if let Ok(mut guard) = slot.lock() {
                    *guard = Some(usage.clone());
                }
            }
        }
    }
}

impl<S, E> Stream for UsageTapStream<S>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    type Item = Result<Bytes, E>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_next(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                tap_frame(&frame, &this.slot, &this.error_slot);
                Poll::Ready(Some(Ok(frame)))
            }
            other => other,
        }
    }
}

/// 扣帧期允许累积的字节上限（超出 ⇒ fail-open 原样透传）。
///
/// 取 64 KiB：合法回声（标记 + 工具参数数组）远小于它；而正文一旦超过这个量级，
/// 它已经不可能是「模型把整段工具调用原样回声」，继续扣着只会白等用户。
const LEAK_GUARD_MAX_HELD_BYTES: usize = 64 * 1024;

/// 泄漏守卫的状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeakGuardMode {
    /// 逐字透传（默认）。**只有正文看起来是标记前缀时才进入扣帧态**。
    Passthrough,
    /// 累计正文仍是 [`api::LEAK_MARKER`] 的**逐字节前缀** —— 还在等后续分片。
    Probing,
    /// 正文已越过标记前缀、且形状像回声（标记后紧跟 `[`）—— 等到流末整段判定。
    Recovering,
}

/// 累计正文与「回声」的形状关系。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeakShape {
    /// 仍是标记的逐字节前缀。
    Prefix,
    /// 标记开头 + 后面是 `[`（JSON 数组的起点）—— 有可能。
    Echo,
    /// 不可能是回声。
    NotEcho,
}

/// 一帧是不是「正文可能是标记开头」。
fn starts_leak(text: &str) -> bool {
    api::LEAK_MARKER.starts_with(text) || text.starts_with(api::LEAK_MARKER)
}

/// 累计正文处于哪种形状（判定与 [`api::parse_leaked_tool_calls`] 同源：标记 + `[` 开头）。
fn classify(text: &str) -> LeakShape {
    if api::LEAK_MARKER.starts_with(text) {
        return LeakShape::Prefix;
    }
    if !text.starts_with(api::LEAK_MARKER) {
        return LeakShape::NotEcho;
    }
    let rest = text[api::LEAK_MARKER.len()..].trim_start();
    if rest.is_empty() || rest.starts_with('[') {
        LeakShape::Echo
    } else {
        LeakShape::NotEcho
    }
}

/// 解出 `data: {...}` 帧里的 JSON（`[DONE]` / 不可解析 ⇒ `None`）。
fn parse_frame(frame: &Bytes) -> Option<Value> {
    let text = std::str::from_utf8(frame).ok()?;
    let data = text.strip_prefix("data: ")?.trim();
    if data == "[DONE]" {
        return None;
    }
    serde_json::from_str::<Value>(data).ok()
}

/// 一帧 delta 里的正文（字符串或 parts 数组都拼起来）；没有正文 ⇒ `None`。
fn delta_content(chunk: &Value) -> Option<String> {
    let choices = chunk.get("choices")?.as_array()?;
    let mut text = String::new();
    let mut found = false;
    for choice in choices {
        let Some(delta) = choice.get("delta") else {
            continue;
        };
        match delta.get("content") {
            Some(Value::String(value)) => {
                text.push_str(value);
                found = true;
            }
            Some(Value::Array(parts)) => {
                for part in parts {
                    match part {
                        Value::String(value) => {
                            text.push_str(value);
                            found = true;
                        }
                        Value::Object(object) => {
                            if let Some(value) = object.get("text").and_then(Value::as_str) {
                                text.push_str(value);
                                found = true;
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    found.then_some(text)
}

/// 一帧是否**已经带结构化 `tool_calls`**。
///
/// ★ 这是「绝不双发」的判据（P0-A0）：上游既给了结构化调用、又在正文里带了标记时，
/// 守卫**不再合成第二组** —— 否则客户端会把同一组工具执行两次。
fn has_structured_tool_calls(chunk: &Value) -> bool {
    chunk
        .get("choices")
        .and_then(Value::as_array)
        .map(|choices| {
            choices.iter().any(|choice| {
                choice
                    .get("delta")
                    .and_then(|delta| delta.get("tool_calls"))
                    .and_then(Value::as_array)
                    .map(|calls| !calls.is_empty())
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

/// 把扣住的一帧改写成「无正文」（`finish_reason` 可选改写为 `tool_calls`）。
///
/// ⚠️ **必须无条件去掉 `delta.content`** —— 纯正文帧（没有 `finish_reason`）同样是回声，
///   留着就会把标记原样放回客户端（第一版实现的两处 bug 都由
///   `leak_guard_recovers_echo_into_structured_tool_calls` 与
///   `leak_guard_never_synthesizes_a_second_tool_call_set` 钉住）。
/// `saw_finish` 是**出参**：本帧是否改写过一个非空 `finish_reason`（决定要不要补收尾帧）。
/// 不可解析 ⇒ 原样字节。
fn strip_content(frame: &Bytes, finish_reason: Option<&str>, saw_finish: &mut bool) -> Bytes {
    let Some(text) = std::str::from_utf8(frame).ok() else {
        return frame.clone();
    };
    let Some(rest) = text.strip_prefix("data: ") else {
        return frame.clone();
    };
    let Ok(Value::Object(mut chunk)) = serde_json::from_str::<Value>(rest.trim()) else {
        return frame.clone();
    };
    let Some(choices) = chunk.get_mut("choices").and_then(Value::as_array_mut) else {
        return frame.clone();
    };
    for choice in choices.iter_mut() {
        let Some(object) = choice.as_object_mut() else {
            continue;
        };
        if let Some(delta) = object.get_mut("delta").and_then(Value::as_object_mut) {
            delta.remove("content");
        }
        if let Some(reason) = finish_reason {
            if object
                .get("finish_reason")
                .map(|value| !value.is_null())
                .unwrap_or(false)
            {
                object.insert("finish_reason".into(), Value::String(reason.into()));
                *saw_finish = true;
            }
        }
    }
    Bytes::from(format!("data: {}\n\n", Value::Object(chunk)))
}

/// 流式**泄漏回声守卫**：把模型原样回声的 `[assistant 请求调用工具]` + JSON 数组
/// 还原成结构化 `tool_calls` 帧，与非流式 [`aggregate`] 同一判据、同一函数
/// （`api::parse_leaked_tool_calls`）。
///
/// ## 为什么必须有这一层（issue #46 的 A 项）
///
/// 文本模式下历史里的工具调用会被序列化进正文，模型很可能**原样回声**；
/// 非流式路径在 [`aggregate`] 末尾兜底还原，而**流式中继是逐帧透传的** ——
/// 泄漏文本会直接打到客户端界面。
///
/// ## 接入点（为什么在 `QoderOpenAiStream` **之外**、`UsageTapStream` **之内**）
///
/// - 流式入口 `routes::stream_relay` 的链是
///   `QoderOpenAiStream → 本守卫 → UsageTapStream →（Anthropic 时）转换`，
///   本层**必经**，且合成的是 OpenAI 形状的帧 ⇒ Anthropic 入口自动覆盖；
/// - [`aggregate`] 内部自建 `QoderOpenAiStream`、**不经过本守卫** ⇒
///   **结构上不可能被处理两次**（两次还原会各生成一组随机 id 的 `tool_calls`，
///   客户端会把同一组工具执行两遍）；
/// - [`QoderOpenAiStream::new`] 的签名与全部调用点保持不变。
///
/// ## 正常流**逐字不变**
///
/// 只有「正文看起来是标记开头」才扣帧；一旦分叉（或超上限 / 上游已给结构化调用 /
/// 流末仍不是合法回声）即**原样透传**（fail-open）。首帧若是正文，回执延迟至多一帧。
///
/// ## 兜底合成形状（`finish_reason` 必须在 usage 之前）
///
/// `[anthropic::push_tool_call]` 读 `chunk["choices"][0]["delta"]["tool_calls"][i]["index"]`
/// 且 `unwrap_or(0)` ⇒ 合成帧**必须**逐个带 `index`，否则并行调用会被压成同一个；
/// `AnthropicSseStream` 等到 DONE/EOF 才结算（后置 usage 仍会被消费）
/// ⇒ 合成帧的 `finish_reason` 仍应落在上游 usage 帧**之前**，保持「结束原因先于用量」的既有顺序。
pub struct LeakGuardStream<S> {
    inner: S,
    mode: LeakGuardMode,
    text: String,
    held: std::collections::VecDeque<Bytes>,
    held_bytes: usize,
    saw_tool_calls: bool,
    allowed_tools: Option<std::sync::Arc<std::collections::HashSet<String>>>,
    out: std::collections::VecDeque<Bytes>,
    finished: bool,
}

impl<S> LeakGuardStream<S> {
    pub fn new(
        inner: S,
        allowed_tools: Option<std::sync::Arc<std::collections::HashSet<String>>>,
    ) -> Self {
        Self {
            inner,
            mode: LeakGuardMode::Passthrough,
            text: String::new(),
            held: std::collections::VecDeque::new(),
            held_bytes: 0,
            saw_tool_calls: false,
            allowed_tools,
            out: std::collections::VecDeque::new(),
            finished: false,
        }
    }

    /// 放弃扣帧：把扣住的帧**原样**按顺序放出（fail-open 的唯一出口）。
    fn flush_held(&mut self) {
        while let Some(frame) = self.held.pop_front() {
            self.out.push_back(frame);
        }
        self.held_bytes = 0;
        self.text.clear();
        self.saw_tool_calls = false;
        self.mode = LeakGuardMode::Passthrough;
    }

    /// 剥掉扣住帧里的回声正文，但**保留上游自己的 `finish_reason`**（fail-open 的「清泄漏」半边）。
    ///
    /// 用在「上游已给结构化 `tool_calls`、绝不能合成第二组」那条路上：
    /// 不合成调用是防双发，剥正文是清泄漏 —— **两件事必须分别做**，
    /// 合成不了就整帧放行等于把标记原样还给用户（那正是 issue #46 的症状）。
    fn flush_held_without_leaking(&mut self) {
        let held: Vec<Bytes> = self.held.drain(..).collect();
        let mut saw_finish = false;
        for frame in held {
            self.out
                .push_back(strip_content(&frame, None, &mut saw_finish));
        }
        self.held_bytes = 0;
        self.text.clear();
        self.saw_tool_calls = false;
        self.mode = LeakGuardMode::Passthrough;
    }

    /// 扣帧期收尾：只对**确实像回声**的情形做还原，其余一律原样透传。
    fn finalize(&mut self) {
        match self.mode {
            LeakGuardMode::Passthrough => {}
            /* 标记只写了一半（上游断流 / 恰好停在前缀）⇒ 原样透传：
            宁可让用户看见半句标记，也不要凭空造出工具调用。 */
            LeakGuardMode::Probing => self.flush_held(),
            LeakGuardMode::Recovering => {
                if self.saw_tool_calls {
                    /* 上游已给结构化调用 ⇒ 绝不合成第二组（双发）。
                    ⚠️ 但**仍要剥掉回声正文**：不合成 ≠ 把标记原样还给用户
                    （那是 issue #46 的症状）。`finish_reason` 保持上游原值。 */
                    self.flush_held_without_leaking();
                    return;
                }
                let (calls, cleaned) =
                    api::parse_leaked_tool_calls(&self.text, self.allowed_tools.as_deref());
                let Some(calls) = calls.filter(|calls| !calls.is_empty()) else {
                    self.flush_held();
                    return;
                };
                self.emit_recovered(calls, &cleaned);
            }
        }
    }

    /// 还原成功：合成 `tool_calls` 帧 + 把扣住的帧去正文后按原顺序放回。
    ///
    /// `cleaned` 是 [`api::parse_leaked_tool_calls`] 给出的「清掉标记后的正文」
    /// （识别成功时为空串）。它被当作**唯一**正文来源：扣住的帧一律去正文，
    /// 而 `cleaned` 若非空（防御性：识别成功却带出正文）则**先**补一帧正文 ——
    /// 这样「正文」永远等于判据算出来的结果，而不是「我们以为的正文」。
    fn emit_recovered(&mut self, calls: Vec<Value>, cleaned: &str) {
        // 模板取最后一个能解析的帧（沿用上游的 `id` / `model` / `created`）。
        let mut template = Map::new();
        for frame in &self.held {
            if let Some(chunk) = parse_frame(frame) {
                if let Some(object) = chunk.as_object() {
                    for key in ["id", "model", "created"] {
                        if let Some(value) = object.get(key) {
                            template.insert(key.to_string(), value.clone());
                        }
                    }
                }
            }
        }
        // ⚠️ 逐个带 `index`：Anthropic 侧靠它归并并行调用（`unwrap_or(0)` 会压成同一个）。
        let tool_calls: Vec<Value> = calls
            .iter()
            .enumerate()
            .map(|(index, call)| {
                let mut entry = Map::new();
                entry.insert("index".into(), Value::from(index));
                if let Some(id) = call.get("id").and_then(Value::as_str) {
                    if !id.is_empty() {
                        entry.insert("id".into(), Value::String(id.to_string()));
                    }
                }
                entry.insert(
                    "type".into(),
                    call.get("type")
                        .cloned()
                        .unwrap_or_else(|| Value::String("function".into())),
                );
                entry.insert(
                    "function".into(),
                    call.get("function").cloned().unwrap_or_else(|| json!({})),
                );
                Value::Object(entry)
            })
            .collect();
        // 没有上游 id 时补一个（客户端要求 `tool_calls[].id` 非空）。
        let tool_calls: Vec<Value> = tool_calls
            .into_iter()
            .map(|mut call| {
                if let Some(object) = call.as_object_mut() {
                    if !object.contains_key("id") {
                        object.insert(
                            "id".into(),
                            Value::String(format!("call_{}", uuid::Uuid::new_v4().simple())),
                        );
                    }
                }
                call
            })
            .collect();

        template.insert(
            "choices".into(),
            json!([{ "index": 0, "delta": { "tool_calls": tool_calls }, "finish_reason": null }]),
        );
        let synthesized = Bytes::from(format!("data: {}\n\n", Value::Object(template.clone())));

        let held: Vec<Bytes> = self.held.drain(..).collect();
        let mut saw_finish = false;
        let mut tail = Vec::new();
        // `cleaned` 非空时先补正文（识别成功却带出正文的防御分支）。
        if !cleaned.trim().is_empty() {
            let mut body = template.clone();
            body.insert(
                "choices".into(),
                json!([{ "index": 0, "delta": { "content": cleaned }, "finish_reason": null }]),
            );
            tail.push(Bytes::from(format!("data: {}\n\n", Value::Object(body))));
        }
        tail.push(synthesized);
        for frame in held {
            tail.push(strip_content(&frame, Some("tool_calls"), &mut saw_finish));
        }
        if !saw_finish {
            // 上游这一路没有 `finish_reason`（罕见）⇒ 补一帧收尾，
            // 否则客户端会一直等 `finish_reason`（Anthropic 侧还会补不出 usage）。
            tail.push(Bytes::from(
                "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
            ));
        }
        for frame in tail {
            self.out.push_back(frame);
        }
        self.held_bytes = 0;
        self.text.clear();
        self.saw_tool_calls = false;
        self.mode = LeakGuardMode::Passthrough;
    }

    /// 处理一帧。
    fn push_frame(&mut self, frame: Bytes) {
        if self.mode == LeakGuardMode::Passthrough {
            let enter = parse_frame(&frame)
                .and_then(|chunk| delta_content(&chunk))
                .map(|text| starts_leak(&text))
                .unwrap_or(false);
            if !enter {
                self.out.push_back(frame);
                return;
            }
            let chunk = parse_frame(&frame);
            let text = chunk.as_ref().and_then(delta_content).unwrap_or_default();
            self.text.push_str(&text);
            if let Some(chunk) = &chunk {
                if has_structured_tool_calls(chunk) {
                    self.saw_tool_calls = true;
                }
            }
            self.held_bytes += frame.len();
            self.held.push_back(frame);
            self.mode = match classify(&self.text) {
                LeakShape::Prefix => LeakGuardMode::Probing,
                _ => LeakGuardMode::Recovering,
            };
            return;
        }

        // 扣帧期：超上限 ⇒ fail-open（放行全部，不再判断）。
        let len = frame.len();
        if self.held_bytes + len > LEAK_GUARD_MAX_HELD_BYTES {
            self.flush_held();
            self.out.push_back(frame);
            return;
        }
        self.held_bytes += len;
        let Some(chunk) = parse_frame(&frame) else {
            self.held.push_back(frame);
            return;
        };
        if has_structured_tool_calls(&chunk) {
            self.saw_tool_calls = true;
        }
        let Some(text) = delta_content(&chunk) else {
            self.held.push_back(frame);
            return;
        };
        self.text.push_str(&text);
        /* 三态在这里**双向**流转：前缀继续等分片（Probing），越过标记前缀就转
        Recovering 等流末整段判定，分叉则立刻原样透传（fail-open）。
        ⚠️ 只判「不是回声就放行」是不够的 —— 那样 Probing 会一直停在 Probing，
        流末按 fail-open 放行，整段回声就会漏给客户端。 */
        self.mode = match classify(&self.text) {
            LeakShape::Prefix => LeakGuardMode::Probing,
            LeakShape::Echo => LeakGuardMode::Recovering,
            LeakShape::NotEcho => {
                self.held.push_back(frame);
                self.flush_held();
                return;
            }
        };
        self.held.push_back(frame);
    }
}

impl<S, E> Stream for LeakGuardStream<S>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    type Item = Result<Bytes, io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if let Some(frame) = this.out.pop_front() {
                return Poll::Ready(Some(Ok(frame)));
            }
            if this.finished {
                return Poll::Ready(None);
            }
            match Pin::new(&mut this.inner).poll_next(cx) {
                Poll::Ready(Some(Ok(frame))) => this.push_frame(frame),
                Poll::Ready(Some(Err(_error))) => {
                    /* 传输错误：把扣着的帧原样放出（fail-open），不悬挂。 */
                    this.flush_held();
                    this.finished = true;
                }
                Poll::Ready(None) => {
                    this.finalize();
                    this.finished = true;
                }
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

/// mpsc 接收端 → 流。
pub fn stream_from_receiver(
    rx: tokio::sync::mpsc::Receiver<Result<Bytes, io::Error>>,
) -> impl Stream<Item = Result<Bytes, io::Error>> {
    futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    })
}

/// SSE 响应（`text/event-stream` + 无缓存头；客户端断开即 drop）。
pub fn response_from_receiver(
    rx: tokio::sync::mpsc::Receiver<Result<Bytes, io::Error>>,
) -> axum::response::Response {
    axum::response::Response::builder()
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-cache")
        .body(axum::body::Body::from_stream(stream_from_receiver(rx)))
        .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upstream_from(frames: &[String]) -> impl Stream<Item = Result<Bytes, io::Error>> {
        let items: Vec<Result<Bytes, io::Error>> = frames
            .iter()
            .map(|frame| Ok(Bytes::from(frame.clone())))
            .collect();
        futures_util::stream::iter(items)
    }

    /// 发送若干帧后**读取失败**（模拟上游连接中断）。
    fn upstream_with_error(
        frames: &[String],
        detail: &str,
    ) -> impl Stream<Item = Result<Bytes, io::Error>> {
        let mut items: Vec<Result<Bytes, io::Error>> = frames
            .iter()
            .map(|frame| Ok(Bytes::from(frame.clone())))
            .collect();
        items.push(Err(io::Error::new(
            io::ErrorKind::ConnectionReset,
            detail.to_string(),
        )));
        futures_util::stream::iter(items)
    }

    /// 用 serde 构造信封帧（body 是内层 JSON 的**字符串**）—— 免去手写转义。
    fn frame(body: &Value) -> String {
        format!(
            "data:{}\n",
            json!({ "body": body.to_string(), "statusCodeValue": 200 })
        )
    }

    async fn collect(
        stream: &mut (impl Stream<Item = Result<Bytes, io::Error>> + Unpin),
    ) -> String {
        let mut out = String::new();
        while let Some(item) = stream.next().await {
            out.push_str(&String::from_utf8_lossy(&item.unwrap()));
        }
        out
    }

    /// 信封 → 下游帧：chunk 透传（已清洗）、[DONE] 兜底、错误帧带信息。
    ///
    /// 变异：删掉 [DONE] 兜底 ⇒ 第二条断言红（客户端会悬挂）。
    #[tokio::test]
    async fn stream_relays_frames_and_always_sends_done() {
        // ① 正常流：chunk + [DONE]。
        let frames = vec![
            frame(&json!({"choices": [{"delta": {"content": "你好"}}]})),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let mut stream = QoderOpenAiStream::new(upstream_from(&frames));
        let text = collect(&mut stream).await;
        assert!(text.contains("\"content\":\"你好\""), "{text}");
        assert!(text.trim_end().ends_with("data: [DONE]"), "{text}");

        // ② 上游**没发** [DONE] 就断流 ⇒ 仍然补上。
        let frames = vec![frame(&json!({"choices": [{"delta": {"content": "x"}}]}))];
        let mut stream = QoderOpenAiStream::new(upstream_from(&frames));
        let text = collect(&mut stream).await;
        assert!(
            text.trim_end().ends_with("data: [DONE]"),
            "断流必须补 [DONE]: {text}"
        );

        // ③ 错误帧带状态码与详情，然后 [DONE]。
        let frames = vec!["data:{\"body\":\"boom\",\"statusCodeValue\":429}\n".to_string()];
        let mut stream = QoderOpenAiStream::new(upstream_from(&frames));
        let text = collect(&mut stream).await;
        assert!(text.contains("\"code\":429"), "{text}");
        assert!(text.contains("boom"), "{text}");
        assert!(text.trim_end().ends_with("data: [DONE]"), "{text}");
    }

    /// 聚合：content/reasoning/tool_calls 归并 + usage + finish_reason。
    #[tokio::test]
    async fn aggregate_folds_chunks() {
        let frames = vec![
            frame(&json!({"id": "c1", "created": 123, "choices": [{"delta": {"content": "你"}}]})),
            frame(
                &json!({"id": "c1", "choices": [{"delta": {"content": "好", "reasoning_content": "想"}}]}),
            ),
            frame(
                &json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "sea", "arguments": "{\"q\":\""}}]}}]}),
            ),
            frame(
                &json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "bj\""}}]}, "finish_reason": "tool_calls"}]}),
            ),
            frame(
                &json!({"usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}}),
            ),
        ];
        let out = aggregate(upstream_from(&frames), None).await;
        assert_eq!(out.content, "你好");
        assert_eq!(out.reasoning, "想");
        assert_eq!(out.id.as_deref(), Some("c1"));
        assert_eq!(out.created, Some(123));
        assert_eq!(out.tool_calls.len(), 1);
        assert_eq!(out.tool_calls[0]["id"], "call_1");
        // 分片拼接：name 分片 `sea`；arguments `{"q":"` + `bj"`。
        assert_eq!(out.tool_calls[0]["function"]["name"], "sea");
        assert_eq!(out.tool_calls[0]["function"]["arguments"], "{\"q\":\"bj\"");
        assert_eq!(out.finish_reason, "tool_calls");
        assert_eq!(out.usage.unwrap()["total_tokens"], 15);
    }

    /// 泄漏回声：严格形态被还原成结构化调用并清空正文。
    #[tokio::test]
    async fn aggregate_recovers_leaked_tool_calls() {
        let content = "[assistant 请求调用工具]\n[{\"name\":\"search\",\"arguments\":\"{}\"}]";
        let frames = vec![frame(
            &json!({"choices": [{"delta": {"content": content}}]}),
        )];
        let out = aggregate(upstream_from(&frames), None).await;
        assert_eq!(out.content, "", "回声必须从正文清掉");
        assert_eq!(out.tool_calls.len(), 1);
        assert_eq!(out.tool_calls[0]["function"]["name"], "search");
        assert_eq!(out.finish_reason, "tool_calls");
    }

    /// 上游错误帧：聚合结果里带可读错误。
    #[tokio::test]
    async fn aggregate_surfaces_upstream_error() {
        let frames =
            vec!["data:{\"body\":\"quota exceeded\",\"statusCodeValue\":429}\n".to_string()];
        let out = aggregate(upstream_from(&frames), None).await;
        let error = out.upstream_error.expect("必须带上游错误");
        assert!(error.contains("429"), "{error}");
        assert!(error.contains("quota exceeded"), "{error}");
    }

    /// ★★ 上游**读取失败**必须变成错误事件，不能静默补 `[DONE]` 当成正常结束。
    ///
    /// 可证伪：把 `Err` 分支改回「只置 `upstream_done`」⇒ `transport_error` 帧消失，
    /// 第二、三条断言红（客户端会把截断的回答当成完整回答）。
    #[tokio::test]
    async fn transport_error_surfaces_as_error_frame_before_done() {
        let frames = vec![frame(&json!({"choices": [{"delta": {"content": "半截"}}]}))];
        let mut stream =
            QoderOpenAiStream::new(upstream_with_error(&frames, "connection reset by peer"));
        let text = collect(&mut stream).await;

        assert!(text.contains("半截"), "错误前的正文仍要送达: {text}");
        assert!(
            text.contains("\"type\":\"transport_error\""),
            "必须有传输错误帧: {text}"
        );
        assert!(text.contains("\"code\":502"), "{text}");
        assert!(
            text.contains("connection reset by peer"),
            "错误详情不得丢失: {text}"
        );
        assert!(
            text.trim_end().ends_with("data: [DONE]"),
            "补 [DONE] 不悬挂: {text}"
        );
        // 错误帧必须在 [DONE] 之前（先报错、再收尾）。
        let error_at = text.find("transport_error").expect("错误帧");
        let done_at = text.rfind("[DONE]").expect("[DONE]");
        assert!(error_at < done_at, "错误帧必须在 [DONE] 之前: {text}");
    }

    /// ★★ 非流式聚合：传输错误不得被折叠成「截断的成功回答」。
    ///
    /// 可证伪：去掉错误帧 ⇒ `upstream_error` 为 `None`，路由会返回 200 + 半截正文。
    #[tokio::test]
    async fn aggregate_reports_transport_error_instead_of_truncated_success() {
        let frames = vec![frame(&json!({"choices": [{"delta": {"content": "半截"}}]}))];
        let out = aggregate(
            upstream_with_error(&frames, "connection reset by peer"),
            None,
        )
        .await;

        assert_eq!(out.content, "半截", "错误前已收到的正文保留");
        let error = out
            .upstream_error
            .expect("传输错误必须进 upstream_error（路由据此返回 502）");
        assert!(error.contains("connection reset by peer"), "{error}");
    }

    /// 账本一侧：`UsageTapStream` 必须把传输错误记进 error 槽位，
    /// 否则流式请求的日志仍会写成「200 + 0 token + 无错误」。
    #[tokio::test]
    async fn usage_tap_records_transport_errors() {
        use std::sync::{Arc, Mutex};

        let frames = vec![frame(&json!({"choices": [{"delta": {"content": "半截"}}]}))];
        let usage = Arc::new(Mutex::new(None::<Value>));
        let error = Arc::new(Mutex::new(None::<String>));
        let mut tap = UsageTapStream::new(
            QoderOpenAiStream::new(upstream_with_error(&frames, "connection reset by peer")),
            usage.clone(),
            error.clone(),
        );
        let _ = collect(&mut tap).await;

        let captured = error
            .lock()
            .expect("锁未中毒")
            .clone()
            .expect("传输错误必须留痕");
        assert!(captured.contains("connection reset by peer"), "{captured}");
        assert!(usage.lock().expect("锁未中毒").is_none());
    }

    /// 错误帧必须被**旁路留痕**：流式账本在流结束才落，没有这一槽就只能记
    /// 「200 + 0 token + error:null」——正是 issue #46 里隐身的那条日志。
    ///
    /// 可证伪：去掉 `tap_frame` 里的 error 分支 ⇒ 第一条断言红。
    #[tokio::test]
    async fn usage_tap_records_error_frames() {
        use std::sync::{Arc, Mutex};

        let frames = vec!["data:{\"body\":\"boom\",\"statusCodeValue\":429}\n".to_string()];
        let usage = Arc::new(Mutex::new(None::<Value>));
        let error = Arc::new(Mutex::new(None::<String>));
        let mut tap = UsageTapStream::new(
            QoderOpenAiStream::new(upstream_from(&frames)),
            usage.clone(),
            error.clone(),
        );
        let text = collect(&mut tap).await;
        assert!(
            text.contains("\"code\":429"),
            "错误帧仍要透传给客户端: {text}"
        );
        let captured = error
            .lock()
            .expect("锁未中毒")
            .clone()
            .expect("错误必须留痕");
        assert!(captured.contains("429"), "{captured}");
        assert!(
            usage.lock().expect("锁未中毒").is_none(),
            "错误帧不带 usage"
        );

        // 正常流：usage 被取到，错误槽保持空（别把正常请求记成失败）。
        let frames = vec![
            frame(&json!({"choices": [{"delta": {"content": "好"}}]})),
            frame(
                &json!({"usage": {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7}}),
            ),
        ];
        let usage = Arc::new(Mutex::new(None::<Value>));
        let error = Arc::new(Mutex::new(None::<String>));
        let mut tap = UsageTapStream::new(
            QoderOpenAiStream::new(upstream_from(&frames)),
            usage.clone(),
            error.clone(),
        );
        let _ = collect(&mut tap).await;
        assert_eq!(
            usage.lock().expect("锁未中毒").as_ref().unwrap()["total_tokens"],
            7
        );
        assert!(error.lock().expect("锁未中毒").is_none(), "正常流不得记错");
    }

    /// P0：**普通流经守卫后必须字节级不变**（issue #46 的 A 项的回归钉子）。
    ///
    /// 可证伪：把守卫改成「无条件扣帧到流末」⇒ 第一条 `==` 失败。
    #[tokio::test]
    async fn leak_guard_is_transparent_for_normal_streams() {
        use std::sync::Arc;

        let frames = vec![
            frame(&json!({"id": "c1", "model": "m", "choices": [{"delta": {"content": "你好"}}]})),
            frame(&json!({"id": "c1", "choices": [{"delta": {"content": "，世界"}}]})),
            frame(
                &json!({"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 6, "total_tokens": 11}}),
            ),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let mut guarded = LeakGuardStream::new(
            QoderOpenAiStream::new(upstream_from(&frames)),
            Some(Arc::new(std::collections::HashSet::from([
                "search".to_string()
            ]))),
        );
        let guarded_text = collect(&mut guarded).await;
        let mut bare = QoderOpenAiStream::new(upstream_from(&frames));
        let bare_text = collect(&mut bare).await;
        assert_eq!(guarded_text, bare_text, "正常流必须逐字不变");
        assert!(guarded_text.contains("你好"), "{guarded_text}");
        assert!(
            guarded_text.trim_end().ends_with("data: [DONE]"),
            "{guarded_text}"
        );
    }

    /// 合法回声 ⇒ 还原成结构化 `tool_calls` + `finish_reason:"tool_calls"`，
    /// 且**整条流只出现一组** `tool_calls`（双发会被客户端执行两遍）。
    #[tokio::test]
    async fn leak_guard_recovers_echo_into_structured_tool_calls() {
        use std::sync::Arc;

        let echo = format!(
            "{}\n{}",
            api::LEAK_MARKER,
            json!([{ "name": "search", "arguments": "{\"q\":\"北京\"}" }])
        );
        let frames = vec![
            frame(&json!({"id": "c1", "model": "m", "choices": [{"delta": {"content": echo}}]})),
            frame(
                &json!({"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 7, "completion_tokens": 9, "total_tokens": 16}}),
            ),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let mut guarded = LeakGuardStream::new(
            QoderOpenAiStream::new(upstream_from(&frames)),
            Some(Arc::new(std::collections::HashSet::from([
                "search".to_string()
            ]))),
        );
        let text = collect(&mut guarded).await;
        assert!(
            !text.contains(api::LEAK_MARKER),
            "标记不得泄漏到客户端: {text}"
        );
        let chunks: Vec<Value> = text
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .filter(|data| data.trim() != "[DONE]")
            .map(|data| serde_json::from_str::<Value>(data.trim()).expect("帧是 JSON"))
            .collect();
        let call_frames: Vec<&Value> = chunks
            .iter()
            .filter(|chunk| {
                chunk
                    .get("choices")
                    .and_then(Value::as_array)
                    .map(|choices| {
                        choices.iter().any(|choice| {
                            choice
                                .get("delta")
                                .and_then(|delta| delta.get("tool_calls"))
                                .and_then(Value::as_array)
                                .map(|calls| !calls.is_empty())
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false)
            })
            .collect();
        assert_eq!(call_frames.len(), 1, "整条流只允许一组 tool_calls: {text}");
        let calls = call_frames[0]["choices"][0]["delta"]["tool_calls"]
            .as_array()
            .expect("tool_calls 是数组");
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0]["index"], 0,
            "并行调用靠 index 归并（Anthropic 侧 unwrap_or(0)）"
        );
        assert_eq!(calls[0]["function"]["name"], "search");
        assert!(
            !calls[0]["id"].as_str().unwrap_or_default().is_empty(),
            "id 不能空"
        );
        assert_eq!(call_frames[0]["id"], "c1", "沿用上游 id");
        // finish_reason 必须改成 tool_calls（否则客户端当普通回答结束）。
        let finish = chunks
            .iter()
            .find_map(|chunk| {
                chunk["choices"][0]["finish_reason"]
                    .as_str()
                    .filter(|reason| !reason.is_empty())
                    .map(str::to_string)
            })
            .expect("必须有 finish_reason");
        assert_eq!(finish, "tool_calls", "{text}");
        assert!(
            text.contains("\"total_tokens\":16"),
            "usage 帧必须还在: {text}"
        );
        assert!(text.trim_end().ends_with("data: [DONE]"), "{text}");
    }

    /// 标记**分片到达**（模型分多次吐标记）⇒ 仍能还原。
    #[tokio::test]
    async fn leak_guard_recovers_marker_arriving_in_pieces() {
        use std::sync::Arc;

        let mut frames = Vec::new();
        for piece in [
            "[assistant ",
            "请求调用",
            "工具]\n",
            "[{\"name\":\"search\",\"arguments\":\"{}\"}]",
        ] {
            frames.push(frame(&json!({"choices": [{"delta": {"content": piece}}]})));
        }
        frames.push(frame(
            &json!({"choices": [{"delta": {}, "finish_reason": "stop"}]}),
        ));
        frames.push("data:{\"body\":\"[DONE]\"}\n".to_string());
        let mut guarded = LeakGuardStream::new(
            QoderOpenAiStream::new(upstream_from(&frames)),
            Some(Arc::new(std::collections::HashSet::from([
                "search".to_string()
            ]))),
        );
        let text = collect(&mut guarded).await;
        assert!(!text.contains(api::LEAK_MARKER), "{text}");
        assert!(text.contains("\"tool_calls\""), "{text}");
        assert!(text.contains("\"finish_reason\":\"tool_calls\""), "{text}");
    }

    /// 散文混排（标记开头但不是合法回声）⇒ **原样透传**，不误杀。
    #[tokio::test]
    async fn leak_guard_does_not_kill_prose_that_starts_with_the_marker() {
        let frames = vec![
            frame(
                &json!({"choices": [{"delta": {"content": "[assistant 请求调用工具] 这个功能怎么用？"}}]}),
            ),
            frame(&json!({"choices": [{"delta": {"finish_reason": "stop"}}]})),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let mut guarded =
            LeakGuardStream::new(QoderOpenAiStream::new(upstream_from(&frames)), None);
        let text = collect(&mut guarded).await;
        assert!(text.contains("这个功能怎么用"), "散文必须原样送达: {text}");
        assert!(
            !text.contains("\"tool_calls\""),
            "不得凭空造工具调用: {text}"
        );
    }

    /// 未声明的工具名**不还原**（否则会凭空造出客户端没要求的能力）。
    #[tokio::test]
    async fn leak_guard_respects_declared_tool_names() {
        use std::sync::Arc;

        let echo = format!(
            "{}\n{}",
            api::LEAK_MARKER,
            json!([{ "name": "delete_everything", "arguments": "{}" }])
        );
        let frames = vec![
            frame(&json!({"choices": [{"delta": {"content": echo}}]})),
            frame(&json!({"choices": [{"delta": {}, "finish_reason": "stop"}]})),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let mut guarded = LeakGuardStream::new(
            QoderOpenAiStream::new(upstream_from(&frames)),
            Some(Arc::new(std::collections::HashSet::from([
                "search".to_string()
            ]))),
        );
        let text = collect(&mut guarded).await;
        assert!(
            text.contains("delete_everything"),
            "未声明工具应原样透传: {text}"
        );
        assert!(
            !text.contains("\"tool_calls\""),
            "不得还原未声明的工具: {text}"
        );
    }

    /// P0-A0：上游**已经**给了结构化 `tool_calls`、正文又带标记 ⇒ 绝不合成第二组。
    ///
    /// 两组 `tool_calls`（各带随机 id）会被客户端**执行两遍**同一个副作用。
    #[tokio::test]
    async fn leak_guard_never_synthesizes_a_second_tool_call_set() {
        let frames = vec![
            frame(&json!({"choices": [{"delta": {"content": api::LEAK_MARKER}}]})),
            frame(&json!({"choices": [{
                "delta": { "content": "\n[{\"name\":\"search\",\"arguments\":\"{}\"}]",
                            "tool_calls": [{ "index": 0, "id": "upstream-1", "type": "function",
                                              "function": { "name": "search", "arguments": "{}" } }] },
                "finish_reason": "tool_calls",
            }]})),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let mut guarded =
            LeakGuardStream::new(QoderOpenAiStream::new(upstream_from(&frames)), None);
        let text = collect(&mut guarded).await;
        let call_count = text.matches("\"tool_calls\":[").count();
        assert_eq!(call_count, 1, "整条流只能有一组 tool_calls: {text}");
        assert!(text.contains("upstream-1"), "必须保留上游那份: {text}");
        /* ⚠️ 这条才是本用例的**主断言**：不合成 ≠ 可以把标记原样还给用户。
        可证伪：把 `flush_held_without_leaking()` 改回 `flush_held()` ⇒ 这里红。
        （第一版实现就是「整帧放行」，症状与 issue #46 一字不差。） */
        assert!(
            !text.contains(api::LEAK_MARKER),
            "上游已给结构化调用时也**必须**剥掉回声正文: {text}"
        );
    }

    /// 上游在标记中间断掉（没有 `[DONE]`）⇒ 扣住的内容**必须释放**，且仍补 `[DONE]`。
    #[tokio::test]
    async fn leak_guard_releases_held_frames_when_upstream_drops() {
        let frames = vec![frame(
            &json!({"choices": [{"delta": {"content": "[assistant 请求"}}]}),
        )];
        let mut guarded =
            LeakGuardStream::new(QoderOpenAiStream::new(upstream_from(&frames)), None);
        let text = collect(&mut guarded).await;
        assert!(
            text.contains("[assistant 请求"),
            "扣住的内容必须释放: {text}"
        );
        assert!(
            text.trim_end().ends_with("data: [DONE]"),
            "仍要补 [DONE]: {text}"
        );
    }

    /// 超过扣帧上限 ⇒ fail-open 立刻透传（不让用户为了一个误判等 64 KiB）。
    #[tokio::test]
    async fn leak_guard_fails_open_when_held_bytes_exceed_the_cap() {
        let huge = "x".repeat(LEAK_GUARD_MAX_HELD_BYTES + 16);
        let frames = vec![frame(&json!({"choices": [{"delta": {"content": huge}}]}))];
        let mut guarded =
            LeakGuardStream::new(QoderOpenAiStream::new(upstream_from(&frames)), None);
        let text = collect(&mut guarded).await;
        assert!(
            text.contains("xxxx"),
            "超上限必须原样透传: {} 字节",
            text.len()
        );
    }

    /// 非流式路径（[`aggregate`]）**只还原一次**：自带结构化调用与自带 id 都不重复。
    #[tokio::test]
    async fn aggregate_recovers_the_echo_exactly_once() {
        let echo = format!(
            "{}\n{}",
            api::LEAK_MARKER,
            json!([{ "name": "search", "arguments": "{}" }])
        );
        let frames = vec![
            frame(&json!({"choices": [{"delta": {"content": echo}}]})),
            frame(&json!({"choices": [{"delta": {}, "finish_reason": "stop"}]})),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let out = aggregate(upstream_from(&frames), None).await;
        assert_eq!(out.tool_calls.len(), 1, "{:?}", out.tool_calls);
        let ids: std::collections::HashSet<String> = out
            .tool_calls
            .iter()
            .filter_map(|call| call["id"].as_str().map(str::to_string))
            .collect();
        assert_eq!(ids.len(), out.tool_calls.len(), "工具 id 不得重复: {out:?}");
        assert_eq!(out.content, "", "回声必须从正文清掉");
        assert_eq!(out.finish_reason, "tool_calls");
    }

    /// 流式端到端：合成帧经过**完整生产链**后，客户端只看到一组 `tool_calls`。
    #[tokio::test]
    async fn streaming_chain_yields_exactly_one_tool_call_set() {
        use std::sync::Arc;

        let echo = format!(
            "{}\n{}",
            api::LEAK_MARKER,
            json!([{ "name": "search", "arguments": "{}" }, { "name": "ls", "arguments": "{}" }])
        );
        let frames = vec![
            frame(&json!({"id": "c1", "choices": [{"delta": {"content": echo}}]})),
            frame(
                &json!({"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"total_tokens": 5}}),
            ),
            "data:{\"body\":\"[DONE]\"}\n".to_string(),
        ];
        let tapped = UsageTapStream::new(
            LeakGuardStream::new(
                QoderOpenAiStream::new(upstream_from(&frames)),
                Some(Arc::new(std::collections::HashSet::from([
                    "search".to_string(),
                    "ls".to_string(),
                ]))),
            ),
            std::sync::Arc::new(std::sync::Mutex::new(None::<Value>)),
            std::sync::Arc::new(std::sync::Mutex::new(None::<String>)),
        );
        let mut stream = tapped;
        let text = collect(&mut stream).await;
        assert!(!text.contains(api::LEAK_MARKER), "{text}");
        // 两个工具 ⇒ 两个 index（Anthropic 侧靠它归并）。
        assert!(text.contains("\"index\":0"), "{text}");
        assert!(text.contains("\"index\":1"), "{text}");
        assert_eq!(text.matches("\"tool_calls\":[").count(), 1, "{text}");
    }
}
