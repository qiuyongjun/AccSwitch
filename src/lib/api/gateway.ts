/**
 * `gateway` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { scopeOf } from "../scope";
import { call } from "./core";
import type { Scope } from "../scope";
import type { ApiKeyRecord, CreateApiKeyResult, GatewayConfig, GatewayStatus, ProxyStatus, Region } from "../types";

// ---------------------------------------------------------------------------
// API 网关（对照架构设计 A-3.7）
// ---------------------------------------------------------------------------

export function getGatewayConfig(): Promise<GatewayConfig> {
  return call("get_gateway_config");
}

export async function saveGatewayConfig(config: GatewayConfig): Promise<GatewayConfig> {
  const raw = await call<Record<string, unknown>>("save_gateway_config", {
    config: config as unknown as Record<string, unknown>,
  });
  /* 命令面回的是 `{ ok, config, running, addr }`（桌面与 web 同形）。
     ★ 以前直接把整包喂给 `normalizeGatewayConfig` ⇒ 读不到字段、全部回落默认值，
     表现为「保存后开关又弹回默认」（如 `max_context` 的默认 true）。 */
  const inner = raw?.config;
  if (inner && typeof inner === "object") return inner as GatewayConfig;
  /* 兼容异常形状：万一宿主没带 `config`，以**提交值**为准，绝不回落到默认配置
     （否则会出现「保存成功但开关被重置」这种假故障）。 */
  return (raw && "enabled" in raw ? raw : config) as GatewayConfig;
}

export function gatewayStatus(): Promise<GatewayStatus> {
  return call("gateway_status");
}

/**
 * P12 · C 路（base URL 重定向）的**只读状态**（含引导信息）。
 *
 * ⚠️ `verified` **恒为 `false`** —— 应用**不校验**代理是否真的生效，只反映本地标记。
 * 前端文案必须如实（不许暗示"已验证生效"，见 `P12-ARCH.md` T04 补充 §①）。
 */
export function proxyStatus(): Promise<ProxyStatus> {
  return call("proxy_status");
}

/** 记下「用户已按引导设置」的本地标记（**不改任何系统设置** —— T02 定的是引导式）。 */
export function proxyEnable(): Promise<ProxyStatus> {
  return call("proxy_enable");
}

/** **一键还原**：清标记（删文件，**不留残留**）。 */
export function proxyDisable(): Promise<ProxyStatus> {
  return call("proxy_disable");
}

/**
 * 打开**某作用域**的客户端数据目录（在文件管理器中）—— **参数化命令 `open_data_dir` 的单一入口**。
 *
 * 平台与区域**都由 `scope` 决定** ⇒ 调用方不必再写
 * `product === "workbuddy" ? openWorkbuddyDataDir(…) : openTraeDataDir(…)`
 * 这类平台分支（§1.2 的收敛纪律：平台差异走数据，不走组件分支）。
 *
 * 返回形状：成功 `{ok, path, region}`；平台不支持时是**结构化 `Unsupported`**
 * （`{capability, label, supportedOn, reason}`，**不带 `ok`**）—— 调用方据此区分
 * 「做不到」与「失败」，而不是把两者都当错误弹。
 */
export function openDataDir(scope: Scope): Promise<{
  ok?: boolean;
  path?: string;
  capability?: string;
  label?: string;
  supportedOn?: string;
  reason?: string;
}> {
  return call("open_data_dir", { scope });
}

/**
 * 打开 **WorkBuddy 客户端**的数据目录（在文件管理器中）。
 *
 * ⚠️ 这是 {@link openDataDir} 的**薄壳**（只为既有调用点保留）。新代码请直接传 `scope` ——
 * 多一层「按平台选函数」的分支正是 P2 要消除的形态。
 */
export function openWorkbuddyDataDir(region?: Region): Promise<{
  ok?: boolean;
  path?: string;
  capability?: string;
  label?: string;
  supportedOn?: string;
  reason?: string;
}> {
  // P5 T03：改调参数化命令 `open_data_dir`（`scope` 决定平台与区域）。旧 `open_workbuddy_data_dir`
  // 保留为别名（见 `ALIASES`）。
  return openDataDir(scopeOf("workbuddy", region ?? "cn"));
}

export function listApiKeys(): Promise<{ keys: ApiKeyRecord[] }> {
  return call("list_api_keys");
}

export function createApiKey(name: string, region: Region): Promise<CreateApiKeyResult> {
  return call("create_api_key", { name, region });
}

export function revokeApiKey(id: string): Promise<{ ok: boolean }> {
  return call("revoke_api_key", { id });
}
