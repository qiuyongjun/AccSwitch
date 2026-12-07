#!/usr/bin/env node
/**
 * 探测 store 的**真实异步行为测试**（2026-12-07 评审 P2 的验收）。
 *
 * ## 为什么不写静态断言
 *
 * 「切区后旧区迟到的响应覆盖新状态、并把旧区轮询重新拉起来」是**时序**问题，
 * 文本扫描证明不了。本脚本用 Vite 把**真实的** `stores/gateway.ts` 打包到 Node 里
 * （只桩掉 `@/lib/api` 与 `@/lib/gateway`），再用可控的 Promise / 定时器精确制造：
 *
 * 1. 乱序响应：先发国内区、再发国际区；国际区先回、国内区后回 —— 后者必须被丢弃；
 * 2. 卸载后返回：`stopProbePolling()` 之后在飞响应不得写状态 / 不得重启轮询；
 * 3. 正常路径：当前作用域的 `running` 作业要写入对应 scope 并恰好排一个轮询；
 * 4. `startProbe` 在切区后才拿到结果 ⇒ 不得再拉旧作用域快照；
 * 5. 慢响应：轮询必须**等本轮响应完成**再排下一轮（链式 setTimeout）——
 *    固定间隔 + 慢响应会让所有结果都变成「迟到响应」被丢弃，含 `done`。
 *
 * 入口：`npm run check:probe-store`（已接进 `npm run build`）。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

/** 每个场景自控的探测响应（scope ⇒ resolve/reject）。 */
let pending = new Map();
let statusCalls = [];
let startResolve = null;

globalThis.__probeStatus = (scope) => {
  statusCalls.push(scope);
  return new Promise((resolve, reject) => {
    pending.set(scope, { resolve, reject });
  });
};
globalThis.__probeStart = (args) =>
  new Promise((resolve) => {
    startResolve = () => resolve({ started: true, total: 1, scope: args.scope });
  });
globalThis.__probeCancel = () => Promise.resolve(undefined);

function resetScenario() {
  pending = new Map();
  statusCalls = [];
  startResolve = null;
}

const result = await build({
  configFile: false,
  logLevel: "silent",
  resolve: {
    alias: [
      { find: /^@\/lib\/api$/, replacement: path.join(here, "api-stub.ts") },
      { find: /^@\/lib\/gateway$/, replacement: path.join(here, "gateway-stub.ts") },
      { find: /^@\//, replacement: path.join(repoRoot, "src") + "/" },
    ],
  },
  build: {
    write: false,
    minify: false,
    target: "node20",
    lib: {
      entry: path.join(here, "entry.ts"),
      formats: ["es"],
      fileName: "probe-store",
    },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});

const output = Array.isArray(result) ? result[0] : result;
const chunk = output.output.find((item) => item.type === "chunk");
assert.ok(chunk, "Vite 未产出 chunk");
const bundleUrl = `data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`;
await import(bundleUrl);

const store = globalThis.__probeStore;
assert.ok(store, "入口未暴露 __probeStore");

/**
 * 探测轮询是「响应完成后链式 `setTimeout`」⇒ 用可控队列替换全局定时器
 * （在 bundle 导入之后替换：Vite 构建本身可能用到真实定时器）。
 * 用例可精确控制「下一轮何时开始」，并断言慢响应期间不会并发发请求。
 */
let nextTimerId = 1;
const timers = new Map();
globalThis.setTimeout = (fn, ms) => {
  const id = nextTimerId++;
  timers.set(id, { fn, ms });
  return id;
};
globalThis.clearTimeout = (id) => {
  timers.delete(id);
};

/** 触发最近排队的轮询回调（store 每轮只保留一个）。 */
function fireLatestTimer() {
  const entries = [...timers.entries()];
  assert.ok(entries.length > 0, "没有排队的轮询定时器");
  const [id, timer] = entries.at(-1);
  timers.delete(id);
  timer.fn();
}

const snapshot = () => store.getState().probes;
const armed = () => timers.size;

// ── 初始：六个作用域各一格，全为 null ─────────────────────────────
assert.deepEqual(Object.keys(snapshot()).sort(), [
  "qoder-cn",
  "qoder-global",
  "trae-cn",
  "trae-global",
  "wb-cn",
  "wb-global",
]);

// ── ① 乱序响应：国内区迟到，不得覆盖国际区 / 不得重启旧区轮询 ──────
{
  resetScenario();
  const pCn = store.getState().refreshProbeStatus("wb-cn");
  const pGlobal = store.getState().refreshProbeStatus("wb-global");
  const armedBefore = armed();

  pending.get("wb-global").resolve({ phase: "done", cells: [] });
  await pGlobal;
  assert.equal(snapshot()["wb-global"].phase, "done");

  // 国内区的响应此刻才回来：它属于上一轮，必须被整个丢弃。
  pending.get("wb-cn").resolve({ phase: "running", cells: [] });
  await pCn;

  assert.equal(snapshot()["wb-cn"], null, "迟到响应不得写入旧作用域状态");
  assert.equal(snapshot()["wb-global"].phase, "done", "国际区状态不得被覆盖");
  assert.equal(armed(), armedBefore, "迟到响应不得重启旧区轮询");
}

// ── ② 卸载 / 切区：`stopProbePolling` 使在飞响应作废 ────────────────
{
  resetScenario();
  const inFlight = store.getState().refreshProbeStatus("wb-cn");
  const armedBefore = armed();
  store.getState().stopProbePolling();

  pending.get("wb-cn").resolve({ phase: "running", cells: [] });
  await inFlight;

  assert.equal(snapshot()["wb-cn"], null, "停止轮询后迟到的响应必须作废");
  assert.equal(armed(), armedBefore, "停止后不得再起轮询");
}

// ── ③ 正常路径：当前作用域 running ⇒ 写该格并恰好排一个轮询 ────────
{
  resetScenario();
  const armedBefore = armed();
  const run = store.getState().refreshProbeStatus("qoder-cn");
  pending.get("qoder-cn").resolve({ phase: "running", cells: [] });
  await run;

  assert.equal(snapshot()["qoder-cn"].phase, "running");
  assert.equal(snapshot()["wb-cn"], null, "不得写其它作用域");
  assert.equal(armed(), armedBefore + 1, "running 必须起且只起一个轮询");
}

// ── ④ `startProbe` 结果迟到：不得再拉旧作用域快照 ────────────────────
{
  resetScenario();
  const started = store.getState().startProbe({ scope: "trae-cn", adopt: false });
  store.getState().stopProbePolling(); // 模拟期间切区 / 卸载
  startResolve();
  await started;

  assert.deepEqual(statusCalls, [], "切区后不得再拉旧作用域的探测快照");
}

// ── ⑤ 慢响应：本轮完成前不并发下一轮，且 done 必须被消费 ────────────
{
  resetScenario();
  const armedBefore = armed();
  const run = store.getState().refreshProbeStatus("wb-global");
  assert.equal(statusCalls.length, 1, "同一时刻只允许一个在途请求");

  pending.get("wb-global").resolve({ phase: "running", cells: [] });
  await run;
  assert.equal(armed(), armedBefore + 1, "running 响应返回后才排下一轮");
  assert.equal(statusCalls.length, 1, "定时器触发前不得再发请求（慢响应不再叠请求）");

  fireLatestTimer();
  assert.equal(statusCalls.length, 2, "定时器触发后才发下一轮请求");

  pending.get("wb-global").resolve({ phase: "done", cells: [] });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(snapshot()["wb-global"].phase, "done", "慢响应轮次的 done 必须被消费");
  assert.equal(armed(), armedBefore, "done 之后不得再排轮询");
}

console.log("probe-store: 5 组异步场景全部通过");
