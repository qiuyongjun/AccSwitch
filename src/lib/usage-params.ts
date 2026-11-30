/**
 * 用量页「视图参数」的**合并态偏好**读写。
 *
 * ## 背景
 *
 * 改造前 Token 统计页与积分统计页**各自**记一份「统计范围」偏好
 * （`buddy-switch:token-stats:region` / `buddy-switch:credit-stats:region`），
 * 值域是 `cn | global | all`。其中 `cn` / `global` 早就由 `useScope` 接管
 * （URL 优先 + localStorage 记忆），**只有 `all` 还有意义** —— 它是**视图参数**
 * （合并两个区域看），不是作用域。
 *
 * 现在参数条收敛到 `UsagePage` 一处、合并态只有一份。
 *
 * ## 为什么读旧键、写新键
 *
 * 旧的两个键是「各页独立」时代的产物，继续写会让两个真值打架（`useScope` 与视图参数）。
 * 但**必须读**：老用户存过 `all`，升级后不该被静默重置成「仅本作用域」。
 * 新选择写入独立的新键 —— 刷新后保持用户最后一次选择，且不再分散到两个旧键。
 *
 * ## 为什么两个旧键都读
 *
 * 只在积分页选过合并的用户、只在 Token 页选过的用户都存在。
 * 任一个为 `all` 即视为 `true`（保守取「用户想看全部」）。
 */

/** 合并态偏好（新版唯一键）。 */
const COMBINE_KEY = "buddy-switch:usage:combine-all";

/** 两个历史键（Token 页 / 积分页各一份）。 */
const LEGACY_COMBINE_KEYS = [
  "buddy-switch:token-stats:region",
  "buddy-switch:credit-stats:region",
] as const;

/** 读合并态初始值；storage 不可用 / 无记录 ⇒ `false`（与原型默认「仅本作用域」一致）。 */
export function readPreferredCombineAll(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const stored = window.localStorage.getItem(COMBINE_KEY);
    if (stored === "1") return true;
    if (stored === "0") return false;
    return LEGACY_COMBINE_KEYS.some((key) => window.localStorage.getItem(key) === "all");
  } catch {
    return false;
  }
}

/** 持久化合并态（storage 不可用时静默降级：参数仍在本会话生效）。 */
export function writePreferredCombineAll(value: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COMBINE_KEY, value ? "1" : "0");
  } catch {
    /* 隐私模式 / 配额满：不阻断交互。 */
  }
}
