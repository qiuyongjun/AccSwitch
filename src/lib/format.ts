/**
 * 通用格式化（**P3 抽取**）。
 *
 * ## 为什么抽出来
 *
 * `formatDate` 在 `components/gateway/api-key-table.tsx` 与
 * `components/gateway/trae-api-key-table.tsx` **各写了一份**，而且**已经漂移**：
 *
 * | | WB 版 | Trae 版 |
 * |:---|:---|:---|
 * | `0` / 空值 | 渲染成 `01-01 08:00`（**假时间**） | 返回 `—` |
 *
 * ⇒ **取更健壮的那个版本**（与 `gateway-snippets` 的合并原则一致：
 * **以"更正确的那个"为基准，而不是取交集** —— 取交集会把缺陷继承下来）。
 *
 * ⚠️ `if (!ts)` 而不是 `if (ts == null)`：时间戳 `0` 不是有效时间，
 * 但它是 **falsy** —— 只有用 falsy 判断才能同时挡住 `0` 和 `undefined`。
 */

const pad = (value: number) => String(value).padStart(2, "0");

/** 格式化为 `MM-DD HH:mm`（本地时区）。无效输入返回 `—`。 */
export function formatDate(ts: number): string {
  if (!ts) return "—";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "—";
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * **到期时刻**专用：`MM-DD HH:mm`，且**跨年时带上年份**（`2027-01-01 20:02`）。
 *
 * 为什么不能直接用 `formatDate`：凭据与刷新令牌的生命周期都是 ~30 天，**年底看到的
 * 到期日必然是次年** —— 12 月里读到 `01-01 20:02`，第一反应是「今年 1 月 1 日，
 * 早就过期了」。2026-12-04 排「客户端突然退出登录」时，卡片上这行字就先把人带偏过
 * 一次（真实到期是 2027-01-01 20:02，凭据根本没到期，是上游把 refresh token 撤销了）。
 *
 * 为什么不一律带年份：工具里十几处时间都是 `MM-DD HH:mm`，凭据行再多 5 个字符，
 * 卡片那行「凭据到期 · 刷新令牌到期」就从一行挤成两行；而绝大多数时候到期日就在
 * 未来几天内，同年信息是纯噪音。**只在会造成歧义的时候加**，是这个函数的全部理由。
 */
export function formatExpiry(ts: number): string {
  if (!ts) return "—";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "—";
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getFullYear() === new Date().getFullYear()
    ? monthDay
    : `${date.getFullYear()}-${monthDay}`;
}
