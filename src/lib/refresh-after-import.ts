/**
 * 备份导入 / 恢复成功后的**业务缓存统一刷新**。
 *
 * ## 为什么需要它（2026-12-07 评审 P2）
 *
 * 设置弹框是**覆盖层**：底层账号页 / 网关页一直挂载着。它们的数据分别由
 * `stores/accounts`（WorkBuddy）、`stores/resources`（Trae / Qoder 的按键快照）
 * 与 `stores/gateway` 持有，触发重读的时机只有「挂载 / 用户手动刷新 / 后台轮询」——
 * 而后台轮询只同步已有账号的凭据字段（`refreshCredentialState`），**不处理账号增删**。
 * 因此导入新增账号、恢复备份、或覆盖备注之后，不主动刷新的话，用户关掉弹框看到的
 * 仍是导入前的列表。
 *
 * 刷新范围按**受影响作用域**收窄：只给 `perScope` 里真正出现过的 scope 发请求。
 * 网关层（Keys / 策略 / 配置 / 禁用模型）是全局或按 region 分文件的，导入的 gateway
 * 分区可能改到任意 scope ⇒ 只要有 scope 被写入就整体回读一次（都是本地读，代价小）。
 */

import * as api from "@/lib/api";
import { resourceKeys } from "@/lib/resource-keys";
import { SCOPES } from "@/lib/scope";
import type { ImportSummary } from "@/lib/types";
import type { TraeRegionId } from "@/lib/trae-types";
import { useAccountsStore } from "@/stores/accounts";
import { useGatewayStore } from "@/stores/gateway";
import { useResourceStore } from "@/stores/resources";

/** 本次导入 / 恢复真正写过的 scope 集合（`perScope` 行）。 */
function touchedScopes(summary: ImportSummary | null): Set<string> {
  return new Set((summary?.perScope ?? []).map((row) => row.scope));
}

/** 重读 Trae 账号列表快照（键与 `TraeAccountsPage` 同源）。 */
function reloadTraeAccountList(region: TraeRegionId): Promise<unknown> {
  return useResourceStore
    .getState()
    .load(resourceKeys.trae.accountList(region), () => api.getTraeAccounts(region), {
      force: true,
    });
}

/** 重读 Qoder 账号视图快照（键与 `QoderAccountsPage` 同源）。 */
function reloadQoderAccounts(scope: "qoder-cn" | "qoder-global"): Promise<unknown> {
  return useResourceStore
    .getState()
    .load(resourceKeys.qoder.accounts(scope), () => api.getQoderAccounts(scope), {
      force: true,
    });
}

/**
 * 按导入结果刷新被写入作用域的业务缓存。**best-effort**：各 store 的读取入口
 * 自行吞错并保留旧值，这里不返回 Promise，也不阻塞导入成功后的收尾。
 */
export function refreshCachesAfterImport(summary: ImportSummary | null): void {
  const touched = touchedScopes(summary);
  if (touched.size === 0) return;

  if (touched.has("wb-cn") || touched.has("wb-global")) {
    // `force`：首屏的在途请求结果早于本次导入，复用会让新增账号继续不可见
    //（2026-12-07 评审 P2）。
    void useAccountsStore.getState().fetchAllRegions({ force: true });
  }
  if (touched.has("trae-cn")) void reloadTraeAccountList("cn");
  if (touched.has("trae-global")) void reloadTraeAccountList("global");
  if (touched.has("qoder-cn")) void reloadQoderAccounts("qoder-cn");
  if (touched.has("qoder-global")) void reloadQoderAccounts("qoder-global");

  const gateway = useGatewayStore.getState();
  void gateway.loadConfig();
  void gateway.loadKeys();
  void gateway.loadStrategies();
  for (const scope of SCOPES) void gateway.loadDisabled(scope);
}
