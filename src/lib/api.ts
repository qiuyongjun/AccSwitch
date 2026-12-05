/**
 * 命令面入口（barrel）。
 *
 * ## 为什么只剩 re-export
 *
 * 原先是 4370 行单文件（路由表 + 双通道适配 + 17 个业务域的实现），改一处要在一屏之外
 * 找上下文，且任何两个域都能顺手互调。2026-12-05 按**业务动作**拆到 `src/lib/api/*.ts`：
 *
 * - `core.ts`：`ROUTES` / `ALIASES` / `DEMO_READ_COMMANDS` + `call()` 双通道适配（**唯一**
 *   出口，业务模块不得自己 fetch / invoke）；
 * - 其余按域：`accounts` / `programs`（编辑器内插件）/ `trash` / `checkin` / `schedule` /
 *   `gateway` / `unified` / `key-policy` / `skills` / `client-settings` / `app`（更新 + 偏好 +
 *   自启）/ `trae` / `trae-gateway` / `qoder` / `qoder-gateway` / `growth`。
 *
 * ## 三条纪律
 *
 * 1. **调用方路径不变**：外部一律仍 `import { … } from "@/lib/api"`，本文件负责把名字放出来；
 * 2. **内部实现不外泄**：`call` / `httpCall` / `ROUTES` / `DEMO_READ_COMMANDS` 刻意**不**
 *    出现在这里 —— 绕过命令面的调用没有 demo / webui / 桌面三通道适配，也没有契约门禁
 *    覆盖（`scripts/check-api-contract.cjs` 只认 `call("<cmd>")`）；
 * 3. **新增一个域 = 新建 `api/<域>.ts` + 在本文件追加一行 `export *`**，不要往 `core.ts` 里塞业务。
 */
export {
  ALIASES,
  ENCRYPTED_CREDENTIAL_REASON,
  isDemoMode,
  isDesktop,
  isWebui,
} from "./api/core";

export * from "./api/accounts";
export * from "./api/app";
export * from "./api/checkin";
export * from "./api/client-settings";
export * from "./api/gateway";
export * from "./api/growth";
export * from "./api/key-policy";
export * from "./api/programs";
export * from "./api/qoder";
export * from "./api/qoder-gateway";
export * from "./api/schedule";
export * from "./api/skills";
export * from "./api/trae";
export * from "./api/trae-gateway";
export * from "./api/trash";
export * from "./api/unified";
