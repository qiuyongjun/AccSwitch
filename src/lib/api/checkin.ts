/**
 * `checkin` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { mapWithConcurrency } from "../concurrency";
import { demoModeEnabled } from "../demo-mode";
import { t } from "../i18n";
import { scopeOf } from "../scope";
import { screenshotDemoResponse } from "../screenshot-demo";
import { call, httpCall, isWebui, regionArg } from "./core";
import type { AutoRotateConfig, CheckinConfig, CheckinLog, CheckinResult, CreditExpiry, CreditStatistics, Region, RegionFilter, TokenStatistics, TravelConfig, TravelStatus } from "../types";

// ---------------------------------------------------------------------------
// 阶段 3：签到 + token 刷新
// ---------------------------------------------------------------------------

export async function getCheckinStatus(accountId: string, region?: Region): Promise<{
  ok: boolean;
  /**
   * ★ 2026-11-19：`null` = **上游成功但没回答「今天签没签」**（字段缺失）。
   *
   * 这一档必须与 `false`（明确未签）分开：把它当 `false` 会让「不知道」画成
   * 「今日未签到」——WorkBuddy 侧此前正是这样（后端 `unwrap_or(false)`）。
   */
  todayCheckedIn: boolean | null;
  error?: string;
  raw?: unknown;
}> {
  if (demoModeEnabled) {
    return screenshotDemoResponse("get_checkin_status", { accountId, ...regionArg(region) }) as {
      ok: boolean;
      todayCheckedIn: boolean | null;
      error?: string;
      raw?: unknown;
    };
  }
  if (isWebui()) {
    // webui 端为批量接口，按 accountId 过滤
    const all = await httpCall<{
      accounts: {
        accountId: string;
        email: string;
        ok: boolean;
        todayCheckedIn: boolean | null;
        error?: string;
        raw?: unknown;
      }[];
    }>("get_checkin_status", region ? { region } : undefined);
    const one = all.accounts.find((a) => a.accountId === accountId);
    return one
      ? {
          ok: one.ok,
          todayCheckedIn: one.todayCheckedIn,
          error: one.error,
          // ★ B5：webui 走**批量旧路由**，其条目可能尚未带这些字段 ⇒ 从 `raw` 兜底解析
          //   （与桌面端**同一份**解析逻辑，避免两宿主展示不一致）。
          ...checkinCreditsOf(one),
          raw: one.raw,
        }
      : { ok: false, todayCheckedIn: false, error: t("shared.api.accountNotFound") };
  }
  // P5 T03：改调参数化命令 `checkin_status`（`scope` 决定平台与区域）。旧 `get_checkin_status`
  // 保留为别名（见 `ALIASES`）；webui 分支仍走**批量**旧路由（见上方）。
  return call("checkin_status", { scope: scopeOf("workbuddy", region ?? "cn"), accountId });
}

/** 单个账号的签到状态条目。 */
export type CheckinStatusEntry = {
  ok: boolean;
  /**
   * 今日是否已签到。
   *
   * `null` = 上游**成功但没回答**（字段缺失）—— 与 `false`（明确未签）必须分开：
   * 前者是「不知道」，展示层不得画成「未签到」。Trae / Qoder 的后端总会给出布尔，
   * 只有 WorkBuddy 的旧端点可能缺字段。
   */
  todayCheckedIn: boolean | null;
  error?: string;
  /**
   * ★ B5：上游的**积分数据**（此前只透传 `raw`，前端无从展示「逐条 +N」）。
   *
   * ⚠️ 字段名来自**实测响应**（`checkin-activity-status`），不是推测：
   * `daily_credit` / `today_credit` / `total_credits` / `streak_days` / `checkin_dates`。
   */
  dailyCredit?: number | null;
  todayCredit?: number | null;
  totalCredits?: number | null;
  streakDays?: number | null;
  streakBonusCredit?: number | null;
  /** 已签到的日期（倒序，如 `["2026-10-07", …]`）。 */
  checkinDates?: string[] | null;
  /**
   * ★ issue #47：`todayCheckedIn` 的**来源**。
   *
   * - `"upstream"` ⇒ 上游明确回答（可信）；
   * - `"ledger"` ⇒ 上游回成功但没给「今天签没签」⇒ 回落到本地台账（本工具签过的记录）。
   *   台账看不到「用户在 IDE 里手动签」，所以这一档要在 tooltip 里说明来源，
   *   不能与 `"upstream"` 说成同一件事。
   * - 缺省 ⇒ WB 侧（无此概念）。
   */
  source?: "upstream" | "ledger";
  /** ★ Qoder 专有：上游原始状态词（`CLAIMABLE` / `CLAIMED` / `DISABLED`）。 */
  status?: string;
  /** ★ Qoder 专有：活动是否活跃（`false` ⇒ 当前没有可领 / 已领项：上游没下发活动或名额未开放）。 */
  active?: boolean;
  /**
   * ★ Qoder 专有：**今日签到窗口是否已开放**（每日 UTC+8 10:00 起算）。
   *
   * 缺省 = 老后端（无此字段）⇒ 按「窗口开放」处理，保持旧行为。
   * `false` 时上游的 `todayCheckedIn` 属于**上一窗口**，界面必须显示「未开始」。
   */
  windowOpen?: boolean;
  /** 下一个签到窗口的 epoch 秒（每日 10:00，UTC+8）。 */
  nextWindowAt?: number;
  /** 下一个签到窗口的可读文本（`MM-DD HH:mm`）。 */
  nextWindowText?: string;
  /**
   * ★ Qoder 专有：**列表落后于时钟**（该切新一轮了，上游还是上一轮）。
   *
   * 只有它是 `true` 时 `status === "NONE"` 才等于「签到刷新中」—— 再刷一次可能变。
   * 缺省（老后端 / 旧缓存）= 不知道 ⇒ 按「今日未签」处理：宁可少画一个转圈态，
   * 也不要挂一个永不结束的「刷新中」。
   */
  stale?: boolean;
  /**
   * ★ Qoder 专有：上游 200 正常答复，但列表里**没有**积分类签到活动
   * （实测常见：只剩「首次订阅福利」这类 `VIEW_DETAILS`）。
   *
   * 这一档**不是**「还没刷新完」：再刷新也不会变，界面按「不可签到」呈现
   * （官方客户端也没有该账号的签到入口），不再画成「今日未签」。
   * 见 `crates/buddy-switch-core/src/modules/qoder/checkin.rs` 模块头那张表。
   */
  campaignMissing?: boolean;
  /**
   * ★ Qoder 专有：**区域级**未开放（旧通道 404/405/410）—— 整区没有签到入口。
   *
   * 这不是「读取失败」：结论已知，重试也不会出现入口 ⇒ 界面写「不可签到」，
   * 不再落回「凭据可用」或「签到状态读取失败」。
   */
  unavailable?: boolean;
  raw?: unknown;
};

/**
 * 从签到条目里取**积分数据**（★ B5）。
 *
 * ⚠️ **两个来源都要认**：
 * ① 后端**显式提取**的字段（桌面端 `checkin_status`，已改）；
 * ② 上游原始 `raw`（webui 的批量旧路由，或后端尚未升级）—— **字段名同源**。
 * ⇒ 两宿主展示一致，且**后端升级前也能用**（不会因为漏改一处就显示空白）。
 */
export function checkinCreditsOf(entry: {
  dailyCredit?: number | null;
  todayCredit?: number | null;
  totalCredits?: number | null;
  streakDays?: number | null;
  streakBonusCredit?: number | null;
  checkinDates?: string[] | null;
  raw?: unknown;
}): Pick<
  CheckinStatusEntry,
  "dailyCredit" | "todayCredit" | "totalCredits" | "streakDays" | "streakBonusCredit" | "checkinDates"
> {
  const raw = (entry.raw ?? {}) as Record<string, unknown>;
  const num = (a: unknown, b: unknown): number | null =>
    typeof a === "number" ? a : typeof b === "number" ? b : null;
  const dates = Array.isArray(entry.checkinDates)
    ? entry.checkinDates
    : Array.isArray(raw.checkin_dates)
      ? (raw.checkin_dates as string[])
      : null;
  return {
    dailyCredit: num(entry.dailyCredit, raw.daily_credit),
    todayCredit: num(entry.todayCredit, raw.today_credit),
    totalCredits: num(entry.totalCredits, raw.total_credits),
    streakDays: num(entry.streakDays, raw.streak_days),
    streakBonusCredit: num(entry.streakBonusCredit, raw.streak_bonus_credit),
    checkinDates: dates,
  };
}

/**
 * **批量**查询多个账号的今日签到状态（`accountId → 条目`；失败/未命中的账号不出现在结果里）。
 *
 * ## 为什么必须有这个批量入口（2026-09-28，B7）
 *
 * 两条通道的**同名接口语义不同**：
 * - **webui** 的 `get_checkin_status` 是**整端点** —— 它把**全部账号**各查一次上游后一起返回；
 * - **桌面端**的同名命令是**单账号**的。
 *
 * 而账号页原本对每个账号调一次 [`getCheckinStatus`] ⇒ 在 webui 下**每次调用都拉全量**，
 * 于是 **N 个账号 = N × N 次上游签到查询**（20 个账号就是 400 次）。
 *
 * 这正是「批量入口必须由 api 层统一提供」的理由：把「webui 一次、桌面端逐个」这条
 * 通道差异**收口在这里**，调用方不必（也无法）自己判断该用哪种方式。
 * 若日后桌面端命令也支持批量，只改本函数即可。
 */
export async function getCheckinStatusMap(
  accountIds: string[],
  region?: Region,
): Promise<Record<string, CheckinStatusEntry>> {
  const map: Record<string, CheckinStatusEntry> = {};
  if (accountIds.length === 0) return map;

  if (demoModeEnabled) {
    // 演示数据是**按账号**的，逐个取（不发网络请求）。
    for (const accountId of accountIds) {
      map[accountId] = await getCheckinStatus(accountId, region);
    }
    return map;
  }

  if (isWebui()) {
    // ★ 一次批量调用（见上方文档）—— 绝不在这里逐个循环。
    const all = await httpCall<{
      accounts: ({ accountId: string } & CheckinStatusEntry)[];
    }>("get_checkin_status", region ? { region } : undefined);
    const wanted = new Set(accountIds);
    for (const item of all.accounts) {
      if (!wanted.has(item.accountId)) continue;
      const { accountId, ...rest } = item;
      map[accountId] = rest;
    }
    return map;
  }

  // 桌面端命令是单账号的，无法再合并 ⇒ 用有界并发发出（无上限的 Promise.all 会把
  // N 个账号的签到请求一次性拍给上游，账号一多就触发限流，整体反而更慢）。
  await mapWithConcurrency(
    accountIds,
    async (accountId) => {
      try {
        map[accountId] = await call<CheckinStatusEntry>("checkin_status", {
          scope: scopeOf("workbuddy", region ?? "cn"),
          accountId,
        });
      } catch {
        // 单个失败不拖垮整批：调用方按「未命中」处理（保留原值）。
      }
    },
    { concurrency: 4 },
  );
  return map;
}

export function getCreditExpiry(accountId: string, region?: Region): Promise<CreditExpiry> {
  // P5 T03：改调参数化命令 `credits`（`scope` 决定平台与区域）。旧 `get_credit_expiry`
  // 保留为别名（见 `ALIASES`），桌面端仍登记、webui 仍路由。
  return call("credits", { scope: scopeOf("workbuddy", region ?? "cn"), accountId });
}

export function getCreditStatistics(refresh = false, region?: RegionFilter): Promise<CreditStatistics> {
  const args: Record<string, unknown> = {};
  if (refresh) args.refresh = true;
  if (region) args.region = region;
  return call("get_credit_statistics", Object.keys(args).length > 0 ? args : undefined);
}

export function getTokenStatistics(days?: number, region?: RegionFilter): Promise<TokenStatistics> {
  const args: Record<string, unknown> = {};
  if (days) args.days = days;
  if (region) args.region = region;
  return call("get_token_statistics", Object.keys(args).length > 0 ? args : undefined);
}

export function checkin(accountId: string, region?: Region): Promise<CheckinResult> {
  return call("checkin", { accountId, ...regionArg(region) });
}

export function checkinAll(region?: Region): Promise<{
  accounts: { accountId: string; email: string; result: string; error?: string }[];
  status?: string;
  reason?: string;
}> {
  return call("checkin_all", region ? { region } : undefined);
}

export function getAutoCheckinConfig(): Promise<CheckinConfig> {
  return call("get_auto_checkin_config");
}

export function saveAutoCheckinConfig(config: CheckinConfig): Promise<CheckinConfig> {
  return call("save_auto_checkin_config", {
    config: config as unknown as Record<string, unknown>,
  });
}

export function getCheckinLogs(): Promise<{ logs: CheckinLog[] }> {
  return call("get_checkin_logs");
}

export async function getTravelStatus(accountId: string, region?: Region): Promise<TravelStatus> {
  if (demoModeEnabled) {
    return screenshotDemoResponse("get_travel_status", { accountId, ...regionArg(region) }) as TravelStatus;
  }
  if (isWebui()) {
    // webui 端为批量接口，按 accountId 过滤
    const all = await httpCall<{
      accounts: { accountId: string; email: string; label: TravelStatus["label"]; rewardCredit: number | null; locationName?: string | null; arriveAt?: number | null }[];
    }>("get_travel_status", region ? { region } : undefined);
    const one = all.accounts.find((a) => a.accountId === accountId);
    return one
      ? { label: one.label, rewardCredit: one.rewardCredit, locationName: one.locationName ?? null, arriveAt: one.arriveAt ?? null }
      : { label: "untraveled", rewardCredit: null, locationName: null, arriveAt: null };
  }
  return call("get_travel_status", { accountId, ...regionArg(region) });
}

/**
 * 批量查询旅行状态的结果：**成功读到的状态** + **没拿到结果的账号**。
 *
 * 为什么不能只回 `Record<id, status>`：缺键既可能是「上游回了但是无 Buddy」之外
 * 的正常业务态，也可能是「这个账号根本没读成功」。前者有 `label`、后者完全没有条目 ——
 * 刷新按钮只有拿到 `failedIds` 才能区分「已更新」与「读取失败」。
 */
export interface TravelStatusQuery {
  statuses: Record<string, TravelStatus>;
  failedIds: string[];
}

/**
 * **批量**查询多个账号的今日旅行状态，并**显式**回报读不到结果的账号。
 *
 * 与 [`getCheckinStatusMap`] 同因同治：webui 的 `get_travel_status` 是**整端点**，
 * 逐个调用会变成 N 次全量拉取；桌面端命令是单账号的。通道差异收口在这里。
 *
 * 单账号失败**不拖垮整批**（后台轮询 `loadTravelMap` 依赖这条容错）；调用方若需要
 * 「失败就报错」，自行检查 `failedIds`。
 */
export async function queryTravelStatuses(
  accountIds: string[],
  region?: Region,
): Promise<TravelStatusQuery> {
  const statuses: Record<string, TravelStatus> = {};
  const failedIds: string[] = [];
  const ids = [...new Set(accountIds)];
  if (ids.length === 0) return { statuses, failedIds };

  if (demoModeEnabled) {
    for (const accountId of ids) {
      try {
        statuses[accountId] = await getTravelStatus(accountId, region);
      } catch {
        failedIds.push(accountId);
      }
    }
    return { statuses, failedIds };
  }

  if (isWebui()) {
    try {
      const all = await httpCall<{
        accounts: {
          accountId: string;
          email: string;
          label: TravelStatus["label"];
          rewardCredit: number | null;
          locationName?: string | null;
          arriveAt?: number | null;
        }[];
      }>("get_travel_status", region ? { region } : undefined);
      const wanted = new Set(ids);
      for (const item of all.accounts) {
        if (!wanted.has(item.accountId)) continue;
        statuses[item.accountId] = {
          label: item.label,
          rewardCredit: item.rewardCredit,
          locationName: item.locationName ?? null,
          arriveAt: item.arriveAt ?? null,
        };
      }
      // 整端点成功但某个账号不在响应里 ⇒ 这个账号没有结果（保留旧值）。
      for (const accountId of ids) {
        if (statuses[accountId] === undefined) failedIds.push(accountId);
      }
    } catch {
      // 整端点失败：本批全部没有结果。
      failedIds.push(...ids);
    }
    return { statuses, failedIds };
  }

  await mapWithConcurrency(
    ids,
    async (accountId) => {
      try {
        statuses[accountId] = await call<TravelStatus>("get_travel_status", {
          accountId,
          ...regionArg(region),
        });
      } catch {
        failedIds.push(accountId);
      }
    },
    { concurrency: 4 },
  );
  return { statuses, failedIds };
}

/**
 * **批量**查询多个账号的今日旅行状态（`accountId → 状态`；失败/未命中的不出现在结果里）。
 *
 * 保留给后台轮询这类「容错优先」的调用方；需要区分失败账号时用
 * [`queryTravelStatuses`]。
 */
export async function getTravelStatusMap(
  accountIds: string[],
  region?: Region,
): Promise<Record<string, TravelStatus>> {
  return (await queryTravelStatuses(accountIds, region)).statuses;
}

export function getAutoTravelConfig(): Promise<TravelConfig> {
  return call("get_auto_travel_config");
}

export function saveAutoTravelConfig(config: TravelConfig): Promise<TravelConfig> {
  return call("save_auto_travel_config", {
    config: config as unknown as Record<string, unknown>,
  });
}

export function getAutoRotateConfig(): Promise<AutoRotateConfig> {
  return call("get_auto_rotate_config");
}

export function saveAutoRotateConfig(config: AutoRotateConfig): Promise<AutoRotateConfig> {
  return call("save_auto_rotate_config", {
    config: config as unknown as Record<string, unknown>,
  });
}
