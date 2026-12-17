/**
 * 备份操作来源与「重试失败项」判定（纯逻辑，供组件与行为测试共用）。
 *
 * 导入与恢复都会返回带 `retryableScopes` 的汇总，但**重试必须回到原操作、原文件**：
 * - 导入重试 ⇒ 用**本次导入选中的文件文本**再调 `importBackup`；
 * - 恢复重试 ⇒ 用**本次恢复的那份备份文件名**再调 `restoreAutoBackup`（只重试失败 scope）。
 *
 * 曾经只靠 `fileTextRef` 猜来源：先预览文件 A、再恢复备份 B 部分失败，点「重试失败项」
 * 却把 A 重新导入；确认来源后，无来源（例如旧结果 / 已清空）一律不重试，绝不退回旧文件。
 */
import type { ImportSummary } from "@/lib/types";

export type BackupOperationOrigin =
  | { kind: "import"; text: string }
  | { kind: "restore"; fileName: string };

export type BackupRetryRequest =
  | { kind: "import"; text: string; onlyScopes: string[] }
  | { kind: "restore"; fileName: string; onlyScopes: string[] };

/** 一次导入 / 恢复的完成态（用于决定提示级别，避免部分失败被说成全部成功）。 */
export type BackupApplyOutcome = "ok" | "partial" | "fail";

/** 根据汇总判定成功 / 部分失败 / 全部失败；未知总数时保守按部分失败。 */
export function backupApplyOutcome(
  summary: Pick<ImportSummary, "failed" | "perScope"> | null | undefined,
): BackupApplyOutcome {
  const failed = Number(summary?.failed) || 0;
  if (failed <= 0) return "ok";
  const rows = Array.isArray(summary?.perScope) ? summary!.perScope.length : 0;
  return rows > 0 && failed >= rows ? "fail" : "partial";
}

/**
 * 解析「重试失败项」应执行的动作；没有可靠来源或没有可重试项 ⇒ `null`。
 *
 * 模块级导出，便于行为测试直接驱动真实判断而不依赖 React 渲染。
 */
export function resolveBackupRetry(
  origin: BackupOperationOrigin | null | undefined,
  result: Pick<ImportSummary, "retryableScopes"> | null | undefined,
): BackupRetryRequest | null {
  const rawScopes = result?.retryableScopes;
  if (!origin || !Array.isArray(rawScopes) || rawScopes.length === 0) return null;
  const onlyScopes = rawScopes.filter(
    (scope): scope is string => typeof scope === "string" && scope.length > 0,
  );
  if (onlyScopes.length === 0) return null;

  if (origin.kind === "restore") {
    if (!origin.fileName.trim()) return null;
    return { kind: "restore", fileName: origin.fileName, onlyScopes };
  }
  if (!origin.text) return null;
  return { kind: "import", text: origin.text, onlyScopes };
}
