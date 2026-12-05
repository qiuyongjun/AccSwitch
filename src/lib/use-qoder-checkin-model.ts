/**
 * Qoder 签到状态的**取值口径**（纯派生，无状态、无请求）。
 *
 * ## 为什么单独一层
 *
 * 「今天签没签」在 Qoder 有**三档来源**，而且三档的可信度不同：
 *
 * ```text
 * 1. 单账号刷新的上游读数（checkinMap）      —— 可信
 * 2. 区域快照（checkinRows，ok:false 不算数） —— 页面打开时那一批
 * 3. 本地台账（lastCheckinToday）            —— 只敢断言「今天签过」
 * ```
 *
 * 六个函数（`checkinEntryOf` / `checkinDisplayOf` / `checkinCampaignMissing` /
 * `checkinSkipClaim` / `checkinHintOf` / `checkinStateOf`）是**同一套判据的不同投影**：
 * 卡片徽章、表格状态列、更多菜单、批量跳过、tooltip 全从这里取值。曾经它们散在页面
 * 各处，于是出现过「卡片说已签、菜单说未签」这类同屏两种说法 —— 口径唯一是这里存在的
 * 主要理由，不是省行数。
 *
 * ## 边界
 *
 * - **不持有状态**：`checkinMap` / `checkinRows` / `checkinUnavailable` 仍由页面持有
 *   （它们由 `loadEnrichment` 与刷新路径写入），本层只读；
 * - **不发请求**：补取 / 签到 / 刷新都在页面（`useCheckinStatusFill`、`runCheckin`）；
 * - 判据顺序**有意义**：`checkinDisplayOf` / `checkinStateOf` 里「区域级 unavailable 优先于
 *   读取失败」「stale 才是刷新中」「active === false 才是不可签到」三条各有已发生过的
 *   用户报障，`scripts/check-scope-registry.cjs` 逐条钉住顺序，别随手重排。
 */

import { useCallback } from "react";

import type { AccountCheckinState } from "@/components/account-more-menu";
import type { QoderCheckinDisplay } from "@/components/qoder/qoder-account-card";
import type { CheckinStatusEntry, QoderAccountView, QoderCheckinRow } from "@/lib/api";
import type { Translate } from "@/lib/i18n";

/**
 * 本地签到台账的**初值条目**（上游读数缺席 / 读取失败时用）。
 *
 * 与 Trae 的 `account.checkedToday` 同一口径：本地盖章就是今天 ⇒ 敢断言「已签到」；
 * 更早的盖章**不能**说明今天签没签 ⇒ 返回 `undefined`，保持「未知」（不伪装成未签到）。
 *
 * ⚠️ 条目标 `source: "ledger"`：指标块据此写「按本地台账（刷新签到状态可向上游确认）」，
 * 绝不把它说成上游答案。
 */
function ledgerCheckinEntry(account: QoderAccountView | undefined): CheckinStatusEntry | undefined {
  if (!account?.lastCheckinToday) return undefined;
  return { ok: true, todayCheckedIn: true, source: "ledger" };
}

/** [`useQoderCheckinModel`] 的输入：页面持有的签到读数与账号列表（只读）。 */
export interface QoderCheckinModelDeps {
  /** 账号列表（本地台账兜底要用 `lastCheckinToday`）。`null` = 首屏加载中。 */
  accounts: QoderAccountView[] | null;
  /** 单账号刷新的上游读数（可信度最高）。 */
  checkinMap: Record<string, CheckinStatusEntry>;
  /** 区域快照（`ok:false` 不算数）。 */
  checkinRows: Record<string, QoderCheckinRow>;
  /** 本区域签到通道是否未开放（旧通道 404/405/410）。 */
  checkinUnavailable: boolean;
  t: Translate;
}

/**
 * 签到状态的六个投影。**纯派生**：同样的输入必得同样的输出。
 */
export function useQoderCheckinModel({
  accounts,
  checkinMap,
  checkinRows,
  checkinUnavailable,
  t,
}: QoderCheckinModelDeps) {
  /**
   * 今日签到状态的**唯一来源**，三档优先级：
   *
   * 1. 单账号刷新的上游读数（`checkinMap`，可信）；
   * 2. 区域快照（`checkinRows`，页面打开时那一批上游读数，**`ok:false` 不算数**）；
   * 3. 本地盖章今天（`lastCheckinToday`，标 `source: "ledger"`）。
   *
   * ★ 2026-10-29（用户报障「签到状态总是无，刷新后下次打开还是无」）：此前只有前两档，
   * 上游读数缺席 / 失败时界面只能写「—」；而刷新结果只是页面内存态，重开页面即丢。
   * 本地盖章**落盘在账号库里** ⇒ 重开后仍画得出「今日已签」（并注明按台账），
   * 与 Trae / WB 的初值口径一致。
   *
   * ⚠️ 上游**明确**答了（`ok:true`）就以上游为准 —— 哪怕它是「未签到」。
   * 只有读不到 / 还没查时才让台账兜底，且台账**只会**给出「已签到」（盖章就是今天）；
   * 更早的盖章不构成任何结论，状态仍是「未知」。
   * 唯一的例外是 `campaignMissing`（上游压根没下发签到活动）：那句答复不携带
   * 「今天签没签」的结论，此时今天的本地盖章可以补正布尔值（见下方内联注释）。
   */
  const checkinEntryOf = useCallback(
    (uid: string): CheckinStatusEntry | undefined => {
      const account = accounts?.find((row) => row.uid === uid);
      const upstream = checkinMap[uid] ?? checkinRows[uid];
      if (upstream?.ok) {
        /* ★ 2026-11-19：上游答复里**没有**今日签到活动（`campaignMissing`，既不是列表
           落后也不是窗口未开）时，它只能证明「现在没东西可领」，**不能**证明「今天没签」
           —— 我们自己在 10:00 领过之后，服务端会把这条活动从列表里撤掉，于是同一份答复
           会把「刚签成功」读成「未签」。这一档只补正布尔值，上游的额度字段原样保留，
           并把来源标成 `ledger`（与 Trae / WB 的台账口径一致：不冒称上游答案）。
           ⚠️ 三个前置条件缺一不可：窗口**已开**（否则「没有活动」只是还没开放）、
           列表**没落后**（stale 时上游的答复整体不可信）、今天**确实盖过章**。 */
        if (
          upstream.todayCheckedIn !== true &&
          upstream.windowOpen !== false &&
          upstream.stale !== true &&
          upstream.campaignMissing === true &&
          account?.lastCheckinToday
        ) {
          return { ...upstream, todayCheckedIn: true, source: "ledger" };
        }
        return upstream;
      }
      return ledgerCheckinEntry(account) ?? upstream;
    },
    [checkinMap, checkinRows, accounts],
  );

  /**
   * 今日签到**展示态**（卡片 / 表格 / 菜单 / 一键按钮**全部**经由这里取值）。
   *
   * ★ Qoder 的「今天」是 UTC+8 10:00 起的窗口，不是自然日：
   * - 窗口未开时上游的 `CLAIMED` 属于上一轮 ⇒ `notStarted`（不是「今日已签」）；
   * - 窗口已开但列表仍是上一轮（`stale`）⇒ `refreshing`（真·刷新中，再刷可能变）。
   * 把这两档压回布尔，就会出现「10 点前显示已签、10 点后显示未签」的假状态。
   *
   * ★ 2026-11-19（用户报障「一键刷新一直显示签到刷新中，刷新也不变」）：
   * `status === "NONE"` **不等于**「刷新中」—— 上游 200 正常答复、但列表里根本没有
   * 积分类签到活动（只剩「首次订阅福利」这类详情活动）时也是 `NONE`，而这一档
   * 再刷新一百次也不会变。此前两者共用「刷新中」，用户看到的是一个永不结束的转圈态，
   * 而详情页签（按 `todayCheckedIn` 渲染）写的是「未签到」—— 同一份数据两种说法。
   * ⇒ 只有 `stale` 才是「刷新中」；`NONE` 的其余情况按 `active` 分档（见下一条）。
   *
   * ★ 2026-11-24（用户要求）：上游 **`active === false`**（没向该账号下发签到活动 /
   * 当前没有可领项 ⇒ 官方客户端也没有入口）不再画成「今日未签」，而是 `unavailable`
   * （「不可签到」）。原因：这一档用户做什么都不会变，画成「漏签」等于把上游规则
   * 说成用户的失误。`checked` 仍优先：本地台账补正过的「今天已签」不能被它盖掉；
   * `stale` 也先判 —— 落后于时钟的列表 `active` 同样是 `false`，但那是「刷新中」。
   * ★ 同日补齐**区域级**：旧通道 404/405/410 时行上带 `unavailable: true`（缺行时用
   * 页面布尔兜底）—— 同样写「不可签到」，不再落回「凭据可用」/「读取失败」。
   */
  const checkinDisplayOf = useCallback(
    (account: QoderAccountView): QoderCheckinDisplay => {
      const entry = checkinEntryOf(account.uid);
      if (!entry) return checkinUnavailable ? "unavailable" : "unknown";
      if (entry.unavailable === true) return "unavailable";
      /* 单账号刷新在整区未开放时会落一条 `ok:false`（不带行级标志）——
         区域结论优先：仍是「不可签到」，不能翻回「未知 / 正常」。 */
      if (!entry.ok) return checkinUnavailable ? "unavailable" : "unknown";
      if (entry.windowOpen === false) return "notStarted";
      if (entry.todayCheckedIn === true) return "checked";
      if (entry.status === "NONE" && entry.stale === true) return "refreshing";
      if (entry.active === false) return "unavailable";
      return "unchecked";
    },
    [checkinEntryOf, checkinUnavailable],
  );

  /**
   * 「不可签到」是否由**上游本轮没有下发签到活动**导致（`campaignMissing`）。
   *
   * ★ 2026-11-19（用户报障「一键签到显示成功，刷新又显示未签」）：这一档在界面上
   * 与「你忘了签」长得一模一样，但用户做什么都没用 —— 上游本轮没向该账号下发这条活动。
   * ★ 2026-11-20 纠正：下发按**账号**资格（试用 / 套餐状态）决定，与设备数无关；
   * 同一设备同日两个账号可各自领到（`docs/specs/QODER-PLATFORM.md` §4）。
   * ★ 2026-11-24：这一档现在**单独画成「不可签到」**；本函数只用于装配 tooltip /
   * 抽屉里的原因说明。
   * ⇒ 只有**同时满足**「上游答了 ok」「窗口已开」「列表不落后」「确实缺这条」才是它：
   *   - `windowOpen === false` ⇒ 是「未开始」，有自己的提示；
   *   - `stale === true`        ⇒ 是「刷新中」，再刷可能变；
   *   - `todayCheckedIn === true` ⇒ 已签，无需解释；
   *   - 其它未签（读取失败 / 还没查）⇒ **不猜**，只显示「未知」。
   */
  const checkinCampaignMissing = useCallback(
    (account: QoderAccountView): boolean => {
      const entry = checkinEntryOf(account.uid);
      return (
        !!entry?.ok &&
        entry.todayCheckedIn !== true &&
        entry.windowOpen !== false &&
        entry.stale !== true &&
        entry.campaignMissing === true
      );
    },
    [checkinEntryOf],
  );

  /**
   * 领取**已知无效**、批量时**不发起 claim** 的账号：
   * - 账号级 `campaignMissing`（上游本轮没下发活动，重试永远不变）；
   * - 区域级 `unavailable`（旧通道 404/405/410，整区没有入口）。
   *
   * ⚠️ 只跳「确定无效」的：`active === false` 但**仍有活动**（名额锁定 / 待领）的一档
   * 保留尝试 —— 晚些可能恢复。跳过项仍计入「不可签到」，与后端 `disabled` 回执同档。
   * ⇒ 工具栏「一键签到」的可用性必须跟着这条判据走（见 `checkinHasPending`）：只剩可尝试
   * 的「不可签到」时按钮仍可点，别把「晚些可能恢复」的账号一起锁死在禁用态。
   */
  const checkinSkipClaim = useCallback(
    (account: QoderAccountView): boolean => {
      const entry = checkinEntryOf(account.uid);
      if (entry?.unavailable === true) return true;
      if (!entry || !entry.ok) return checkinUnavailable;
      return checkinCampaignMissing(account);
    },
    [checkinEntryOf, checkinUnavailable, checkinCampaignMissing],
  );

  /** 卡片 / 表格徽章（「不可签到」/「今日未签」）的 tooltip（**短句**：只讲这一档的结论）。 */
  const checkinHintOf = useCallback(
    (account: QoderAccountView): string | undefined =>
      checkinCampaignMissing(account)
        ? t("qoder.page.accounts.chip.notCheckedInMissingTip")
        : undefined,
    [checkinCampaignMissing, t],
  );

  /**
   * 签到状态的**显式取值**（菜单用；与卡片 / 表格的 `checkinDisplayOf` 同一口径）。
   * 未知 / 读取失败 / 不可签到各自成态，绝不把「不知道」画成「未签到」。
   */
  function checkinStateOf(account: QoderAccountView): AccountCheckinState {
    const entry = checkinEntryOf(account.uid);
    if (!entry) {
      /* 通道未开放 ⇒ 明说「不可签到」（重试永远不会成功）；否则才是「还没查」= 未知。 */
      return checkinUnavailable
        ? { kind: "unavailable", reason: t("shared.stat.checkinUnavailable") }
        : { kind: "unknown" };
    }
    /* 区域级结论（旧通道 404/405/410，行上带 `unavailable: true`）：
       这不是「读取失败」—— 结论已知，再试也不会出现入口。 */
    if (entry.unavailable === true) {
      return { kind: "unavailable", reason: t("shared.stat.checkinUnavailable") };
    }
    if (!entry.ok) {
      /* 单账号刷新在整区未开放时会落一条不带行级标志的 `ok:false` ——
         区域结论优先，别把它说成「读取失败」。 */
      return checkinUnavailable
        ? { kind: "unavailable", reason: t("shared.stat.checkinUnavailable") }
        : { kind: "unreadable", reason: entry.error };
    }
    /* 窗口未开（每日 10:00 前）：上游的 CLAIMED 属于上一轮 —— 到点再签，不是「未签」。 */
    if (entry.windowOpen === false) return { kind: "notStarted" };
    if (entry.todayCheckedIn) return { kind: "checked" };
    /* 窗口已开但列表还是上一轮（`stale`）：不是「未签」，稍后刷新即可。
       ⚠️ 只认 `stale` —— `status === "NONE"` 还包含「上游没下发签到活动」那一档，
       它再刷新也不会变，落到下面的 `unavailable`（见 `checkinDisplayOf` 的注释）。 */
    if (entry.status === "NONE" && entry.stale === true) return { kind: "refreshing" };
    if (entry.active === false) {
      /* 「不可签到」：上游没下发活动（官方客户端也没有入口）。菜单别用通用那句
         「官方未开放签到」—— 区域通道是好的，缺的是这个账号的资格 / 可领项。 */
      return {
        kind: "unavailable",
        reason: checkinCampaignMissing(account)
          ? t("qoder.page.accounts.chip.notCheckedInMissingTip")
          : t("qoder.page.accounts.chip.checkinUnavailableTip"),
      };
    }
    return { kind: "unchecked" };
  }

  return {
    checkinEntryOf,
    checkinDisplayOf,
    checkinCampaignMissing,
    checkinSkipClaim,
    checkinHintOf,
    checkinStateOf,
  };
}
