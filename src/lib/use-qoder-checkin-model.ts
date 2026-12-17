/**
 * Qoder 签到域：**读数状态 + 取值口径 + 补取**。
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
 * ## 边界（2026-12-05 A2 之后）
 *
 * - **持有读数状态**：`checkinMap` / `checkinRows` / `checkinLoaded` /
 *   `checkinUnavailable` / `checkinResult` 在这里。页面经 `applySnapshot`（区域快照落地）、
 *   `markAttempted`（快照失败也算「已尝试」）、`markCheckinWrite` / `setCheckinMap`
 *   （刷新 / 签到写入的事实）回写 —— 写入语义只有签到域一份；
 * - **持有补取**：抽屉按需补取（effect）与首屏补取（`useCheckinStatusFill`）在这里，
 *   两者共用同一份在途 / 写入序号记账；
 * - **不持动作**：`runCheckin`（批量编排：`runBatch` / `setBusy` / toast / reload /
 *   `loadEnrichment`）留在页面 —— 把它搬进来会形成 `loadEnrichment ↔ 本层` 的循环，
 *   而它本质是「编排」不是「数据」。页面拿到的 `setCheckinMap` /
 *   `setCheckinResult` 就是它写回状态的两扇门；
 * - 判据顺序**有意义**：`checkinDisplayOf` / `checkinStateOf` 里「区域级 unavailable 优先于
 *   读取失败」「stale 才是刷新中」「active === false 才是不可签到」三条各有已发生过的
 *   用户报障，`scripts/check-scope-registry.cjs` 逐条钉住顺序，别随手重排。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { MutableRefObject } from "react";
import type { AccountCheckinState } from "@/components/account-more-menu";
import type { QoderCheckinDisplay } from "@/components/qoder/qoder-account-card";
import { useCheckinStatusFill } from "@/lib/use-checkin-status-fill";
import {
  captureCheckinSeq,
  filterFreshCheckinEntries,
  isCheckinResponseFresh,
  recordCheckinWrite,
  type CheckinSeqMap,
} from "@/lib/checkin-write-seq";
import * as api from "@/lib/api";
import type {
  CheckinStatusEntry,
  QoderAccountView,
  QoderCheckinRow,
} from "@/lib/api";
import type { Scope } from "@/lib/scope";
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

/** 批量签到 / 批量刷新的失败项（`uid` 用于只重试失败项，`name` 用于展示）。 */
export interface FailedItem {
  uid: string;
  name: string;
}

/**
 * 批量签到结果条（含失败项，可只重试失败项）。`null` = 不渲染。
 *
 * 五档：成功数 / 不可签到 / **未到签到时间** / 失败 / 未处理（协作式取消后没发出的）。
 */
export interface QoderCheckinResult {
  /** 本次**真领到**的账号数（不含「今日已签、此前领过」那一档）。 */
  okCount: number;
  /** 确认今日已签、但本轮没有实际领取的账号数（此前在别处 / 更早领过）。 */
  alreadyCount: number;
  /** 本次**真领到**的额度合计（活动通道；只作展示，不参与成败判定）。 */
  earned: number;
  disabled: FailedItem[];
  /** `disabled` 中由「上游未下发活动」构成的条数（等于总数才讲资格原因）。 */
  disabledMissing: number;
  /** 每日 10:00 窗口还没开 / 活动尚未刷新：跳过且不发起领取，既不是成功也不是失败。 */
  notStarted: FailedItem[];
  failed: FailedItem[];
  unprocessed: FailedItem[];
}

/** [`useQoderCheckinModel`] 的输入：作用域 + 页面已有的值（口径不在本层重写）。 */
export interface QoderCheckinModelDeps {
  /** 完整作用域（逐账号 / 区域快照都按作用域隔离）。 */
  scope: Scope;
  t: Translate;
  /** 账号列表（本地台账兜底要用 `lastCheckinToday`）。`null` = 首屏加载中。 */
  accounts: QoderAccountView[] | null;
  /** 当前打开的抽屉（抽屉补取的触发者）。 */
  detail: QoderAccountView | null;
  /** 组件是否仍挂载（切换作用域即卸载）—— 在途响应据此丢弃。 */
  aliveRef: MutableRefObject<boolean>;
  /** 上次成功快照的签到行（重挂载的首屏占位）。 */
  initialRows: Record<string, QoderCheckinRow>;
  /** 上次成功快照的区域级结论。 */
  initialUnavailable: boolean;
}

/**
 * 签到状态的六个投影。**纯派生**：同样的输入必得同样的输出。
 */
export function useQoderCheckinModel({
  scope,
  t,
  accounts,
  detail,
  aliveRef,
  initialRows,
  initialUnavailable,
}: QoderCheckinModelDeps) {
  /* ── 读数状态（页面的 `loadEnrichment` 经 `applySnapshot` / `markAttempted` 回写） ── */

  /**
   * 区域签到快照（页面打开时那一批上游读数，**`ok:false` 不算数**）。
   * 初值是上次成功快照 —— 只做**首屏占位**，本轮请求照常发。
   */
  const [checkinRows, setCheckinRows] =
    useState<Record<string, QoderCheckinRow>>(initialRows);
  /**
   * 区域签到快照是否**本轮已经尝试过**（成功 / 失败都算）—— 抽屉的按需补取要等它落地。
   *
   * ⚠️ 初值**不能**看快照缓存有没有条目（spec §11 的契约是「已尝试过」）。
   * 快照缓存只代表「上次会话读到过」，不代表这一轮的区域请求已经回来：
   * 拿它当 `true`，缓存里恰好没有某账号的签到行时，抽屉会立刻补发
   * `qoder_checkin_status_map([uid])`，与在途的区域快照并发多打一轮上游。
   */
  const [checkinLoaded, setCheckinLoaded] = useState(false);
  /** 本区域签到通道是否未开放（`qoder_checkin_status.unavailable`）—— 菜单要如实说「未开放」。 */
  const [checkinUnavailable, setCheckinUnavailable] = useState(initialUnavailable);
  /**
   * 逐账号签到状态（`qoder_checkin_status_map`）——**只覆盖被刷新过的账号**。
   *
   * 刻意不在进页面时全量拉：那要逐账号打上游（N 个账号 = N 次请求），
   * 而区域快照足够画初值。用户点刷新才去问。
   */
  const [checkinMap, setCheckinMap] = useState<Record<string, CheckinStatusEntry>>({});
  /** 批量签到结果条（含失败项，可只重试失败项）。`null` = 不渲染。 */
  const [checkinResult, setCheckinResult] = useState<QoderCheckinResult | null>(null);

  /**
   * 每个账号签到读数的**写入序号**：手动刷新 / 签到成功都算「已有更新的事实」，
   * 让仍在途的自动补取作废 —— 旧响应晚到不得把「已签到」覆盖回「未签到」。
   */
  const checkinWriteSeq = useRef<CheckinSeqMap>({});
  function markCheckinWrite(uid: string) {
    recordCheckinWrite(checkinWriteSeq.current, uid);
  }
  /** 请求前拍下写入代次快照，供页面在合并前过滤被更新写入取代的旧读数。 */
  function captureCheckinWriteSeq(ids: readonly string[]): CheckinSeqMap {
    return captureCheckinSeq(checkinWriteSeq.current, ids);
  }
  /** 该账号的响应是否仍属当前写入代次（未被签到成功 / 手动刷新等更新写入取代）。 */
  function isCheckinWriteFresh(snapshot: CheckinSeqMap, uid: string): boolean {
    return isCheckinResponseFresh(checkinWriteSeq.current, snapshot, uid);
  }
  /** 过滤掉已被更新写入取代的旧读数条目。 */
  function filterFreshCheckinWriteSeq(
    snapshot: CheckinSeqMap,
    entries: Record<string, CheckinStatusEntry>,
  ): Record<string, CheckinStatusEntry> {
    return filterFreshCheckinEntries(checkinWriteSeq.current, snapshot, entries);
  }
  /**
   * 区域快照落地（成功路径）：三份读数一起收，`checkinLoaded` 同时置位。
   * ⚠️ `checkinLoaded` 的契约是「本轮区域快照**已尝试过**」：成功与失败都要置位，
   * 否则抽屉的按需补取会永远等一个不会来的快照。
   */
  const applySnapshot = useCallback(
    (rows: Record<string, QoderCheckinRow>, unavailable: boolean) => {
      setCheckinLoaded(true);
      setCheckinRows(rows);
      setCheckinUnavailable(unavailable);
    },
    [],
  );
  /** 区域快照失败路径：也算「已尝试」，否则补取永远等待。 */
  const markAttempted = useCallback(() => setCheckinLoaded(true), []);

  const checkinAutoFetched = useRef<Set<string>>(new Set());
  const checkinAutoFetching = useRef<Set<string>>(new Set());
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

  /**
   * 抽屉打开时**补齐该账号的签到明细**（一次只读请求，按 uid 只发一次）。
   *
   * ★ 2026-10-29（用户报障「详情卡显示已签到（按本地台账），签到页签三格全是 —，每次都要手动刷新」）：
   * 本地台账只能证明「今天签过」，没有今日积分 / 连签天数 / 累计积分 —— 那些只有上游知道；
   * 区域快照（`checkinRows`）读取失败时也不会为账号留下 `ok` 行。WB 打开抽屉就查一次
   * 该账号的签到状态，Qoder 此前没有这一拍 ⇒ 页签只能等用户点 ⟳。
   *
   * ⚠️ 只在**上游读数缺席**（台账兜底 / 读取失败 / 没有条目）时才发；失败**不写** map、
   * 也**不记账** —— 「暂时读不到」不能被固化成结论，下次打开抽屉再试。
   * ⚠️ 本区域未开放签到（`checkinUnavailable`）⇒ 不发：结论已知（不可签到），
   * 逐账号再问一遍只会得到同一条区域原因。
   * ⚠️ 在途期间用户手动刷新 / 签到成功 ⇒ 写入序号已前进，这份旧响应必须丢弃。
   */
  useEffect(() => {
    if (!detail || !checkinLoaded || checkinUnavailable) return;
    const uid = detail.uid;
    const entry = checkinEntryOf(uid);
    if (entry?.ok && entry.source !== "ledger") return;
    if (checkinAutoFetched.current.has(uid) || checkinAutoFetching.current.has(uid)) return;
    checkinAutoFetching.current.add(uid);
    const seq = checkinWriteSeq.current[uid] ?? 0;
    void api
      .qoderCheckinStatusMap(scope, [uid])
      .then((map) => {
        const row = map[uid];
        if (!aliveRef.current || !row?.ok) return;
        checkinAutoFetched.current.add(uid);
        if (!isCheckinResponseFresh(checkinWriteSeq.current, { [uid]: seq }, uid)) return;
        setCheckinMap((prev) => ({ ...prev, [uid]: row }));
      })
      .catch(() => {
        /* 后台补取失败不打扰：页签仍写「未知」并保留 ⟳；下次打开抽屉重试。 */
      })
      .finally(() => {
        checkinAutoFetching.current.delete(uid);
      });
  }, [detail, checkinLoaded, checkinUnavailable, checkinEntryOf, scope]);

  /**
   * 首屏**补齐**：区域快照落地后，对**仍没有上游读数**的账号补一次逐账号查询。
   *
   * ★ 2026-11-16（用户报障「打开账号页默认没有签到状态，手点刷新才显示」）：
   * 首屏唯一的上游来源是 `qoder_checkin_status` 的**区域快照**；它一次失败
   * （冷启动的身份探测互相踩、上游限流、某账号 401）就会让整批卡片落回「凭据可用」
   * 徽章 —— 而逐账号的 `qoder_checkin_status_map` 此前**只在你手点刷新时**才发
   * （见 `checkinMap` 的注释）。于是「打开没有、刷新才有」成了固定观感。
   * 这里把抽屉已有的补取口径（`checkinAutoFetched`）搬到首屏：只补**缺读数**的账号，
   * 每个 uid 每次挂载只试一次，失败不记账、不打扰。
   *
   * 边界：
   * - `checkinUnavailable`（本区域未开放签到）⇒ 整批跳过，不做 N 次必失败的请求；
   * - 台账已给出「今日已签」的账号**不再补取**（`entry.ok` 已成立，卡片画得出结论）；
   * - 与抽屉补取**共用同一份在途记账**（`checkinAutoFetching`）：补齐的那几秒里用户点开
   *   抽屉，抽屉那条 effect 会据此跳过，不会对同一账号再打一次上游；
   * - 在途期间用户手动刷新 / 签到成功 ⇒ 写入序号已前进，这份旧响应丢弃。
   */
  /* 三端共用同一份补取实现（`useCheckinStatusFill`）：分片 50、每账号每作用域一次、
     失败静默、只合并 `ok:true`。Qoder 的额外语义通过回调保留：
     · `checkinAutoFetching` —— 与抽屉补取共用「在途」记账，避免同一账号并发两轮；
     · `checkinWriteSeq` —— 等响应回来期间若用户手动刷新 / 签到成功，这份旧响应丢弃；
     · `checkinAutoFetched` —— 成功项记「已得」，抽屉以后不必再补。 */
  const checkinFillSeq = useRef<Record<string, number>>({});
  const qoderCheckinFillIds = useMemo(() => (accounts ?? []).map((account) => account.uid), [accounts]);
  useCheckinStatusFill({
    enabled: checkinLoaded && !checkinUnavailable,
    ids: qoderCheckinFillIds,
    scopeKey: scope,
    needsFetch: (uid) => !checkinEntryOf(uid)?.ok,
    fetchMap: (uids) => api.qoderCheckinStatusMap(scope, uids),
    onFetchStart: (uids) => {
      for (const uid of uids) {
        checkinAutoFetching.current.add(uid);
        checkinFillSeq.current[uid] = checkinWriteSeq.current[uid] ?? 0;
      }
    },
    accept: (uid) => isCheckinResponseFresh(checkinWriteSeq.current, checkinFillSeq.current, uid),
    onEntries: (entries) => {
      for (const uid of Object.keys(entries)) checkinAutoFetched.current.add(uid);
      setCheckinMap((prev) => ({ ...prev, ...entries }));
    },
    onFetchSettled: (uids) => {
      /* 失败项**不**记 `checkinAutoFetched`：下次打开抽屉仍会单独试一次（与 §11 同口径）。 */
      for (const uid of uids) checkinAutoFetching.current.delete(uid);
    },
    isStale: () => !aliveRef.current,
  });

  return {
    /* 取值口径（六个投影） */
    checkinEntryOf,
    checkinDisplayOf,
    checkinCampaignMissing,
    checkinSkipClaim,
    checkinHintOf,
    checkinStateOf,
    /* 读数状态（页面动作写回的两扇门） */
    setCheckinMap,
    checkinResult,
    setCheckinResult,
    markCheckinWrite,
    captureCheckinWriteSeq,
    isCheckinWriteFresh,
    filterFreshCheckinWriteSeq,
    applySnapshot,
    markAttempted,
    /* 区域快照的现值（详情抽屉 / 一键判据要看） */
    checkinRows,
    checkinLoaded,
    checkinUnavailable,
  };
}
