import type { CreditExpiry, CreditStatsAccount, Region, RegionFilter } from "@/lib/types";

/** 仅合并视图可访问两个区域。 */
export function creditRegions(region: RegionFilter): Region[] {
  return region === "all" ? ["cn", "global"] : [region];
}

/** 只让统计结果中的账号参与临期汇总，排除其他区域和已删除账号的缓存。 */
export function creditResourcesByAccount(
  region: RegionFilter,
  accounts: CreditStatsAccount[],
  cn: Record<string, CreditExpiry>,
  global: Record<string, CreditExpiry>,
) {
  const entries = new Map<CreditStatsAccount, CreditExpiry>();
  for (const account of accounts) {
    if (region !== "all" && account.region && account.region !== region) continue;
    const id = account.accountId;
    const scope = region === "all" ? account.region : region;
    // 兼容缺少归属字段的旧版统计，合并时沿用后端的国内优先规则。
    const entry = scope === "global" ? global[id] : scope === "cn" ? cn[id] : cn[id] ?? global[id];
    if (entry) entries.set(account, entry);
  }
  return entries;
}
