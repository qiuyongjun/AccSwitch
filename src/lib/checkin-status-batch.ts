/**
 * 签到状态批量查询的分片工具（Trae / Qoder / 通用）。
 *
 * 后端 `get_*_checkin_status_map` 单次最多处理 50 个账号，超出部分被**静默截断**。
 * 因此 >50 个账号的批量刷新必须在前端主动分批；本模块是唯一分片口径，API 包装层与
 * 首屏补齐共用，避免某一处漏切导致后面账号的签到状态永远不刷新。
 */
import type { CheckinStatusEntry } from "@/lib/api/checkin";

export const CHECKIN_STATUS_BATCH_SIZE = 50;

/** 按上限切成连续批次（空输入 ⇒ 空数组）。 */
export function chunkCheckinIds(
  ids: readonly string[],
  size: number = CHECKIN_STATUS_BATCH_SIZE,
): string[][] {
  const step = Math.max(1, Math.floor(size));
  const batches: string[][] = [];
  for (let start = 0; start < ids.length; start += step) {
    batches.push(ids.slice(start, start + step));
  }
  return batches;
}

/**
 * 分批请求逐账号签到状态并合并结果（`uid → 条目`）。
 *
 * 任一批失败则整体 reject（与原先单批失败语义一致），调用方按失败处理；
 * 全部成功时返回合并后的完整 map。
 */
export async function fetchCheckinStatusMapInBatches(
  ids: readonly string[],
  fetchBatch: (batch: string[]) => Promise<Record<string, CheckinStatusEntry>>,
): Promise<Record<string, CheckinStatusEntry>> {
  const batches = chunkCheckinIds(ids);
  if (batches.length === 0) return {};
  const parts = await Promise.all(batches.map((batch) => fetchBatch(batch)));
  const merged: Record<string, CheckinStatusEntry> = {};
  for (const part of parts) {
    if (part && typeof part === "object") Object.assign(merged, part);
  }
  return merged;
}
