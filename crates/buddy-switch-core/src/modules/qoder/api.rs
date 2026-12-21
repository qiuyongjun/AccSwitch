//! Qoder 上游协议客户端 —— **两个通道**：
//!
//! | 通道 | 端点族 | 认证 |
//! |:--|:--|:--|
//! | **COSY 推理通道** | `/algo/api/v2/service/pro/sse/agent_chat_generation`（SSE）、`/algo/api/v2/model/list` | COSY 签名头（见 [`cosy`]） |
//! | **openapi 账号通道** | `/api/v1/deviceToken/refresh`、`/api/v1/jobToken/…`、`/sash/api/v1/me/daily-check-in/…`、`/api/v2/quota/usage`、`/api/v2/user/plan` | `Authorization: Bearer <access_token>` |
//!
//! ## 协议要点（都是实测形态，别凭直觉改）
//!
//! - **请求体过 [`cosy::qoder_encode`] 编码**后发送；**签名与 body 必须一致**
//!   （模型清单这种 GET 也要**带 body** `qoder_encode("{}")`，裸 GET 会 403）。
//! - 聊天响应是**信封 SSE**：`data:{"body":"<内层 OpenAI chunk>","statusCodeValue":200}`，
//!   结束帧 `data:{"body":"[DONE]"}`，`event:finish*` 是计时元数据（忽略）。
//!   解包见 [`unwrap_envelope_line`]，噪声字段清洗见 [`clean_chunk`]。
//! - 请求体以官方 baseprompt 为骨架（[`base_template`]），每次覆写 id / 模型配置 /
//!   会话 / 工具 / 参数 / business。
//! - 刷新通道是**普通 JSON POST**（不签名、不带 Bearer）；`expires_in` 单位是**毫秒**。
//! - 签到通道在 `/sash` 而非 `/api`；**国际版没有该接口**（404/405/410）——
//!   那要如实报「本区域未开放」，不是静默失败。
//!
//! ## 移植口径：**刻意未移植**的机制（每条都写明理由，别当遗漏）
//!
//! 1. **出站指纹清洗**（把客户端自称 "Claude Code"/"Codex CLI" 的提示词改写成中性文本）：
//!    防御性脱敏，涉及多张正则表；未移植期间客户端自带的 system 会**原样上行**。
//! 2. **泄漏回声的「散文切分 / 截断丢弃」**（正文里混着散文 + 工具调用回声时的高级处理）：
//!    [`parse_leaked_tool_calls`] 移植了**严格整段识别**这一主路径；散文切分依赖参考实现的
//!    逐字符状态机，无真机样本可回归，宁缺勿滥。
//! 3. **历史工具结果的暴露面削减**（长历史首尾保留 + 中间省略）：缓解措施而非协议刚需。
//! 4. **每模型思考档位支持表**（把不支持的档位映射到「最近的合法档位」）：
//!    需要一手实测每款模型的档位集合；当前**只透传官方词表内的取值**（见 [`canonical_effort`]），
//!    其余丢弃（上游对不认识的档位是「忽略」而非报错，丢弃不会形成错误请求）。
//! 5. **`validate_public_http_url` 类 SSRF 守卫**：本模块的 URL 全部由区域常量拼出，
//!    没有任何用户输入进 URL 的路径。
//!
//! ## 真机探针
//!
//! 本机无 Qoder 账号 ⇒ 各端点带 `#[ignore]` 探针（设 `QODER_LIVE_ACCESS_TOKEN` /
//! `QODER_LIVE_UID` 后可跑）。**没有真机证据前，不要声称某端点已验证**。

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::Client;
use serde_json::{Map, Value};
use uuid::Uuid;

use super::cosy::{self, CosyAccountInput};
use super::region::{self, QoderRegion};

/// 工具结果在**文本化历史**里的前缀（逐字节对齐；削减/回读都锚在它上面）。
pub const TOOL_RESULT_MARKER: &str = "[工具结果";
/// 助手工具调用的文本化标记（见 [`flatten_messages`] 的文本模式）。
pub const LEAK_MARKER: &str = "[assistant 请求调用工具]";
/// 上游给 delta 填充的空噪声字段（值为空时剥掉，避免客户端读到空壳字段）。
const NOISE_KEYS: [&str; 3] = ["extra_fields", "refusal", "reasoning_content"];
/// 结构化工具有效历史的作用域白名单（只在 CN 出口、且模型 key 前缀命中时启用）。
///
/// ⚠️ 匹配的是**模型 key**，不是 `display_name`。官方清单里 Qwen 族的 key 形如
/// `qfmodel` / `qmodel*` / `q37fmodel`（`Qwen3.8-Flash` 只是展示名），GLM 族形如
/// `gmodel` / `gfmodel` / `gm51model`（`GLM-5.3` 同理）。
///
/// ★ 2026-10-18（issue #46 的 B 项）：旧名单只有 `qwen` / `glm` / `gm4` / `gm5`
/// ⇒ **一个真实 key 都不命中** ⇒ CN 全量模型退化成文本模式，历史里的工具调用被序列化
/// 成标记文本塞进正文，模型回声后直接泄漏到用户界面（即 A 项的诱因）。
/// 刻意**不纳入** Kimi / MiniMax 族；DeepSeek 由 [`DEEPSEEK_MODEL_KEYS`] 单独处理。
const STRUCTURED_TOOL_HISTORY_WHITELIST: [&str; 9] = [
    "qmodel",  // qmodel / qmodel_38max …
    "qfmodel", // qfmodel / qfmodel_…
    "q37",     // q37fmodel
    "qwen",    // 兼容以 `qwen` 开头的 key（展示名形态）
    "gmodel",  // gmodel / gmodel_…
    "gfmodel", // gfmodel
    "gm5",     // gm51model（已被此前缀覆盖）
    "gm4",     // gm4model
    "glm",     // 兼容以 `glm` 开头的 key
];
/// DeepSeek 族的模型 key：历史多轮一致性与 `reasoning_content` 绑定。
const DEEPSEEK_MODEL_KEYS: [&str; 2] = ["dmodel", "dfmodel"];
/// 模型清单的**签名路径**（不含 query）。
///
/// ⚠️ 签名只覆盖 `urlparse(raw_url).path` —— **query 不参与签名**。拿带
/// `?Encode=1` 的整串去签，服务端按无 query 的 path 复算 ⇒ md5 不等 ⇒ 403。
pub const PATH_MODELS_SIGN: &str = "/algo/api/v2/model/list";
/// 模型清单**请求路径**（带 `Encode=1`；GET 也**必须带签名 body**）。
pub const PATH_MODELS_ENCODED: &str = "/algo/api/v2/model/list?Encode=1";

// ---------------------------------------------------------------------------
// 请求骨架（官方 baseprompt）
// ---------------------------------------------------------------------------

/// 官方请求骨架（`baseprompt.json`）。
///
/// ⚠️ 与官方原件的**两处精简**（都有依据，别还原）：
/// - `tools` 置空：模板自带的 14 个桌面端工具（Bash/Edit/…）**永不随请求发出**
///   （每请求都被客户端工具或 `[]` 覆盖；泄漏给普通客户端是明确要避免的形态）。
/// - `messages` 只留 system：两条空 user 轮次在任何路径上都不存活。
const BASE_TEMPLATE_JSON: &str = include_str!("baseprompt.json");

/// 解析一次、进程内复用的骨架。
pub fn base_template() -> Result<&'static Value, String> {
    static TEMPLATE: OnceLock<Result<Value, String>> = OnceLock::new();
    TEMPLATE
        .get_or_init(|| {
            serde_json::from_str::<Value>(BASE_TEMPLATE_JSON)
                .map_err(|error| format!("解析 Qoder 请求骨架失败: {error}"))
        })
        .as_ref()
        .map_err(|error| error.clone())
}

/// 模型元数据（`model_config` 的取值来源；来自模型清单条目）。
#[derive(Debug, Clone, PartialEq)]
pub struct ModelMeta {
    pub key: String,
    pub display_name: String,
    pub is_vl: bool,
    pub is_reasoning: bool,
    pub max_input_tokens: i64,
}

impl ModelMeta {
    /// 从模型清单条目（[`parse_model_list`] 的行）取元数据；缺字段用官方默认值兜底。
    pub fn from_catalog_entry(entry: &Value) -> Self {
        let key = entry
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let display_name = entry
            .get("display_name")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or(&key)
            .to_string();
        Self {
            key,
            display_name,
            is_vl: entry.get("is_vl").and_then(Value::as_bool).unwrap_or(false),
            is_reasoning: entry
                .get("is_reasoning")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            max_input_tokens: entry
                .get("max_input_tokens")
                .and_then(Value::as_i64)
                .unwrap_or(180_000),
        }
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 消息处理
// ---------------------------------------------------------------------------

/// OpenAI 的 `developer` 角色 → `system`（上游只认识 system/user/assistant）。
pub fn normalize_roles(messages: Option<&Vec<Value>>) -> Vec<Value> {
    let mut out = Vec::new();
    for message in messages.into_iter().flatten() {
        let Some(object) = message.as_object() else {
            continue;
        };
        let mut item = object.clone();
        if object.get("role").and_then(Value::as_str) == Some("developer") {
            item.insert("role".to_string(), Value::String("system".to_string()));
        }
        out.push(Value::Object(item));
    }
    out
}

/// content 拆解结果。
pub struct FlattenedContent {
    /// 纯文本（多段文本以 `\n` 连接；与旧行为一致）。
    pub text: String,
    /// 图片 URL（`data:` URL 原样保留）。
    pub images: Vec<String>,
    /// **有图时**才保留的多模态 parts（`[{type:"text"},{type:"image_url"}]`）；
    /// 无图时为 `None`（此时上游收纯文本字符串即可）。
    ///
    /// ★ 为何必须保留：上游**只读** message content 里的结构化 `image_url` parts，
    /// **不读**顶层 `image_urls` / `chat_context.imageUrls`（实测：填了顶层字段
    /// 模型仍回「我没有收到图片」；改成 parts 后才正确识别图像内容）。
    /// 所以带图消息的 content **不能**压成字符串。
    pub parts: Option<Vec<Value>>,
}

impl FlattenedContent {
    fn empty() -> Self {
        Self {
            text: String::new(),
            images: Vec::new(),
            parts: None,
        }
    }
}

/// 把 OpenAI content（字符串 / parts 列表 / 单个 part 对象）拆成
/// 纯文本 + 图片 + **保留形态的 parts**。
///
/// ★ 单 part 形态（`content` 直接给一个 part 对象而非列表）按**单元素列表**处理，
/// 绝不 `str()` —— 否则图像被字面量文本化（模型收到一段
/// `{"type":"image_url",...}` 字符串），图像从未真正到达模型。
pub fn flatten_content(content: Option<&Value>) -> FlattenedContent {
    match content {
        None | Some(Value::Null) => FlattenedContent::empty(),
        Some(Value::String(text)) => FlattenedContent {
            text: text.clone(),
            images: Vec::new(),
            parts: None,
        },
        Some(Value::Array(parts)) => flatten_parts(parts),
        Some(value @ Value::Object(_)) => flatten_parts(std::slice::from_ref(value)),
        Some(other) => FlattenedContent {
            text: other.to_string(),
            images: Vec::new(),
            parts: None,
        },
    }
}

/// 逐 part 拆解：文本进 `texts`，图片进 `images`；**有图时**同时保留 parts。
fn flatten_parts(parts: &[Value]) -> FlattenedContent {
    let mut texts: Vec<String> = Vec::new();
    let mut images: Vec<String> = Vec::new();
    let mut structured: Vec<Value> = Vec::new();
    for piece in parts {
        match piece {
            Value::String(text) => {
                texts.push(text.clone());
                structured.push(serde_json::json!({ "type": "text", "text": text }));
            }
            Value::Object(object) => {
                let piece_type = object.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(
                    piece_type,
                    "text" | "input_text" | "output_text" | "summary_text"
                ) {
                    if let Some(text) = object.get("text").and_then(Value::as_str) {
                        texts.push(text.to_string());
                        structured.push(serde_json::json!({ "type": "text", "text": text }));
                    }
                } else if matches!(piece_type, "image_url" | "image" | "input_image")
                    || object.contains_key("image_url")
                {
                    if let Some(url) = image_url_of(object) {
                        images.push(url.clone());
                        // ★ `detail` 必须跟着走：它是 OpenAI 的图片精度档位
                        //   （`low` / `high` / `auto`），丢了对高精度场景就是**掉画质**
                        //   ——分辨率与 token 消耗都由它决定。归一化只该改**形态**，
                        //   不该顺手摘掉语义字段。
                        let mut image = serde_json::json!({ "url": url });
                        if let Some(detail) = image_detail_of(object) {
                            image["detail"] = Value::String(detail);
                        }
                        structured
                            .push(serde_json::json!({ "type": "image_url", "image_url": image }));
                    }
                }
            }
            _ => {}
        }
    }
    let text = texts
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    // 有图才保留 parts（无图时上游收纯文本，保留数组只是噪音）。
    let parts = if images.is_empty() {
        None
    } else {
        Some(structured)
    };
    FlattenedContent {
        text,
        images,
        parts,
    }
}

/// 从一个图片 part 里取出 URL（兼容 `image_url` 为字符串 / 对象两种写法、
/// `data` + `mimeType` 的裸 base64 形态，以及 Anthropic 风格的 `source`）。
fn image_url_of(object: &serde_json::Map<String, Value>) -> Option<String> {
    let mut url = object
        .get("image_url")
        .or_else(|| object.get("url"))
        .and_then(|value| {
            if let Some(inner) = value.get("url") {
                inner.as_str()
            } else {
                value.as_str()
            }
        })
        .map(str::to_string);
    if url.is_none() {
        if let Some(data) = object.get("data").and_then(Value::as_str) {
            let mime = object
                .get("mimeType")
                .or_else(|| object.get("mime_type"))
                .and_then(Value::as_str)
                .unwrap_or("image/png");
            url = Some(format!("data:{mime};base64,{data}"));
        }
    }
    // Anthropic 风格：`{"type":"image","source":{"type":"base64","media_type":…,"data":…}}`
    // 或 `{"type":"image","source":{"type":"url","url":…}}`。
    if url.is_none() {
        if let Some(source) = object.get("source") {
            if let Some(link) = source.get("url").and_then(Value::as_str) {
                url = Some(link.to_string());
            } else if let Some(data) = source.get("data").and_then(Value::as_str) {
                let mime = source
                    .get("media_type")
                    .or_else(|| source.get("mediaType"))
                    .and_then(Value::as_str)
                    .unwrap_or("image/png");
                url = Some(format!("data:{mime};base64,{data}"));
            }
        }
    }
    url
}

/// 取图片精度档位（OpenAI `image_url.detail`）。
///
/// 两种位置都认：嵌在 `image_url` 对象里（chat 形态），或与 `image_url` 平级
/// （Responses 的 `input_image` 把 `detail` 放在 part 顶层）。Anthropic 的
/// `source` 形态没有这个字段 ⇒ `None`（别给它编一个默认值）。
fn image_detail_of(object: &serde_json::Map<String, Value>) -> Option<String> {
    object
        .get("image_url")
        .and_then(|value| value.get("detail"))
        .and_then(Value::as_str)
        .or_else(|| object.get("detail").and_then(Value::as_str))
        .map(str::to_string)
        .filter(|detail| !detail.is_empty())
}

/// 把 OpenAI content（字符串或 parts 列表）压成纯文本；图片单独收集。
///
/// ★ 图片**同时**保留在 [`flatten_content`] 的 `parts` 里 —— 上游只读
/// content 里的结构化 parts，见 [`FlattenedContent::parts`]。

/// 把 OpenAI content（字符串或 parts 列表）压成纯文本；图片单独收集。
///
/// ★ 图片**同时**保留在 [`flatten_content`] 的 `parts` 里 —— 上游只读
/// content 里的结构化 parts，见 [`FlattenedContent::parts`]。
pub fn flatten_content_text(content: Option<&Value>) -> (String, Vec<String>) {
    let flat = flatten_content(content);
    (flat.text, flat.images)
}

/// 扁平化结果：`(首个 system 文本, 历史消息, 图片 URL 列表)`。
pub struct FlattenedMessages {
    pub system_text: Option<String>,
    pub messages: Vec<Value>,
    pub images: Vec<String>,
}

/// 把客户端会话压平成上游可接受的 `{role, content}` 序列。
///
/// - 首个 system/developer 抽为 `system_text`（模板 system 的替换源）；
/// - `tool` 结果：`structured=true` 保留 `{role:"tool", tool_call_id, content}`
///   （**content 用空字符串而非 null**——null 会让上游丢掉配对的 assistant 消息）；
///   否则降级为 user 文本（`[工具结果 (name)]\n` 前缀）。
/// - assistant 的 `tool_calls`：structured 原样透传（arguments 统一成 JSON 字符串）；
///   否则序列化为 `<LEAK_MARKER>\n<JSON 数组>` 塞进 content。
/// - assistant 的 `reasoning_content` 仅在 `keep_reasoning=true`（DeepSeek 族）时保留。
pub fn flatten_messages(
    messages: &[Value],
    keep_reasoning: bool,
    structured: bool,
) -> FlattenedMessages {
    let mut system_text: Option<String> = None;
    let mut flat: Vec<Value> = Vec::new();
    let mut images: Vec<String> = Vec::new();

    for message in messages {
        let Some(object) = message.as_object() else {
            continue;
        };
        let role = object.get("role").and_then(Value::as_str).unwrap_or("");
        let flat_content = flatten_content(object.get("content"));
        let text = flat_content.text.clone();
        images.extend(flat_content.images.iter().cloned());

        if matches!(role, "system" | "developer") {
            if system_text.is_none() && !text.is_empty() {
                system_text = Some(text);
            }
            continue;
        }

        if role == "tool" {
            let name = object.get("name").and_then(Value::as_str).unwrap_or("");
            let body = text;
            if structured {
                flat.push(serde_json::json!({
                    "role": "tool",
                    "tool_call_id": object.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                    "content": body,
                }));
            } else {
                let suffix = if name.is_empty() {
                    String::new()
                } else {
                    format!(" ({name})")
                };
                flat.push(serde_json::json!({
                    "role": "user",
                    "content": format!("{TOOL_RESULT_MARKER}{suffix}]\n{body}"),
                }));
            }
            continue;
        }

        if role == "assistant" {
            let tool_calls = object.get("tool_calls").and_then(Value::as_array);
            if let Some(calls) = tool_calls.filter(|calls| !calls.is_empty()) {
                if structured {
                    let mut normalized = Vec::new();
                    for call in calls {
                        let call = call.as_object().cloned().unwrap_or_default();
                        let function = call
                            .get("function")
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default();
                        let arguments = match function.get("arguments") {
                            Some(Value::String(text)) => text.clone(),
                            Some(other @ (Value::Object(_) | Value::Array(_))) => {
                                serde_json::to_string(other).unwrap_or_default()
                            }
                            None | Some(Value::Null) => String::new(),
                            Some(other) => other.to_string(),
                        };
                        normalized.push(serde_json::json!({
                            "id": call.get("id").and_then(Value::as_str).unwrap_or(""),
                            "type": call.get("type").and_then(Value::as_str).unwrap_or("function"),
                            "function": {
                                "name": function.get("name").and_then(Value::as_str).unwrap_or(""),
                                "arguments": arguments,
                            },
                        }));
                    }
                    let mut item = Map::new();
                    item.insert("role".into(), Value::String("assistant".into()));
                    item.insert("content".into(), Value::String(text));
                    item.insert("tool_calls".into(), Value::Array(normalized));
                    if keep_reasoning {
                        if let Some(reasoning) = object.get("reasoning_content") {
                            item.insert(
                                "reasoning_content".into(),
                                Value::String(reasoning.as_str().unwrap_or("").to_string()),
                            );
                        }
                    }
                    flat.push(Value::Object(item));
                    continue;
                }
                // 文本模式：marker + 紧凑 JSON 数组（逐字对齐）。
                let rendered: Vec<Value> = calls
                    .iter()
                    .filter_map(|call| {
                        let call = call.as_object()?;
                        let function = call.get("function").and_then(Value::as_object)?;
                        let arguments = match function.get("arguments") {
                            Some(Value::String(text)) => text.clone(),
                            Some(other @ (Value::Object(_) | Value::Array(_))) => {
                                serde_json::to_string(other).unwrap_or_default()
                            }
                            None | Some(Value::Null) => String::new(),
                            Some(other) => other.to_string(),
                        };
                        Some(serde_json::json!({
                            "name": function.get("name").and_then(Value::as_str).unwrap_or(""),
                            "arguments": arguments,
                        }))
                    })
                    .collect();
                let echo = serde_json::to_string(&rendered).unwrap_or_else(|_| "[]".to_string());
                let content = if text.is_empty() {
                    format!("{LEAK_MARKER}\n{echo}")
                } else {
                    format!("{text}\n{LEAK_MARKER}\n{echo}")
                };
                flat.push(serde_json::json!({ "role": "assistant", "content": content }));
                continue;
            }

            let mut item = Map::new();
            item.insert("role".into(), Value::String("assistant".into()));
            item.insert("content".into(), Value::String(text));
            if keep_reasoning {
                if let Some(reasoning) = object.get("reasoning_content") {
                    item.insert(
                        "reasoning_content".into(),
                        Value::String(reasoning.as_str().unwrap_or("").to_string()),
                    );
                }
            }
            flat.push(Value::Object(item));
            continue;
        }

        // user 与其它角色原样保留。
        //
        // ★ 带图消息的 content **保留 parts 形态**：上游只读 content 里的结构化
        //   `image_url` parts，不读顶层 `image_urls`（实测填了顶层字段模型仍回
        //   「我没有收到图片」）。无图时仍是纯文本字符串，避免无谓的数组噪音。
        let content_value = match flat_content.parts.clone() {
            Some(parts) => Value::Array(parts),
            None => Value::String(text),
        };
        flat.push(serde_json::json!({ "role": role, "content": content_value }));
    }

    FlattenedMessages {
        system_text,
        messages: flat,
        images,
    }
}

/// 出站工具统一**嵌套** `tools[].function` 对象（上游对平铺形态报 400）。
///
/// - 已嵌套（`{type, function:{…}}`）⇒ 规整内部字段；
/// - 平铺 `{type:"function", name, …}` ⇒ 包成嵌套；
/// - 其余形态（`custom` 等上游不认的）⇒ **丢弃**（不发畸形请求）。
pub fn normalize_tools(tools: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for tool in tools {
        let Some(object) = tool.as_object() else {
            continue;
        };
        let mut function = Map::new();
        if let Some(inner) = object.get("function").and_then(Value::as_object) {
            let name = inner.get("name").and_then(Value::as_str).unwrap_or("");
            if name.is_empty() {
                continue;
            }
            function.insert("name".into(), Value::String(name.to_string()));
            if let Some(description) = inner.get("description").and_then(Value::as_str) {
                function.insert("description".into(), Value::String(description.to_string()));
            }
            function.insert(
                "parameters".into(),
                inner
                    .get("parameters")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({"type": "object", "properties": {}})),
            );
        } else {
            let tool_type = object
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("function");
            let name = object.get("name").and_then(Value::as_str).unwrap_or("");
            if tool_type != "function" || name.is_empty() {
                continue;
            }
            function.insert("name".into(), Value::String(name.to_string()));
            if let Some(description) = object.get("description").and_then(Value::as_str) {
                function.insert("description".into(), Value::String(description.to_string()));
            }
            function.insert(
                "parameters".into(),
                object
                    .get("parameters")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({"type": "object", "properties": {}})),
            );
        }
        out.push(serde_json::json!({ "type": "function", "function": function }));
    }
    out
}

// ---------------------------------------------------------------------------
// 思考档位
// ---------------------------------------------------------------------------

/// 请求侧的**原始**思考档位（提取顺序：`reasoning_effort` → `reasoning.effort` →
/// `thinking.effort`/`thinking.level`；不做任何归一化）。
pub fn extract_requested_effort(payload: &Value) -> Option<String> {
    let object = payload.as_object()?;
    if let Some(value) = object.get("reasoning_effort").and_then(Value::as_str) {
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    if let Some(value) = object
        .get("reasoning")
        .and_then(|reasoning| reasoning.get("effort"))
        .and_then(Value::as_str)
    {
        if !value.is_empty() {
            return Some(value.to_string());
        }
    }
    for key in ["effort", "level"] {
        if let Some(value) = object
            .get("thinking")
            .and_then(|thinking| thinking.get(key))
            .and_then(Value::as_str)
        {
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// 官方档位词表内的取值**原样透传**；关闭类取值统一成 `"none"`；其余**丢弃**。
///
/// （每模型的合法档位集合是实测数据，未移植——见模块头「刻意未移植」第 4 条。）
pub fn canonical_effort(effort: &str) -> Option<&'static str> {
    match effort.trim().to_ascii_lowercase().as_str() {
        "none" | "off" | "disabled" | "disable" | "false" | "0" | "no" => Some("none"),
        "minimal" => Some("minimal"),
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" => Some("max"),
        _ => None,
    }
}

/// 每条 `tool` 有 `tool_call_id`、每个 `assistant.tool_calls` 条目有 `id` —— 结构化的前提。
fn tool_ids_ok(messages: &[Value]) -> bool {
    for message in messages {
        let Some(object) = message.as_object() else {
            continue;
        };
        match object.get("role").and_then(Value::as_str) {
            Some("tool") => {
                let id = object
                    .get("tool_call_id")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if id.trim().is_empty() {
                    return false;
                }
            }
            Some("assistant") => {
                if let Some(calls) = object.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let id = call.get("id").and_then(Value::as_str).unwrap_or("");
                        if id.trim().is_empty() {
                            return false;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    true
}

/// 本次请求是否走结构化工具历史。
///
/// 与官方客户端的调用姿势对齐：**CN 出口 + 白名单模型前缀 + id 齐备**才启用；
/// 环境变量 `QD_STRUCTURED_TOOL_HISTORY=off/on` 可显式覆盖（`auto` 为默认）。
/// 任何情况下 id 不齐备都回退文本化（fail-safe：宁可少用，不发畸形请求）。
pub fn structured_tool_history_enabled(
    model_key: &str,
    region: QoderRegion,
    messages: &[Value],
) -> bool {
    if !tool_ids_ok(messages) {
        return false;
    }
    let mode = std::env::var("QD_STRUCTURED_TOOL_HISTORY")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match mode.as_str() {
        "off" => return false,
        "1" | "on" | "true" | "yes" | "enable" | "enabled" | "force" => return true,
        _ => {}
    }
    if region != QoderRegion::Cn {
        return false;
    }
    let key = model_key.trim().to_ascii_lowercase();
    !key.is_empty()
        && STRUCTURED_TOOL_HISTORY_WHITELIST
            .iter()
            .any(|prefix| key.starts_with(prefix))
}

// ---------------------------------------------------------------------------
// 请求体构造（骨架 + 覆写）
// ---------------------------------------------------------------------------

/// 由客户端请求构造 `agent_chat_generation` 上游请求体（随后过 [`cosy::qoder_encode`]）。
///
/// `region` 参与「结构化工具历史」的 auto 判据（只在 CN 出口启用的白名单规则）。
pub fn build_chat_body(
    payload: &Value,
    meta: &ModelMeta,
    region: QoderRegion,
    user_type: &str,
) -> Result<Value, String> {
    let template = base_template()?;
    let mut body = template.clone();

    let messages = normalize_roles(payload.get("messages").and_then(Value::as_array));
    let keep_reasoning = DEEPSEEK_MODEL_KEYS.contains(&meta.key.as_str());
    let structured = structured_tool_history_enabled(&meta.key, region, &messages);
    let flattened = flatten_messages(&messages, keep_reasoning, structured);

    // system：客户端给了就用客户端的；没给就保留模板自带的官方系统提示词。
    if let Some(system_text) = &flattened.system_text {
        body["messages"] = serde_json::json!([{ "role": "system", "content": system_text }]);
    }
    if let Some(array) = body.get_mut("messages").and_then(Value::as_array_mut) {
        array.extend(flattened.messages.iter().cloned());
    }

    // 最新用户提示词（chat_context 高亮 + business 会话名）。
    let mut prompt = String::new();
    for message in flattened.messages.iter().rev() {
        if message.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(content) = message.get("content").and_then(Value::as_str) {
                if !content.is_empty() {
                    prompt = content.to_string();
                    break;
                }
            }
        }
    }

    let request_id = Uuid::new_v4().to_string();
    body["request_id"] = Value::String(request_id.clone());
    body["chat_record_id"] = Value::String(request_id);
    body["request_set_id"] = Value::String(Uuid::new_v4().to_string());
    body["session_id"] = Value::String(Uuid::new_v4().to_string());
    body["stream"] = Value::Bool(true);
    body["agent_id"] = Value::String("agent_common".to_string());
    body["aliyun_user_type"] = Value::String(if user_type.is_empty() {
        cosy::DEFAULT_USER_TYPE.to_string()
    } else {
        user_type.to_string()
    });

    // model_config：以清单元数据为准，动态 key。
    let model_config = serde_json::json!({
        "key": meta.key,
        "display_name": meta.display_name,
        "model": "",
        "format": "openai",
        "is_vl": meta.is_vl,
        "is_reasoning": meta.is_reasoning,
        "api_key": "",
        "url": "",
        "source": "system",
        "max_input_tokens": meta.max_input_tokens,
    });
    body["model_config"] = model_config.clone();

    // chat_context：高亮文本 + 模型配置副本 + 图片。
    {
        let context = body
            .get_mut("chat_context")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "请求骨架缺 chat_context".to_string())?;
        if let Some(text) = context.get_mut("text").and_then(Value::as_object_mut) {
            text.insert("text".into(), Value::String(prompt.clone()));
        }
        if let Some(extra) = context.get_mut("extra").and_then(Value::as_object_mut) {
            if let Some(original) = extra
                .get_mut("originalContent")
                .and_then(Value::as_object_mut)
            {
                original.insert("text".into(), Value::String(prompt.clone()));
            }
            extra.insert("modelConfig".into(), model_config);
        }
        if !flattened.images.is_empty() {
            context.insert(
                "imageUrls".into(),
                serde_json::json!(flattened.images.clone()),
            );
            body["image_urls"] = serde_json::json!(flattened.images.clone());
        }
    }

    // parameters：max_tokens（客户端没给就保留骨架默认）+ 思考档位。
    {
        let parameters = body
            .get_mut("parameters")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "请求骨架缺 parameters".to_string())?;
        let max_tokens = payload
            .get("max_tokens")
            .or_else(|| payload.get("max_completion_tokens"))
            .and_then(Value::as_i64);
        if let Some(max_tokens) = max_tokens {
            parameters.insert("max_tokens".into(), Value::from(max_tokens));
        }
        if let Some(effort) = extract_requested_effort(payload) {
            if let Some(canonical) = canonical_effort(&effort) {
                parameters.insert(
                    "reasoning_effort".into(),
                    Value::String(canonical.to_string()),
                );
            }
        }
    }

    // tools：客户端给了用客户端的（统一嵌套），否则置空（泄漏桌面工具是明确要避免的形态）。
    let tools = payload
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| normalize_tools(tools))
        .unwrap_or_default();
    body["tools"] = Value::Array(tools);

    // business 会话卡片。
    {
        let business = body
            .get_mut("business")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "请求骨架缺 business".to_string())?;
        business.insert("id".into(), Value::String(Uuid::new_v4().to_string()));
        business.insert("begin_at".into(), Value::from(now_millis()));
        let name = if prompt.is_empty() {
            "chat".to_string()
        } else {
            prompt.chars().take(30).collect()
        };
        business.insert("name".into(), Value::String(name));
        business
            .entry("product".to_string())
            .or_insert_with(|| Value::String("cli".to_string()));
        business
            .entry("type".to_string())
            .or_insert_with(|| Value::String("agent".to_string()));
        business
            .entry("stage".to_string())
            .or_insert_with(|| Value::String("start".to_string()));
    }

    Ok(body)
}

// ---------------------------------------------------------------------------
// 信封 SSE 解包
// ---------------------------------------------------------------------------

/// 去掉 `data:` 前缀（多前缀也处理；`:` 注释行与空行返回空串）。
pub fn strip_data_prefix(line: &str) -> String {
    let mut text = line.trim();
    if text.is_empty() || text.starts_with(':') {
        return String::new();
    }
    while let Some(rest) = text.strip_prefix("data:") {
        text = rest.trim();
    }
    if text.is_empty() || text.starts_with(':') {
        return String::new();
    }
    text.to_string()
}

/// 剥掉上游给 delta 填充的空噪声字段；整个 delta 空且无 `finish_reason` ⇒ 空串（跳过）。
pub fn clean_chunk(raw: &str) -> String {
    let Ok(mut object) = serde_json::from_str::<Value>(raw) else {
        return raw.to_string();
    };
    let Some(choices) = object.get_mut("choices").and_then(Value::as_array_mut) else {
        return raw.to_string();
    };
    let mut changed = false;
    let mut empty_choices = 0usize;
    let total = choices.len();
    for choice in choices.iter_mut() {
        let Some(choice_object) = choice.as_object_mut() else {
            continue;
        };
        // `finish_reason` 判断先做完（在可变借 `delta` 之前），避免借用冲突。
        let finish = choice_object
            .get("finish_reason")
            .map(|value| !value.is_null())
            .unwrap_or(false);
        let mut delta_is_empty = false;
        if let Some(delta) = choice_object
            .get_mut("delta")
            .and_then(Value::as_object_mut)
        {
            if let Some(function_call) = delta.get("function_call") {
                let empty = match function_call.as_object() {
                    Some(object) => !object.contains_key("name"),
                    None => function_call.is_null(),
                };
                if empty {
                    delta.remove("function_call");
                    changed = true;
                }
            }
            if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                if tool_calls.is_empty() {
                    delta.remove("tool_calls");
                    changed = true;
                }
            }
            for key in NOISE_KEYS {
                if let Some(value) = delta.get(key) {
                    if !value_truthy(value) {
                        delta.remove(key);
                        changed = true;
                    }
                }
            }
            delta_is_empty = delta.is_empty();
        }
        if delta_is_empty && !finish {
            empty_choices += 1;
        }
    }
    if total > 0 && empty_choices == total {
        return String::new();
    }
    if changed {
        serde_json::to_string(&object).unwrap_or_else(|_| raw.to_string())
    } else {
        raw.to_string()
    }
}

fn value_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|n| n != 0.0).unwrap_or(false),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// 一行上游 SSE 的解包结果。
#[derive(Debug, Clone, PartialEq)]
pub enum ChatFrame {
    /// 注释 / 空行 / 无内容帧 —— 跳过。
    Skip,
    /// 流结束（`body == "[DONE]"`）。
    Done,
    /// 一个内层 OpenAI chunk（已清洗；JSON 字符串）。
    Chunk(String),
    /// 上游报错帧（`statusCodeValue != 200`），`detail` 为错误详情。
    UpstreamError { status: u16, detail: String },
}

/// 解包一行信封 SSE（见模块头的帧形态）。
pub fn unwrap_envelope_line(line: &str) -> ChatFrame {
    // ★ 先过「非信封错误形态」守卫：上游有一类失败是 **HTTP 200 + 非信封错误帧**
    //   （真机取证 2026-10-17，Qoder CN：`event:error` + Jackson 堆栈 +
    //   `{"success":false,"msgCode":500,…}`，三行都没有 `body`/`statusCodeValue`）。
    //   旧实现逐行 Skip ⇒ 客户端拿到一个**静默的空补全**（0 token），排查方向被带偏。
    if let Some(frame) = unwrap_non_envelope_error(line.trim()) {
        return frame;
    }
    let data = strip_data_prefix(line);
    if data.is_empty() {
        return ChatFrame::Skip;
    }
    let Ok(outer) = serde_json::from_str::<Value>(&data) else {
        return ChatFrame::Skip;
    };
    let Some(outer) = outer.as_object() else {
        return ChatFrame::Skip;
    };
    let status = outer
        .get("statusCodeValue")
        .and_then(Value::as_i64)
        .or_else(|| {
            outer
                .get("statusCodeValue")
                .and_then(Value::as_str)
                .and_then(|text| text.parse::<i64>().ok())
        });
    if let Some(status) = status {
        if status != 200 {
            let detail = match outer.get("body") {
                Some(Value::String(text)) => text.chars().take(400).collect(),
                Some(other) => other.to_string().chars().take(400).collect(),
                None => String::new(),
            };
            return ChatFrame::UpstreamError {
                status: status as u16,
                detail,
            };
        }
    }
    let Some(Value::String(body)) = outer.get("body") else {
        return ChatFrame::Skip;
    };
    if body == "[DONE]" {
        return ChatFrame::Done;
    }
    let cleaned = clean_chunk(body);
    if cleaned.is_empty() {
        return ChatFrame::Skip;
    }
    ChatFrame::Chunk(cleaned)
}

/// 非信封形态的错误帧识别（保守白名单：只认**明确**的错误信号）。
///
/// 判据顺序与「宁可漏判也不误杀正常帧」的纪律一致：
/// 1. `event:` 行只有含 `error` 才算错误（`event:finish` 一类计时元数据仍走 Skip）；
/// 2. JSON 对象必须**没有信封字段**（`body` / `statusCodeValue` 都没有）才可能被判错
///    —— 有信封字段的行走 [`unwrap_envelope_line`] 的原路径（含非 200 报错）；
/// 3. 错误信号 = `success:false` / 非 0 `msgCode` / 非 0 `code` / 非空 `error` /
///    Java 异常转储（`stackTrace` / `localizedMessage` / `exception`），
///    与 WorkBuddy 侧 `error_sniffer` 同一套信号词。
fn unwrap_non_envelope_error(text: &str) -> Option<ChatFrame> {
    if text.is_empty() {
        return None;
    }
    if let Some(rest) = text.strip_prefix("event:") {
        if rest.trim().starts_with("error") {
            return Some(ChatFrame::UpstreamError {
                status: 502,
                detail: "上游以 event:error 结束本流（非信封错误帧）".to_string(),
            });
        }
        return None;
    }
    let data = strip_data_prefix(text);
    if data.is_empty() {
        return None;
    }
    let Ok(Value::Object(object)) = serde_json::from_str::<Value>(&data) else {
        return None;
    };
    if object.contains_key("body") || object.contains_key("statusCodeValue") {
        return None;
    }
    let exception_dump = object.contains_key("stackTrace")
        || object.contains_key("localizedMessage")
        || object.contains_key("exceptionClass");
    // ★ `code` / `msgCode` 只认「非 0 且不在 2xx」：`{"code":200,"message":"ok"}` 这类
    //   「业务成功」信封很常见，把它判成错误就等于把正常帧变成上游错误。
    let code = error_code(&object, "msgCode").or_else(|| error_code(&object, "code"));
    let has_error_signal = exception_dump
        || matches!(object.get("success"), Some(Value::Bool(false)))
        || code.is_some()
        || object
            .get("error")
            .map(|value| match value {
                Value::Null => false,
                Value::Object(map) => !map.is_empty(),
                Value::String(text) => !text.trim().is_empty(),
                _ => true,
            })
            .unwrap_or(false);
    if !has_error_signal {
        return None;
    }
    let status = code
        .filter(|value| (100..600).contains(value))
        .unwrap_or(502);
    let detail = ["message", "msgInfo", "msg", "localizedMessage", "error"]
        .iter()
        .find_map(|key| object.get(*key).and_then(nonempty_str))
        .map(|text| text.chars().take(400).collect())
        .unwrap_or_else(|| data.chars().take(400).collect());
    Some(ChatFrame::UpstreamError {
        status: status as u16,
        detail,
    })
}

/// 取一个非空字符串（`error` 键在异常转储里可能是对象，此时不参与取词）。
fn nonempty_str(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// 取「业务错误码」：`0`（无错误）与 **2xx**（业务成功信封，如 `{"code":200}`）不算错误。
fn error_code(object: &serde_json::Map<String, Value>, key: &str) -> Option<i64> {
    let value = object.get(key)?;
    let number = value.as_i64().or_else(|| {
        value
            .as_str()
            .and_then(|text| text.trim().parse::<i64>().ok())
    })?;
    if number == 0 || (200..300).contains(&number) {
        return None;
    }
    Some(number)
}

// ---------------------------------------------------------------------------
// 泄漏回声还原（严格整段识别）
// ---------------------------------------------------------------------------

/// 把模型复述的「marker + JSON 数组」还原成结构化 `tool_calls`。
///
/// **严格守卫**（避免把「讨论该标记的普通回复」误判为工具调用）：
/// 整段 trim 后必须恰好是 marker + JSON 数组（可带 ``` 围栏）；数组非空；
/// 每项 name 非空、arguments 为合法 JSON；声明了工具时全部命中声明集合。
///
/// 返回 `(tool_calls, clean_text)`；识别成功时 `clean_text` 为空串。
pub fn parse_leaked_tool_calls(
    text: &str,
    allowed_names: Option<&HashSet<String>>,
) -> (Option<Vec<Value>>, String) {
    let mut t = text.trim().to_string();
    if t.starts_with("```") && t.ends_with("```") && t.len() > 6 {
        let mut inner = t[3..t.len() - 3].to_string();
        if inner.len() >= 4 && inner[..4].eq_ignore_ascii_case("json") {
            inner = inner[4..].to_string();
        }
        t = inner.trim().to_string();
    }
    let Some(rest) = t.strip_prefix(LEAK_MARKER) else {
        return (None, text.to_string());
    };
    let rest = rest.trim();
    if !(rest.starts_with('[') && rest.ends_with(']')) {
        return (None, text.to_string());
    }
    let Ok(array) = serde_json::from_str::<Value>(rest) else {
        return (None, text.to_string());
    };
    let Some(items) = array.as_array().filter(|items| !items.is_empty()) else {
        return (None, text.to_string());
    };
    let mut calls = Vec::new();
    for item in items {
        let Some(object) = item.as_object() else {
            return (None, text.to_string());
        };
        let Some(name) = object.get("name").and_then(Value::as_str) else {
            return (None, text.to_string());
        };
        if name.trim().is_empty() {
            return (None, text.to_string());
        }
        let arguments = match object.get("arguments") {
            Some(Value::String(text)) => text.clone(),
            Some(other @ (Value::Object(_) | Value::Array(_))) => {
                serde_json::to_string(other).unwrap_or_default()
            }
            _ => return (None, text.to_string()),
        };
        if !arguments.trim().is_empty() && serde_json::from_str::<Value>(&arguments).is_err() {
            return (None, text.to_string());
        }
        calls.push(serde_json::json!({
            "id": format!("call_{}", Uuid::new_v4().simple()),
            "type": "function",
            "function": { "name": name.trim(), "arguments": arguments },
        }));
    }
    if let Some(allowed) = allowed_names {
        let all_allowed = calls.iter().all(|call| {
            call.get("function")
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
                .map(|name| allowed.contains(name))
                .unwrap_or(false)
        });
        if !all_allowed {
            return (None, text.to_string());
        }
    }
    (Some(calls), String::new())
}

// ---------------------------------------------------------------------------
// 模型清单
// ---------------------------------------------------------------------------

/// 解析模型清单响应：`{"chat":[{key, display_name, …}]}` →
/// **官方条目全字段原样透传**（不裁剪 enable/strategies/…），仅补 `id`/`name` 兼容键。
pub fn parse_model_list(payload: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let Some(chat) = payload.get("chat").and_then(Value::as_array) else {
        return out;
    };
    for entry in chat {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let Some(key) = object.get("key").and_then(Value::as_str) else {
            continue;
        };
        if key.is_empty() {
            continue;
        }
        let mut row = object.clone();
        let display = object
            .get("display_name")
            .and_then(Value::as_str)
            .unwrap_or(key)
            .to_string();
        row.insert("id".into(), Value::String(key.to_string()));
        row.entry("name".to_string())
            .or_insert_with(|| Value::String(display.clone()));
        row.entry("display_name".to_string())
            .or_insert_with(|| Value::String(display));
        out.push(Value::Object(row));
    }
    out
}

// ---------------------------------------------------------------------------
// openapi 通道：刷新 / 签到 / 额度 / 套餐
// ---------------------------------------------------------------------------

/// 刷新族（按**令牌前缀**路由，见 `token.rs`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshKind {
    /// `drt-` → `/api/v1/deviceToken/refresh`
    Device,
    /// `jrt-` → `/api/v1/jobToken/refresh`
    Job,
}

/// 刷新结果。
#[derive(Debug, Clone, PartialEq)]
pub struct TokenRefresh {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// 过期时刻（unix 秒）。`expires_in` 单位是**毫秒**；两个字段都缺时按**令牌家族**兜底
    /// （`jrt-` 24 小时 / `drt-` 30 天，见 [`FALLBACK_EXPIRY_JOB_SECS`]）。
    pub expires_at: i64,
}

/// 解析刷新响应（`kind` 决定 token 字段名）。
pub fn parse_refresh_response(
    kind: RefreshKind,
    data: &Value,
    previous_refresh: &str,
) -> TokenRefresh {
    let access_token = match kind {
        RefreshKind::Device => data
            .get("token")
            .or_else(|| data.get("device_token"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        RefreshKind::Job => data
            .get("token")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    };
    let refresh_token = data
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            if previous_refresh.is_empty() {
                None
            } else {
                Some(previous_refresh.to_string())
            }
        });
    TokenRefresh {
        access_token,
        refresh_token,
        // ★ issue #130 §5.3：兜底寿命按**令牌家族**取 —— `jrt-` 约 24 小时，
        //   `drt-` 约 30 天。共用 30 天会把 24 小时寿命的令牌标成「还有一个月」，
        //   于是保活永远跳过它，直到它 401。
        expires_at: token_expiry_with_fallback(
            data,
            match kind {
                RefreshKind::Job => FALLBACK_EXPIRY_JOB_SECS,
                RefreshKind::Device => FALLBACK_EXPIRY_DEFAULT_SECS,
            },
        ),
    }
}

/// 从 JSON 里读一个整数 —— **同时接受浮点**。
///
/// ★★ 这条不是「顺手兼容」，是**真机取证后的必修项**：上游的额度响应里
/// `remaining` / `total` / `used` 都是 **浮点**（实测 `{"remaining":99.0,"total":100.0}`），
/// 而 `Value::as_i64()` 对 `99.0` 返回 `None`。只认整数的写法会让**有余额的账号显示成
/// 0 / 0** —— 界面上那是「这个号没积分了」，而它其实还有 99 —— **谎报**，比报错坏得多。
///
/// 取整用 `round`（额度是 credits 的整数语义；上游给 `.0` 是序列化形态，不是真小数）。
/// 非数值（字符串 / null / 对象）仍返回 `None`，由调用方决定是 0 还是「未知」。
pub(crate) fn as_num(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_f64().map(|number| number.round() as i64))
        .or_else(|| {
            value
                .as_str()
                .and_then(|text| text.trim().parse::<f64>().ok())
                .map(|n| n.round() as i64)
        })
}

/// 兜底寿命（秒）：`jrt-`（Job 家族）的 access token 实测约 **24 小时**，
/// 其余（`drt-` 设备令牌 / OAuth 登录）约 **30 天**。
///
/// ## 为什么必须按家族分开（issue #130 §5.3）
///
/// 改造前两者共用「30 天」这一个兜底。若某次 `jrt-` 刷新响应里既没有 `expires_in`
/// 也没有 `expires_at`，到期时刻会被写成「30 天后」，而**真实寿命只有 24 小时** ⇒
/// 此后 `needs_keepalive` 一直判「还剩 29 天，不用刷」，保活对这个号**彻底失效**，
/// 直到它 401（再被判 `AuthDead`，只能人工恢复）。
///
/// 这条与窗口大小无关：窗口调到 48 小时也救不了，因为**判据输入本身是错的**。
pub const FALLBACK_EXPIRY_JOB_SECS: i64 = 24 * 3_600;

/// 兜底寿命（秒）：`drt-` / OAuth 家族（约 30 天）。
pub const FALLBACK_EXPIRY_DEFAULT_SECS: i64 = 30 * 86_400;

/// `expires_in`（毫秒）/ `expires_at`（RFC3339）→ unix 秒；都没有按 30 天。
///
/// ⚠️ 不知道令牌家族时**只能**用 30 天兜底。刷新路径请用
/// [`token_expiry_with_fallback`] 并按 [`RefreshKind`] 传对应家族的兜底值
/// （见 [`FALLBACK_EXPIRY_JOB_SECS`]）。
pub fn token_expiry(data: &Value) -> i64 {
    token_expiry_with_fallback(data, FALLBACK_EXPIRY_DEFAULT_SECS)
}

/// 同 [`token_expiry`]，但「两个字段都没有」时用调用方给的家族兜底。
pub fn token_expiry_with_fallback(data: &Value, fallback_secs: i64) -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0);
    if let Some(expires_in) = data.get("expires_in").and_then(as_num) {
        return now + expires_in / 1000;
    }
    if let Some(text) = data.get("expires_at").and_then(Value::as_str) {
        if let Ok(datetime) = chrono::NaiveDateTime::parse_from_str(
            text.get(..19).unwrap_or(text),
            "%Y-%m-%dT%H:%M:%S",
        ) {
            return datetime.and_utc().timestamp();
        }
    }
    now + fallback_secs
}

/// 签到状态。
#[derive(Debug, Clone, PartialEq)]
pub struct CheckinStatus {
    /// 上游原始状态词（`CLAIMABLE` / `CLAIMED` / `DISABLED` …）。
    pub status: String,
    /// 活动是否活跃（CLAIMABLE / CLAIMED）。
    pub active: bool,
    pub today_checked_in: bool,
    pub streak_days: i64,
    pub total_claim_days: i64,
    pub reward_credits: i64,
    pub total_reward_credits: i64,
    pub next_claim_at: i64,
    pub last_claimed_at: i64,
    pub reward_expires_at: i64,
}

/// 解析签到状态响应；`today` 是本地日期 `YYYY-MM-DD`（由调用方注入，纯函数可测）。
pub fn parse_checkin_status(payload: &Value, today: &str) -> CheckinStatus {
    let status = payload
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let last_claimed_at = payload
        .get("lastClaimedAt")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let last_day = if last_claimed_at > 0 {
        chrono::DateTime::from_timestamp(last_claimed_at, 0)
            .map(|datetime| {
                datetime.with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
            })
            .map(|datetime| datetime.format("%Y-%m-%d").to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };
    // ⚠️ 走 [`as_num`] 而不是 `as_i64`：上游把计数写成浮点（`1.0`）时 `as_i64` 会返回 None
    //    ⇒ 连续签到天数 / 累计领取次数全部静默变 0。
    let num = |key: &str| payload.get(key).and_then(as_num).unwrap_or(0);
    CheckinStatus {
        active: status == "CLAIMABLE" || status == "CLAIMED",
        today_checked_in: status == "CLAIMED" && last_day == today,
        streak_days: num("currentStreakDays"),
        total_claim_days: num("totalClaimDays"),
        reward_credits: num("rewardCredits"),
        total_reward_credits: num("totalRewardCredits"),
        next_claim_at: num("nextClaimAt"),
        last_claimed_at,
        reward_expires_at: num("rewardExpiresAt"),
        status,
    }
}

/// 一个额度桶（`userQuota` / `addOnQuota`）的三标量。
///
/// 与聚合值分开暴露：两者的**到期口径不同** —— 套餐额度在账期结束时刷新，
/// 资源包逐包独立到期（官方规则：每笔 30 天）。卡片必须分开渲染，不能把套餐的
/// `expiresAt` 套在包含资源包的聚合余额上（2026-11-25 用户报障）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaBucket {
    pub remaining: i64,
    pub used: i64,
    pub total: i64,
}

/// 额度视图（userQuota + addOnQuota 的聚合，并保留两个桶）。
#[derive(Debug, Clone, PartialEq)]
pub struct QuotaView {
    pub remaining: i64,
    pub used: i64,
    pub total: i64,
    /// 套餐内额度（`userQuota`）。上游没给这个键 ⇒ `None`（不编一个 0/0 桶）。
    pub plan: Option<QuotaBucket>,
    /// 加购资源包汇总（`addOnQuota`）。上游没给这个键 ⇒ `None`。
    pub add_on: Option<QuotaBucket>,
    pub is_exceeded: bool,
    /// **套餐桶**的刷新时刻（Unix **毫秒**，Qoder SDK 的 `expiresAt` 口径）。
    ///
    /// ⚠️ 只描述 `plan`：资源包（`add_on`）在聚合接口里没有到期时间，逐包到期只在
    /// 网页会话通道。缺失或不可信 ⇒ `None` —— 不编刷新日。
    pub expires_at: Option<i64>,
    /// 上游用「9999-12-31」（哨兵时刻）表示**不过期**。
    ///
    /// 不能把它当真实日期渲染 —— 界面上会出现「9999-12-31 08:00 到期」（2026-10-29 用户报障）。
    /// 此时 `expires_at` 为 `None`，本标记让前端写「长期有效」而不是「到期未知」。
    pub expires_forever: bool,
    /// 原始响应透传（页面上「资源包明细」等展示字段的来源）。
    pub raw: Value,
}

/// 「不过期」哨兵的下界：9999-12-31T00:00:00Z（Unix 毫秒）。
///
/// 上游实际下发的就是这一天（本机实测显示为本地 `9999-12-31 08:00`，即 UTC+8）。
/// 用下界而不是等值：同一哨兵可能带当天时分秒（`…T23:59:59Z`），都该按「不过期」处理。
const FOREVER_EXPIRY_MS: i64 = 253_402_214_400_000;

fn is_forever_expiry(value: i64) -> bool {
    value >= FOREVER_EXPIRY_MS
}

/// 解析额度响应。
///
/// **退化守卫**：两个 quota 键都缺失，或给出的桶里**没有任何可解析的数值字段**
/// （`remaining` / `used` / `total` 全缺或非数字）⇒ `Err` —— **拒绝把解析不了的响应
/// 写成 0 余额**（0 是谎报，报错是诚实）。
///
/// ⚠️ `isQuotaExceeded=true` 且显式全 0 的桶是**合法读数**，不是退化：套餐没有配额 /
/// 用完时上游会回 `userQuota: {remaining:0, used:0, total:0}`（2026-12-21 真机实测，
/// 个人版账号）。旧守卫把「exceeded 且全 0」一律拒绝 ⇒ 该账号每次刷新都落 `ok:false`
/// （一键刷新恒报「部分数据未更新」、卡片退回旧缓存）。「有没有数值」与「数值是不是 0」
/// 必须分开判。
pub fn parse_quota(payload: &Value) -> Result<QuotaView, String> {
    let user_quota = payload.get("userQuota").and_then(Value::as_object);
    let add_on_quota = payload.get("addOnQuota").and_then(Value::as_object);
    if user_quota.is_none() && add_on_quota.is_none() {
        return Err("额度响应缺少 userQuota / addOnQuota（解析不了，拒绝写 0）".to_string());
    }
    // ⚠️ 走 [`as_num`]（同时接受浮点）—— 实测上游给的就是 `99.0 / 100.0 / 1.0`，
    //    用 `as_i64` 会把一份**有余额**的额度解析成 `0 / 0 / 0`（谎报「已用完」）。
    let num = |source: Option<&Map<String, Value>>, key: &str| {
        source.and_then(|object| object.get(key)).and_then(as_num)
    };
    /* 退化守卫只看「有没有可解析的数值」：桶存在但没有任何数字（空对象 / 只有单位名）
    ⇒ 解析不了，拒绝写 0。显式给出的 0 是真读数，放行。 */
    let has_any_number = [user_quota, add_on_quota]
        .into_iter()
        .flatten()
        .any(|object| {
            ["remaining", "used", "total"]
                .iter()
                .any(|key| num(Some(object), key).is_some())
        });
    if !has_any_number {
        return Err("额度响应缺少可解析的数值字段（解析不了，拒绝写 0）".to_string());
    }
    let bucket = |source: Option<&Map<String, Value>>| {
        source.map(|object| QuotaBucket {
            remaining: num(Some(object), "remaining").unwrap_or(0),
            used: num(Some(object), "used").unwrap_or(0),
            total: num(Some(object), "total").unwrap_or(0),
        })
    };
    let plan = bucket(user_quota);
    let add_on = bucket(add_on_quota);
    let remaining =
        plan.map_or(0, |bucket| bucket.remaining) + add_on.map_or(0, |bucket| bucket.remaining);
    let used = plan.map_or(0, |bucket| bucket.used) + add_on.map_or(0, |bucket| bucket.used);
    let total = plan.map_or(0, |bucket| bucket.total) + add_on.map_or(0, |bucket| bucket.total);
    let is_exceeded = payload
        .get("isQuotaExceeded")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    /* 顶层 `expiresAt` 是**套餐桶**的刷新时刻（Qoder SDK References：`expiresAt` = 当前
    套餐/额度到期时间，Unix **毫秒**）。⚠️ 它**不**覆盖 `addOnQuota`：资源包逐包独立到期，
    聚合接口不给它的到期时间，逐包到期只在网页会话通道（2026-11-25 用户报障）。
    ⚠️ 只收**像毫秒**的值：小于 1e12 的不可能是当代毫秒时刻（若是秒，按毫秒渲染会变成
    1970）。宁可把到期写成「未知」，也不谎报。
    ⚠️ 「9999-12-31」是**不过期**哨兵（[`FOREVER_EXPIRY_MS`]）：不能把它当真实日期，
    否则界面显示「9999-12-31 08:00 到期」（2026-10-29 用户报障）。 */
    let raw_expires = payload
        .get("expiresAt")
        .and_then(as_num)
        .filter(|value| *value >= 1_000_000_000_000);
    let expires_forever = raw_expires.is_some_and(is_forever_expiry);
    let expires_at = raw_expires.filter(|value| !is_forever_expiry(*value));
    Ok(QuotaView {
        remaining,
        used,
        total,
        plan,
        add_on,
        is_exceeded,
        expires_at,
        expires_forever,
        raw: payload.clone(),
    })
}

/// openapi 通道的请求头集（逐字对齐官方客户端）。
pub fn openapi_headers(
    region: QoderRegion,
    uid: &str,
    access_token: &str,
) -> Vec<(String, String)> {
    let spec = region::realm_spec(region);
    let request_id = format!(
        "{}-{:06}",
        super::device::derive_id(uid, "req"),
        now_millis() % 1_000_000
    );
    vec![
        ("Content-Type".into(), "application/json".into()),
        ("Accept".into(), "application/json, text/plain, */*".into()),
        ("User-Agent".into(), spec.user_agent.to_string()),
        ("Authorization".into(), format!("Bearer {access_token}")),
        ("X-Request-ID".into(), request_id),
        (
            "X-Machine-ID".into(),
            super::device::derive_id(uid, "machine"),
        ),
        (
            "X-Session-ID".into(),
            super::device::derive_id(uid, "session"),
        ),
        ("Origin".into(), spec.website.to_string()),
        ("Referer".into(), format!("{}/", spec.website)),
    ]
}

// ---------------------------------------------------------------------------
// HTTP 执行层
// ---------------------------------------------------------------------------

/// 进程内复用的 HTTP 客户端（连接池）。
pub fn shared_client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .connect_timeout(std::time::Duration::from_secs(15))
                .build()
                .map_err(|error| format!("构造 HTTP 客户端失败: {error}"))
        })
        .as_ref()
        .map_err(|error| error.clone())
}

/// 把一组 `(name, value)` 头**替换式**地合进请求。
///
/// ⚠️ 不能用 `RequestBuilder::header` —— 它底层是 `HeaderMap::append`。`.json()` 已经
/// 写过一次 `Content-Type`，再 append 一次会让上游收到**两个** `Content-Type`：Qoder
/// 网关对重复的媒体类型头直接回 `HTTP 400`（`rawMessage: code=415, Unsupported Media
/// Type`），**令牌刷新与签到领取因此必然失败**（2026-10-29 真机对照：同一个非法令牌，
/// 单头 → 401，双头 → 415）。
fn apply_headers(
    request: reqwest::RequestBuilder,
    headers: &[(String, String)],
) -> reqwest::RequestBuilder {
    let mut merged = reqwest::header::HeaderMap::new();
    for (name, value) in headers {
        match (
            reqwest::header::HeaderName::from_bytes(name.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            (Ok(name), Ok(value)) => {
                merged.insert(name, value);
            }
            // 非法头名 / 头值：交回 reqwest 产出 builder 错误（与原先 `.header()` 同行为），
            // 不能静默丢掉 —— 丢掉鉴权头会变成「请求发出去了但没有凭据」。
            _ => return request.header(name.as_str(), value.as_str()),
        }
    }
    request.headers(merged)
}

/// 上游错误是否属于「凭据被拒」（可尝试自动续期后重试）。
///
/// 本模块的 openapi 错误都带 `HTTP <status>` 前缀（见 `quota_usage` / `user_plan`
/// / `checkin_*`），因此按状态码判定是稳定的；同时兼容少数上游把原因写成
/// `unauthorized` 的形态。**不认 `403` 之外的业务码** —— 那些是权限/额度问题，
/// 刷新令牌不会让它们变好。
pub fn is_auth_error(message: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    lowered.contains("http 401")
        || lowered.contains("http 403")
        || lowered.contains("unauthorized")
        || lowered.contains("unauthenticated")
}

/// 刷新令牌：按 `kind` 路由到 device / job 刷新端点（普通 JSON POST，不签名）。
pub async fn refresh_token(
    region: QoderRegion,
    kind: RefreshKind,
    refresh_token: &str,
) -> Result<TokenRefresh, String> {
    let spec = region::realm_spec(region);
    let path = match kind {
        RefreshKind::Device => super::PATH_DEVICE_TOKEN_REFRESH,
        RefreshKind::Job => super::PATH_JOB_TOKEN_REFRESH,
    };
    let client = shared_client()?;
    let response = apply_headers(
        client
            .post(format!("{}{path}", spec.openapi_base))
            .json(&serde_json::json!({ "refresh_token": refresh_token })),
        &[
            ("Content-Type".into(), "application/json".into()),
            ("Accept".into(), "application/json".into()),
            ("User-Agent".into(), spec.user_agent.to_string()),
        ],
    )
    .timeout(std::time::Duration::from_secs(30))
    .send()
    .await
    .map_err(|error| format!("刷新令牌请求失败: {error}"))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| format!("读取刷新响应失败: {error}"))?;
    if !status.is_success() {
        let detail = body.chars().take(160).collect::<String>();
        return Err(format!("刷新令牌失败: HTTP {} {detail}", status.as_u16()));
    }
    let data: Value =
        serde_json::from_str(&body).map_err(|error| format!("刷新响应不是 JSON: {error}"))?;
    Ok(parse_refresh_response(kind, &data, refresh_token))
}

/// PAT → jobToken 交换（`pt-` 的刷新路径：PAT 换 jobToken）。
pub async fn exchange_pat(
    region: QoderRegion,
    personal_token: &str,
) -> Result<TokenRefresh, String> {
    let spec = region::realm_spec(region);
    let client = shared_client()?;
    let response = apply_headers(
        client
            .post(format!(
                "{}{}",
                spec.openapi_base,
                super::PATH_JOB_TOKEN_EXCHANGE
            ))
            .json(&serde_json::json!({ "personal_token": personal_token })),
        &[
            ("Content-Type".into(), "application/json".into()),
            ("Accept".into(), "application/json".into()),
            ("User-Agent".into(), spec.user_agent.to_string()),
        ],
    )
    .timeout(std::time::Duration::from_secs(30))
    .send()
    .await
    .map_err(|error| format!("PAT 交换请求失败: {error}"))?;
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| format!("读取交换响应失败: {error}"))?;
    if !status.is_success() {
        let detail = body.chars().take(160).collect::<String>();
        return Err(format!("PAT 交换失败: HTTP {} {detail}", status.as_u16()));
    }
    let data: Value =
        serde_json::from_str(&body).map_err(|error| format!("交换响应不是 JSON: {error}"))?;
    Ok(parse_refresh_response(RefreshKind::Job, &data, ""))
}

/// 签到通道的可用性判定：404 / 405 / 410 ⇒ 本区域未开放该接口。
pub const CHECKIN_REASON_NOT_FOUND: &str = "checkin_endpoint_not_found";

/// 签到状态查询。返回 `Err(CHECKIN_REASON_NOT_FOUND...)` 表示该区域没有此接口。
pub async fn checkin_status(
    region: QoderRegion,
    uid: &str,
    access_token: &str,
) -> Result<CheckinStatus, String> {
    let spec = region::realm_spec(region);
    let client = shared_client()?;
    let response = apply_headers(
        client
            .get(format!(
                "{}{}",
                spec.openapi_base,
                super::PATH_CHECKIN_STATUS
            ))
            .timeout(std::time::Duration::from_secs(15)),
        &openapi_headers(region, uid, access_token),
    )
    .send()
    .await
    .map_err(|error| format!("签到状态请求失败: {error}"))?;
    let status_code = response.status();
    let body = response.text().await.unwrap_or_default();
    if matches!(status_code.as_u16(), 404 | 405 | 410) {
        return Err(format!(
            "{CHECKIN_REASON_NOT_FOUND} (HTTP {})",
            status_code.as_u16()
        ));
    }
    if !status_code.is_success() {
        return Err(format!(
            "签到状态失败: HTTP {} {}",
            status_code.as_u16(),
            body.chars().take(160).collect::<String>()
        ));
    }
    let data: Value =
        serde_json::from_str(&body).map_err(|error| format!("签到状态响应不是 JSON: {error}"))?;
    let today = chrono::Utc::now()
        .with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
        .format("%Y-%m-%d")
        .to_string();
    Ok(parse_checkin_status(&data, &today))
}

/// 签到领取（`POST` 空对象 body；调用前应先查状态确认 `CLAIMABLE`）。
pub async fn checkin_claim(
    region: QoderRegion,
    uid: &str,
    access_token: &str,
) -> Result<Value, String> {
    let spec = region::realm_spec(region);
    let client = shared_client()?;
    let response = apply_headers(
        client
            .post(format!(
                "{}{}",
                spec.openapi_base,
                super::PATH_CHECKIN_CLAIM
            ))
            .json(&serde_json::json!({}))
            .timeout(std::time::Duration::from_secs(15)),
        &openapi_headers(region, uid, access_token),
    )
    .send()
    .await
    .map_err(|error| format!("签到领取请求失败: {error}"))?;
    let status_code = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status_code.is_success() {
        return Err(format!(
            "签到领取失败: HTTP {} {}",
            status_code.as_u16(),
            body.chars().take(160).collect::<String>()
        ));
    }
    serde_json::from_str(&body).map_err(|error| format!("签到响应不是 JSON: {error}"))
}

/// 额度查询（聚合 userQuota + addOnQuota；退化响应返回 `Err`，**不写 0**）。
pub async fn quota_usage(
    region: QoderRegion,
    uid: &str,
    access_token: &str,
) -> Result<QuotaView, String> {
    let spec = region::realm_spec(region);
    let client = shared_client()?;
    let response = apply_headers(
        client
            .get(format!("{}{}", spec.openapi_base, super::PATH_QUOTA_USAGE))
            .timeout(std::time::Duration::from_secs(30)),
        &openapi_headers(region, uid, access_token),
    )
    .send()
    .await
    .map_err(|error| format!("额度查询失败: {error}"))?;
    let status_code = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status_code.is_success() {
        return Err(format!(
            "额度查询失败: HTTP {} {}",
            status_code.as_u16(),
            body.chars().take(160).collect::<String>()
        ));
    }
    let data: Value =
        serde_json::from_str(&body).map_err(|error| format!("额度响应不是 JSON: {error}"))?;
    parse_quota(&data)
}

/// 套餐名（如 `Pro Trial`）。
pub async fn user_plan(
    region: QoderRegion,
    uid: &str,
    access_token: &str,
) -> Result<Value, String> {
    let spec = region::realm_spec(region);
    let client = shared_client()?;
    let response = apply_headers(
        client
            .get(format!("{}{}", spec.openapi_base, super::PATH_USER_PLAN))
            .timeout(std::time::Duration::from_secs(15)),
        &openapi_headers(region, uid, access_token),
    )
    .send()
    .await
    .map_err(|error| format!("套餐查询失败: {error}"))?;
    let status_code = response.status();
    let body = response.text().await.unwrap_or_default();
    if !status_code.is_success() {
        return Err(format!(
            "套餐查询失败: HTTP {} {}",
            status_code.as_u16(),
            body.chars().take(160).collect::<String>()
        ));
    }
    serde_json::from_str(&body).map_err(|error| format!("套餐响应不是 JSON: {error}"))
}

/// 拉取模型清单（COSY 签名；**GET 也带 body** `qoder_encode("{}")`，裸 GET 会 403）。
///
/// 主机按官方的候选顺序尝试（国际版 api1 → api2 → api3；签名只覆盖 path，换主机不影响签名）。
pub async fn fetch_model_list(
    region: QoderRegion,
    input: &CosyAccountInput<'_>,
) -> Result<Vec<Value>, String> {
    fetch_model_list_at(&region::gateway_candidates(region), input).await
}

/// 同 [`fetch_model_list`]，但由调用方指定候选主机（**测试挂载点**：指向 mock 上游；
/// 生产代码不要绕过 [`fetch_model_list`]）。
pub async fn fetch_model_list_at(
    hosts: &[&str],
    input: &CosyAccountInput<'_>,
) -> Result<Vec<Value>, String> {
    let sign_body = cosy::qoder_encode(b"{}");
    let session = cosy::shared_cache().get(input)?;
    let client = shared_client()?;
    let mut last_error = String::new();
    for host in hosts {
        let raw_url = format!("{host}{PATH_MODELS_ENCODED}");
        // ★ 签名用**无 query** 的 path（见 [`PATH_MODELS_SIGN`]）。
        let headers = session.headers(&sign_body, PATH_MODELS_SIGN, None, false);
        let request = apply_headers(
            client
                .get(&raw_url)
                .body(sign_body.clone())
                .timeout(std::time::Duration::from_secs(15)),
            &headers,
        );
        match request.send().await {
            Ok(response) => {
                let status_code = response.status();
                let body = response.text().await.unwrap_or_default();
                if !status_code.is_success() {
                    last_error = format!(
                        "HTTP {} {}",
                        status_code.as_u16(),
                        body.chars().take(160).collect::<String>()
                    );
                    continue;
                }
                let data: Value = serde_json::from_str(&body)
                    .map_err(|error| format!("模型清单不是 JSON: {error}"))?;
                return Ok(parse_model_list(&data));
            }
            Err(error) => {
                last_error = error.to_string();
            }
        }
    }
    Err(format!(
        "模型清单拉取失败（已试全部候选主机）: {last_error}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ★★ issue #130 §5.3：兜底寿命必须按**令牌家族**取。
    ///
    /// `jrt-`（Job）家族的 access token 实测约 24 小时；共用 30 天兜底会把
    /// 「24 小时后过期」标成「还有一个月」，于是 `needs_keepalive` 永远判「不用刷」，
    /// 保活对这个号彻底失效，直到它 401（再被判 `AuthDead`，只能人工恢复）。
    ///
    /// 变异：把 `parse_refresh_response` 里按 `kind` 取兜底改回 `token_expiry(data)`
    /// ⇒ 第一条断言红（24h 变成 30 天）。
    #[test]
    fn refresh_fallback_expiry_follows_the_token_family() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_secs() as i64)
            .unwrap_or(0);
        // 两个字段都没有 ⇒ 走兜底。
        let empty = serde_json::json!({ "token": "jt-new" });
        let job = parse_refresh_response(RefreshKind::Job, &empty, "jrt-old");
        let delta = job.expires_at - now;
        assert!(
            (FALLBACK_EXPIRY_JOB_SECS - 5..=FALLBACK_EXPIRY_JOB_SECS + 5).contains(&delta),
            "jrt- 家族兜底必须是 24 小时，实际 {delta}s"
        );
        let device = parse_refresh_response(RefreshKind::Device, &empty, "drt-old");
        let delta = device.expires_at - now;
        assert!(
            (FALLBACK_EXPIRY_DEFAULT_SECS - 5..=FALLBACK_EXPIRY_DEFAULT_SECS + 5).contains(&delta),
            "drt- 家族兜底仍是 30 天，实际 {delta}s"
        );
        // 上游给了 `expires_in` ⇒ 一律以它为准（毫秒），兜底不参与。
        let with_field = serde_json::json!({ "token": "jt-new", "expires_in": 3_600_000 });
        let job = parse_refresh_response(RefreshKind::Job, &with_field, "jrt-old");
        let delta = job.expires_at - now;
        assert!(
            (3_595..=3_605).contains(&delta),
            "`expires_in` 是毫秒，3600000 应折算成 1 小时，实际 {delta}s"
        );
    }

    fn meta() -> ModelMeta {
        ModelMeta {
            key: "ultimate".into(),
            display_name: "Ultimate".into(),
            is_vl: false,
            is_reasoning: true,
            max_input_tokens: 200_000,
        }
    }

    #[test]
    fn base_template_parses_and_is_trimmed() {
        let template = base_template().expect("骨架必须可解析");
        // tools 置空（桌面工具永不随请求发出）。
        assert_eq!(template["tools"], serde_json::json!([]));
        // 只保留 system 一条。
        let messages = template["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "system");
        assert!(
            messages[0]["content"].as_str().unwrap().len() > 1000,
            "官方系统提示词应在"
        );
        // 关键字段在位。
        assert_eq!(template["agent_id"], "agent_common");
        assert_eq!(template["chat_task"], "FREE_INPUT");
        assert_eq!(template["session_type"], "qodercli");
    }

    #[test]
    fn normalize_roles_maps_developer_to_system() {
        let messages = vec![
            serde_json::json!({"role": "developer", "content": "d"}),
            serde_json::json!({"role": "user", "content": "u"}),
        ];
        let out = normalize_roles(Some(&messages));
        assert_eq!(out[0]["role"], "system");
        assert_eq!(out[1]["role"], "user");
    }

    #[test]
    fn flatten_content_handles_text_and_images() {
        let (text, images) = flatten_content_text(Some(&serde_json::json!([
            {"type": "text", "text": "看这张"},
            {"type": "image_url", "image_url": {"url": "https://x/1.png"}},
            "plain",
            {"type": "input_image", "data": "AAAA", "mimeType": "image/jpeg"},
        ])));
        assert_eq!(text, "看这张\nplain");
        assert_eq!(images.len(), 2);
        assert_eq!(images[0], "https://x/1.png");
        assert_eq!(images[1], "data:image/jpeg;base64,AAAA");
    }

    /// ★ 带图消息的 content 必须**保留 parts 数组**（上游只读 content 里的
    /// 结构化 `image_url` parts；压成字符串 ⇒ 图像从未到达模型）。
    #[test]
    fn flatten_keeps_multimodal_parts_for_messages_with_images() {
        let messages = vec![serde_json::json!({
            "role": "user",
            "content": [
                {"type": "text", "text": "看这张"},
                {"type": "image_url", "image_url": {"url": "https://x/1.png"}},
            ],
        })];
        let flat = flatten_messages(&messages, false, false);
        let content = &flat.messages[0]["content"];
        assert!(
            content.is_array(),
            "带图消息的 content 必须是 parts 数组，实际：{content}"
        );
        assert_eq!(content[0]["type"], "text");
        assert_eq!(content[0]["text"], "看这张");
        assert_eq!(content[1]["type"], "image_url");
        assert_eq!(content[1]["image_url"]["url"], "https://x/1.png");
        assert_eq!(flat.images, vec!["https://x/1.png".to_string()]);
    }

    #[test]
    fn flatten_tool_results_text_and_structured_modes() {
        let messages = vec![serde_json::json!({
            "role": "tool", "tool_call_id": "call_1", "name": "get_weather",
            "content": "晴 25 度",
        })];
        let text_mode = flatten_messages(&messages, false, false);
        assert_eq!(
            text_mode.messages[0]["content"],
            "[工具结果 (get_weather)]\n晴 25 度"
        );
        assert_eq!(text_mode.messages[0]["role"], "user");

        let structured = flatten_messages(&messages, false, true);
        assert_eq!(structured.messages[0]["role"], "tool");
        assert_eq!(structured.messages[0]["tool_call_id"], "call_1");
        // ★ content 是空字符串而非 null（null 会让上游丢掉配对消息）。
        assert_eq!(structured.messages[0]["content"], "晴 25 度");
    }

    #[test]
    fn flatten_assistant_tool_calls_both_modes() {
        let messages = vec![serde_json::json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": "call_9", "type": "function",
                "function": {"name": "search", "arguments": {"q": "北京"}},
            }],
        })];
        let text_mode = flatten_messages(&messages, false, false);
        let content = text_mode.messages[0]["content"].as_str().unwrap();
        assert!(content.starts_with(LEAK_MARKER), "{content}");
        assert!(content.contains("\"name\":\"search\""), "{content}");
        // 参数被序列化成 JSON 字符串。
        assert!(content.contains("{\\\"q\\\":\\\"北京\\\"}"), "{content}");

        let structured = flatten_messages(&messages, false, true);
        let call = &structured.messages[0]["tool_calls"][0];
        assert_eq!(call["id"], "call_9");
        assert_eq!(call["function"]["arguments"], "{\"q\":\"北京\"}");
    }

    #[test]
    fn normalize_tools_nests_flat_and_drops_unknown() {
        let tools = vec![
            // 平铺 → 嵌套。
            serde_json::json!({"type": "function", "name": "a", "description": "d"}),
            // 已嵌套 → 规整。
            serde_json::json!({"type": "function", "function": {"name": "b", "parameters": {"type": "object"}}}),
            // 未知形态 → 丢弃。
            serde_json::json!({"type": "custom", "name": "c"}),
            // 无名字 → 丢弃。
            serde_json::json!({"type": "function"}),
        ];
        let out = normalize_tools(&tools);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0]["function"]["name"], "a");
        assert_eq!(out[0]["function"]["parameters"]["type"], "object");
        assert_eq!(out[1]["function"]["name"], "b");
    }

    #[test]
    fn requested_effort_sources_and_canonical_map() {
        assert_eq!(
            extract_requested_effort(&serde_json::json!({"reasoning_effort": "high"})),
            Some("high".into())
        );
        assert_eq!(
            extract_requested_effort(&serde_json::json!({"reasoning": {"effort": "low"}})),
            Some("low".into())
        );
        assert_eq!(
            extract_requested_effort(&serde_json::json!({"thinking": {"level": "max"}})),
            Some("max".into())
        );
        assert_eq!(extract_requested_effort(&serde_json::json!({})), None);
        // 关闭类统一成 none；官方词表外的值丢弃。
        assert_eq!(canonical_effort("off"), Some("none"));
        assert_eq!(canonical_effort("HIGH"), Some("high"));
        assert_eq!(canonical_effort("ultra"), None);
    }

    #[test]
    fn build_chat_body_overwrites_ids_and_keeps_client_system() {
        let payload = serde_json::json!({
            "model": "Ultimate",
            "messages": [
                {"role": "system", "content": "你是测试助手"},
                {"role": "user", "content": "你好"},
            ],
            "max_tokens": 4096,
            "reasoning_effort": "max",
        });
        let body = build_chat_body(
            &payload,
            &meta(),
            QoderRegion::Cn,
            "personal_professional_trial",
        )
        .unwrap();
        assert_eq!(body["stream"], true);
        assert_eq!(body["aliyun_user_type"], "personal_professional_trial");
        // 客户端 system 替换模板 system。
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "你是测试助手");
        assert_eq!(messages[1]["content"], "你好");
        // id 是 uuid 且 request/chat_record 同源。
        let request_id = body["request_id"].as_str().unwrap();
        assert_eq!(body["chat_record_id"].as_str().unwrap(), request_id);
        assert_ne!(body["session_id"].as_str().unwrap(), request_id);
        assert!(Uuid::parse_str(request_id).is_ok());
        // model_config 来自元数据。
        assert_eq!(body["model_config"]["key"], "ultimate");
        assert_eq!(body["model_config"]["display_name"], "Ultimate");
        assert_eq!(body["model_config"]["is_reasoning"], true);
        assert_eq!(body["model_config"]["max_input_tokens"], 200_000);
        // chat_context 高亮 = 最新用户提示词；business.name 取前 30 字。
        assert_eq!(body["chat_context"]["text"]["text"], "你好");
        assert_eq!(
            body["chat_context"]["extra"]["originalContent"]["text"],
            "你好"
        );
        assert_eq!(body["business"]["name"], "你好");
        // parameters：客户端给的 max_tokens + 归一化档位。
        assert_eq!(body["parameters"]["max_tokens"], 4096);
        assert_eq!(body["parameters"]["reasoning_effort"], "max");
        // tools 置空（客户端没给）。
        assert_eq!(body["tools"], serde_json::json!([]));
    }

    #[test]
    fn build_chat_body_without_system_keeps_template_prompt() {
        let payload = serde_json::json!({
            "model": "lite",
            "messages": [{"role": "user", "content": "hi"}],
        });
        let body = build_chat_body(&payload, &meta(), QoderRegion::Cn, "").unwrap();
        let messages = body["messages"].as_array().unwrap();
        // 模板 system（官方提示词）被保留。
        assert!(messages[0]["content"].as_str().unwrap().len() > 1000);
        // user_type 空 ⇒ 官方默认。
        assert_eq!(body["aliyun_user_type"], cosy::DEFAULT_USER_TYPE);
        // 客户端没给 max_tokens ⇒ 保留骨架默认 32768。
        assert_eq!(body["parameters"]["max_tokens"], 32768);
    }

    #[test]
    fn envelope_frames_unwrap_correctly() {
        // 正常 chunk。
        let frame = unwrap_envelope_line(
            "data:{\"headers\":{},\"body\":\"{\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"你好\\\"}}]}\",\"statusCodeValue\":200}",
        );
        match frame {
            ChatFrame::Chunk(cleaned) => {
                assert!(cleaned.contains("你好"), "{cleaned}");
            }
            other => panic!("应解出 chunk: {other:?}"),
        }
        // [DONE]。
        assert_eq!(
            unwrap_envelope_line("data:{\"body\":\"[DONE]\"}"),
            ChatFrame::Done
        );
        // 非 200 ⇒ UpstreamError。
        match unwrap_envelope_line("data:{\"body\":\"boom\",\"statusCodeValue\":429}") {
            ChatFrame::UpstreamError { status, detail } => {
                assert_eq!(status, 429);
                assert_eq!(detail, "boom");
            }
            other => panic!("应是错误帧: {other:?}"),
        }
        // 计时元数据 / 注释 / 空行 ⇒ Skip。
        assert_eq!(
            unwrap_envelope_line("event:finish{\"x\":1}"),
            ChatFrame::Skip
        );
        assert_eq!(unwrap_envelope_line(": keep-alive"), ChatFrame::Skip);
        assert_eq!(unwrap_envelope_line(""), ChatFrame::Skip);
    }

    /// ★★ 上游以 **HTTP 200 + 非信封错误帧**收尾时，**不得**静默成空补全。
    ///
    /// 真机取证（2026-10-17，Qoder CN，`agent_chat_generation` 带编码体但**漏了
    /// `?Encode=1`**）：响应共三行 ——
    /// `event:error` / `data:{"stackTrace":[…Jackson JsonParseException…"}` /
    /// `{"success":false,"msgCode":500,…}`，**没有一行**带 `body`/`statusCodeValue`。
    /// 旧实现逐行 Skip ⇒ 客户端拿到「HTTP 200 + 0 token 的空回答」（界面上表现为
    /// 「模型完全不能用」，且没有任何错误线索）。
    ///
    /// 可证伪：删掉 `unwrap_non_envelope_error` 的调用，本用例三行全变 Skip ⇒ 红。
    #[test]
    fn non_envelope_error_frames_are_not_silently_skipped() {
        // ① `event:error` ⇒ 错误帧（不是计时元数据）。
        match unwrap_envelope_line("event:error") {
            ChatFrame::UpstreamError { status, detail } => {
                assert_eq!(status, 502);
                assert!(detail.contains("event:error"), "{detail}");
            }
            other => panic!("event:error 必须是错误帧: {other:?}"),
        }
        // ② `data:` + 堆栈 JSON（无 body / 无 statusCodeValue）⇒ 错误帧，且 detail 取人话字段。
        let stack = "data:{\"stackTrace\":[{\"fileName\":\"JsonParser.java\"}],\"localizedMessage\":\"Unrecognized token 'dwmxdL'\"}";
        match unwrap_envelope_line(stack) {
            ChatFrame::UpstreamError { status, detail } => {
                assert_eq!(status, 502, "没有可用状态字段 ⇒ 502");
                assert!(detail.contains("Unrecognized token"), "{detail}");
            }
            other => panic!("堆栈帧必须是错误帧: {other:?}"),
        }
        // ③ 裸 JSON 信封 `success:false` + `msgCode:500` ⇒ 错误帧，状态取 msgCode。
        let biz = "{\"success\":false,\"traceId\":\"abc\",\"msgCode\":500,\"msgInfo\":\"Internal Server Error\",\"message\":\"Internal Server Error\"}";
        match unwrap_envelope_line(biz) {
            ChatFrame::UpstreamError { status, detail } => {
                assert_eq!(status, 500);
                assert!(detail.contains("Internal Server Error"), "{detail}");
            }
            other => panic!("业务错误信封必须是错误帧: {other:?}"),
        }
    }

    /// 守卫必须**保守**：正常帧与计时元数据一个都不能误判成错误。
    #[test]
    fn normal_and_metadata_frames_never_match_the_error_guard() {
        // 正常 chunk（带 body）仍走原路径。
        assert!(matches!(
            unwrap_envelope_line("data:{\"body\":\"{\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"hi\\\"}}]}\",\"statusCodeValue\":200}"),
            ChatFrame::Chunk(_)
        ));
        assert_eq!(
            unwrap_envelope_line("data:{\"body\":\"[DONE]\"}"),
            ChatFrame::Done
        );
        // `event:finish` 是计时元数据 ⇒ Skip（只有 `event:*error` 才算错误）。
        assert_eq!(
            unwrap_envelope_line("event:finish{\"cost\":12}"),
            ChatFrame::Skip
        );
        // `code:0` / `success:true` / 空 error ⇒ 不是错误。
        assert_eq!(
            unwrap_envelope_line("{\"code\":0,\"data\":{\"ok\":true}}"),
            ChatFrame::Skip
        );
        assert_eq!(
            unwrap_envelope_line("{\"success\":true,\"data\":1}"),
            ChatFrame::Skip
        );
        assert_eq!(
            unwrap_envelope_line("{\"error\":{},\"data\":1}"),
            ChatFrame::Skip
        );
        // `code:200` 是**业务成功**信封（不是「HTTP 200 的上游错误」）—— 2xx 一律不算错误码。
        assert_eq!(
            unwrap_envelope_line("{\"code\":200,\"message\":\"ok\",\"data\":1}"),
            ChatFrame::Skip
        );
        assert_eq!(
            unwrap_envelope_line("{\"msgCode\":\"200\",\"msgInfo\":\"ok\"}"),
            ChatFrame::Skip
        );
        // 非 0 且非 2xx 的业务码（如权益/额度类 `112`）仍然判错，状态沿用业务码。
        match unwrap_envelope_line("{\"code\":112,\"message\":\"no entitlement\"}") {
            ChatFrame::UpstreamError { status, detail } => {
                assert_eq!(status, 112);
                assert!(detail.contains("no entitlement"), "{detail}");
            }
            other => panic!("非 2xx 业务码必须判错: {other:?}"),
        }
        // 普通正文里出现 "error" 字样不误判（这是 delta 帧，带 body）。
        let text = serde_json::json!({"choices": [{"delta": {"content": "the word error here"}}]})
            .to_string();
        let frame = unwrap_envelope_line(&format!(
            "data:{}",
            serde_json::json!({"body": text, "statusCodeValue": 200})
        ));
        assert!(matches!(frame, ChatFrame::Chunk(_)), "{frame:?}");
    }

    #[test]
    fn clean_chunk_strips_noise_and_skips_empty_deltas() {
        // 空噪声字段被剥。
        let cleaned = clean_chunk(
            "{\"choices\":[{\"delta\":{\"content\":\"x\",\"reasoning_content\":\"\",\"refusal\":\"\"}}]}",
        );
        assert!(!cleaned.contains("reasoning_content"), "{cleaned}");
        assert!(!cleaned.contains("refusal"), "{cleaned}");
        assert!(cleaned.contains("\"content\":\"x\""));
        // 整个 delta 空且无 finish_reason ⇒ 空串。
        let empty = clean_chunk("{\"choices\":[{\"delta\":{\"extra_fields\":{}}}]}");
        assert_eq!(empty, "");
        // finish_reason 单独存在 ⇒ 保留。
        let finish = clean_chunk("{\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}");
        assert!(finish.contains("finish_reason"));
    }

    #[test]
    fn leaked_tool_calls_strict_recovery() {
        let text = format!(
            "{LEAK_MARKER}\n[{{\"name\":\"search\",\"arguments\":\"{{\\\"q\\\":\\\"北京\\\"}}\"}}]"
        );
        let (calls, clean) = parse_leaked_tool_calls(&text, None);
        let calls = calls.expect("严格形态必须还原");
        assert_eq!(calls[0]["function"]["name"], "search");
        assert_eq!(clean, "");

        // 围栏包裹。
        let fenced = format!("```json\n{text}\n```");
        assert!(parse_leaked_tool_calls(&fenced, None).0.is_some());

        // 声明集合不命中 ⇒ 不还原。
        let allowed: HashSet<String> = ["other".to_string()].into_iter().collect();
        assert!(parse_leaked_tool_calls(&text, Some(&allowed)).0.is_none());

        // 散文 + 标记（非整段）⇒ 不还原（严格守卫）。
        let prose = format!("先说说工具。\n{text}");
        assert!(parse_leaked_tool_calls(&prose, None).0.is_none());
        // 普通正文 ⇒ 不还原。
        assert!(parse_leaked_tool_calls("普通回答", None).0.is_none());
    }

    #[test]
    fn model_list_passthrough_with_compat_keys() {
        let payload = serde_json::json!({
            "chat": [
                {"key": "ultimate", "display_name": "Ultimate", "is_reasoning": true, "strategies": [1]},
                {"key": "", "display_name": "缺 key 的行"},
                "not-a-dict",
            ]
        });
        let rows = parse_model_list(&payload);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], "ultimate");
        assert_eq!(rows[0]["name"], "Ultimate");
        // 原始字段原样透传。
        assert_eq!(rows[0]["strategies"], serde_json::json!([1]));
    }

    #[test]
    fn refresh_response_parsing() {
        // device：token / 缺刷新令牌沿用旧值 / expires_in 毫秒。
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let refresh = parse_refresh_response(
            RefreshKind::Device,
            &serde_json::json!({"token": "dt-new", "expires_in": 86_400_000}),
            "drt-old",
        );
        assert_eq!(refresh.access_token, "dt-new");
        assert_eq!(refresh.refresh_token.as_deref(), Some("drt-old"));
        assert!((refresh.expires_at - (now + 86_400)).abs() <= 5);
        // job：expires_at RFC3339。
        let refresh = parse_refresh_response(
            RefreshKind::Job,
            &serde_json::json!({"token": "jt-new", "expires_at": "2030-01-02T03:04:05Z"}),
            "jrt-old",
        );
        assert_eq!(refresh.expires_at, 1_893_553_445);
    }

    /// ★ 回归（2026-10-29 真机）：`.json()` 已经写过 `Content-Type`，`apply_headers` 若
    /// 再 append 一个，上游收到**两个** `Content-Type` 就回 `400 / code=415` ——
    /// 令牌刷新与签到领取全线失败，而请求体与令牌本身都是对的。
    ///
    /// 可证伪：把 `apply_headers` 改回 `request.header(name, value)` ⇒ 本用例红。
    #[test]
    fn json_body_carries_exactly_one_content_type() {
        let client = reqwest::Client::new();
        let request = apply_headers(
            client
                .post("https://openapi.qoder.com.cn/api/v1/deviceToken/refresh")
                .json(&serde_json::json!({ "refresh_token": "drt-x" })),
            &[
                ("Content-Type".into(), "application/json".into()),
                ("Accept".into(), "application/json".into()),
            ],
        )
        .build()
        .expect("构造请求");
        let content_types: Vec<_> = request
            .headers()
            .get_all(reqwest::header::CONTENT_TYPE)
            .iter()
            .collect();
        assert_eq!(
            content_types.len(),
            1,
            "Content-Type 必须唯一：{content_types:?}"
        );
        assert_eq!(
            request.headers().get(reqwest::header::ACCEPT).unwrap(),
            "application/json"
        );

        // 头表里自己重复同一个名字同样只留一份（替换语义，不是追加）。
        let request = apply_headers(
            client
                .post("https://openapi.qoder.com.cn/api/v1/jobToken/refresh")
                .json(&serde_json::json!({})),
            &[
                ("Content-Type".into(), "application/json".into()),
                ("Content-Type".into(), "application/json".into()),
            ],
        )
        .build()
        .expect("构造请求");
        assert_eq!(
            request
                .headers()
                .get_all(reqwest::header::CONTENT_TYPE)
                .iter()
                .count(),
            1
        );
    }

    #[test]
    fn checkin_status_parsing() {
        let payload = serde_json::json!({
            "status": "CLAIMED", "lastClaimedAt": 1_789_000_000,
            "currentStreakDays": 3, "totalClaimDays": 12,
            "rewardCredits": 100, "totalRewardCredits": 1200,
            "nextClaimAt": 1_789_086_400, "rewardExpiresAt": 1_790_000_000,
        });
        // 1_789_000_000（UTC+8）= 2026-09-10 左右，用它自己算出来的日期断言。
        let day = chrono::DateTime::from_timestamp(1_789_000_000, 0)
            .unwrap()
            .with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap())
            .format("%Y-%m-%d")
            .to_string();
        let status = parse_checkin_status(&payload, &day);
        assert_eq!(status.status, "CLAIMED");
        assert!(status.active);
        assert!(status.today_checked_in);
        assert_eq!(status.streak_days, 3);
        // 不同「今天」⇒ 不算今日已签。
        let status = parse_checkin_status(&payload, "1999-01-01");
        assert!(!status.today_checked_in);
    }

    #[test]
    fn quota_parsing_and_degenerate_guard() {
        let view = parse_quota(&serde_json::json!({
            "userQuota": {"remaining": 700, "used": 300, "total": 1000},
            "addOnQuota": {"remaining": 50, "used": 10, "total": 60},
        }))
        .unwrap();
        assert_eq!(view.remaining, 750);
        assert_eq!(view.used, 310);
        assert_eq!(view.total, 1060);
        // 两个桶分开保留：套餐与资源包的到期口径不同，展示层不能只看聚合值。
        assert_eq!(
            view.plan,
            Some(QuotaBucket {
                remaining: 700,
                used: 300,
                total: 1000,
            })
        );
        assert_eq!(
            view.add_on,
            Some(QuotaBucket {
                remaining: 50,
                used: 10,
                total: 60,
            })
        );
        // 没给 expiresAt ⇒ 到期未知（不编）。
        assert_eq!(view.expires_at, None);

        // 只有 userQuota ⇒ `addOnQuota` 是「上游没给」，不是编出来的 0/0 桶。
        let plan_only = parse_quota(&serde_json::json!({
            "userQuota": {"remaining": 700, "used": 300, "total": 1000},
        }))
        .unwrap();
        assert!(plan_only.plan.is_some());
        assert_eq!(plan_only.add_on, None);

        // 两键都缺失 ⇒ 拒绝（不写 0）。
        assert!(parse_quota(&serde_json::json!({"something": 1})).is_err());
        // 桶存在但没有可解析的数值字段（空对象 / 只有非数字字段）⇒ 仍按解析不了拒绝。
        assert!(parse_quota(&serde_json::json!({
            "isQuotaExceeded": true,
            "userQuota": {},
            "addOnQuota": {"unit": "credits"},
        }))
        .is_err());
        // 显式全 0 的桶是合法读数（额度没有 / 用完），不再按退化拒绝。
        let zero_quota = parse_quota(&serde_json::json!({
            "isQuotaExceeded": true,
            "userQuota": {"remaining": 0, "used": 0, "total": 0},
            "addOnQuota": {"remaining": 0, "used": 0, "total": 0},
        }))
        .unwrap();
        assert_eq!(
            (zero_quota.remaining, zero_quota.used, zero_quota.total),
            (0, 0, 0)
        );
        assert!(zero_quota.is_exceeded);
        // 真·耗尽（size>0 而 remain=0）⇒ 放行（0 是真实余额）。
        let exhausted = parse_quota(&serde_json::json!({
            "isQuotaExceeded": true,
            "userQuota": {"remaining": 0, "used": 1000, "total": 1000},
            "addOnQuota": {"remaining": 0, "used": 0, "total": 0},
        }))
        .unwrap();
        assert_eq!(exhausted.remaining, 0);
    }

    /// ★ 真机样本（2026-12-21，Qoder CN `personal_standard` 账号）：上游 200 正常答复，
    /// `isQuotaExceeded: true` + `userQuota` 显式全 0，且**没有** `addOnQuota`。
    ///
    /// 旧守卫把「exceeded 且全 0」当退化响应拒绝 ⇒ 该账号每次刷新都落 `ok:false`，
    /// 一键刷新恒报「部分数据未更新」，卡片退回旧缓存。本用例钉住它必须正常解析成 0。
    #[test]
    fn quota_accepts_exceeded_all_zero_quota_as_a_real_reading() {
        let view = parse_quota(&serde_json::json!({
            "isQuotaExceeded": true,
            "userType": "personal_standard",
            "usageType": "credits",
            "expiresAt": 253_402_214_400_000i64,
            "userQuota": {
                "total": 0,
                "used": 0,
                "remaining": 0,
                "percentage": 0,
                "unit": "credits",
            },
        }))
        .unwrap();
        assert_eq!((view.remaining, view.used, view.total), (0, 0, 0));
        assert!(view.is_exceeded);
        assert_eq!(
            view.plan,
            Some(QuotaBucket {
                remaining: 0,
                used: 0,
                total: 0,
            }),
            "显式给出的套餐桶全 0 也要保留，不能丢成 None"
        );
        assert_eq!(view.add_on, None, "上游没给 addOnQuota ⇒ 不编 0/0 桶");
        assert!(view.expires_forever);
        assert_eq!(view.expires_at, None);
    }

    /// 额度到期时刻：**顶层 `expiresAt`，Unix 毫秒**（Qoder SDK References 的字段口径）。
    ///
    /// 可证伪：把 `parse_quota` 里的 `.filter(...)` 删掉，秒级值会被读成毫秒并在界面上
    /// 渲染成 1970（谎报）；把 `get("expiresAt")` 换成 `userQuota` 内层查找，第一段变红。
    #[test]
    fn quota_carries_the_top_level_expiry_only_when_it_looks_like_milliseconds() {
        let view = parse_quota(&serde_json::json!({
            "expiresAt": 1_790_000_000_000i64,
            "userQuota": {"remaining": 700, "used": 300, "total": 1000},
        }))
        .unwrap();
        assert_eq!(view.expires_at, Some(1_790_000_000_000));
        assert!(!view.expires_forever);

        // 秒级值会被当成毫秒渲染成 1970 ⇒ 一律按「到期未知」处理，宁可少一条也不谎报。
        let seconds = parse_quota(&serde_json::json!({
            "expiresAt": 1_790_000_000i64,
            "userQuota": {"remaining": 700, "used": 300, "total": 1000},
        }))
        .unwrap();
        assert_eq!(seconds.expires_at, None);

        // 内层的同名键**不是**契约字段（userQuota / addOnQuota 没有各自到期时间）。
        let nested = parse_quota(&serde_json::json!({
            "userQuota": {"remaining": 700, "used": 300, "total": 1000, "expiresAt": 1_790_000_000_000i64},
        }))
        .unwrap();
        assert_eq!(nested.expires_at, None);

        // 「9999-12-31」= 不过期的哨兵（2026-10-29 用户报障：界面显示「9999-12-31 08:00 到期」）。
        // 不能当真实日期，也不能当「到期未知」⇒ 单独标记，前端写「长期有效」。
        for sentinel in [253_402_214_400_000i64, 253_402_300_799_000i64] {
            let forever = parse_quota(&serde_json::json!({
                "expiresAt": sentinel,
                "userQuota": {"remaining": 700, "used": 300, "total": 1000},
            }))
            .unwrap();
            assert_eq!(forever.expires_at, None);
            assert!(forever.expires_forever);
        }
    }

    /// ★★ 上游把额度写成**浮点** ⇒ 必须解析成真实数值，不能变成 0。
    ///
    /// 这不是构造出来的边界，是**真机取证**（2026-10-15，本机 Qoder CN 账号）：
    /// `GET /api/v2/quota/usage` 实际返回
    /// `{"addOnQuota":{"remaining":99.0,"total":100.0,"used":1.0,"unit":"credits"}}`。
    /// 而 `Value::as_i64()` 对 `99.0` 返回 `None` ⇒ 旧实现把它解析成 `0 / 0 / 0`
    /// ⇒ 界面上「积分 0 / 0」，用户以为号已用完，**而它还有 99** —— 谎报。
    ///
    /// 可证伪：把 `parse_quota` 的 `as_num` 换回 `Value::as_i64`，本用例立即变红
    /// （`left: 0, right: 99`）。
    #[test]
    fn quota_accepts_the_floating_point_shape_the_upstream_actually_returns() {
        let view = parse_quota(&serde_json::json!({
            "addOnQuota": {
                "detailUrl": "https://qoder.com.cn/account/usage",
                "percentage": 0.02,
                "remaining": 99.0,
                "total": 100.0,
                "unit": "credits",
                "used": 1.0,
            },
            "isQuotaExceeded": false,
            "usageType": "credits",
            "userQuota": {"percentage": 0.0, "remaining": 0.0, "total": 0.0, "used": 0.0},
        }))
        .unwrap();
        assert_eq!(view.remaining, 99, "浮点余额必须读出来，不能被当成 0");
        assert_eq!(view.total, 100);
        assert_eq!(view.used, 1);
        assert_eq!(view.add_on.map(|bucket| bucket.remaining), Some(99));
        assert_eq!(view.plan.map(|bucket| bucket.remaining), Some(0));

        // 字符串形态也认（有些上游会把数字序列化成字符串）。
        let as_text = parse_quota(&serde_json::json!({
            "userQuota": {"remaining": "12", "used": "3.0", "total": "15"},
        }))
        .unwrap();
        assert_eq!(
            (as_text.remaining, as_text.used, as_text.total),
            (12, 3, 15)
        );
    }

    #[test]
    fn openapi_headers_carry_auth_and_machine_ids() {
        let headers = openapi_headers(QoderRegion::Cn, "q1", "dt-abc");
        let lookup = |name: &str| {
            headers
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.clone())
        };
        assert_eq!(lookup("Authorization").as_deref(), Some("Bearer dt-abc"));
        assert_eq!(
            lookup("X-Machine-ID").as_deref(),
            Some("abec85ce8c7ed7ebd0041ee4ca63e701")
        );
        assert!(lookup("X-Request-ID")
            .unwrap()
            .starts_with(&super::super::device::derive_id("q1", "req")));
        assert!(lookup("Origin").unwrap().contains("qoder"));
    }

    /// 鉴权失败识别只认 401/403 / 明确的未认证词，**不**把 400/500 当可续期。
    ///
    /// 可证伪：把 `http 403` 去掉 ⇒ 第二条断言红；把函数改成「任何错误都算」⇒
    /// 最后两条断言红（会拿续期去重试业务错误）。
    #[test]
    fn auth_error_detection_is_narrow_and_stable() {
        for message in [
            "额度查询失败: HTTP 401 {\"message\":\"invalid token\"}",
            "活动列表失败: HTTP 403 Forbidden",
            "unauthenticated",
            "Unauthorized",
        ] {
            assert!(is_auth_error(message), "应判为鉴权失败: {message}");
        }
        for message in [
            "额度查询失败: HTTP 400 bad request",
            "额度查询失败: HTTP 429 too many requests",
            "活动列表响应不是 JSON",
            "network timeout",
        ] {
            assert!(!is_auth_error(message), "不得判为鉴权失败: {message}");
        }
    }

    #[test]
    fn structured_tool_history_rules() {
        let good = vec![
            serde_json::json!({"role": "assistant", "tool_calls": [{"id": "c1"}]}),
            serde_json::json!({"role": "tool", "tool_call_id": "c1", "content": "x"}),
        ];
        let bad_ids = vec![serde_json::json!({"role": "tool", "content": "x"})];
        // 默认 auto：非 CN ⇒ false；缺 id ⇒ false。
        assert!(!structured_tool_history_enabled(
            "qwen-max",
            QoderRegion::Global,
            &good
        ));
        assert!(!structured_tool_history_enabled(
            "qwen-max",
            QoderRegion::Cn,
            &bad_ids
        ));
        std::env::set_var("QD_STRUCTURED_TOOL_HISTORY", "on");
        assert!(structured_tool_history_enabled(
            "whatever",
            QoderRegion::Global,
            &good
        ));
        std::env::set_var("QD_STRUCTURED_TOOL_HISTORY", "off");
        assert!(!structured_tool_history_enabled(
            "qwen-max",
            QoderRegion::Cn,
            &good
        ));
        std::env::remove_var("QD_STRUCTURED_TOOL_HISTORY");
        // 默认 auto：CN + 白名单前缀 ⇒ true。
        assert!(structured_tool_history_enabled(
            "qwen3.8-max",
            QoderRegion::Cn,
            &good
        ));
    }

    /// ★ 真实模型 key 必须命中白名单（issue #46 的 B 项的回归钉子）。
    ///
    /// 背景：白名单原本只有 `qwen`/`glm`/`gm4`/`gm5`，而国内版（CN）Qwen 族的 key 是
    /// `q37fmodel`（本仓 `docs/specs/QODER-PLATFORM.md` §5 在册）⇒ **不命中** ⇒ CN 全量
    /// 模型退化成文本模式 ⇒ 工具历史被序列化进正文、模型回声后泄漏到用户界面（A 项）。
    ///
    /// ## 取证来源（不猜）
    ///
    /// - `q37fmodel` / `gm51model`：**本仓文档在册**（`docs/specs/QODER-PLATFORM.md` §5）；
    /// - `qfmodel` / `qmodel*` / `gmodel` / `gfmodel`：issue #46 作者在**真实账号**的 CN
    ///   模型清单里取到的 key 形态（作者 2026-10-18 实测）；本机无 Qoder 账号，
    ///   **未二次复核** —— 真账号复核前不要往这张表里加**没在任一来源出现过**的 key。
    ///
    /// 可证伪：把常量改回旧名单（4 项）⇒ 第一条断言红。
    #[test]
    fn real_qoder_model_keys_hit_the_structured_tool_history_whitelist() {
        let good = vec![
            serde_json::json!({"role": "assistant", "tool_calls": [{"id": "c1"}]}),
            serde_json::json!({"role": "tool", "tool_call_id": "c1", "content": "x"}),
        ];
        // ① 本仓文档在册的两个 key（硬契约）。
        for key in ["q37fmodel", "gm51model"] {
            assert!(
                structured_tool_history_enabled(key, QoderRegion::Cn, &good),
                "`{key}` 必须命中白名单（否则退化成文本模式 → 泄漏回声）"
            );
        }
        // ② 作者真机清单里的族前缀（qwen / glm 族）。
        for key in ["qmodel", "qfmodel", "gmodel", "gfmodel"] {
            assert!(
                structured_tool_history_enabled(key, QoderRegion::Cn, &good),
                "`{key}` 应命中（issue #46 真机清单）"
            );
        }
        // 反向：刻意排除的族**不能**被捞进来（DeepSeek 走单独常量；Kimi / MiniMax 族
        // 不在本仓 CN 清单；`smodel` / `cmodel` 是**国际版**的 key）。
        for key in [
            "dmodel", "dfmodel", "kimodel", "mmmodel", "smodel", "cmodel",
        ] {
            assert!(
                !structured_tool_history_enabled(key, QoderRegion::Cn, &good),
                "`{key}` 不该命中 CN 结构化工具历史白名单"
            );
        }
        /* ⚠️ region 判据**必须留在白名单之前**（`structured_tool_history_enabled` 开头）：
        国际版出口即便 key 命中也不启用结构化工具历史。删掉这一句 ⇒ 下面这条红。 */
        assert!(!structured_tool_history_enabled(
            "gm51model",
            QoderRegion::Global,
            &good
        ));
    }

    // ── 真机探针（无账号无法验证，刻意保留位） ──

    fn live_account() -> (String, String) {
        (
            std::env::var("QODER_LIVE_UID").expect("需 QODER_LIVE_UID"),
            std::env::var("QODER_LIVE_ACCESS_TOKEN").expect("需 QODER_LIVE_ACCESS_TOKEN"),
        )
    }

    #[tokio::test]
    #[ignore = "真机探针：需 QODER_LIVE_UID / QODER_LIVE_ACCESS_TOKEN（本机无账号）"]
    async fn live_model_list() {
        let (uid, token) = live_account();
        let input = CosyAccountInput {
            uid: &uid,
            nickname: "",
            access_token: &token,
            refresh_token: "",
            user_type: None,
            org_id: None,
            org_name: None,
        };
        let models = fetch_model_list(QoderRegion::Cn, &input).await.unwrap();
        assert!(!models.is_empty());
    }

    #[tokio::test]
    #[ignore = "真机探针：需 QODER_LIVE_UID / QODER_LIVE_ACCESS_TOKEN（本机无账号）"]
    async fn live_quota_and_checkin() {
        let (uid, token) = live_account();
        let quota = quota_usage(QoderRegion::Cn, &uid, &token).await.unwrap();
        /* `rawExpiresAt` 与解析结果一起打印：真机跑一次就能核对「顶层 / 毫秒」两条口径
        （若上游给的是秒，解析结果会是 None —— 守卫拒绝谎报，而不是渲染 1970）。 */
        println!(
            "remaining={} total={} rawExpiresAt={:?} expiresAt(ms)={:?}",
            quota.remaining,
            quota.total,
            quota.raw.get("expiresAt"),
            quota.expires_at
        );
        let _ = checkin_status(QoderRegion::Cn, &uid, &token).await;
    }
}
