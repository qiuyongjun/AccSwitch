/**
 * Qoder 账号页的**抽屉装配**（纯派生，无副作用）。
 *
 * ## 为什么单独一层
 *
 * 抽屉要显示的东西没有一个来自「抽屉自己的 state」—— 全部是**列表活值 + 已加载的
 * 额度/逐包 + 签到读数**的投影：
 *
 * ```text
 * detail（打开时的快照） + rows（列表活值）  → detailLive / detailRows / detailIsCurrent
 * credits + webPacks（逐包）                 → detailStats / detailCredential / detailPacks
 * checkinEntryOf + checkinDisplayOf          → detailCheckinText / detailCheckin
 * ```
 *
 * 这些派生留在页面里时，读 JSX 的人必须先翻过四百多行；搬到这里的另一个好处是
 * **口径唯一**：卡片 / 表格 / 指标块 / 签到页签都从同一批函数取值，
 * 「同屏两种说法」这类缺陷只可能出在这一处。
 *
 * ## 边界（什么**不**在这里）
 *
 * - **不持有状态、不发请求**：`useEffect` 全部留在页面（关抽屉 / 取逐包）；
 * - **不绑页面动作**：`detailPacksNotice`（要调 `logoutWebSession` / `openWebLogin` /
 *   `readPacks`）与 `detailActions`（要调 `refreshOne` / `runCheckin` / `setDetail`）
 *   留在页面 —— 它们是「点一下会做事」的装配，不是「拿数据画出来」；
 * - 输入全是**已有值 / 已有回调**，不做二次加工：`creditForDisplay` 的聚合兜底、
 *   `checkinEntryOf` 的台账兜底都已在页面定义，口径不在这里重写。
 */

import { useMemo } from "react";

import { formatCredits, nextExpiryLabel } from "@/components/account-card";
import {
  type DetailCredential,
  type DetailPack,
  type DetailStat,
} from "@/components/account-detail-drawer";
import {
  qoderSourceLabel,
  type QoderCheckinDisplay,
} from "@/components/qoder/qoder-account-card";
import type {
  CheckinStatusEntry,
  QoderAccountView,
  QoderCreditsRow,
  QoderProgramStatus,
  QoderWebCreditPacks,
} from "@/lib/api";
import { formatAbsoluteTime } from "@/lib/catalog-source";
import { isExpiryUrgent } from "@/lib/credit-expiry";
import { displayText } from "@/lib/display-text";
import { formatDate } from "@/lib/format";
import type { Translate } from "@/lib/i18n";
import {
  packSourceLabel,
  packState,
  qoderPackExpiry,
  visibleQoderPacks,
} from "@/lib/qoder-packs";

/** ISO-8601 → 毫秒时间戳（解析不了给 `null` ⇒ 调用方**省掉那一行**，不显示 1970）。 */
const stampToMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? null : ts;
};

/** [`useQoderDetailModel`] 的输入：全是页面已有的值与回调（口径不在本层重写）。 */
export interface QoderDetailModelInput {
  /** 打开抽屉那一刻的快照（`null` = 抽屉关着）。 */
  detail: QoderAccountView | null;
  /** 列表活值（刷新会改写凭据到期 / 摘要 / 掩码令牌）。 */
  rows: QoderAccountView[];
  /** `null` = 首屏加载中（此时不判「账号已消失」）。 */
  accounts: QoderAccountView[] | null;
  /** 程序位状态（判「当前登录」）。 */
  programs: QoderProgramStatus[] | null;
  /** 网页会话通道读到的逐包（展示兜底与资源包行的数据源）。 */
  webPacks: Record<string, QoderWebCreditPacks>;
  /** 展示用额度：聚合优先、逐包合计兜底。 */
  creditForDisplay: (uid: string) => QoderCreditsRow | undefined;
  /** 签到读数：上游优先、本地台账兜底。 */
  checkinEntryOf: (uid: string) => CheckinStatusEntry | undefined;
  /** 签到展示态（未开始 / 刷新中 / 不可签到 / 已签 / 未签）。 */
  checkinDisplayOf: (account: QoderAccountView) => QoderCheckinDisplay;
  t: Translate;
}

/**
 * 抽屉的全部展示数据。**纯派生**：同样的输入必得同样的输出，不读写外部状态。
 */
export function useQoderDetailModel({
  detail,
  rows,
  accounts,
  programs,
  webPacks,
  creditForDisplay,
  checkinEntryOf,
  checkinDisplayOf,
  t,
}: QoderDetailModelInput) {
  const detailLive = useMemo<QoderAccountView | null>(
    () =>
      detail ? (rows.find((row) => row.uid === detail.uid) ?? (accounts === null ? detail : null)) : null,
    [detail, rows, accounts],
  );
  /** 抽屉是否展示「当前登录」：任一程序位此刻登着这条账号（与卡片 / 表格同一判据）。 */
  const detailIsCurrent = Boolean(
    (programs ?? []).some((program) => program.currentUid === (detailLive ?? detail)?.uid),
  );

  /**
   * 「今日签到」的展示词 —— 概览信息行与顶部指标块共用，避免同屏两种说法
   * （上游读失败时，两处各写一遍三元链会出现「指标块说读不到、概览说未签到」）。
   *
   * ★ 2026-11-24：逐档对齐 `checkinDisplayOf` —— 未开始 / 刷新中 / 不可签到各有
   * 自己的词。区域级未开放与账号级未下发**统一写「不可签到」**（不再用
   * 「本区域未开放」或「未签到」两套说法）。
   */
  const detailCheckinText = useMemo(() => {
    if (!detailLive) return "—";
    const entry = checkinEntryOf(detailLive.uid);
    const state = checkinDisplayOf(detailLive);
    /* 区域级未开放 / 账号未下发：结论已知 ⇒ 不可签到（优先于「读不到」）。 */
    if (state === "unavailable") return t("qoder.page.accounts.chip.checkinUnavailable");
    if (entry && !entry.ok) return t("shared.stat.checkinUnreadable");
    if (!entry) return "—";
    switch (state) {
      case "checked":
        return t("shared.stat.checkedIn");
      case "notStarted":
        return t("shared.drawer.checkin.notStarted");
      case "refreshing":
        return t("shared.drawer.checkin.refreshing");
      case "unchecked":
        return t("shared.stat.notCheckedIn");
      default:
        return "—";
    }
  }, [detailLive, checkinEntryOf, checkinDisplayOf, t]);

  /**
   * 概览只留「账号信息」一块 —— 与 WorkBuddy 同构（身份 / 元数据 / 今日签到）。
   *
   * ★ 2026-10-27（用户要求「参考 WorkBuddy，去掉概览里重复的凭据信息」）：
   * 「凭据」「访问令牌」两行与「凭据」页签逐字段重复（那边还带令牌有无与续期入口）
   * ⇒ 从概览移除。
   * ★ 2026-10-28：卡片底部的凭据摘要与掩码令牌也已移除（用户要求）⇒ 令牌类信息
   * **只在「凭据」页签**展示。
   * ★ 2026-10-29：UID 只在头部副标题（`shared.drawer.subtitleUid`）展示，概览不再成行。
   */
  const detailRows = useMemo(() => {
    if (!detail) return [];
    const live = detailLive ?? detail;
    const rowsOut = [
      { label: t("qoder.page.accounts.drawer.domain"), value: displayText(live.domain) ?? "—" },
      { label: t("qoder.page.accounts.drawer.source"), value: qoderSourceLabel(t, live.source) ?? "—" },
    ];
    const addedAt = stampToMs(live.addedAt);
    if (addedAt !== null) {
      rowsOut.push({ label: t("qoder.page.accounts.drawer.addedAt"), value: formatAbsoluteTime(addedAt) });
    }
    const updatedAt = stampToMs(live.updatedAt);
    if (updatedAt !== null) {
      rowsOut.push({ label: t("qoder.page.accounts.drawer.updatedAt"), value: formatAbsoluteTime(updatedAt) });
    }
    rowsOut.push({ label: t("shared.stat.checkin"), value: detailCheckinText });
    return rowsOut;
  }, [detail, detailLive, detailCheckinText, t]);

  /** 分组候选（本作用域已用过的组名）—— 抽屉里的分组选择器用，见 WB 页同名变量。 */
  const detailGroups = useMemo(() => {
    const names = new Set<string>();
    for (const account of accounts ?? []) {
      const name = displayText(account.group)?.trim();
      if (name) names.add(name);
    }
    return [...names].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  }, [accounts]);

  /**
   * 抽屉顶部的指标块（Qoder 侧只有三个：积分 / 签到 / 凭据 —— 没有「今日 Token」的数据源，
   * 不摆一个永远「—」的块）。
   *
   * ⚠️ 文本全部在这里格式化（抽屉只排版）；`refreshKind` 只给本平台真的能刷的项。
   */
  const detailStats = useMemo<DetailStat[]>(() => {
    if (!detailLive) return [];
    /* 展示用：聚合额度优先，逐包合计兜底（见 `creditForDisplay`）。 */
    const row = creditForDisplay(detailLive.uid);
    const expired = detailLive.expiresAt != null && detailLive.expiresAt < Date.now();
    const credBad = expired || !detailLive.hasCredential;
    /* ★ 2026-10-27（用户报障「详情页积分卡没像 WB 显示剩余/总数与到期」）：
       与 WB / Trae **同一口径** —— 副行报最急一批的「金额 + 到期」，3 天内警示。
       ★ 2026-11-25（用户报障）：套餐的顶层 `expiresAt` 是**账期刷新**时刻，不是资源包
       到期。副行因此分两段：`套餐 MM-DD HH:mm 刷新` + 已读取逐包的最早到期；
       没读到逐包就不写资源包日期，绝不拿套餐刷新日冒充。 */
    const now = Date.now();
    /* 刷新日只属于套餐桶：明确没有套餐桶（只有资源包）时不写；旧数据两桶都缺 ⇒ 退回聚合。 */
    const hasPlan =
      row?.ok === true && (row.planQuota != null || row.addOnQuota == null);
    const forever = hasPlan && row?.expiresForever === true;
    const planRefreshAt =
      hasPlan && !forever && typeof row?.expiresAt === "number" && row.expiresAt > now
        ? row.expiresAt
        : null;
    const packExpiry = row?.ok ? qoderPackExpiry(webPacks[detailLive.uid], now) : null;
    const packNext = packExpiry?.batches[0] ?? null;
    const subParts: string[] = [];
    if (forever) subParts.push(t("qoder.page.accounts.metric.neverExpires"));
    else if (planRefreshAt != null) {
      subParts.push(
        t("qoder.page.accounts.metric.refreshesOn", { date: formatDate(planRefreshAt) }),
      );
    }
    if (packNext) subParts.push(nextExpiryLabel(packExpiry, t, now));
    return [
      {
        key: "credits",
        label: t("shared.stat.credits"),
        valueText:
          row && row.ok
            ? `${formatCredits(row.remaining ?? 0)}/${formatCredits(row.total ?? 0)}`
            : "—",
        /* 额度没取到 ⇒ 不写结论（宁可少一行，不编一个到期日）。
           「9999-12-31」哨兵已在 core 识别为 `expiresForever` ⇒ 写「长期有效」。 */
        subText: row?.ok && subParts.length > 0 ? subParts.join(" · ") : undefined,
        tone:
          packNext && isExpiryUrgent(packNext.expireAt, now) ? "warn" : undefined,
        refreshKind: "credits",
      },
      {
        key: "checkin",
        label: t("shared.stat.checkin"),
        // 三档必须分开（issue #47）：文案与概览行共用 `detailCheckinText`
        // （上游读数优先 → 读不到 / 未开放 / 未签到，没刷新过回落本地台账）。
        valueText: detailCheckinText,
        /* 只有**真的**取自台账才注明来源；一条数据都没有时值就是「—」，不写一句
           看似有结论的副行（⟳ 就在块右上角）。 */
        subText:
          checkinEntryOf(detailLive.uid)?.source === "ledger"
            ? t("shared.stat.checkinFromLedger")
            : undefined,
        refreshKind: "checkin",
      },
      {
        key: "credential",
        label: t("shared.stat.credential"),
        valueText: credBad
          ? expired
            ? t("shared.stat.credentialExpired")
            : t("shared.stat.credentialRelogin")
          : t("shared.stat.credentialOk"),
        /* ★ 2026-10-29（用户要求，与 WB / Trae 同口径）：「可正常使用」不携带信息，
           副行改为**具体到期时刻**（`formatDate` = `MM-DD HH:mm`，与 WB 的
           `credentialHintOf` 同一格式）。`expiresAt` 已由 core 归一成 Unix 毫秒；
           缺值 / 无法识别 ⇒ **不写副行** —— Qoder 没有可靠依据说「长期有效」，
           不编结论（Trae 同处理）。 */
        subText: credBad
          ? t("shared.stat.credentialBadSub")
          : detailLive.expiresAt != null
            ? t("shared.stat.credentialValidUntil", { date: formatDate(detailLive.expiresAt) })
            : undefined,
        tone: credBad ? "bad" : undefined,
        refreshKind: "credential",
      },
    ];
  }, [detailLive, creditForDisplay, detailCheckinText, checkinEntryOf, webPacks, t]);
  /**
   * ★ 2026-10-26（用户报障「凭证页不显示内容」）：抽屉的**凭据页签**只渲染调用方注入的
   * `credential` 块 —— Qoder 此前没传，页签里只剩按钮。
   *
   * 数据全部来自 `QoderAccountView` 已有的凭据形态（`credential.access / refresh / pat`），
   * **不新增读法**。状态语气与指标块同一判据（`expired || !hasCredential`）。
   *
   * ★ 2026-10-27：`expiresAt` 已在 core 归一成 Unix 毫秒（无效 / 无法识别 ⇒ null），
   * 因此「凭据到期」行可如实展示；缺值时不写该行，不编日期。
   */
  const detailCredential: DetailCredential | null = detailLive
    ? (() => {
        const expired = detailLive.expiresAt != null && detailLive.expiresAt < Date.now();
        const bad = expired || !detailLive.hasCredential;
        const present = (value: boolean) =>
          value ? t("qoder.page.accounts.drawer.present") : t("qoder.page.accounts.drawer.absent");
        return {
          statusText: bad
            ? expired
              ? t("shared.stat.credentialExpired")
              : t("shared.stat.credentialRelogin")
            : t("shared.stat.credentialOk"),
          tone: bad ? ("bad" as const) : ("ok" as const),
          rows: [
            {
              label: t("qoder.page.accounts.drawer.credential"),
              value: displayText(detailLive.credentialSummary) ?? "—",
            },
            /* ★ 2026-10-27（T02）：`expiresAt` 已在 core 归一成 Unix 毫秒（无效/无法识别 ⇒ null），
               因此可以如实展示；缺值就不写这一行（不编日期）。 */
            ...(detailLive.expiresAt != null
              ? [
                  {
                    label: t("qoder.page.accounts.drawer.expiresAt"),
                    value: formatAbsoluteTime(detailLive.expiresAt),
                  },
                ]
              : []),
            {
              label: t("qoder.page.accounts.drawer.accessToken"),
              value: present(detailLive.hasAccessToken),
            },
            {
              label: t("qoder.page.accounts.drawer.refreshToken"),
              value: present(detailLive.hasRefreshToken),
            },
            {
              label: t("qoder.page.accounts.drawer.personalToken"),
              value: present(detailLive.hasPersonalToken),
            },
          ],
        };
      })()
    : null;
  /**
   * 抽屉的积分包 —— **套餐行 + 资源包行**（有逐包用逐包，没有回落资源包汇总）。
   *
   * ★ 2026-11-25（用户报障）：套餐在账期结束时**刷新**，资源包逐包独立到期；
   * 旧版把聚合余额（套餐 + 资源包）写成「X 到期」，把资源包说错了。
   * 现在套餐行永远有（刷新日另写），资源包有逐包就列逐包、没有就列汇总
   * 且**到期留空**（逐包到期只有网页会话通道才有）。
   */
  const detailPacks = useMemo<DetailPack[]>(() => {
    if (!detail) return [];
    const row = creditForDisplay(detail.uid);
    if (!row || !row.ok) return [];
    const now = Date.now();
    const out: DetailPack[] = [];

    // ① 套餐桶：顶层 `expiresAt` 是**刷新**时刻，不是到期。
    const planQuota =
      row.planQuota ??
      (row.addOnQuota == null
        ? { remaining: row.remaining ?? 0, used: row.used ?? 0, total: row.total ?? 0 }
        : null);
    if (planQuota) {
      out.push({
        key: `${detail.uid}-plan`,
        name: displayText(row.plan) ?? t("qoder.page.accounts.web.sourcePlan"),
        remainingText: formatCredits(planQuota.remaining),
        totalText: formatCredits(planQuota.total),
        usedText: t("qoder.page.accounts.metric.used", { n: formatCredits(planQuota.used) }),
        expiryText: row.expiresForever
          ? t("qoder.page.accounts.metric.neverExpires")
          : row.expiresAt != null && row.expiresAt > now
            ? t("qoder.page.accounts.metric.refreshesOn", { date: formatDate(row.expiresAt) })
            : "—",
        expired: false,
        expiringSoon: false,
        ratio:
          planQuota.total > 0
            ? Math.min(100, Math.max(0, (planQuota.remaining / planQuota.total) * 100))
            : 0,
      });
    }

    // ② 有逐包 ⇒ 只渲染**还能用**的包，按最近到期排序（与排序同一函数）。
    const web = webPacks[detail.uid];
    const visible = web?.available ? visibleQoderPacks(web.packs) : [];
    if (visible.length > 0) {
      const seen = new Map<string, number>();
      for (const [index, pack] of visible.entries()) {
        const source = packSourceLabel(t, pack.source);
        const ordinal = (seen.get(source) ?? 0) + 1;
        seen.set(source, ordinal);
        const state = packState(pack, now);
        const expired = state === "expired";
        const expiringSoon = state === "expiring";
        const ratio =
          pack.limit > 0
            ? Math.min(100, Math.max(0, (pack.remaining / pack.limit) * 100))
            : 0;
        out.push({
          key: pack.id ?? `${pack.group}-${index}`,
          name: t("qoder.page.accounts.web.packName", {
            source,
            n: String(ordinal),
          }),
          remainingText: String(pack.remaining),
          totalText: String(pack.limit),
          usedText: String(pack.used),
          expiryText: expired
            ? t("qoder.page.accounts.web.expired")
            : pack.expiresAtMs !== undefined
              ? formatAbsoluteTime(pack.expiresAtMs)
              : t("qoder.page.accounts.web.neverExpires"),
          expired,
          expiringSoon,
          ratio,
        });
      }
    } else if (!web?.available && row.addOnQuota) {
      // ③ 没有逐包可读（未登录 / 会话失效）⇒ 资源包汇总兜底。到期**留空**，
      //    由下方说明引导登录网页端读取。逐包可读但全部不可用时，只留下方说明 ——
      //    否则「剩余 > 0」的汇总行会与「没有可用资源包」互相矛盾。
      const packs = row.addOnQuota;
      out.push({
        key: `${detail.uid}-packs`,
        name: t("qoder.page.accounts.metric.packs"),
        remainingText: formatCredits(packs.remaining),
        totalText: formatCredits(packs.total),
        usedText: t("qoder.page.accounts.metric.used", { n: formatCredits(packs.used) }),
        expiryText: "—",
        expired: false,
        expiringSoon: false,
        ratio:
          packs.total > 0
            ? Math.min(100, Math.max(0, (packs.remaining / packs.total) * 100))
            : 0,
      });
    }
    return out;
  }, [detail, creditForDisplay, t, webPacks]);
  /** 抽屉的签到区 —— 只在签到状态**明确可读**时渲染（未知 = 不摆「+0」）。 */
  /**
   * 抽屉「签到」三格的数据。
   *
   * ★ 2026-10-26（用户报障「签到请参考 WB，实现不一样」）：此前传的是 `rewardCredits`
   * —— 那不是 `DetailCheckin` 的字段名（抽屉读 `todayCredit`），于是「今日签到」那格
   * 恒显示 `+0`；同时也没传累计积分，第三格恒为「—」。现在按抽屉的字段名逐个映射，
   * 与 WB 的 `checkinCreditsOf` 落到同一组语义上。
   *
   * ⚠️ `totalClaimDays`（累计领取天数）与 `streakDays`（连续天数）是**两个**概念，
   * 抽屉那格叫「签到天数」用的是 `streakDays`，与 WB / Trae 一致。
   */
  const detailCheckin = useMemo(() => {
    if (!detailLive) return null;
    /* 与卡片 / 表格 / 指标块**同一来源**（`checkinEntryOf`）：否则单账号刷新后
       卡片已是「已签到」，签到页签还停在区域快照的「未签到」。 */
    const row = checkinEntryOf(detailLive.uid);
    const display = checkinDisplayOf(detailLive);
    /* 区域级未开放（旧通道 404/405/410）：没有三格数据，但「不可签到」是已知结论，
       不能落回「签到状态未知」。账号级 `active === false` 但缺少 `todayCheckedIn`
       （字段缺席）时同样如此 —— 已知结论优先于「读不到」。 */
    if (display === "unavailable" && (!row || !row.ok || row.todayCheckedIn === undefined)) {
      return { todayCheckedIn: false, unavailable: true };
    }
    if (!row || !row.ok || row.todayCheckedIn === undefined) return null;
    return {
      todayCheckedIn: row.todayCheckedIn === true,
      /* 窗口未开（每日 10:00 前）⇒ 抽屉写「未开始」并把签到按钮禁用；
         否则上游的「已签」是上一轮的事实，不能当成今天。 */
      windowOpen: row.windowOpen !== false,
      /* 窗口已开但上游列表还是上一轮 ⇒ 抽屉写「活动刷新中」，按钮禁用。
         ⚠️ 只有 `stale` 才算 —— 「上游没下发签到活动」那一档不是刷新中，
         它按「不可签到」渲染（与卡片 / 表格同一口径，见 `checkinDisplayOf`）。 */
      refreshing: row.windowOpen !== false && row.status === "NONE" && row.stale === true,
      /* ★ 2026-11-24：官方没给该账号下发活动（`active === false`）⇒ 签到按钮换成
         「不可签到」并禁用 —— 点下去只会命中同一条上游规则。 */
      unavailable: display === "unavailable",
      nextWindowText: row.nextWindowText ?? null,
      todayCredit: row.todayCredit ?? null,
      streakDays: row.streakDays ?? null,
      totalCredits: row.totalCredits ?? null,
    };
  }, [detailLive, checkinEntryOf, checkinDisplayOf]);

  return {
    detailLive,
    detailIsCurrent,
    detailCheckinText,
    detailRows,
    detailGroups,
    detailStats,
    detailCredential,
    detailPacks,
    detailCheckin,
  };
}
