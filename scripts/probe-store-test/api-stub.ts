/**
 * `@/lib/api` 的测试桩：只实现探测 store 用到的四个入口。
 *
 * 实际行为由 `probe-store.test.mjs` 挂在 `globalThis.__probeStatus` 等钩子上，
 * 以便用例精确控制「哪个作用域的响应何时返回」（乱序 / 卸载后返回）。
 */
type GlobalHooks = {
  __probeStatus: (scope: string) => Promise<unknown>;
  __probeStart: (args: unknown) => Promise<unknown>;
  __probeCancel: (scope: string) => Promise<unknown>;
};

const hooks = globalThis as unknown as GlobalHooks;

export function asError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function probeStatus(scope: string): Promise<unknown> {
  return hooks.__probeStatus(scope);
}

export function probeStart(args: unknown): Promise<unknown> {
  return hooks.__probeStart(args);
}

export function probeCancel(scope: string): Promise<unknown> {
  return hooks.__probeCancel(scope);
}
