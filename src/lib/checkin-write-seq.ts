/**
 * 签到状态查询的「写入代次」守卫（纯逻辑，供 Trae 页面与行为测试共用）。
 *
 * ## 为什么需要
 *
 * 首屏补齐 / 后台查询可能和手动签到并行：查询在「签到成功」**之前**发出，响应却在
 * 之后才回来，里头的 `todayCheckedIn: false` 会把刚写入的「已签到」覆盖回「未签到」。
 * 用逐账号单调递增的写入代次给每次查询拍快照：响应落地时若代次已前进，说明期间有
 * 更新的确定事实（手动刷新 / 签到成功），这条旧响应必须丢弃。
 */
import type { CheckinStatusEntry } from "@/lib/api/checkin";

export type CheckinSeqMap = Record<string, number>;

/** 记录账号发生了一次更新的写入事实（代次 +1）。 */
export function recordCheckinWrite(seq: CheckinSeqMap, uid: string): void {
  seq[uid] = (seq[uid] ?? 0) + 1;
}

/** 为一批账号拍下当前代次快照（请求发出时调用）。 */
export function captureCheckinSeq(
  seq: CheckinSeqMap,
  ids: readonly string[],
): CheckinSeqMap {
  const snapshot: CheckinSeqMap = {};
  for (const id of ids) snapshot[id] = seq[id] ?? 0;
  return snapshot;
}

/** 该账号的响应是否仍是当前代次（未被更新的写入取代）。 */
export function isCheckinResponseFresh(
  seq: CheckinSeqMap,
  snapshot: CheckinSeqMap,
  uid: string,
): boolean {
  return (seq[uid] ?? 0) === (snapshot[uid] ?? 0);
}

/** 过滤掉已被更新的写入取代的旧响应条目。 */
export function filterFreshCheckinEntries(
  seq: CheckinSeqMap,
  snapshot: CheckinSeqMap,
  entries: Record<string, CheckinStatusEntry>,
): Record<string, CheckinStatusEntry> {
  const fresh: Record<string, CheckinStatusEntry> = {};
  for (const [uid, entry] of Object.entries(entries)) {
    if (isCheckinResponseFresh(seq, snapshot, uid)) fresh[uid] = entry;
  }
  return fresh;
}
