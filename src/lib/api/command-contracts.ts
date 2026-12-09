/**
 * 命令面的**类型契约**（E04 试点）。
 *
 * ## 为什么需要它
 *
 * `call<T>("cmd", args)` 的商品名与参数此前全是字符串：命令名拼错、漏传 `scope`、
 * 参数类型写错，**编译期一律通过**，症状要等运行时才出现（webui 抛「暂不支持」、
 * 桌面端 `missing required key scope`）。本表把「命令 → 参数 / 返回值」写成类型，
 * 由 [`typedCall`] 从表里推断，调用方不再手写泛型。
 *
 * ## 试点范围（只收三条，刻意不全量）
 *
 * `get_qoder_accounts` / `get_qoder_local_sources` / `qoder_program_status`
 * 都是**单 scope、单一返回形状**的只读命令，适合先验证机制。
 * 多平台共用、返回形状随 scope 变化的命令留到下一批，避免把「按平台分叉」的
 * 复杂度混进这次结构改造。
 *
 * ## 新增一条的判据
 *
 * 1. 命令已在 `ROUTES`（webui 有路由）或 [`DESKTOP_ONLY_COMMANDS`] 中登记；
 * 2. 参数可写成**一个**对象类型（不要 `args?: unknown`）；
 * 3. 返回值有现成类型可复用，不为此新造一个「差不多」的接口。
 *
 * 漏了第 1 条会在调用点编译失败 —— `MigratedCommand` 只取「契约键 ∩ 已知命令」，
 * 契约里写了路由表没有的名字，`typedCall` 直接拒绝。
 */
import type { Scope } from "../scope";
import type { QoderAccountsView, QoderLocalSourcesView } from "./qoder-gateway";
import type { QoderProgramsView } from "./qoder";

/**
 * 已迁移命令的形状表。
 *
 * 键必须与 `ROUTES` / 桌面端命令名**逐字一致**（大小写、下划线）。
 */
export interface CommandContracts {
  /** Qoder 账号列表（按作用域读对应区域的账号库）。 */
  get_qoder_accounts: { args: { scope: Scope }; result: QoderAccountsView };
  /** Qoder 本机凭据来源探测（只读，不落库）。 */
  get_qoder_local_sources: { args: { scope: Scope }; result: QoderLocalSourcesView };
  /** Qoder 程序位状态（四态 + running，供切换前判断）。 */
  qoder_program_status: { args: { scope: Scope }; result: QoderProgramsView };
}

/** 已迁移命令名。 */
export type MigratedCommand = keyof CommandContracts;

/** 某条已迁移命令的参数类型。 */
export type CommandArgs<K extends MigratedCommand> = CommandContracts[K]["args"];

/** 某条已迁移命令的返回值类型。 */
export type CommandResult<K extends MigratedCommand> = CommandContracts[K]["result"];

/**
 * webui **没有**路由、仅桌面端可用的命令。
 *
 * 这些命令的 wrapper 内部自带 `demoModeEnabled` / `isWebui()` 早退守卫，
 * 因此「webui 不可达」由函数自己保证，不依赖调用方自律。
 *
 * ⚠️ 与 `scripts/check-api-contract.cjs` 的 `ROUTE_EXEMPT_COMMANDS` **同源**：
 * 门禁直接从本数组解析，不再各自维护一份（两份必然漂移）。
 */
export const DESKTOP_ONLY_COMMANDS = [
  "open_permission_settings",
  "check_auth_permission",
  "reveal_app_in_finder",
  "relaunch_app",
  "get_app_prefs",
  "set_app_prefs",
  "get_launch_at_login_enabled",
  "set_launch_at_login_enabled",
] as const;

/** 仅桌面端可用的命令名。 */
export type DesktopOnlyCommand = (typeof DESKTOP_ONLY_COMMANDS)[number];
