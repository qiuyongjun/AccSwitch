/**
 * 行为测试的公共夹具：真实模块打包、可控 Promise、场景注册与报告。
 *
 * ## 为什么不用文本断言
 *
 * 本目录的用例要证明的是**时序与复用**（同键在飞请求只发一次、迟到的强制刷新不得
 * 覆盖后发结果、失败保留旧快照）。这些性质在源码里都只是几行 `if`，文本扫描既
 * 证明不了「真的只发一次」，也证明不了「旧响应真的被丢弃」。
 *
 * 因此走 `scripts/probe-store-test/probe-store.test.mjs` 已验证的路径：用 Vite 把
 * **真实模块**（只桩掉外部 API）打成 ESM，再在 Node 里 `import` 执行。
 *
 * ## 与 `probe-store-test` 的分工
 *
 * 那边是一个**专用**脚本，桩与场景写死；这边是**可复用**的套件入口：
 * `createSuite` 负责场景注册、逐条隔离失败、按名称过滤，新增套件不必再抄一遍
 * 打包与报告代码。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "vite";

export { assert };

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** 每次打包都追加一个唯一注释：否则内容相同的 data URL 会命中 Node 的模块缓存。 */
let loadSeq = 0;

/**
 * 打包并导入一个真实模块。
 *
 * @param {object} options
 * @param {string} options.entry  模块说明符，如 `@/stores/resources`
 * @param {Record<string, string>} [options.stubs] 需要替换的模块（说明符 → 桩文件绝对路径）
 * @returns {Promise<Record<string, unknown>>} 模块导出
 */
export async function loadModule({ entry, stubs = {} }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-switch-behavior-"));
  const entryFile = path.join(workDir, "entry.mjs");
  fs.writeFileSync(entryFile, `export * from ${JSON.stringify(entry)};\n`, "utf8");

  try {
    const result = await build({
      configFile: false,
      logLevel: "silent",
      root: repoRoot,
      resolve: {
        alias: [
          // 桩必须**精确匹配**：前缀匹配会把 `@/lib/api/extra` 之类一并吃掉。
          ...Object.entries(stubs).map(([specifier, replacement]) => ({
            find: new RegExp(`^${escapeRegExp(specifier)}$`),
            replacement,
          })),
          { find: /^@\//, replacement: `${path.join(repoRoot, "src")}/` },
        ],
      },
      build: {
        write: false,
        minify: false,
        target: "node20",
        lib: { entry: entryFile, formats: ["es"], fileName: "behavior-entry" },
        rollupOptions: { output: { inlineDynamicImports: true } },
      },
    });

    const output = Array.isArray(result) ? result[0] : result;
    const chunk = output.output.find((item) => item.type === "chunk");
    assert.ok(chunk, `Vite 未产出 chunk：${entry}`);

    // 追加唯一注释：保证每次导入都是新的模块实例（模块级缓存不能跨场景复用）。
    const code = `${chunk.code}\n// behavior-load-${++loadSeq}\n`;
    const url = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
    return await import(url);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** 可手动结算的 Promise（制造乱序响应、在飞请求）。 */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让出事件循环一轮（等 `finally` / 微任务收尾）。 */
export function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 接管全局 `setTimeout` / `clearTimeout`，由用例决定何时触发。
 *
 * 用于「轮询 / 间隔 / 防抖」这类**只在时序上成立**的性质：真实等待多轮定时器既慢
 * 又不稳定，而固定 `sleep` 会让慢机器上的用例随机红。
 *
 * ⚠️ 必须在**模块导入之后**再接管：Vite 打包本身可能用到真实定时器。
 * ⚠️ 用完必须 `restore()`（建议 `try/finally`）：假定时器泄漏到后续场景，
 * 症状是「另一条毫不相干的用例超时」。
 */
export function createClock() {
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  let nextId = 1;
  const timers = new Map();

  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = nextId++;
    timers.set(id, { fn, ms, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  const fire = (timer) => timer.fn(...timer.args);

  return {
    /** 当前排队的定时器数量。 */
    pending: () => timers.size,
    /** 触发**最近**注册的一个（轮询通常每轮只保留一个）。 */
    tickLatest() {
      const latest = [...timers.entries()].at(-1);
      assert.ok(latest, "没有排队的定时器");
      timers.delete(latest[0]);
      fire(latest[1]);
    },
    /** 触发当前全部定时器，返回触发个数。 */
    tickAll() {
      const all = [...timers.values()];
      timers.clear();
      for (const timer of all) fire(timer);
      return all.length;
    },
    /** 还原全局定时器并清空队列。 */
    restore() {
      globalThis.setTimeout = nativeSetTimeout;
      globalThis.clearTimeout = nativeClearTimeout;
      timers.clear();
    },
  };
}

/**
 * 场景套件。
 *
 * 每个场景独立 `try/catch`：一条失败不掩盖其余场景，输出里同时保留**场景名称**
 * 与断言的实际结果（`assert` 的错误信息自带 actual / expected）。
 */
export function createSuite(name) {
  const cases = [];

  return {
    name,
    /** 注册一个场景；`fn` 可为 async。 */
    scenario(title, fn) {
      assert.equal(typeof fn, "function", `场景「${title}」缺少执行函数`);
      cases.push({ title, fn });
      return this;
    },
    /**
     * 匹配 `only` 的场景数。
     *
     * 入口用它在**导入后、执行前**跳过无关套件：既避免打印空标题，也让
     * `--only` 的单场景复现不出现「别的套件没有匹配场景」这种噪声失败。
     */
    matchCount(only) {
      return only ? cases.filter((item) => item.title.includes(only)).length : cases.length;
    },
    /**
     * 依次执行。
     *
     * @param {{ only?: string }} [options] `only` 为场景名子串，便于单独复现一条。
     * @returns {Promise<{ total: number, failed: number }>}
     */
    async run({ only } = {}) {
      const picked = only ? cases.filter((item) => item.title.includes(only)) : cases;
      assert.ok(
        picked.length > 0,
        `suite「${name}」没有匹配的场景${only ? `（--only ${only}）` : ""}；` +
          `已有：${cases.map((item) => item.title).join(" / ")}`,
      );

      let failed = 0;
      for (const item of picked) {
        const startedAt = Date.now();
        try {
          await item.fn();
          console.log(`  ✓ ${item.title} (${Date.now() - startedAt}ms)`);
        } catch (error) {
          failed += 1;
          console.error(`  ✗ ${item.title}`);
          console.error(indent(error?.stack ?? String(error)));
        }
      }
      return { total: picked.length, failed };
    },
  };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function indent(text) {
  return text
    .split("\n")
    .map((line) => `      ${line}`)
    .join("\n");
}
