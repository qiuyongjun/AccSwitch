/**
 * 分组授权的**产品作用域**（审查 P1：整组授权会放行界面外的其它产品账号）。
 *
 * ## 为什么需要前缀
 *
 * 统一网关的一把 Key 可以同时允许 WorkBuddy 与 Qoder，但账号选择器一次只展示
 * **一个产品**的账号。此前 `scopeGroups` 只存裸组名（`"主力"`），而后端对每条
 * 产品线都用同一份组名做并集判定 ⇒ 在 WB 页勾选「主力」，Qoder 里同名的「主力」
 * 也一并被授权，且界面上完全看不出来。
 *
 * 新写入的分组一律带 `<product>:` 前缀。判定规则：
 *
 * - `wb:主力` 只在 `product === "wb"` 时命中；
 * - 裸 `主力` 视为**旧条目**，仍然命中所有产品 —— 不能因为一次升级就收回
 *   历史 Key 已有的权限；要收紧就重新勾选一次（写新前缀，同时移除旧的裸条目）。
 *
 * ## 为什么 trim
 *
 * Qoder 导入的组名可能带首尾空格（`" 主力 "`），界面此前 trim 后保存，后端却按
 * 原文严格比较 ⇒ 界面显示已授权、后端拒绝。这里统一 trim 两侧；后端
 * `scope_allows` 也做同样的 trim（见 `apikey.rs`）。
 */

/** 一条分组授权的规范形式（产品前缀 + 去空白组名）。 */
export function groupGrantKey(product: string, group: string): string {
  return `${product}:${group.trim()}`;
}

/** 该分组在当前产品下是否已授权（含旧的无前缀条目）。 */
export function isGroupGranted(
  grants: readonly string[],
  product: string,
  group: string,
): boolean {
  const name = group.trim();
  if (!name) return false;
  return grants.some((entry) => {
    const trimmed = entry.trim();
    if (trimmed === name) return true; // 旧条目：未带产品前缀，保持原有并集语义
    const separator = trimmed.indexOf(":");
    if (separator <= 0) return false;
    return trimmed.slice(0, separator) === product && trimmed.slice(separator + 1).trim() === name;
  });
}

/** 授权一个分组：已授权则原样返回；否则追加带前缀的新条目。 */
export function grantGroup(
  grants: readonly string[],
  product: string,
  group: string,
): string[] {
  if (!group.trim() || isGroupGranted(grants, product, group)) return [...grants];
  return [...grants, groupGrantKey(product, group)];
}

/** 取消授权：同时移除带前缀条目与同名的旧裸条目。 */
export function revokeGroup(
  grants: readonly string[],
  product: string,
  group: string,
): string[] {
  const name = group.trim();
  return grants.filter((entry) => {
    const trimmed = entry.trim();
    if (trimmed === name) return false;
    const separator = trimmed.indexOf(":");
    if (separator <= 0) return true;
    return !(trimmed.slice(0, separator) === product && trimmed.slice(separator + 1).trim() === name);
  });
}

/** 计数所需的最小策略形状（避免把 `KeyPolicy` 整个拖进来）。 */
export interface ScopePolicyLike {
  scopeMode: string;
  scopeAccounts: readonly string[];
  scopeGroups: readonly string[];
}

export interface ScopeAccountLike {
  id: string;
  group?: string | null;
}

/**
 * **生效**的账号数：显式名单 ∪ 整组授权的当前成员。
 *
 * 徽标与抽屉底部预览都该显示这个数。只数 `scopeAccounts` 会把「只选了一个分组」
 * 显示成 0；把 `scopeGroups.length` 加上去又会把「一个 5 人分组」显示成 1。
 */
export function effectiveScopeCount(
  policy: ScopePolicyLike,
  accounts: readonly ScopeAccountLike[],
  product: string,
): number {
  if (policy.scopeMode !== "selected") return accounts.length;
  const ids = new Set(policy.scopeAccounts);
  for (const account of accounts) {
    const group = account.group?.trim();
    if (group && isGroupGranted(policy.scopeGroups, product, group)) ids.add(account.id);
  }
  return ids.size;
}
