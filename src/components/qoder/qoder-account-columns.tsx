/**
 * Qoder 账号表格的**列定义**（纯展示装配）。
 *
 * ## 为什么单独一层
 *
 * 五列（账号 / 状态 / 积分 / 凭据 / 程序位）里没有一列持有状态：全部是
 * 「账号行 + 页面已有回调」的投影。留在页面里时，它夹在数据编排与 JSX 之间，
 * 读任何一段都得先跨过 160 行单元格。
 *
 * ## 与卡片的**同形**约束（改这里之前先看）
 *
 * 表格与卡片必须是同一套判据、同一枚徽章 —— 这不是审美，是三条已发生过的缺陷：
 *
 * - 首列「当前登录」徽章：卡片有、表格没有 ⇒ 同一账号两处不同形（2026-10-27 补）；
 * - 积分列：`<b>剩余</b>/总额` 与卡片的 `4,678/4,788` 必须同形，千分位走共享
 *   `formatCredits`（曾经是 `String()` 拼 `"558 / 700"`）；
 * - 状态列：`QoderStatusChips` 必须注入 `onOpenTab`，否则标签是**不可点的死文字**。
 *
 * ## 输入
 *
 * 全部是页面已有的值与回调（`checkinDisplayOf` / `checkinHintOf` / `displayCreditFor`
 * 的口径都在页面定义，本层不重写）；`onOpenTab` 就是页面的 `openDetail(account, tab)`。
 */

import type { AccountColumn } from "@/components/account-table";
import { AccountsTableAvatar } from "@/components/account-list-parts";
import { Badge } from "@/components/ui/badge";
import {
  ACCOUNT_CHIP_CLASS,
  CredentialExpiryMeta,
  ProgramSlotChip,
  creditMetricTip,
  drawerTabOpenAria,
  formatCredits,
} from "@/components/account-card";
import {
  QoderForeignBadge,
  QoderStatusChips,
  qoderAccountName,
  type QoderCheckinDisplay,
} from "@/components/qoder/qoder-account-card";
import type { DrawerTab } from "@/lib/drawer-tab-preference";
import type { QoderAccountView, QoderCreditsRow, QoderProgramStatus } from "@/lib/api";
import { displayText } from "@/lib/display-text";
import { formatDate } from "@/lib/format";
import type { Translate } from "@/lib/i18n";

/** [`qoderAccountColumns`] 的输入：页面已有的值与回调。 */
export interface QoderColumnDeps {
  t: Translate;
  /** 程序位状态（首列「当前登录」徽章 + 「程序位」列）。 */
  programs: QoderProgramStatus[] | null;
  /** 签到展示态（未开始 / 刷新中 / 不可签到 / 已签 / 未签）。 */
  checkinDisplayOf: (account: QoderAccountView) => QoderCheckinDisplay;
  /** 签到标签的 tooltip（只讲这一档的结论）。 */
  checkinHintOf: (account: QoderAccountView) => string | undefined;
  /** 展示用额度：实时聚合 → 逐包兜底 → 跨重启缓存。 */
  displayCreditFor: (account: QoderAccountView) => QoderCreditsRow | undefined;
  /** 「优先」账号（按到期紧迫度算出的那一条）。 */
  priorityAccountId: string | undefined;
  /** 点单元格 / 标签时打开抽屉的指定页签（= 页面的 `openDetail`）。 */
  onOpenTab: (account: QoderAccountView, tab: DrawerTab) => void;
}

/** 五列：账号（含当前登录徽章）/ 状态 / 积分 / 凭据 / 程序位。 */
export function qoderAccountColumns({
  t,
  programs,
  checkinDisplayOf,
  checkinHintOf,
  displayCreditFor,
  priorityAccountId,
  onOpenTab,
}: QoderColumnDeps): AccountColumn<QoderAccountView>[] {
  return [
    {
      key: "account",
      header: t("qoder.page.accounts.table.account"),
      render: (account) => {
        /* 「当前登录」与卡片头部**同一判据、同一枚徽章**（任一程序位登着这条账号）。
           2026-10-27 补：此前 Qoder 表格只有整行底色，没有徽章 —— 与 WB / Trae 的首列不同形。 */
        const isCurrent = (programs ?? []).some((program) => program.currentUid === account.uid);
        /* ★ 2026-10-28（用户要求）：身份行不再显示 UID，改为备注；没有备注时保留空行位。
           原先表格另有一列「备注」，身份行改用备注后该列重复，已随来源列一并删除。 */
        const remark = displayText(account.remark);
        return (
          /* 与 WB / Trae 表格同一结构：头像 + 名称（含「当前登录」徽章）+ 身份行（备注）。 */
          <div className="flex min-w-0 items-center gap-2.5">
            <AccountsTableAvatar name={qoderAccountName(account)} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-medium" title={qoderAccountName(account)}>
                  {qoderAccountName(account)}
                </span>
                {isCurrent ? (
                  <Badge variant="info" className={ACCOUNT_CHIP_CLASS}>
                    {t("qoder.page.accounts.program.current")}
                  </Badge>
                ) : null}
              </div>
              {/* 无备注也保留这一行（空占位），避免名称在头像旁垂直居中。 */}
              <div className="truncate text-xs text-muted-foreground" title={remark ?? undefined}>
                {remark || "\u00A0"}
              </div>
            </div>
          </div>
        );
      },
    },
    {
      key: "status",
      header: t("qoder.page.accounts.table.status"),
      render: (account) => (
        <div className="flex flex-wrap items-center gap-1">
          {/* ★ 2026-10-28（口径对齐）：注入 `onOpenTab` —— 此前列表把与卡片同一枚的标签
              渲染成**不可点的死文字**（光标也不变手型）。共享组件自带
              `data-no-account-open`，点标签跳页签不会被行点击覆盖成「打开概览」。 */}
          <QoderStatusChips
            account={account}
            checkin={checkinDisplayOf(account)}
            checkinHint={checkinHintOf(account)}
            onOpenTab={(tab) => onOpenTab(account, tab)}
          />
          <QoderForeignBadge account={account} />
        </div>
      ),
    },
    {
      key: "credits",
      header: t("qoder.page.accounts.metric.credits"),
      align: "right",
      render: (account) => {
        /* ★ 2026-10-26（与 WB 表格同形）：`<b>剩余</b>/总额`，千分位走共享 `formatCredits`。
           此前是 `String()` 拼 `"558 / 700"`（无千分位、斜杠两侧带空格），与卡片那一行也不一致。
           ★ 2026-11-25（用户要求）：表格也只放汇总 —— 副行只写**套餐刷新**；
           资源包的逐包明细与到期一律去详情抽屉看，表格不再显示逐包到期。
           ★ 2026-10-28（对齐 WB / Trae 表格）：整格是**一个真按钮** → 抽屉「积分」，
           取不到额度快照时也给 `—` 且**仍可点**（点进去正是「为什么没有」）；
           主行补「剩余 · 总额 · 已用」（`creditMetricTip`），都用原生 `title` ——
           表格里不用 Radix 浮层，与 WB 同一纪律。 */
        /* 展示用：实时聚合优先 → 逐包兜底 → 跨重启缓存。 */
        const row = displayCreditFor(account);
        const hasCredits = Boolean(row?.ok);
        const now = Date.now();
        /* 刷新日只属于套餐桶：明确没有套餐桶（只有资源包）时不写；
           旧数据两桶都缺 ⇒ 退回聚合判断。 */
        const hasPlan = hasCredits && (row?.planQuota != null || row?.addOnQuota == null);
        const forever = hasPlan && row?.expiresForever === true;
        const planRefreshAt =
          hasPlan && !forever && typeof row?.expiresAt === "number" && row.expiresAt > now
            ? row.expiresAt
            : null;
        const planNote = forever
          ? t("qoder.page.accounts.metric.neverExpires")
          : planRefreshAt != null
            ? t("qoder.page.accounts.metric.refreshesOn", { date: formatDate(planRefreshAt) })
            : null;
        const priority = account.uid === priorityAccountId;
        const creditTip = creditMetricTip(
          {
            current: hasCredits ? row?.remaining ?? 0 : null,
            total: hasCredits ? row?.total ?? 0 : null,
            expiry: null,
          },
          t,
        );
        return (
          <button
            type="button"
            data-no-account-open
            onClick={() => onOpenTab(account, "credits")}
            aria-label={drawerTabOpenAria("credits", qoderAccountName(account), t)}
            className="flex w-full cursor-pointer flex-col items-end gap-0.5 text-right tabular-nums transition-opacity hover:opacity-85"
          >
            <span className="whitespace-nowrap" title={creditTip ?? undefined}>
              {hasCredits ? (
                <>
                  <b className="font-semibold text-foreground">{formatCredits(row?.remaining ?? 0)}</b>
                  <span className="text-muted-foreground">/{formatCredits(row?.total ?? 0)}</span>
                </>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </span>
            {(planNote || priority) && (
              <span className="flex flex-wrap items-center justify-end gap-x-1.5 whitespace-nowrap text-[11px]">
                {planNote ? <span className="text-muted-foreground">{planNote}</span> : null}
                {priority ? (
                  <span className="text-primary" title={t("qoder.page.accounts.card.priorityTip")}>
                    {t("qoder.page.accounts.card.priority")}
                  </span>
                ) : null}
              </span>
            )}
          </button>
        );
      },
    },
    /* ★ 2026-10-27（T05）：补「凭据」列 —— `expiresAt` 已由 core 的 `normalize_expiry_ms`
       归一成 Unix 毫秒，「T02 完成后接真实到期信息」的前提已成立。
       单元格复用卡片导出的 `CredentialExpiryMeta`（同一份日期格式与缺值分支）；
       `showRefreshToken={false}` 与 Trae 同理由：Qoder 只有 `hasRefreshToken`，没有其到期时间。 */
    {
      key: "credential",
      header: t("qoder.page.accounts.table.credential"),
      render: (account) => (
        <CredentialExpiryMeta
          account={{ expiresAt: account.expiresAt }}
          showRefreshToken={false}
          layout="column"
        />
      ),
    },
    /* ★ 2026-10-28（用户要求）：删除「来源」与「备注」两列 —— 来源只保留在详情抽屉
       （同一信息在列表里是重复列）；备注已上移到「账号」列的身份行。 */
    /* ★ 2026-10-28（用户要求）：补「程序位」列 —— 此前只有账号列的「当前登录」徽章，
       看不到这条账号登在桌面版还是 CLI 上；与 WB / Trae 同列、同一枚只读胶囊。 */
    {
      key: "programs",
      header: t("qoder.page.accounts.table.programs"),
      render: (account) => {
        const active = (programs ?? []).filter((program) => program.currentUid === account.uid);
        return active.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {active.map((program) => (
              <ProgramSlotChip key={program.id} title={program.label}>
                {program.label}
              </ProgramSlotChip>
            ))}
          </div>
        ) : (
          <span className="text-muted-foreground">—</span>
        );
      },
    },
  ];
}
