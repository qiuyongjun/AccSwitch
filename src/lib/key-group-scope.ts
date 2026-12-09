/**
 * 带产品作用域的分组授权（审查 P1；格式在复核后改为**无歧义编码**）。
 *
 * ## 为什么不能只是 `<product>:<group>`
 *
 * 分组名是自由文本，历史数据里完全可能有 `客户:甲`、甚至就叫 `wb:主力`。
 * 用冒号当分隔符会把这些**旧组名**误读成「产品 + 组」：`客户:甲` 失去授权，
 * `wb:主力` 反而被解释成另一个组 —— 升级瞬间改权限，比不修更坏。
 *
 * ## 编码规则
 *
 * 新条目 = `U+001E` + JSON `{"product":"wb","group":"主力"}`。
 *
 * - 只有以 `U+001E` 开头的条目才是结构化授权；其余**一律按旧组名精确匹配**，
 *   包括带冒号的名称。JSON 负责转义引号 / 反斜杠 / 任意 Unicode，组名内容无限制。
 * - `U+001E` 是控制字符，正常分组名（界面输入 / 导入）不会以它开头。
 *
 * ## trim
 *
 * Qoder 导入会保留组名首尾空格、界面保存却 trim。两侧都 trim 后再比较，
 * 否则会出现「界面显示已授权、后端拒绝」。后端 `scope_allows` 同口径。
 */

const GRANT_PREFIX = "\u001e";

interface GroupGrant {
  product: string;
  group: string;
}

function parseGrant(entry: string): GroupGrant | null {
  if (!entry.startsWith(GRANT_PREFIX)) return null;
  try {
    const value = JSON.parse(entry.slice(GRANT_PREFIX.length)) as Partial<GroupGrant>;
    if (typeof value?.product !== "string" || typeof value?.group !== "string") return null;
    return { product: value.product, group: value.group.trim() };
  } catch {
    // 损坏的结构化条目按旧组名处理，绝不让它“命中所有产品”。
    return null;
  }
}

/** 一条分组授权的规范形式（无歧义前缀 + JSON）。 */
export function groupGrantKey(product: string, group: string): string {
  return `${GRANT_PREFIX}${JSON.stringify({ product, group: group.trim() })}`;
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
    const grant = parseGrant(entry);
    if (grant) return grant.product === product && grant.group === name;
    // 旧条目：整串就是组名。冒号、空格都只是名字的一部分，不做任何拆分。
    return entry.trim() === name;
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

/** 取消授权：同时移除结构化条目与同名的旧组名条目。 */
export function revokeGroup(
  grants: readonly string[],
  product: string,
  group: string,
): string[] {
  const name = group.trim();
  return grants.filter((entry) => {
    const grant = parseGrant(entry);
    if (grant) return !(grant.product === product && grant.group === name);
    return entry.trim() !== name;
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
