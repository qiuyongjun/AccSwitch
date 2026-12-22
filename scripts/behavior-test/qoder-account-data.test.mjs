/**
 * `qoder-account-data` 的行为基线（E05）。
 *
 * ## 为什么这些性质只能靠时序测
 *
 * 控制器要守的四条语义没有一条是「看源码就能确认」的：
 *
 * 1. 本地程序位**不等待**慢额度（分层落地）；
 * 2. 单路失败**保留旧值**，且不刷新该路的新鲜窗口（失败不被缓存）；另一路窗口独立推进；
 * 3. 额度走统一积分 TTL（15 分钟）、签到保留 30 秒短窗口，两条窗口互不牵连；
 * 4. `force` 绕窗口、非 `force` 命中窗口时**一个请求都不发**；
 * 5. 旧响应不得覆盖新结果（按作用域序号）。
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
    onCheckinWindowHit: () => {
      log.skipped += 1;
      callbacks.onCheckinWindowHit?.();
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

suite.scenario("单路失败保留旧值，且不刷新该路的新鲜窗口（另一路独立推进）", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  let now = 0;
  let creditsFail = false;
  let creditCalls = 0;
  let checkinCalls = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    checkinFreshMs: 100,
    creditsFreshMs: 100,
    now: () => now,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async () => {
        creditCalls += 1;
        if (creditsFail) throw new Error("upstream 502");
        return { accounts: [{ uid: "a1", ok: true, remaining: 7 }] };
      },
      loadCheckin: async () => {
        checkinCalls += 1;
        return { accounts: [], unavailable: false };
      },
    },
  });

  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1);
  assert.equal(checkinCalls, 1);
  assert.equal(controller.peek("qoder-cn").credits.a1.remaining, 7);

  // 窗口内：一个请求都不发，只回调「已尝试」。
  now = 50;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1, "窗口内不得重发");
  assert.equal(checkinCalls, 1, "窗口内不得重发");
  assert.equal(log.skipped, 1, "签到窗口命中要回调 onCheckinWindowHit");

  // 窗口外 + 额度失败：快照保留旧值，且**不**刷新该路的窗口（签到成功则推进自己的）。
  now = 150;
  creditsFail = true;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 2);
  assert.equal(checkinCalls, 2);
  assert.equal(
    controller.peek("qoder-cn").credits.a1.remaining,
    7,
    "失败必须保留旧值（清空会把「暂时取不到」显示成「没有额度」）",
  );

  // 若失败刷新了额度窗口，这一步会被跳过；必须仍然真的发额度请求。
  // 签到在 t=150 成功过、窗口（100ms）内不得重取 —— 两条窗口互不牵连。
  now = 160;
  creditsFail = false;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 3, "额度失败不得推进额度窗口，下次仍要重试");
  assert.equal(checkinCalls, 2, "签到窗口还新鲜，不应跟着额度一起重取");
});

suite.scenario("额度与签到各用各的新鲜窗口（额度统一 TTL / 签到 30 秒）", async () => {
  const mod = await loadController();
  assert.equal(mod.QODER_CHECKIN_FRESH_MS, 30_000, "签到短窗口应为 30 秒");
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();

  let now = 0;
  let creditCalls = 0;
  let checkinCalls = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    now: () => now,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async () => {
        creditCalls += 1;
        return { accounts: [{ uid: "a1", ok: true, remaining: creditCalls }] };
      },
      loadCheckin: async () => {
        checkinCalls += 1;
        return { accounts: [{ uid: "a1", ok: true }], unavailable: false };
      },
    },
  });

  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1);
  assert.equal(checkinCalls, 1);

  // 31 秒后：签到过期、额度仍在统一 TTL（15 分钟）内 ⇒ 只重取签到。
  now = 31_000;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1, "额度在统一 TTL 内不得重取上游");
  assert.equal(checkinCalls, 2, "签到 30 秒窗口过期应重取");
  assert.equal(log.skipped, 0, "签到真的重取了，不是窗口命中");

  // 同一时刻再进页面：两条窗口都命中 ⇒ 一个请求都不发，签到算「已尝试」。
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1);
  assert.equal(checkinCalls, 2);
  assert.equal(log.skipped, 1, "两条窗口都命中才回调 onCheckinWindowHit");

  // 超过 15 分钟：额度过期、签到也过期 ⇒ 两路都重取。
  now = 15 * 60 * 1000 + 1;
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 2, "额度超过统一 TTL 应重取上游");
  assert.equal(checkinCalls, 3);
  assert.equal(controller.peek("qoder-cn").credits.a1.remaining, 2);
});

suite.scenario("force 绕过新鲜窗口", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { log, callbacks } = probe();
  let calls = 0;
  const forceFlags = [];

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async (_scope, options) => {
        forceFlags.push(options?.force === true);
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
  assert.deepEqual(
    forceFlags,
    [false, true],
    "force 必须透传给额度 loader —— 共享缓存不能把强制回读当普通读取吞掉",
  );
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

suite.scenario("invalidate 同时清空额度与签到的新鲜窗口", async () => {
  const mod = await loadController();
  const store = mod.createQoderEnrichmentStore();
  const { callbacks } = probe();
  let creditCalls = 0;
  let checkinCalls = 0;

  const controller = mod.createQoderAccountData({
    store,
    callbacks,
    checkinFreshMs: 60_000,
    creditsFreshMs: 60_000,
    now: () => 1_000,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async () => {
        creditCalls += 1;
        return { accounts: [{ uid: "a1", ok: true, remaining: creditCalls }] };
      },
      loadCheckin: async () => {
        checkinCalls += 1;
        return { accounts: [{ uid: "a1", ok: true }], unavailable: false };
      },
    },
  });

  await controller.load("qoder-cn");
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 1, "基线：窗口内命中缓存");
  assert.equal(checkinCalls, 1, "基线：窗口内命中缓存");

  controller.invalidate("qoder-cn");
  await controller.load("qoder-cn");
  assert.equal(creditCalls, 2, "invalidate 后额度窗口不得再判定为新鲜");
  assert.equal(checkinCalls, 2, "invalidate 后签到窗口也不得再判定为新鲜");
});

suite.scenario("primeQoderCreditsFor：积分页整区读数反向同步进账号页快照", async () => {
  const mod = await loadController();
  assert.equal(
    typeof mod.primeQoderCreditsFor,
    "function",
    "未导出 primeQoderCreditsFor",
  );
  const { callbacks } = probe();
  let creditCalls = 0;
  let checkinCalls = 0;

  mod.primeQoderCreditsFor("qoder-cn", {
    a1: { uid: "a1", ok: true, remaining: 88 },
  });
  /* 不传 store ⇒ 走默认 store（与积分页写回的是同一份模块级快照）。 */
  const controller = mod.createQoderAccountData({
    callbacks,
    loaders: {
      loadPrograms: async () => ({ programs: [] }),
      loadCredits: async () => {
        creditCalls += 1;
        return { accounts: [{ uid: "a1", ok: true, remaining: 1 }] };
      },
      loadCheckin: async () => {
        checkinCalls += 1;
        return { accounts: [{ uid: "a1", ok: true }], unavailable: false };
      },
    },
  });

  await controller.load("qoder-cn");
  assert.equal(creditCalls, 0, "积分页已同步额度且仍在统一 TTL 内，不得再打一轮上游");
  assert.equal(checkinCalls, 1, "签到没有同步时间戳，仍按 30 秒窗口重取");
  assert.equal(
    controller.peek("qoder-cn").credits.a1.remaining,
    88,
    "预置的额度读数必须保留在快照里（不能被旧值覆盖）",
  );
});

export default suite;
