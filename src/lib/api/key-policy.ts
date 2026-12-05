/**
 * `key-policy` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call } from "./core";
import type { Scope } from "../scope";
import type { AccountStrategy, AccountStrategyMap, CatalogSnapshot, GatewayLogEntry, ModelProbeJob, QuotaMode, QuotaPeriod, QuotaUnit, Region, ScopeMode } from "../types";

/* ─────────── 密钥策略（issue #76）───────────
   类型定义在 `./types`（本文件已单向依赖它，反向 import 会成环）——
   这里只 re-export，历史 import 路径（`@/lib/api`）继续可用。 */
export type { QuotaMode, QuotaUnit, QuotaPeriod, ScopeMode };

export interface KeyPolicy {
  quotaMode: QuotaMode;
  quotaLimit: number;
  quotaUnit: QuotaUnit;
  quotaPeriod: QuotaPeriod;
  scopeMode: ScopeMode;
  /** 允许访问的账号 uid（`scopeMode === "selected"` 时有效）。 */
  scopeAccounts: string[];
  /** 允许访问的**分组** id（与 `scopeAccounts` 取并集）—— 组内换号时策略不用改。 */
  scopeGroups: string[];
}

/** 某把 Key 的用量快照（`key_usage` 命令的返回）。 */
export interface KeyUsageSnapshot {
  ok: boolean;
  keyId: string;
  unit: QuotaUnit;
  period: QuotaPeriod;
  /** 当前周期键（`daily:2026-10-22` 等）；累计口径为 `null`。 */
  periodKey: string | null;
  /** 当前口径下的已用量（周期切换时自动归零）。 */
  used: number;
  /** 累计用量（不随周期重置）。 */
  total: number;
}

/** 更新某把 Key 的策略（完整策略，非补丁）。矛盾值由后端收敛到安全的一边。 */
export function setKeyPolicy(id: string, policy: KeyPolicy): Promise<{ ok: boolean }> {
  return call("set_key_policy", { id, policy });
}

/** 读某把 Key 的用量快照。 */
export function keyUsage(id: string): Promise<KeyUsageSnapshot> {
  return call("key_usage", { id });
}

/**
 * 人工解除账号池里某账号的禁用（**幂等**：本来可用时 `revived:false`，不报错）。
 *
 * 与「API Key 的恢复」同构 —— 禁用是终态且落盘持久化，不解除就**永久不可用**。
 */
export function reviveGatewayAccount(uid: string): Promise<{ ok: boolean; revived: boolean }> {
  return call("revive_gateway_account", { uid });
}

/** 排除项（`inStore=false` = 该账号已不在账号库里，排除项按设计保留）。 */
export interface GatewayPoolExclusionItem {
  uid: string;
  name: string;
  note: string;
  at: number;
  inStore: boolean;
}

export function getGatewayPoolExclusions(
  region: Region
): Promise<{ scope: string; items: GatewayPoolExclusionItem[] }> {
  return call("gateway_pool_exclusions", { region });
}

/** Trae 侧：设置 / 取消排除（`variant` 缺省 = 默认变体）。 */
export function setTraeGatewayPoolExclusion(
  variant: string | undefined,
  uid: string,
  excluded: boolean,
  note = ""
): Promise<{ scope: string; items: GatewayPoolExclusionItem[] }> {
  return call("set_trae_gateway_pool_exclusion", { variant, uid, excluded, note });
}

/** Qoder 侧：设置 / 取消排除（`scope` 形如 `qoder-cn`）。 */
export function setQoderGatewayPoolExclusion(
  scope: string,
  uid: string,
  excluded: boolean,
  note = ""
): Promise<{ scope: string; items: GatewayPoolExclusionItem[] }> {
  return call("set_qoder_gateway_pool_exclusion", { scope, uid, excluded, note });
}

/** 设置 / 取消排除（幂等）。返回该 region 的最新列表。 */
export function setGatewayPoolExclusion(
  region: Region,
  uid: string,
  excluded: boolean,
  note = ""
): Promise<{ scope: string; items: GatewayPoolExclusionItem[] }> {
  return call("set_gateway_pool_exclusion", { region, uid, excluded, note });
}

export function getGatewayModels(region: Region): Promise<CatalogSnapshot> {
  return call("get_gateway_models", { region });
}

export function refreshGatewayModels(region: Region): Promise<CatalogSnapshot> {
  return call("refresh_gateway_models", { region });
}

export function getAccountStrategy(): Promise<AccountStrategyMap> {
  return call("get_account_strategy");
}

export function saveAccountStrategy(region: Region, strategy: AccountStrategy): Promise<{ ok: boolean }> {
  return call("save_account_strategy", {
    region,
    strategy: strategy as unknown as Record<string, unknown>,
  });
}

/**
 * 读取某**作用域**被用户禁用的模型 id 列表（P11）。
 *
 * 后端读的是**进程内唯一**的禁用存储 —— 与各网关 `/v1/models` 过滤（出口 ①）、
 * 调用拒绝（出口 ②）是同一份数据，因此这里看到的禁用集合就是各出口真正在用的那份。
 *
 * 形状 `{ scope, ids }`；`ids` 为空即「该作用域没有禁用任何模型」（默认全开，D27）。
 * ⚠️ 键是**作用域**（`wb-cn` / `qoder-global` …）—— 三个平台互不相通的模型目录各自分家。
 */
export function getDisabledModels(scope: Scope): Promise<{ scope: Scope; ids: string[] }> {
  return call("get_disabled_models", { scope });
}

/**
 * 置位 / 清位某**作用域**的一个模型（P11）—— 禁用（`disabled=true`）/ 启用（`false`）。
 *
 * 后端幂等：重复置位 / 清位返回 `changed: false` 且不落盘。
 * `scope` 必填且 **fail-closed**（拼错即 400，绝不回落默认作用域）。
 */
export function setModelDisabled(
  scope: Scope,
  modelId: string,
  disabled: boolean,
): Promise<{ ok: boolean; scope: Scope; model_id: string; disabled: boolean; changed: boolean }> {
  return call("set_model_disabled", { scope, modelId, disabled });
}

export function getGatewayLogs(): Promise<{ logs: GatewayLogEntry[] }> {
  return call("get_gateway_logs");
}

export function clearGatewayLogs(): Promise<{ ok: boolean }> {
  return call("clear_gateway_logs");
}

/**
 * 启动一轮「账号 × 模型」限流探测（**写**操作 · 异步作业）。
 *
 * 只**建作业**并立刻返回 `{ started, total }`；逐格进度由 `probeStatus(scope)` 轮询。
 * 若已有探测在进行中，后端报错（作业位原子抢占）。
 *
 * ★ **作用域参数化**：入参从 `region` 升级为 `scope`（`wb-cn` / `qoder-cn` …）——
 * 后端据此挑出探测目标（WB / Qoder 的账号库与目录）。未知 / 拼错的 scope 由后端 fail-closed 拒绝。
 */
export function probeStart(params: {
  scope: Scope;
  uids?: string[];
  models?: string[];
  adopt: boolean;
}): Promise<{ started: boolean; total: number }> {
  // ⚠️ 展开成**对象字面量**（而不是直接传 `params`）：`check-api-contract.cjs` 第 8 条要求
  // 参数化命令的 `call(...)` 顶层键可静态读到 `scope`（传变量会让护栏无法校验）。
  return call("probe_start", {
    scope: params.scope,
    uids: params.uids,
    models: params.models,
    adopt: params.adopt,
  });
}

/**
 * 读取探测作业快照（**只读**命令）。
 *
 * ⚠️ 从未跑过时返回 `{ phase: "idle" }`（**没有** `scope` 等其余字段）；
 * 其余字段仅在 `running` / `done` / `cancelled` 时存在 —— 故返回联合类型。
 *
 * `scope` 为命令面统一必填（作业槽是进程级全局，但未知 / 拼错的作用域一律拒绝）。
 */
export function probeStatus(scope: Scope): Promise<{ phase: "idle" } | ModelProbeJob> {
  return call("probe_status", { scope });
}

/** 请求取消当前探测作业（**写**操作；逐格检查，已探到的格保留）。 */
export function probeCancel(scope: Scope): Promise<{ ok: boolean }> {
  return call("probe_cancel", { scope });
}

/** 在系统文件管理器中打开该版本的账号库所在目录（设置页）。 */
export function openAccountsDir(region?: Region): Promise<{ ok: boolean }> {
  return call("open_accounts_dir", region ? { region } : undefined);
}
