/**
 * `app` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { demoModeEnabled, demoUnavailableMessage } from "../demo-mode";
import { localizeError } from "../error-code";
import { t } from "../i18n";
import { call, isDesktop, isWebui } from "./core";
import type { AppPrefs, GithubConfig, UpdateInfo } from "../types";

// ---------------------------------------------------------------------------
// 阶段 4：自动更新
// ---------------------------------------------------------------------------

export function getGithubConfig(): Promise<GithubConfig> {
  return call("get_github_config");
}

export function saveGithubConfig(config: GithubConfig): Promise<GithubConfig> {
  return call("save_github_config", {
    config: config as unknown as Record<string, unknown>,
  });
}

export function checkUpdate(proxy?: string, force?: boolean): Promise<UpdateInfo> {
  return call("check_update", { proxy: proxy?.trim() || null, force: force ?? false });
}

/** 重启 App（桌面端专用；webui 无操作）。守卫在 wrapper 内部，保证「webui 不可达」由本函数自证。 */
export function relaunchApp(): Promise<void> {
  if (demoModeEnabled) return Promise.reject(new Error(demoUnavailableMessage()));
  if (isWebui()) return Promise.resolve();
  return call("relaunch_app");
}

// ---------------------------------------------------------------------------
// 应用级偏好（仅桌面端；webui 没有可关闭的窗口，故不提供同名接口，卡片也不在 webui 渲染）
// ---------------------------------------------------------------------------

/**
 * 读取应用级偏好里「宿主也要读」的那一类（目前只有 `close_to_tray`）。
 *
 * 纯渲染层的偏好（主题 / 语言 / 快捷键 / 自动检查更新）**不走这里** ——
 * 它们在 `localStorage`，同步可得，见 `lib/update-preference.ts` 等。
 */
export function getAppPrefs(): Promise<AppPrefs> {
  if (demoModeEnabled) return call("get_app_prefs");
  if (!isDesktop()) return Promise.resolve({ close_to_tray: true });
  return call("get_app_prefs");
}

/** 保存应用级偏好，返回**归一化后的回读值**（非法值回落默认，见后端模块头）。 */
export function setAppPrefs(prefs: AppPrefs): Promise<AppPrefs> {
  /* 演示模式下这条命令**真的能读写**（会话内状态），不是假控件 ——
     它只改本应用自己的偏好，演示站没有理由拒绝它。 */
  if (demoModeEnabled) return call("set_app_prefs", { prefs: prefs as unknown as Record<string, unknown> });
  if (!isDesktop()) return Promise.resolve(prefs);
  return call("set_app_prefs", { prefs: prefs as unknown as Record<string, unknown> });
}

// ---------------------------------------------------------------------------
// 开机自启（仅桌面端；webui 不提供同名接口，卡片也不在 webui 渲染）
// ---------------------------------------------------------------------------

/** 查询系统当前的开机自启注册状态（桌面端）。 */
export function getLaunchAtLoginEnabled(): Promise<boolean> {
  if (demoModeEnabled) return call("get_launch_at_login_enabled");
  if (!isDesktop()) return Promise.resolve(false);
  return call("get_launch_at_login_enabled");
}

/** 注册 / 移除系统开机自启，返回回读后的权威状态（桌面端）。 */
export function setLaunchAtLoginEnabled(enabled: boolean): Promise<boolean> {
  if (demoModeEnabled) return Promise.reject(new Error(demoUnavailableMessage()));
  if (!isDesktop()) return Promise.resolve(false);
  return call("set_launch_at_login_enabled", { enabled });
}

/**
 * 把 Tauri command / HTTP 抛出的错误统一为 Error，并**按当前语言**渲染。
 *
 * 这里是全应用错误文案的唯一裁决点：后端把「文本 + 错误码 + 参数」编进同一个字符串
 * （见 `lib/error-code.ts`），本函数解出码后交给 `localizeError` 选文案。
 * 因此**所有已经用 `asError(e)` 的调用点无需逐个改造**，就同时获得中英两种文案。
 *
 * 中文界面下结果与改造前**逐字节相同**：`localizeError` 对中文直接返回后端原文，
 * 而结构尾已在解码时剥掉。
 */
export function asError(e: unknown): string {
  if (typeof e === "string") return localizeError(e);
  if (e instanceof Error) return localizeError(e.message);
  if (e === null || e === undefined) return t("common.unknownError");
  const serialized = JSON.stringify(e);
  return localizeError(serialized ?? t("common.unknownError"));
}
