/**
 * 账号页「只读快照」的**缓存键唯一工厂**。
 *
 * ## 为什么需要它
 *
 * `stores/resources` 的键是纯字符串：同一个键写错一个字符，症状是**缓存静默失效**
 * （页面照常工作，只是每次切回来都退回骨架屏、导入后列表不刷新），类型检查与
 * 现有门禁都发现不了。此前同一把键在**页面与导入后刷新**两处各写一遍：
 *
 * - `TraeAccountsPage` / `refresh-after-import.ts` → `trae:account-list:<region>`
 * - `QoderAccountsPage` / `refresh-after-import.ts` → `qoder:accounts:<scope>`、
 *   `qoder:local-sources:<scope>`
 *
 * 两处漂移过一次就会变成「页面读 A、刷新写 B」，用户看到的是「导入成功了但列表没变」。
 *
 * ## 设计边界
 *
 * - **只产出字符串**：不调 API、不持有第二份缓存、不改 TTL / force 语义；
 * - 返回**模板字面量类型**而不是 `string`：调用方传错区域/作用域在编译期就报错，
 *   而不是等到运行时发现键对不上；
 * - 键的**字面值必须与改造前逐字一致**——缓存是跨挂载存活的，改键等于让所有
 *   在途快照作废（用户会看到一次全页重载）。
 */
import type { Scope } from "@/lib/scope";
import type { TraeRegionId } from "@/lib/trae-types";

/** Trae 账号列表快照键（按区域隔离）。 */
export type TraeAccountListKey = `trae:account-list:${TraeRegionId}`;

/** Qoder 账号视图快照键（按作用域隔离）。 */
export type QoderAccountsKey = `qoder:accounts:${Scope}`;

/** Qoder 本地来源探测快照键（按作用域隔离）。 */
export type QoderLocalSourcesKey = `qoder:local-sources:${Scope}`;

/** Qoder 整区额度视图快照键（按作用域隔离；账号页与积分页共用同一份）。 */
export type QoderUsageCreditsKey = `qoder:usage-credits:${Scope}`;

export const resourceKeys = {
  trae: {
    /** `trae:account-list:cn` / `trae:account-list:global` */
    accountList(region: TraeRegionId): TraeAccountListKey {
      return `trae:account-list:${region}`;
    },
  },
  qoder: {
    /**
     * `qoder:accounts:qoder-cn` / `qoder:accounts:qoder-global`
     *
     * 参数用现有 `Scope`（与页面 props 一致）：前缀已固定为 `qoder:`，
     * 传入 `wb-*` 只会产出无效键，不会与 WorkBuddy 的缓存串味；
     * 页面侧「product 恒为 qoder」由路由保证。
     */
    accounts(scope: Scope): QoderAccountsKey {
      return `qoder:accounts:${scope}`;
    },
    /** `qoder:local-sources:qoder-cn` / `qoder:local-sources:qoder-global` */
    localSources(scope: Scope): QoderLocalSourcesKey {
      return `qoder:local-sources:${scope}`;
    },
    /**
     * `qoder:usage-credits:qoder-cn` / `qoder:usage-credits:qoder-global`
     *
     * 账号页与积分页取的是**同一条 `qoder_credits`（整区）**，共用这一把键：
     * 谁先取到谁写回，另一页在统一 TTL 内直接复用（见 `qoder-credits-cache.ts`）。
     */
    usageCredits(scope: Scope): QoderUsageCreditsKey {
      return `qoder:usage-credits:${scope}`;
    },
  },
} as const;
