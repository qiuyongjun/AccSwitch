/**
 * `programs` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { scopeOf } from "../scope";
import { call } from "./core";
import type { CodebuddyPluginDetectResult, CodebuddyPluginSwitchResult, JetbrainsCodebuddyPluginStatus, Region, VscodeCodebuddyPluginStatus } from "../types";

// ---------------------------------------------------------------------------
// P0 §3.3 B 表 · 编辑器内 CodeBuddy 插件（VS Code / JetBrains）两个程序位
// ---------------------------------------------------------------------------
//
// 与 `codebuddy_cn_ide` 同构（状态 / 切换 / 探测三条），差别只在**目标**：
// VS Code 写 `state.vscdb` 的 Safe Storage secret，JetBrains 写
// `options/secret-storage.xml`。后端两条命令走**同一个** `programs::switch` 出口，
// 故返回形状一致（[`CodebuddyPluginSwitchResult`]），前端也只定义一份类型。

export function getVscodeCodebuddyPluginStatus(): Promise<VscodeCodebuddyPluginStatus> {
  return call("get_vscode_codebuddy_plugin_status");
}

export function switchVscodeCodebuddyPluginAccount(
  accountId: string,
  restart = true,
): Promise<CodebuddyPluginSwitchResult> {
  return call("switch_vscode_codebuddy_plugin_account", { accountId, restart });
}

export function detectVscodeCodebuddyPluginAccount(): Promise<CodebuddyPluginDetectResult> {
  return call("detect_vscode_codebuddy_plugin_account");
}

export function getJetbrainsCodebuddyPluginStatus(): Promise<JetbrainsCodebuddyPluginStatus> {
  return call("get_jetbrains_codebuddy_plugin_status");
}

export function switchJetbrainsCodebuddyPluginAccount(
  accountId: string,
  restart = true,
): Promise<CodebuddyPluginSwitchResult> {
  return call("switch_jetbrains_codebuddy_plugin_account", { accountId, restart });
}

export function detectJetbrainsCodebuddyPluginAccount(): Promise<CodebuddyPluginDetectResult> {
  return call("detect_jetbrains_codebuddy_plugin_account");
}


export function deleteAccount(accountId: string, region?: Region): Promise<{ ok: boolean }> {
  return call("account_delete", { scope: scopeOf("workbuddy", region ?? "cn"), accountId });
}
