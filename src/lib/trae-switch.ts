import * as api from "@/lib/api";
import type { TraeAccount, TraeSwitchPreflight, TraeVariantId } from "@/lib/trae-types";

/** 手动切换不恢复已作废的会话，重新授权或客户端登录后再试。 */
export function traeSwitchBlockedBySessionDead(
  account: Pick<TraeAccount, "cooldownType">,
): boolean {
  return account.cooldownType === "SessionDead";
}

export interface TraeSwitchPreparation {
  preflight: TraeSwitchPreflight | null;
  rebuildMissingSnapshot: boolean;
  canSaveLiveState: boolean;
}

type SwitchQueries = Pick<typeof api, "traeSwitchPreflight" | "traeLoginReadiness">;

/** 只读准备切换；重建须由调用方在用户确认后显式执行。 */
export async function prepareTraeSwitch(
  userId: string,
  variant: TraeVariantId,
  queries: SwitchQueries = api,
): Promise<TraeSwitchPreparation> {
  let preflight: TraeSwitchPreflight;
  try {
    preflight = await queries.traeSwitchPreflight(userId, variant);
  } catch {
    // 未知快照状态不能推断成缺失，保留普通确认与后端守卫。
    return { preflight: null, rebuildMissingSnapshot: false, canSaveLiveState: false };
  }
  if (preflight.state !== "missing") {
    return { preflight, rebuildMissingSnapshot: false, canSaveLiveState: false };
  }

  try {
    const readiness = await queries.traeLoginReadiness(userId, variant);
    if (readiness.userId === userId && (readiness.hasSnapshot || readiness.clientStateComplete)) {
      return {
        preflight,
        rebuildMissingSnapshot: false,
        canSaveLiveState: readiness.clientStateComplete === true,
      };
    }
  } catch {
    // 快照已确定缺失，读取现场失败仍只展示重建确认，不自动尝试或覆盖现场。
  }
  return { preflight, rebuildMissingSnapshot: true, canSaveLiveState: false };
}
