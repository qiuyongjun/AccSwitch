/**
 * 命令面类型契约的**可证伪用例**（E04）。
 *
 * 这里不运行任何代码，只做类型检查：每条 `@ts-expect-error` 都必须在**当前实现下**
 * 真的报错。若哪天约束被放宽（例如又加回 `call(cmd: string)` 重载），
 * `@ts-expect-error` 会变成「未使用的指令」，`tsc` 直接报错 —— 约束失效立刻变红。
 *
 * 入口：`npm run check:api-types`
 * （= `tsc -p scripts/api-contract-types/tsconfig.json`）。
 *
 * ## 覆盖的四类绕过方式
 *
 * 1. 未知命令名；
 * 2. 漏传 / 传错必填参数（`scope`）；
 * 3. 已迁移命令仍走旧 `call` / `httpCall`（含显式泛型）；
 * 4. 参数对象多带未知键（excess property check）。
 */
import { call, httpCall, typedCall } from "@/lib/api/core";
import type { QoderAccountsView } from "@/lib/api/qoder-gateway";
import type { Scope } from "@/lib/scope";

const scope: Scope = "qoder-cn";

// ── 正例：返回值必须从契约表推断，不得退化为 any ──────────────────────────
export const accounts: Promise<QoderAccountsView> = typedCall("get_qoder_accounts", { scope });
export const legacyStillWorks = call<{ ok: boolean }>("gateway_status");

// ── 负例 1：未知命令 ──────────────────────────────────────────────────────
// @ts-expect-error 契约表里没有这条命令
export const unknownCommand = typedCall("qoder_definitely_not_a_command", { scope });
// @ts-expect-error 旧入口同样不接受未知命令（没有 string 重载）
export const unknownLegacyCommand = call("definitely_not_a_command", {});

// ── 负例 2：参数 ─────────────────────────────────────────────────────────
// @ts-expect-error 漏传必填的 scope
export const missingScope = typedCall("get_qoder_accounts", {});
// @ts-expect-error scope 类型不符
export const wrongScopeType = typedCall("qoder_program_status", { scope: 1 });
// @ts-expect-error 多带契约里没有的键
export const extraArg = typedCall("get_qoder_accounts", { scope, uid: "u1" });

// ── 负例 3：已迁移命令不得绕回旧入口 ──────────────────────────────────────
// @ts-expect-error 已迁移命令必须走 typedCall
export const bypassViaCall = call("get_qoder_accounts", { scope });
// @ts-expect-error 显式泛型也不能绕过
export const bypassViaGenericCall = call<QoderAccountsView>("get_qoder_accounts", { scope });
// @ts-expect-error 公开的 httpCall 同样排除已迁移命令
export const bypassViaHttp = httpCall("qoder_program_status", { scope });
