import type { TraeLoginReadiness } from "@/lib/api/trae";

const READY_CONFIRM_POLLS = 2;
const AUTO_CONTINUE_SECONDS = 3;

export interface TraeLoginGuideState {
  phase: "waiting" | "ready" | "error";
  stablePolls: number;
  countdown: number | null;
  rebuilding: boolean;
  autoBlocked: boolean;
  continued: boolean;
}

type Readiness = Pick<
  TraeLoginReadiness,
  "userId" | "verdict" | "hasSnapshot" | "clientStateComplete"
>;

export type TraeLoginGuideAction =
  | { type: "reset" | "poll-started" | "poll-failed" | "rebuild-started" | "rebuild-failed" }
  | { type: "check-again" | "countdown-tick" | "cancel-countdown" | "continued" }
  | { type: "readiness"; targetUserId: string; readiness: Readiness };

/** 每次打开从等待开始，上一轮的就绪与失败不能触发新一轮切换。 */
export function createTraeLoginGuideState(): TraeLoginGuideState {
  return {
    phase: "waiting",
    stablePolls: 0,
    countdown: null,
    rebuilding: false,
    autoBlocked: false,
    continued: false,
  };
}

/** 重建及其失败后停止自动读取，直到用户明确重新检测。 */
export function shouldPollTraeLoginGuide(state: TraeLoginGuideState): boolean {
  return state.phase === "waiting" && !state.rebuilding && !state.autoBlocked;
}

/** 就绪倒计时只属于当前未继续的流程，重建始终优先。 */
export function isTraeLoginCountdownActive(state: TraeLoginGuideState): boolean {
  return state.phase === "ready" && state.countdown !== null &&
    !state.rebuilding && !state.autoBlocked && !state.continued;
}

/** 收口登录引导的状态规则；异步读盘与切换仍由组件和后端执行。 */
export function traeLoginGuideReducer(
  state: TraeLoginGuideState,
  action: TraeLoginGuideAction,
): TraeLoginGuideState {
  switch (action.type) {
    case "reset":
      return createTraeLoginGuideState();
    case "poll-started":
      return { ...state, stablePolls: 0 };
    case "readiness": {
      if (!shouldPollTraeLoginGuide(state) || action.readiness.userId !== action.targetUserId) {
        return state;
      }
      if (action.readiness.verdict === "unknown_account") {
        return { ...state, phase: "error", stablePolls: 0, countdown: null };
      }
      // uid 出现或最近活跃目录已登录都不够，必须满足写侧完整性或已有快照。
      const ready = action.readiness.hasSnapshot || action.readiness.clientStateComplete;
      const stablePolls = ready ? state.stablePolls + 1 : 0;
      return stablePolls >= READY_CONFIRM_POLLS
        ? { ...state, phase: "ready", stablePolls, countdown: AUTO_CONTINUE_SECONDS }
        : { ...state, stablePolls };
    }
    case "poll-failed":
      // 读取失败不能算作连续完整，避免跨过一次未知现场后自动关闭客户端。
      return shouldPollTraeLoginGuide(state) ? { ...state, stablePolls: 0 } : state;
    case "rebuild-started":
      return { ...state, rebuilding: true, autoBlocked: false, countdown: null, stablePolls: 0 };
    case "rebuild-failed":
      // 失败时可能已经建好槽位，新的 hasSnapshot 响应也不能自动重试切换。
      return { ...state, rebuilding: false, autoBlocked: true, countdown: null, stablePolls: 0 };
    case "check-again":
      return { ...state, autoBlocked: false, countdown: null, stablePolls: 0 };
    case "countdown-tick":
      return isTraeLoginCountdownActive(state) && state.countdown! > 0
        ? { ...state, countdown: state.countdown! - 1 }
        : state;
    case "cancel-countdown":
      return { ...state, countdown: null };
    case "continued":
      return { ...state, continued: true };
  }
}
