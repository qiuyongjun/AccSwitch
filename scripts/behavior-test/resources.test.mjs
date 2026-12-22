/**
 * `stores/resources.ts` 的行为基线（E01）。
 *
 * ## 为什么要测这个模块
 *
 * 它是账号页「切走再切回不闪骨架」的底座，三条性质都只在**时序**上成立：
 *
 * 1. 同键在飞请求**复用一个 Promise** —— 重挂载（含 StrictMode 双调用）不会发两轮；
 * 2. `force` 刷新按**序号**判过期 —— 更早发出、更晚返回的旧请求不得覆盖新结果；
 * 3. 失败**保留旧快照** —— 界面继续显示上次成功的数据，而不是退回空态。
 *
 * 任一被破坏，症状都是用户可见的（请求翻倍 / 点完签到又变回旧积分 / 网络抖动整页空白），
 * 但类型检查与静态扫描都发现不了。这里用可控 Promise 精确制造乱序。
 */
import { assert, createSuite, deferred, loadModule } from "./support.mjs";

const suite = createSuite("resources");

/**
 * 每个场景重新加载一次模块。
 *
 * `inFlight` / `seqOf` / `entries` 都是模块级状态：复用实例会让上一条场景的
 * 在飞标记与序号漏进下一条，造出与生产无关的假绿或假红。
 */
async function freshStore() {
  const module = await loadModule({ entry: "@/stores/resources" });
  // zustand 的 `create()` 返回一个 hook 函数，状态读写挂在它的静态方法上。
  assert.equal(typeof module.useResourceStore, "function", "未导出 useResourceStore");
  return module.useResourceStore;
}

suite.scenario("同键读取复用在途请求，loader 只执行一次", async () => {
  const store = await freshStore();
  const gate = deferred();
  let calls = 0;
  const loader = () => {
    calls += 1;
    return gate.promise;
  };

  const first = store.getState().load("scope:a", loader);
  const second = store.getState().load("scope:a", loader);

  gate.resolve({ accounts: 3 });
  const [a, b] = await Promise.all([first, second]);

  assert.equal(calls, 1, "同键在飞请求必须复用，不能发第二轮");
  assert.deepEqual(a, b, "两次调用必须拿到同一份结果");
  assert.deepEqual(
    store.getState().entries["scope:a"].value,
    { accounts: 3 },
    "快照应写成 loader 的返回值",
  );
  assert.equal(store.getState().entries["scope:a"].pending, false);
});

suite.scenario("强制刷新：迟到的旧响应不得覆盖后发结果", async () => {
  const store = await freshStore();
  const slow = deferred();
  const fast = deferred();

  // 先发的请求慢、后发的请求快 —— 这正是「点完签到立刻又点刷新」的真实时序。
  const older = store.getState().load("scope:b", () => slow.promise, { force: true });
  const newer = store.getState().load("scope:b", () => fast.promise, { force: true });

  fast.resolve("new-value");
  const newerResult = await newer;

  slow.resolve("stale-value");
  const olderResult = await older;

  assert.equal(newerResult.ok, true, "后发请求应写入并回报成功");
  assert.equal(olderResult.ok, false, "旧请求不得回报成功");
  assert.equal(olderResult.superseded, true, "旧请求必须被标记为已取代");

  const entry = store.getState().entries["scope:b"];
  assert.equal(entry.value, "new-value", "缓存必须保留后发请求的结果");
  assert.equal(entry.pending, false, "旧请求收尾不得把 pending 留在 true");
});

suite.scenario("读取失败保留已有快照，并清掉在飞标记", async () => {
  const store = await freshStore();
  await store.getState().load("scope:c", async () => ({ accounts: ["a1"] }));

  const result = await store.getState().load(
    "scope:c",
    async () => {
      throw new Error("upstream 502");
    },
    { force: true },
  );

  const entry = store.getState().entries["scope:c"];
  assert.equal(result.ok, false);
  assert.equal(result.superseded, false, "自身失败不是「被取代」");
  assert.deepEqual(
    entry.value,
    { accounts: ["a1"] },
    "失败必须保留旧值：退回空态比显示旧数据更糟",
  );
  assert.ok(entry.error instanceof Error, "原始错误应写进条目，供上层格式化");
  assert.equal(entry.pending, false);
});

suite.scenario("freshMs 窗口内不发请求，force 仍然照发", async () => {
  const store = await freshStore();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return calls;
  };

  await store.getState().load("scope:d", loader, { freshMs: 60_000 });
  await store.getState().load("scope:d", loader, { freshMs: 60_000 });
  assert.equal(calls, 1, "窗口内已有值时应连请求都不发");

  await store.getState().load("scope:d", loader, { freshMs: 60_000, force: true });
  assert.equal(calls, 2, "force 必须绕过新鲜窗口");
});

suite.scenario("freshMs 命中有效快照时清掉上次刷新失败的错误", async () => {
  const store = await freshStore();
  await store.getState().load("scope:f", async () => ({ remaining: 42 }), { freshMs: 60_000 });
  await store
    .getState()
    .load(
      "scope:f",
      async () => {
        throw new Error("upstream 502");
      },
      { force: true },
    );
  assert.ok(store.getState().entries["scope:f"].error instanceof Error, "失败应暂存错误");

  const result = await store.getState().load(
    "scope:f",
    async () => {
      throw new Error("窗口内不应发请求");
    },
    { freshMs: 60_000 },
  );
  assert.equal(result.ok, true, "窗口内复用缓存应回报成功");
  assert.equal(store.getState().entries["scope:f"].error, null, "旧错误必须清除，页面才能显示缓存");
  assert.deepEqual(store.getState().entries["scope:f"].value, { remaining: 42 });
});

suite.scenario("patch 只改值，不改校验时刻；undefined 不改动", async () => {
  const store = await freshStore();
  await store.getState().load("scope:e", async () => ({ count: 1 }));

  const before = store.getState().entries["scope:e"].at;
  store.getState().patch("scope:e", (current) => ({ ...current, count: 10 }));
  assert.equal(store.getState().entries["scope:e"].value.count, 10);
  assert.equal(
    store.getState().entries["scope:e"].at,
    before,
    "at 表达「上次校验时刻」，乐观更新不得改它",
  );

  store.getState().patch("scope:e", () => undefined);
  assert.equal(
    store.getState().entries["scope:e"].value.count,
    10,
    "updater 返回 undefined 表示「不改」，不得清空快照",
  );
});

suite.scenario("put 写入共享快照并让更早的在飞请求作废", async () => {
  const store = await freshStore();
  const slow = deferred();
  const older = store.getState().load("scope:p", () => slow.promise, { force: true });

  store.getState().put("scope:p", { accounts: ["fresh"] });
  const entry = store.getState().entries["scope:p"];
  assert.deepEqual(entry.value, { accounts: ["fresh"] }, "put 必须写入传入的快照");
  assert.equal(entry.pending, false, "put 写入的是已完成快照，不得停在 pending");
  assert.equal(entry.error, null, "put 成功后旧错误必须清掉");
  assert.ok(Date.now() - entry.at < 1000, "put 必须刷新校验时刻（freshMs 判据）");

  slow.resolve({ accounts: ["stale"] });
  const olderResult = await older;
  assert.equal(olderResult.superseded, true, "put 之后更早的在飞请求应被取代");
  assert.equal(olderResult.ok, false, "被取代的旧请求不得回报成功");
  assert.deepEqual(
    store.getState().entries["scope:p"].value,
    { accounts: ["fresh"] },
    "晚到的旧响应不得覆盖 put 的新快照",
  );
  assert.equal(store.getState().entries["scope:p"].pending, false);
});

suite.scenario("invalidate 作废快照：window 内也重新取数，在飞旧请求不落盘", async () => {
  const store = await freshStore();
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return { v: calls };
  };

  await store.getState().load("scope:i", loader, { freshMs: 60_000 });
  await store.getState().load("scope:i", loader, { freshMs: 60_000 });
  assert.equal(calls, 1, "基线：窗口内已有值时不发请求");

  store.getState().invalidate("scope:i");
  assert.equal(store.getState().entries["scope:i"], undefined, "invalidate 必须删掉条目");

  await store.getState().load("scope:i", loader, { freshMs: 60_000 });
  assert.equal(calls, 2, "invalidate 后即使仍在 freshMs 窗口内也必须重新取数");
  assert.deepEqual(store.getState().entries["scope:i"].value, { v: 2 });

  const slow = deferred();
  const pending = store.getState().load("scope:i", () => slow.promise, { force: true });
  store.getState().invalidate("scope:i");
  slow.resolve({ v: 3 });
  const result = await pending;
  assert.equal(result.superseded, true, "作废时在飞的旧请求应被取代");
  assert.equal(
    store.getState().entries["scope:i"],
    undefined,
    "作废后旧请求不得把条目又写回来",
  );
});

export default suite;
