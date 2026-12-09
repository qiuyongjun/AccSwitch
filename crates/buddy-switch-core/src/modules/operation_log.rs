//! 操作关联日志：把一次写操作的**开始 / 阶段 / 收尾**串到同一个编号下。
//!
//! ## 它解决什么
//!
//! 切换账号与备份导入都会写多份文件、关停客户端、可能回滚。失败时现有日志是一串
//! 互不相干的 `[switch] progress: …`：两个操作交错（例如用户连点两次、或 webui
//! 与桌面端同时操作）时，**分不清哪一行属于哪一次**，也看不出失败发生在「关客户端」
//! 还是「写认证」。
//!
//! 本模块只做一件事：给每次操作一个编号，并保证每行日志都带
//! `op=<id> kind=<kind> scope=<scope> event=… stage=… elapsed_ms=… result=…`。
//! 解析这些行不需要猜测上下文。
//!
//! ## 边界
//!
//! - **旁路能力**：只调用 [`runtime_log`]（它永不影响业务、写盘前脱敏）。本模块
//!   自身不做 IO，也不返回错误。
//! - **编号显式传递**：调用方持有 [`Operation`] 并向下传引用；不使用线程局部变量
//!   （跨 await / 跨线程会丢，且同一线程上的嵌套操作会互相覆盖）。
//! - **可复用宿主编号**：已有请求 id 时用 [`Operation::with_id`]，不生成第二个。
//! - **失败可定位**：`stage()` 记录的是**即将执行**的阶段；失败行带最后一个阶段，
//!   恢复动作（回滚 / 重启 / 复核）也各有阶段标记。
//! - 文案里的凭据由 `runtime_log::redact` 统一处理；这里只负责**截断**，避免一条
//!   超长错误把日志分片撑爆。

use std::cell::Cell;
use std::time::Instant;

use crate::modules::runtime_log::{self, Level};

/// 操作日志的 scope 标签（日志行方括号段）。
pub const LOG_SCOPE: &str = "operation";

/// 错误文本上限（字符）：够看出原因，又不至于把 4 MiB 分片写满。
const MAX_ERROR_CHARS: usize = 400;

/// 一次可关联的操作。
pub struct Operation {
    id: String,
    kind: &'static str,
    scope: String,
    started: Instant,
    /// 最后一个已进入的阶段。失败行据此定位；`Cell` 是**显式的操作内状态**，
    /// 不是线程局部变量。
    stage: Cell<&'static str>,
}

impl Operation {
    /// 开一次新操作（自动生成编号）。
    pub fn start(kind: &'static str, scope: &str) -> Self {
        Self::with_id(
            uuid::Uuid::new_v4().simple().to_string(),
            kind,
            scope,
        )
    }

    /// 复用宿主已有的请求编号（例如前端传来的 operationId）。
    ///
    /// 复用而不是另生成：一个用户动作在日志里应只有一个编号，否则「按编号串联」
    /// 会断在宿主边界上。
    pub fn with_id(id: impl Into<String>, kind: &'static str, scope: &str) -> Self {
        let operation = Self {
            id: id.into(),
            kind,
            scope: scope.to_string(),
            started: Instant::now(),
            stage: Cell::new("start"),
        };
        operation.write(Level::Info, "start", "started");
        operation
    }

    /// 操作编号（调用方可写进返回体 / 进度事件，便于用户报障时直接给出）。
    pub fn id(&self) -> &str {
        &self.id
    }

    /// 标记**即将进入**的阶段。
    ///
    /// 放在动作之前调用：失败时 `stage` 指向的正是「当时在做的那一步」。
    pub fn stage(&self, stage: &'static str) {
        self.stage.set(stage);
        self.write(Level::Info, "stage", stage);
    }

    /// 收尾（成功）。`result` 是结果类别，例如 `ok` / `partial`。
    pub fn finish(&self, result: &str) {
        self.write(Level::Info, "finish", result);
    }

    /// 收尾（失败）。错误文本会被截断，凭据由 `runtime_log` 脱敏。
    ///
    /// ★ 级别是 **ERROR**：诊断包的 `recentErrors` 只读 ERROR 级，失败若按 INFO 写，
    /// 就会出现「接口返回失败、诊断包里找不到原因」；日志级别调到 warn 时更会整条丢失。
    pub fn fail(&self, result: &str, error: &str) {
        let error = truncate(error, MAX_ERROR_CHARS);
        self.write_with_error(Level::Error, "fail", result, Some(&error));
    }

    /// 当前阶段（测试与宿主诊断用）。
    pub fn current_stage(&self) -> &'static str {
        self.stage.get()
    }

    fn write(&self, level: Level, event: &str, result: &str) {
        self.write_with_error(level, event, result, None);
    }

    fn write_with_error(
        &self,
        level: Level,
        event: &str,
        result: &str,
        error: Option<&str>,
    ) {
        let mut line = format!(
            "op={} kind={} scope={} event={} stage={} elapsed_ms={} result={}",
            self.id,
            self.kind,
            self.scope,
            event,
            self.stage.get(),
            self.started.elapsed().as_millis(),
            result
        );
        if let Some(error) = error {
            line.push_str(" error=");
            line.push_str(error);
        }
        runtime_log::log(level, LOG_SCOPE, &line);
    }
}

/// 按字符截断（不会切坏 UTF-8），并去掉换行（日志是逐行格式）。
fn truncate(text: &str, limit: usize) -> String {
    let flattened: String = text
        .chars()
        .map(|ch| if ch == '\n' || ch == '\r' { ' ' } else { ch })
        .collect();
    if flattened.chars().count() <= limit {
        return flattened;
    }
    let mut truncated: String = flattened.chars().take(limit).collect();
    truncated.push('…');
    truncated
}
