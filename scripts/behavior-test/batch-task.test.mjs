/**
 * 批量任务控制器的行为基线（E03）。
 *
 * ## 为什么必须测时序
 *
 * 控制器要守住的三条性质都只在**并发交错**时成立，静态扫描看不见：
 *
 * 1. 并发上限来自执行器，控制器不得把它放大（重复建池 = 打爆上游限频）；
 * 2. 取消只拦**尚未开始**的项，已取号的请求跑完且结果保留（否则重试会重复执行）；
 * 3. 旧批次收尾**不得**清掉新批次的进度（进度条突然消失的真实成因）。
 *
 * 用可控 Promise 精确制造「谁先完成」，用可控时钟验证 150ms 间隔，不真实等待。
 */
import { assert, createClock, createSuite, deferred, flush, loadModule } from "./support.mjs";

const suite = createSuite("batch-task");

async function loadController() {
  const module = await loadModule({ entry: "@/lib/batch-task" });
  assert.equal(typeof module.createBatchTaskController, "function", "未导出 createBatchTaskController");
  return module.createBatchTaskController;
}

suite.scenario("并发上限与结果顺序：2 个 worker、同序同长", async () => {
  const create = await loadController();
  const progress = [];
  const controller = create({
    concurrency: 2,
    gapMs: 0,
    onProgress: (next) => progress.push(next),
  });

  const gates = new Map([1, 2, 3, 4].map((item) => [item, deferred()]));
  const started = [];
  let inFlight = 0;
  let peak = 0;

  const run = controller.run([1, 2, 3, 4], async (item) => {
    started.push(item);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await gates.get(item).promise;
    inFlight -= 1;
    return item * 10;
  });

  await flush();
  assert.deepEqual(started, [1, 2], "并发 2 时应恰好启动 2 项");

  gates.get(2).resolve();
  await flush();
  assert.deepEqual(started, [1, 2, 3], "完成一项后应立即补位，而不是等整批");

  gates.get(1).resolve();
  gates.get(3).resolve();
  await flush();
  gates.get(4).resolve();

  assert.deepEqual(await run, [10, 20, 30, 40], "结果必须与入参同序同长");
  assert.equal(peak, 2, "任何时刻在途 worker 不得超过上限");

  assert.deepEqual(progress[0], { done: 0, total: 4 }, "开跑先写 0/N");
  assert.equal(progress.at(-1), null, "收尾必须把进度清空");
  assert.deepEqual(
    progress.filter(Boolean).map((item) => item.done),
    [0, 1, 2, 3, 4],
    "进度必须单调 +1，且不跳号",
  );
});

suite.scenario("取消只拦尚未开始的项，在途结果保留", async () => {
  const create = await loadController();
  const controller = create({ concurrency: 1, gapMs: 0 });

  const gates = [deferred(), deferred()];
  const started = [];
  const run = controller.run([1, 2, 3], async (item) => {
    started.push(item);
    await gates[item - 1].promise;
    return item;
  });

  await flush();
  assert.deepEqual(started, [1], "并发 1 时只应启动第一项");

  controller.cancel();
  gates[0].resolve();

  assert.deepEqual(
    await run,
    [1, undefined, undefined],
    "在途项的结果必须保留（请求已产生副作用），未开始项才是 undefined",
  );
  assert.deepEqual(started, [1], "取消后不得再启动新项");
});

suite.scenario("旧批次收尾不清掉新批次进度", async () => {
  const create = await loadController();
  const progress = [];
  const controller = create({
    concurrency: 1,
    gapMs: 0,
    onProgress: (next) => progress.push(next),
  });

  const firstGate = deferred();
  const first = controller.run([1], async () => {
    await firstGate.promise;
    return "first";
  });
  await flush();

  const secondGate = deferred();
  const second = controller.run([1], async () => {
    await secondGate.promise;
    return "second";
  });
  await flush();
  assert.deepEqual(progress.at(-1), { done: 0, total: 1 }, "新批次应已写入自己的起始进度");

  firstGate.resolve();
  await first;
  assert.notEqual(
    progress.at(-1),
    null,
    "旧批次的 finally 不得把新批次的进度清空（进度条凭空消失的真实成因）",
  );

  secondGate.resolve();
  await second;
  assert.equal(progress.at(-1), null, "当前批次收尾才允许清空");
});

suite.scenario("dispose 后不再写进度，也不再执行 worker", async () => {
  const create = await loadController();
  const progress = [];
  const controller = create({ concurrency: 1, gapMs: 0, onProgress: (next) => progress.push(next) });

  const gate = deferred();
  let calls = 0;
  const run = controller.run([1, 2], async () => {
    calls += 1;
    await gate.promise;
    return 1;
  });
  await flush();

  controller.dispose();
  const written = progress.length;
  gate.resolve();
  await run;

  assert.equal(calls, 1, "dispose 后未开始项不得执行");
  assert.equal(progress.length, written, "dispose 后不得再写任何进度");

  assert.deepEqual(
    await controller.run([1, 2], async () => {
      throw new Error("dispose 后不应执行 worker");
    }),
    [undefined, undefined],
    "dispose 后的 run 必须安全返回全 undefined",
  );
});

suite.scenario("150ms 间隔走定时器，不并发叠请求", async () => {
  const create = await loadController();
  const clock = createClock();
  try {
    const controller = create({ concurrency: 1, gapMs: 150 });
    const started = [];
    const run = controller.run([1, 2, 3], async (item) => {
      started.push(item);
      return item;
    });

    await flush();
    await flush();
    assert.deepEqual(started, [1], "第一项完成后必须先等间隔");
    assert.equal(clock.pending(), 1, "应排一个间隔定时器");

    clock.tickLatest();
    await flush();
    await flush();
    assert.deepEqual(started, [1, 2], "间隔到点才启动下一项");

    clock.tickLatest();
    assert.deepEqual(await run, [1, 2, 3]);
  } finally {
    clock.restore();
  }
});

export default suite;
