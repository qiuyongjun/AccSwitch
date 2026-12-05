/**
 * `unified` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call } from "./core";
import type { CreateApiKeyResult } from "../types";
import type { KeyPolicy, KeyUsageSnapshot } from "./key-policy";

/* ─────────── 统一网关（第三个产品线 · 跨作用域）───────────
   与 WorkBuddy / Trae 两条线路同形：**读**配置与密钥、**写**配置与密钥。
   字段名与后端 `UnifiedGatewayConfig` 的 snake_case 键一一对应（不做 camelCase 转换）。 */

/** 统一网关配置（`~/.buddy-switch/gateway_unified.json`）。 */
export interface UnifiedGatewayConfigView {
  enabled: boolean;
  bind_addr: string;
  port: number;
  allow_non_loopback: boolean;
  log_keep: number;
  log_bodies: boolean;
  per_key_rate_limit: number | null;
  max_rotate: number;
  sanitize_fingerprints: boolean;
  prompt_mode: string;
  prompt_file: string | null;
  sticky_ttl_ms: number;
  max_body_mb: number;
  /** 启用的命名空间 id（后端按命名空间表顺序返回，与文件里的书写顺序无关）。 */
  namespaces: string[];
  /** 裸模型名落到哪个命名空间；`null` = 拒绝裸名（默认）。 */
  default_namespace: string | null;
}

/** `GET /api/unified-gateway/config` 的响应：配置 + 运行状态 + 命名空间 + 密钥计数。 */
export interface UnifiedGatewaySnapshot {
  config: UnifiedGatewayConfigView;
  /** 已启用的命名空间（表顺序）。 */
  namespaces: string[];
  /** 全部在册的命名空间（含**未启用**的扩展层），供「按平台分组勾选」渲染。 */
  allNamespaces: string[];
  running: boolean;
  addr: string | null;
  keys: { total: number; active: number };
}

/** 统一密钥的**脱敏**视图（不含 hash，明文只在创建时返回一次）。 */
export interface UnifiedApiKeyView {
  id: string;
  name: string;
  prefix: string;
  suffix: string;
  /** 该 Key 被授权的命名空间。 */
  namespaces: string[];
  /** 业务转发（`/biz/*path`）用哪个命名空间；`null` ⇒ 该端点返回 400。 */
  bizNamespace: string | null;
  createdAt: number;
  revokedAt: number | null;
  revoked: boolean;
  lastUsedAt: number | null;
  /* ── 策略（issue #76）—— 与另三条产品线同形同义，前端共用一套构件。
     ⚠️ 本视图另有 `namespaces` / `bizNamespace`（**最外层**授权：能访问哪些平台），
     与这里的「账号范围 + 配额」是两个维度。 ── */
  quotaMode?: "unlimited" | "limited";
  quotaLimit?: number;
  quotaUnit?: "token" | "request";
  quotaPeriod?: "none" | "daily" | "weekly" | "monthly";
  scopeMode?: "all" | "selected";
  scopeAccounts?: string[];
  scopeGroups?: string[];
}

export function getUnifiedGatewayConfig(): Promise<UnifiedGatewaySnapshot> {
  return call("get_unified_gateway_config");
}

/** 一段命名空间的清单来源（**非实时必有原因** —— 契约恒非空）。 */
export interface UnifiedNamespaceCatalog {
  source: string;
  fetched_at: number | null;
  note: string | null;
}

/**
 * `GET /api/unified-gateway/models` 的响应：本入口**已启用**命名空间的清单预览。
 *
 * ★ 与监听端口的 `/v1/models` 不同：**不过滤 API Key 的授权**（管理面看的是「本入口启用了哪些」）。
 * 因此它只在管理面暴露，不能当客户端清单用。
 */
export interface UnifiedModelsPreview {
  object: string;
  data: Array<Record<string, unknown>>;
  namespaces: Record<string, UnifiedNamespaceCatalog>;
}

export function getUnifiedGatewayModels(refresh = false): Promise<UnifiedModelsPreview> {
  // `refresh = true` ⇒ 后端绕过识别缓存重取（WB / Qoder；Trae 直读客户端文件）。
  // 不传时保持 `call` 的零参形态（webui 走裸 GET，不多一个假查询参数）。
  return call("get_unified_gateway_models", refresh ? { refresh: true } : undefined);
}

/**
 * 一条池内账号 —— 三个产品线**共用的池卡形状**（`GatewayPoolAccount`，见 `lib/gateway.ts`）。
 *
 * 字段由各产品线自己的 `status_list` / `accounts_view` 产出，本层**原样透传**：
 * - `credits` 为 `null` = **不可知**（前端渲染「—」；绝不是 0「没额度了」）；
 * - Qoder 的账号行另有 `modelCooldowns`（按模型冷却，与账号级 `cooling` 正交）。
 */
export interface UnifiedPoolAccount {
  uid: string;
  name: string;
  status: string;
  credits: number | null;
  [key: string]: unknown;
}

/**
 * 一个**池**（按 `relay_target_of` 的池标识分组的结果）。
 *
 * ★ 多条命名空间可共用一个池（如 `traework-cn` / `traecode-cn` 复用 `trae-cn` 的区域池）
 * ⇒ 计数与账号行**只出一条**，`namespaces` 列出指向它的已启用段。
 */
export interface UnifiedGatewayPool {
  /** 池标识 —— 作用域字面量（`wb-cn` / `trae-global` / `qoder-cn` …）。 */
  target: string;
  /** 指向该池的**已启用**命名空间（命名空间表顺序）。 */
  namespaces: string[];
  /** 五态计数（WB / Trae / Qoder 各自已有的摘要摊平）。 */
  total: number;
  available: number;
  cooling: number;
  disabled: number;
  expired?: number;
  zero_credits?: number;
  total_credits?: number;
  /** Qoder 独有：此刻有模型级冷却的账号数（与账号级 `cooling` 正交）。 */
  model_cooling?: number;
  /**
   * **状态可用、但在途已满**的账号数（**正交计数，已含在 `available` 里**）。
   *
   * 缺了它就会重演「4 个可用，却一个都跑不起来」：账号是好的，只是并发占满。
   * 目前只有 WorkBuddy 池产出（Trae / Qoder 池无在途治理 ⇒ 缺失按 0）。
   */
  in_flight_full?: number;
  accounts: UnifiedPoolAccount[];
}

/** `GET /api/unified-gateway/pool-overview` 的响应：只列**已启用**命名空间指向的池。 */
export interface UnifiedGatewayPoolOverview {
  pools: UnifiedGatewayPool[];
}

/**
 * 账号池总览（**只读投影**：复用三条产品线已有的池状态，不新增选号逻辑）。
 *
 * 统一网关没有自己的池 —— 数据来自各产品线自己的池视图，因此与独立网关页
 * 「账号池」看到的是**同一份**状态。
 */
export function getUnifiedGatewayPoolOverview(): Promise<UnifiedGatewayPoolOverview> {
  return call("unified_gateway_pool_overview");
}

export function saveUnifiedGatewayConfig(
  config: UnifiedGatewayConfigView,
): Promise<{ ok: boolean; config: UnifiedGatewayConfigView; running: boolean; addr: string | null }> {
  return call("save_unified_gateway_config", {
    config: config as unknown as Record<string, unknown>,
  });
}

export function listUnifiedApiKeys(): Promise<{ keys: UnifiedApiKeyView[] }> {
  return call("list_unified_api_keys");
}

/**
 * 创建统一密钥。★ **明文只返回这一次**（库里只存 sha256）。
 *
 * `bizNamespace` 传 `null` 表示该 Key 不做业务转发（调用 `/biz/*` 会被明确拒绝）。
 */
export function createUnifiedApiKey(
  name: string,
  namespaces: string[],
  bizNamespace: string | null,
): Promise<CreateApiKeyResult> {
  return call("create_unified_api_key", { name, namespaces, bizNamespace });
}

export function revokeUnifiedApiKey(id: string): Promise<{ ok: boolean }> {
  return call("revoke_unified_api_key", { id });
}

/** ★ issue #76：更新某把统一 Key 的策略（完整策略，非补丁；**不动命名空间授权**）。 */
export function setUnifiedKeyPolicy(id: string, policy: KeyPolicy): Promise<{ ok: boolean }> {
  return call("set_unified_key_policy", { id, policy });
}

/** ★ issue #76：读某把统一 Key 的用量快照。 */
export function unifiedKeyUsage(id: string): Promise<KeyUsageSnapshot> {
  return call("unified_key_usage", { id });
}

/** ★ issue #76：**批量**读统一网关所有 Key 的用量（密钥表每行一列）。 */
export function unifiedKeyUsageAll(): Promise<Record<string, KeyUsageSnapshot>> {
  return call("unified_key_usage_all");
}

/** 撤销吊销 —— **同一把 Key 重新可用**，客户端配置不用改。 */
export function restoreUnifiedApiKey(id: string): Promise<{ ok: boolean }> {
  return call("restore_unified_api_key", { id });
}

/** 物理删除（后端**仅允许删除已吊销**的 Key）。 */
export function deleteUnifiedApiKey(id: string): Promise<{ ok: boolean }> {
  return call("delete_unified_api_key", { id });
}

/** 撤销吊销：清 `revoked_at`，Key **重新可用**（未吊销的 Key 会被后端拒绝）。 */
export function restoreApiKey(id: string): Promise<{ ok: boolean }> {
  return call("restore_api_key", { id });
}

export function deleteApiKey(id: string): Promise<{ ok: boolean }> {
  return call("delete_api_key", { id });
}
