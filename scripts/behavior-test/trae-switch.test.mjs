/** Trae 切换准备的真实异步行为：查询可用现场，确认前不操作客户端。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, createClock, createSuite, deferred, flush, loadModule } from "./support.mjs";

const suite = createSuite("trae-switch");
const userId = "target";
const variant = "trae";

/** 隔离默认 API，任何漏用注入查询的操作都会失败，不能触及真实账号。 */
async function loadPrepare() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-switch-trae-api-"));
  const apiStub = path.join(workDir, "api.mjs");
  fs.writeFileSync(apiStub, `
    const unexpected = () => { throw new Error("切换准备不得调用未注入的 API"); };
    export const traeSwitchPreflight = unexpected;
    export const traeLoginReadiness = unexpected;
    export const traeSwitchAccount = unexpected;
    export const traeSaveCurrentLogin = unexpected;
    export const traeLaunchClient = unexpected;
  `, "utf8");
  try {
    const module = await loadModule({ entry: "@/lib/trae-switch", stubs: { "@/lib/api": apiStub } });
    assert.equal(typeof module.prepareTraeSwitch, "function", "未导出 prepareTraeSwitch");
    return module.prepareTraeSwitch;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** 查询结果保留时间字段，确认正常分支不会丢掉过期快照的提示材料。 */
function preflight(state = "current") {
  return {
    state,
    snapshotExpiredAt: 1_930_000_000,
    accountExpiredAt: 1_940_000_000,
    snapshotSavedAt: "2026-12-10 12:00",
    accountUpdatedAt: "2026-12-11T08:00:00",
  };
}

/** 半份现场带上已登录标记，防止把 uid 出现或可采集误判成可直接补存。 */
function readiness(overrides = {}) {
  return {
    userId,
    verdict: "live_client",
    reason: "测试现场",
    hasSnapshot: false,
    clientLoggedIn: true,
    clientStateComplete: false,
    canCaptureHere: true,
    ...overrides,
  };
}

/** 记录实际查询参数及写动作；未知调用直接报错。 */
function queryProbe({ snapshot = preflight(), live = readiness(), readPreflight, readReadiness } = {}) {
  const calls = { preflight: [], readiness: [], writes: 0 };
  const queries = {
    traeSwitchPreflight: (...args) => {
      calls.preflight.push(args);
      return readPreflight ? readPreflight() : Promise.resolve(snapshot);
    },
    traeLoginReadiness: (...args) => {
      calls.readiness.push(args);
      return readReadiness ? readReadiness() : Promise.resolve(live);
    },
    traeSwitchAccount: () => {
      calls.writes += 1;
      throw new Error("确认前不能切换账号");
    },
  };
  return { queries, calls };
}

suite.scenario("正常快照保留预检结果，不读取现场也不重建", async () => {
  const prepare = await loadPrepare();
  const snapshot = preflight();
  const { queries, calls } = queryProbe({ snapshot });
  const result = await prepare(userId, variant, queries);
  assert.deepEqual(result, { preflight: snapshot, rebuildMissingSnapshot: false, canSaveLiveState: false });
  assert.deepEqual(calls.preflight, [[userId, variant]]);
  assert.deepEqual(calls.readiness, []);
  assert.equal(calls.writes, 0);
});

suite.scenario("较新、过期、不同源或无法确认的快照继续走原确认，不触发重建", async () => {
  const prepare = await loadPrepare();
  for (const state of ["newer", "stale", "divergent", "unverifiable"]) {
    const snapshot = preflight(state);
    const { queries, calls } = queryProbe({ snapshot });
    assert.deepEqual(await prepare(userId, variant, queries), {
      preflight: snapshot,
      rebuildMissingSnapshot: false,
      canSaveLiveState: false,
    }, state);
    assert.equal(calls.readiness.length, 0, `${state} 不应读取现场`);
    assert.equal(calls.writes, 0);
  }
});

suite.scenario("缺快照但目标现场完整时直接补存，只读取一次现场", async () => {
  const prepare = await loadPrepare();
  const snapshot = preflight("missing");
  const { queries, calls } = queryProbe({ snapshot, live: readiness({ clientStateComplete: true }) });
  assert.deepEqual(await prepare(userId, variant, queries), {
    preflight: snapshot,
    rebuildMissingSnapshot: false,
    canSaveLiveState: true,
  });
  assert.deepEqual(calls.readiness, [[userId, variant]]);
  assert.equal(calls.writes, 0, "准备阶段只判定，补存由用户确认后的后端执行");
});

suite.scenario("预检后已有目标快照时直接切换，已有快照不等于可补存新现场", async () => {
  const prepare = await loadPrepare();
  const snapshot = preflight("missing");
  const { queries, calls } = queryProbe({ snapshot, live: readiness({ hasSnapshot: true }) });
  assert.deepEqual(await prepare(userId, variant, queries), {
    preflight: snapshot,
    rebuildMissingSnapshot: false,
    canSaveLiveState: false,
  });
  assert.equal(calls.readiness.length, 1);
  assert.equal(calls.writes, 0);
});

suite.scenario("只有已登录标记的半份现场仍需确认重建", async () => {
  const prepare = await loadPrepare();
  const snapshot = preflight("missing");
  const { queries, calls } = queryProbe({ snapshot });
  assert.deepEqual(await prepare(userId, variant, queries), {
    preflight: snapshot,
    rebuildMissingSnapshot: true,
    canSaveLiveState: false,
  });
  assert.equal(calls.readiness.length, 1);
  assert.equal(calls.writes, 0);
});

suite.scenario("其它账号的完整现场和快照不能替代目标账号，仍需确认重建", async () => {
  const prepare = await loadPrepare();
  const snapshot = preflight("missing");
  const { queries, calls } = queryProbe({
    snapshot,
    live: readiness({ userId: "other", hasSnapshot: true, clientStateComplete: true }),
  });
  assert.deepEqual(await prepare(userId, variant, queries), {
    preflight: snapshot,
    rebuildMissingSnapshot: true,
    canSaveLiveState: false,
  });
  assert.equal(calls.writes, 0);
});

suite.scenario("现场读取失败仍保留重建确认，不假装已有可补存现场", async () => {
  const prepare = await loadPrepare();
  const snapshot = preflight("missing");
  const { queries, calls } = queryProbe({
    snapshot,
    readReadiness: async () => { throw new Error("登录态暂时读不到"); },
  });
  assert.deepEqual(await prepare(userId, variant, queries), {
    preflight: snapshot,
    rebuildMissingSnapshot: true,
    canSaveLiveState: false,
  });
  assert.equal(calls.readiness.length, 1);
  assert.equal(calls.writes, 0);
});

suite.scenario("预检失败保留原切换路径，不额外读取现场或开启重建", async () => {
  const prepare = await loadPrepare();
  const { queries, calls } = queryProbe({
    readPreflight: async () => { throw new Error("预检不可用"); },
  });
  assert.deepEqual(await prepare(userId, variant, queries), {
    preflight: null,
    rebuildMissingSnapshot: false,
    canSaveLiveState: false,
  });
  assert.equal(calls.preflight.length, 1);
  assert.equal(calls.readiness.length, 0);
  assert.equal(calls.writes, 0);
});

suite.scenario("慢查询按预检和现场顺序等待，确认前没有写动作或自动重试", async () => {
  const prepare = await loadPrepare();
  const snapshotGate = deferred();
  const liveGate = deferred();
  const { queries, calls } = queryProbe({
    readPreflight: () => snapshotGate.promise,
    readReadiness: () => liveGate.promise,
  });
  const clock = createClock();
  let settled = false;
  try {
    const running = prepare(userId, variant, queries).then((result) => {
      settled = true;
      return result;
    });
    await flush();
    assert.equal(calls.preflight.length, 1);
    assert.equal(calls.readiness.length, 0, "预检未返回时不读取现场");
    assert.equal(settled, false);
    assert.equal(calls.writes, 0);

    const snapshot = preflight("missing");
    snapshotGate.resolve(snapshot);
    await flush();
    assert.deepEqual(calls.readiness, [[userId, variant]]);
    assert.equal(settled, false, "应等现场读取后才形成确认方案");
    assert.equal(calls.writes, 0);
    assert.equal(clock.pending(), 0, "准备阶段不启动轮询或倒计时");

    liveGate.resolve(readiness());
    assert.deepEqual(await running, {
      preflight: snapshot,
      rebuildMissingSnapshot: true,
      canSaveLiveState: false,
    });
    await flush();
    assert.equal(calls.preflight.length, 1);
    assert.equal(calls.readiness.length, 1, "读取结束后不自动重试");
    assert.equal(calls.writes, 0, "方案形成后仍需用户确认才能写入");
    assert.equal(clock.pending(), 0);
  } finally {
    clock.restore();
  }
});

export default suite;
