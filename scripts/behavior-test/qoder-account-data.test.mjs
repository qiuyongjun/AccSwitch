/**
 * `qoder-account-data` 的行为基线（E05）。
 *
 * ## 为什么这些性质只能靠时序测
 *
 * 控制器要守的四条语义没有一条是「看源码就能确认」的：
 *
 * 1. 本地程序位**不等待**慢额度（分层落地）；
 * 2. 单路失败**保留旧值**，且不刷新新鲜窗口（失败不被缓存 30 秒）；
 * 3. `force` 绕窗口、非 `force` 命中窗口时**一个请求都不发**；
 * 4. 旧响应不得覆盖新结果（按作用域序号）。
 *
 * 用假 loader + 可控 Promise + 注入时钟精确制造这些交错，不真实等待。
 */
import { assert, createSuite, deferred, flush, loadModule } from "./support.mjs";

const suite = createSuite("qoder-account-data");

async function loadController() {
  const module = await loadModule({ entry: "@/lib/qoder-account-data" });
  assert.equal(typeof module.createQoderAccountData, "function", "未导出 createQoderAccountData");
  assert.equal(
    typeof module.createQoderEnrichmentStore,
    "function",
    "未导出 createQoderEnrichmentStore",
  );
  return module;
}

/** 一组记录回调的探针。 */
function probe(callbacks = {}) {
  const log = { programs: [], credits: [], checkin: [], loading: [], skipped: 0, checkinFailed: 0 };
  const wrapped = {
    onPrograms: (programs) => {
      log.programs.push(programs);
      callbacks.onPrograms?.(programs);
    },
    onCredits: (rows) => {
      log.credits.push(rows);
      callbacks.onCredits?.(rows);
    },
    onCheckin: (rows, unavailable) => {
      log.checkin.push({ rows, unavailable });
      callbacks.onCheckin?.(rows, unavailable);
    },
    onCheckinFailed: () => {
      log.checkinFailed += 1;
      callbacks.onCheckinFailed?.();
    },
    onFreshSkipped: () => {
      log.skipped += 1;
      callbacks.onFreshSkipped?.();
    },
    onLoadingChange: (loading) => {
      log.loading.push(loading);
      callbacks.onLoadingChange?.(loading);
    },
  };
  return { log, callbacks: wrapped };
}

suite.scenario("三路并行：本地程序位先落地，不等待慢额度", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  const creditsGate = deferred();
  const checkinGate = deferred();
  let creditCalls = 0;
  let checkinCalls = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    loaders: {
      loadPrograms: async () => ({ programs: [{ id: "ide", running: false }] }),
      loadCredits: () => {
        creditCalls += 1;
        return creditsGate.promise;
      },
      loadCheckin: () => {
        checkinCalls += 1;
        return checkinGate.promise;
      },
    },
  });

  const running = controller.load("qoder-cn");
  await flush();

  assert.equal(log.programs.length, 1, "程序位应已落地");
  assert.equal(log.credits.length, 0, "额度未返回时不得写状态");
  assert.equal(log.loading.at(-1), true, "三路未齐时仍算「正在同步」");
  assert.equal(creditCalls, 1, "三路应并行发出，不是串行");
  assert.equal(checkinCalls, 1);

  creditsGate.resolve({ accounts: [{ uid: "a1", ok: true }] });
  await flush();
  assert.equal(log.credits.length, 1);
  assert.deepEqual(log.credits[0].a1, { uid: "a1", ok: true });
  assert.equal(log.checkin.length, 0, "签到未返回时不得写状态");

  checkinGate.resolve({ accounts: [{ uid: "a1", ok: true }], unavailable: false });
  await running;

  assert.equal(log.checkin.length, 1);
  assert.equal(log.loading.at(-1), false, "三路齐了才收尾");
  const snapshot = controller.peek("qoder-cn");
  assert.deepEqual(
    snapshot,
    {
      credits: { a1: { uid: "a1", ok: true } },
      checkinRows: { a1: { uid: "a1", ok: true } },
      checkinUnavailable: false,
      programs: [{ id: "ide", running: false }],
    },
    "三路结果应整批写进快照",
  );
});

suite.scenario("单路失败保留旧值，且不刷新新鲜窗口", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  let now = 0;
  let creditsFail = false;
  let creditCalls = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    freshMs: 100,
    now: () => now,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async () => {
        creditCalls += 1;
        if (creditsFail) throw new Error("upstream 502");
        return { accounts: [{ uid: "a1", ok: true, remaining: 7 }] };
      },
      loadCheckin: async () => ({ accounts: [], unavailable: false }),
    },
  });

  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1);
  assert.equal(controller.peek("qoder-cn").credits.a1.remaining, 7);

  // 窗口内：一个请求都不发，只回调「已尝试」。
  now = 50;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1, "30s 窗口内不得重发");
  assert.equal(log.skipped, 1, "命中窗口要回调 onFreshSkipped");

  // 窗口外 + 额度失败：快照保留旧值，且**不**刷新窗口。
  now = 150;
  creditsFail = true;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 2);
  assert.equal(
    controller.peek("qoder-cn").credits.a1.remaining,
    7,
    "失败必须保留旧值（清空会把「暂时取不到」显示成「没有额度」）",
  );

  // 若失败刷新了窗口，这一步会被跳过；必须仍然真的发请求。
  now = 160;
  creditsFail = false;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 3, "失败不得把窗口续到 30 秒，下次仍要重试");
});

suite.scenario("force 绕过新鲜窗口", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();
  let calls = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    freshMs: 60_000,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async () => {
        calls += 1;
        return { accounts: [{ uid: "a1", ok: true, remaining: calls }] };
      },
      loadCheckin: async () => ({ accounts: [], unavailable: false }),
    },
  });

  await controller.load("qoder-cn");
  await controller.load("qoder-cn");
  assert.equal(calls, 1, "非 force 应命中窗口");

  await controller.load("qoder-cn", { force: true });
  assert.equal(calls, 2, "force 必须绕窗口（变更操作后要拿到新值）");
  assert.equal(controller.peek("qoder-cn").credits.a1.remaining, 2);
  assert.equal(log.skipped, 1);
});

suite.scenario("按作用域隔离：A 区的快照不得出现在 B 区", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    loaders: {
      loadPrograms: async (scope) => ({ programs: [{ id: scope }] }),
      loadCredits: async (scope) => ({
        accounts: [{ uid: `${scope}-a1`, ok: true }],
      }),
      loadCheckin: async () => ({ accounts: [], unavailable: false }),
    },
  });

  await controller.load("qoder-cn");
  await controller.load("qoder-global");

  assert.deepEqual(Object.keys(controller.peek("qoder-cn").credits), ["qoder-cn-a1"]);
  assert.deepEqual(Object.keys(controller.peek("qoder-global").credits), ["qoder-global-a1"]);
  assert.deepEqual(controller.peek("qoder-cn").programs, [{ id: "qoder-cn" }]);
  assert.equal(log.credits.length, 2, "两次读取各自回调一次");
});

suite.scenario("旧响应不覆盖新结果：被取代的批次连回调都不发", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  const firstGate = deferred();
  const secondGate = deferred();
  let round = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: () => {
        round += 1;
        return round === 1 ? firstGate.promise : secondGate.promise;
      },
      loadCheckin: async () => ({ accounts: [], unavailable: false }),
    },
  });

  const first = controller.load("qoder-cn");
  await flush();
  const second = controller.load("qoder-cn");
  await flush();

  secondGate.resolve({ accounts: [{ uid: "a1", ok: true, remaining: 2 }] });
  await second;

  firstGate.resolve({ accounts: [{ uid: "a1", ok: true, remaining: 1 }] });
  await first;

  assert.equal(log.credits.length, 1, "被取代的批次不得回调");
  assert.equal(
    controller.peek("qoder-cn").credits.a1.remaining,
    2,
    "缓存必须保留后发请求的结果",
  );
  assert.equal(log.loading.at(-1), false, "旧批次收尾不得把新批次的同步指示留在 true");
});

suite.scenario("dispose 后回调与快照全部静默", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  const gate = deferred();
  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    loaders: {
      loadPrograms: async () => ({ programs: [{ id: "ide" }] }),
      loadCredits: () => gate.promise,
      loadCheckin: async () => ({ accounts: [], unavailable: false }),
    },
  });

  const running = controller.load("qoder-cn");
  await flush();
  controller.dispose();
  gate.resolve({ accounts: [{ uid: "a1", ok: true }] });
  await running;

  assert.equal(log.credits.length, 0, "dispose 后在途结果不得写状态");
  assert.equal(controller.peek("qoder-cn"), undefined, "dispose 后不得再落快照");
  assert.equal(log.loading.includes(false), false, "dispose 后不再收尾");
});

export default suite;
