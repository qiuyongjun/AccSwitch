/**
 * `qoder-gateway` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call } from "./core";
import type { QoderGatewayConfigRaw } from "../qoder-gateway";
import type { Scope } from "../scope";
import type { TraeGatewayLogEntry, TraeGatewayStatus } from "../trae-types";
import type { KeyPolicy, KeyUsageSnapshot } from "./key-policy";

// ---------------------------------------------------------------------------
// Qoder API 网关管理面（Tauri 命令 + webui 路由同源）
// ---------------------------------------------------------------------------
//
// ⚠️ 形状与 WB / Trae 两条网关线路**刻意对齐**（snake_case 状态视图 / 同一个脱敏
// `{keys:[…]}` 列表 / 同一份日志字段）；差异只有两处：归属轴是**区域**、
// **一个监听服务两个区域**。
//
// ⚠️ 三条命令登记在 `SCOPE_PARAMETERIZED`（`qoder_gateway_status` /
//   `get_qoder_gateway_models` / `create_qoder_api_key`）—— 参数化只做一半会在
//   桌面端与 webui 之间分叉，而构建全绿（见 `check-api-contract.cjs` 第 8 条）。

/** Qoder 网关配置（snake_case 原始形状，交给 `normalizeQoderGatewayConfig`）。 */
export function getQoderGatewayConfig(): Promise<unknown> {
  return call("get_qoder_gateway_config");
}

/** 保存配置并应用（启动 / 重启独立监听）。 */
export function saveQoderGatewayConfig(config: QoderGatewayConfigRaw): Promise<unknown> {
  return call("save_qoder_gateway_config", { config });
}

/** 网关运行状态 + 该区域账号池（`scope` 决定看哪本账号库）。 */
export function qoderGatewayStatus(scope: Scope): Promise<unknown> {
  return call("qoder_gateway_status", { scope });
}

/** 对外暴露的模型清单（**未过滤**禁用 + 来源 / 原因）。`refresh` ⇒ 绕过 10 分钟缓存。 */
export function getQoderGatewayModels(scope: Scope, refresh = false): Promise<unknown> {
  // ⚠️ 两个分支都必须是**对象字面量**：门禁 `check-api-contract.cjs` 第 8 条据此校验
  //    `scope` 在场 —— 写成 `call("<cmd>", args)`（变量实参）会让「参数化只做一半」的
  //    漂移无法被机器拦住（桌面端与 webui 行为分叉，而构建全绿）。
  return refresh
    ? call("get_qoder_gateway_models", { scope, refresh: true })
    : call("get_qoder_gateway_models", { scope });
}

/** 多 Key 列表（含归属区域；脱敏）。 */
export function listQoderApiKeys(): Promise<unknown> {
  return call("list_qoder_api_keys");
}

/** 新建 Key —— **明文仅此一次返回**。 */
export interface QoderCreateApiKeyResult {
  ok: boolean;
  /** 一次性明文（`sk-qoder-` 前缀）。 */
  key?: string;
  record?: { id: string; name: string; region: string; prefix: string };
}

export function createQoderApiKey(scope: Scope, name: string): Promise<QoderCreateApiKeyResult> {
  return call<QoderCreateApiKeyResult>("create_qoder_api_key", { scope, name });
}

/** 吊销 Key（置 `revokedAt`；可逆）。 */
export function revokeQoderApiKey(id: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("revoke_qoder_api_key", { id });
}

/** ★ issue #76：更新某把 Qoder Key 的策略（完整策略，非补丁）。 */
export function setQoderKeyPolicy(id: string, policy: KeyPolicy): Promise<{ ok: boolean }> {
  return call("set_qoder_key_policy", { id, policy });
}

/** ★ issue #76：读某把 Qoder Key 的用量快照。 */
export function qoderKeyUsage(id: string): Promise<KeyUsageSnapshot> {
  return call("qoder_key_usage", { id });
}

/** 撤销吊销（Key 重新可用；明文未变，客户端无需改配置）。 */
export function restoreQoderApiKey(id: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("restore_qoder_api_key", { id });
}

/** 物理删除**已吊销**的 Key。 */
export function deleteQoderApiKey(id: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("delete_qoder_api_key", { id });
}

/** 请求日志（元数据；条目含 `region` 归属）。 */
export function getQoderGatewayLogs(): Promise<unknown> {
  return call("get_qoder_gateway_logs");
}

/** 清空日志。 */
export function clearQoderGatewayLogs(): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("clear_qoder_gateway_logs");
}

/** 一条 Qoder 账号的**下发形态**（**不含令牌明文**）。 */
export interface QoderAccountView {
  uid: string;
  name: string;
  nickname: string | null;
  domain: string;
  region: string;
  source: string | null;
  remark: string | null;
  /** 自定义分组（自由文本；`null` = 未分组）。 */
  group: string | null;
  expiresAt: number | null;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  hasPersonalToken: boolean;
  accessTokenMasked: string | null;
  credential: {
    access: string | null;
    refresh: string | null;
    pat: boolean;
    unrecognized: boolean;
  };
  credentialSummary: string;
  hasCredential: boolean;
  domainMismatch: boolean;
  addedAt: string | null;
  updatedAt: string | null;
  /**
   * 本地签到盖章（`YYYY-MM-DD HH:MM:SS`；从未签过 ⇒ `null`）。
   *
   * ⚠️ 只作**展示与初值**，不作判据：用户可能在网页 / IDE 里签到过，本机看不见。
   */
  lastCheckin: string | null;
  /**
   * 本地盖章是否就是今天 —— 签到状态的**初值**来源（与 Trae 的 `checkedToday` 同口径）。
   *
   * 进页面时上游读数还没回来（或读取失败）⇒ 卡片 / 抽屉据此画「今日已签 · 按本地台账」，
   * 而不是显示「—」；用户点「刷新签到状态」后以上游读数覆盖。
   */
  lastCheckinToday: boolean;
}

/** 账号列表（含归属不符计数）。 */
export interface QoderAccountsView {
  region: string;
  domain: string;
  accounts: QoderAccountView[];
  foreignDomainCount: number;
}

/** 一处本机凭据来源的探测结果。 */
export interface QoderLocalSource {
  kind: string;
  label: string;
  path: string;
  /** `missing` / `unreadable` / `empty` / `ready` —— 四态必须分开（引导动作不同）。 */
  state: "missing" | "unreadable" | "empty" | "ready";
  detail: string | null;
}

/** 本机来源探测视图。 */
export interface QoderLocalSourcesView {
  region: string;
  domain: string;
  sources: QoderLocalSource[];
}

/** 导入结果（新增 / 更新分开报，以及逐来源的问题说明）。 */
export interface QoderImportOutcome {
  region: string;
  imported?: number;
  updated?: number;
  found?: number;
  uid?: string;
  outcome?: "added" | "updated";
  masked?: string;
  problems?: Array<{ kind: string; label: string; state: string; detail: string }>;
  failed?: Array<{ uid: string; kind: string; error: string }>;
}


export type { TraeGatewayLogEntry, TraeGatewayStatus };
