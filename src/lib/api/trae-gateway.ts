/**
 * `trae-gateway` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { scopeOf } from "../scope";
import { traeRegionOf } from "../trae-types";
import { call } from "./core";
import { openDataDir } from "./gateway";
import { variantArgs } from "./trae";
import type { TraeApiKeyCreated, TraeApiKeyRecord, TraeClientModelList, TraeGatewayConfigRaw, TraeVariantId } from "../trae-types";
import type { KeyPolicy, KeyUsageSnapshot } from "./key-policy";

// ---------------------------------------------------------------------------
// Trae API 网关（管理面）
// ---------------------------------------------------------------------------
//
// 网关**本体**监听独立端口（默认 57894），不经过这里的 call()：
// 它是给外部 OpenAI 客户端用的，本模块只负责「配置 / 状态 / 日志 / Key」这四件事。

/** 读取网关配置。 */
export function getTraeGatewayConfig(): Promise<unknown> {
  return call("get_trae_gateway_config");
}

/**
 * 保存配置并应用（会启动/重启独立监听）。
 *
 * 参数用 **snake_case 原始形状**：后端两种拼法都接受（`#[serde(alias)]`），
 * 但磁盘上的配置文件只应该有一种风格，否则人工编辑时会出现同一个键两种写法。
 * 页面侧用 `toTraeGatewayConfigRaw()` 从 camelCase 形状转换。
 */
export function saveTraeGatewayConfig(config: TraeGatewayConfigRaw): Promise<unknown> {
  return call("save_trae_gateway_config", { config });
}

/**
 * 网关运行状态 + 账号池摘要 + 逐账号明细。
 *
 * `variant` 决定看**哪条产品线的账号池**（池已按产品线分家）。缺省 = 默认变体，
 * 键集合不变（`status_view` 的 `api_key_prefix` 等字段始终存在）。
 */
export function getTraeGatewayStatus(variant?: TraeVariantId | null): Promise<unknown> {
  return call("trae_gateway_status", variantArgs(variant));
}

/**
 * 网关对外暴露的模型清单（OpenAI `/v1/models` 形状，**随上游刷新**）。
 *
 * 与 `getTraeClientModels` **同源**（都读客户端 `state.vscdb` 里的上游清单），
 * 区别只在形状：这里是扁平去重后的清单 —— 即外部客户端连本网关时看到的那份。
 * 客户端清单读不到时后端回落静态兜底清单，因此**不会为空**。
 */
export function getTraeGatewayModels(variant?: TraeVariantId | null): Promise<unknown> {
  return call("get_trae_gateway_models", variantArgs(variant));
}

/**
 * 客户端（**上游下发**）的模型清单 —— 「随上游刷新」的数据源。
 *
 * 读的是 Trae 客户端 `state.vscdb` 里上游下发的清单缓存，因此客户端刷新过之后
 * 这里读到的就是新清单。`variant` 决定读哪条产品线的客户端；缺省 = 默认变体。
 *
 * 读不到（客户端没启动过 / 没登录 / 还没拉过清单）不是错误：
 * 返回 `source = "missing"` 与可读的 `note`，由界面呈现空态。
 */
export function getTraeClientModels(
  variant?: TraeVariantId | null,
): Promise<TraeClientModelList> {
  return call("get_trae_client_models", variantArgs(variant));
}

/** 多 Key 列表（含归属产品线；不含 hash 与明文）。 */
export function listTraeApiKeys(): Promise<{ keys: TraeApiKeyRecord[] }> {
  return call("list_trae_api_keys");
}

/**
 * 新建 API Key：明文**仅此一次**返回（`{ok,key,record}`）。
 *
 * `variant` 决定该 Key 归属哪条产品线，缺省 = TraeWork（默认变体）。
 */
export function createTraeApiKey(
  name: string,
  variant?: TraeVariantId | null,
): Promise<TraeApiKeyCreated> {
  const args: Record<string, unknown> = { name };
  if (variant) args.variant = variant;
  return call("create_trae_api_key", args);
}

/** 吊销 API Key（置 `revokedAt`，不物理删除）。 */
export function revokeTraeApiKey(id: string): Promise<{ ok: boolean }> {
  return call("revoke_trae_api_key", { id });
}

/** ★ issue #76：更新某把 Trae Key 的策略（完整策略，非补丁）。 */
export function setTraeKeyPolicy(id: string, policy: KeyPolicy): Promise<{ ok: boolean }> {
  return call("set_trae_key_policy", { id, policy });
}

/** ★ issue #76：读某把 Trae Key 的用量快照。 */
export function traeKeyUsage(id: string): Promise<KeyUsageSnapshot> {
  return call("trae_key_usage", { id });
}

/** 撤销吊销（清 `revokedAt`，Key 重新可用；未吊销会被后端拒绝）。 */
export function restoreTraeApiKey(id: string): Promise<{ ok: boolean }> {
  return call("restore_trae_api_key", { id });
}

/** 物理删除**已吊销**的 API Key（未吊销会被后端拒绝）。 */
export function deleteTraeApiKey(id: string): Promise<{ ok: boolean }> {
  return call("delete_trae_api_key", { id });
}

/**
 * 打开 Trae 数据目录（非 Windows 返回结构化 `Unsupported`）。
 *
 * ⚠️ 这是 {@link openDataDir} 的**薄壳**（只为既有调用点保留）：`variant` 先按
 * **区域**折叠成 `scope`，再交给参数化命令。新代码请直接传 `scope`。
 */
export function openTraeDataDir(
  variant?: TraeVariantId | null,
): Promise<{ ok?: boolean; path?: string }> {
  // P5 T03：改调参数化命令 `open_data_dir`；`variant` 先按**区域**折叠成 `scope`。
  // 旧 `open_trae_data_dir` 保留为别名（见 `ALIASES`）。
  return openDataDir(scopeOf("trae", traeRegionOf(variant ?? "cn")));
}

/**
 * 启动**该变体**的 Trae 客户端。
 *
 * 客户端从没启动过时没有 icube 设备凭证，OAuth 网页登录必然以 `dataDirMissing` 失败；
 * 这个动作让用户一键跨过前置条件。**成功只表示已发起启动**，
 * 凭证是否已就绪要由用户点登录后再判（见 Rust 侧 `handlers::launch_client_for`）。
 */
export function launchTraeClient(
  variant?: TraeVariantId | null,
): Promise<{ ok?: boolean; path?: string; variant?: string }> {
  return call("trae_launch_client", variantArgs(variant));
}

/** 最近 N 条网关请求日志（元数据）。 */
export function getTraeGatewayLogs(): Promise<unknown> {
  return call("get_trae_gateway_logs");
}

/** 清空网关请求日志。 */
export function clearTraeGatewayLogs(): Promise<{ ok: boolean }> {
  return call("clear_trae_gateway_logs");
}
