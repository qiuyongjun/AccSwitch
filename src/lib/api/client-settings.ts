/**
 * `client-settings` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call } from "./core";
import type { ClientSettingsBackupsResponse, ClientSettingsDiffResponse, ClientSettingsReadResponse, ClientSettingsSlotsResponse, ClientSettingsWriteResult } from "../types";

// ---------------------------------------------------------------------------
// 上游客户端 settings.json 统一托管（读 · 编辑 · 备份 · 恢复 · 差异比对）
// ---------------------------------------------------------------------------
//
// ⚠️ 管的是**被本工具代理的上游客户端**（WorkBuddy 两版 + Trae 四个程序位）自己的
// `settings.json`，**不是**本工具自己的 `~/.buddy-switch/**`。槽位路径由后端规格表
// （core `client_settings::CLIENT_SLOTS`）唯一决定，前端**不得**自行拼路径。
//
// ⚠️ 只读的 4 条（slots / read / backups / diff）进演示只读表；patch / restore 是**写操作**，
// 演示模式下由页面侧统一提示不可用（`call` 对非只读命令会直接 reject）。

/** 列出 6 个槽位（未安装者 `installed:false` **仍在列表**）。 */
export function listClientSettingsSlots(): Promise<ClientSettingsSlotsResponse> {
  return call("list_client_settings_slots");
}

/** 读取某槽位的原文 + 解析后键值 + 格式指纹。未安装**不是错误**（`installed:false`）。 */
export function readClientSettings(slot: string): Promise<ClientSettingsReadResponse> {
  return call("read_client_settings", { slot });
}

/**
 * 键值级 patch（**格式保持**：缩进 / 换行 / 未知键 / 键顺序逐字节不变）。
 *
 * @param patch 形如 `{ "<点号路径>": <新值> }`（如 `claw.channels.wechatmp.enabled`）。
 *   幂等：值与现状相同时后端返回 `changed: false`（不写盘、不备份）。
 *   客户端运行中会被后端拒绝（`client.settings.process_running`）。
 */
export function patchClientSettings(
  slot: string,
  patch: Record<string, unknown>,
): Promise<ClientSettingsWriteResult> {
  return call("patch_client_settings", { slot, patch });
}

/** 列出某槽位的历史备份点（按 id 降序）。 */
export function listClientSettingsBackups(slot: string): Promise<ClientSettingsBackupsResponse> {
  return call("list_client_settings_backups", { slot });
}

/** 整文件恢复到某备份点（**恢复前对当前文件再备份一次**）。 */
export function restoreClientSettingsBackup(
  slot: string,
  backupId: string,
): Promise<ClientSettingsWriteResult> {
  return call("restore_client_settings_backup", { slot, backupId });
}

/** 任选两个槽位比对（仅 A 有 / 仅 B 有 / 值不同）。 */
export function diffClientSettings(
  slotA: string,
  slotB: string,
): Promise<ClientSettingsDiffResponse> {
  return call("diff_client_settings", { slotA, slotB });
}
