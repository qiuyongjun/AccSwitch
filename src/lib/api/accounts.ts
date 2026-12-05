/**
 * `accounts` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { demoModeEnabled } from "../demo-mode";
import { scopeOf } from "../scope";
import { screenshotDemoResponse } from "../screenshot-demo";
import { call, normalizeAccountMeta, normalizeAppStatus } from "./core";
import type { AccountMeta, AppStatus, CodeBuddyCliInstallResult, CodeBuddyCliStatus, CodeBuddyCliSwitchResult, CodeBuddyCnIdeStatus, CodeBuddyCnIdeSwitchResult, Region } from "../types";

export function getStatus(region?: Region): Promise<AppStatus> {
  return call<AppStatus>("get_status", region ? { region } : undefined).then(normalizeAppStatus);
}

export function getAccounts(region?: Region): Promise<{ accounts: AccountMeta[] }> {
  // P5 T03：改调参数化命令 `accounts_list`（`scope` 决定平台与区域）。旧 `get_accounts`
  // 保留为别名（见 `ALIASES`），桌面端仍登记、webui 仍路由。
  return call<{ accounts: AccountMeta[] }>(
    "accounts_list",
    { scope: scopeOf("workbuddy", region ?? "cn") },
  ).then((result) => ({
    ...result,
    accounts: (result.accounts ?? []).map(normalizeAccountMeta),
  }));
}

export function getCodebuddyCliStatus(): Promise<CodeBuddyCliStatus> {
  return call("get_codebuddy_cli_status");
}

export function installCodebuddyCliHelper(): Promise<CodeBuddyCliInstallResult> {
  return call("install_codebuddy_cli_helper");
}

export function switchCodebuddyCliAccount(accountId: string): Promise<CodeBuddyCliSwitchResult> {
  if (demoModeEnabled) {
    return new Promise((resolve, reject) => {
      window.setTimeout(() => {
        try {
          resolve(screenshotDemoResponse("switch_codebuddy_cli_account", { accountId }) as CodeBuddyCliSwitchResult);
        } catch (error) {
          reject(error);
        }
      }, 1200);
    });
  }
  return call("switch_codebuddy_cli_account", { accountId });
}

export function getCodebuddyCnIdeStatus(): Promise<CodeBuddyCnIdeStatus> {
  return call("get_codebuddy_cn_ide_status");
}

export function switchCodebuddyCnIdeAccount(
  accountId: string,
  restart = true,
): Promise<CodeBuddyCnIdeSwitchResult> {
  return call("switch_codebuddy_cn_ide_account", { accountId, restart });
}

export function detectCodebuddyCnIdeAccount(): Promise<{
  ok: boolean;
  found: boolean;
  matched?: boolean;
  accountId?: string;
  message?: string;
}> {
  return call("detect_codebuddy_cn_ide_account");
}
