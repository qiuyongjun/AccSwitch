/**
 * 夹具自身的冒烟测试（E01）。
 *
 * ## 为什么测试夹具也要测
 *
 * 后续套件（E03 批量任务、E05 Qoder 数据模型）都要用可控时钟与可控 Promise。
 * 如果夹具本身有 bug，症状会是**被测代码「失败」**——排查方向从一开始就是错的。
 * 这里用三条最小用例把夹具的行为钉死：接管、取消、独立结算。
 */
import { assert, createClock, createSuite, deferred } from "./support.mjs";

const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
const suite = createSuite("harness");

suite.scenario("可控时钟接管全局定时器，restore 后完全还原", () => {
  const clock = createClock();
  try {
    let fired = 0;
    setTimeout(() => {
      fired += 1;
    }, 5);

    assert.notEqual(globalThis.setTimeout, nativeSetTimeout, "定时器应已被接管");
    assert.equal(clock.pending(), 1, "应记录到一条排队定时器");

    clock.tickLatest();
    assert.equal(fired, 1, "触发后回调应执行一次");
    assert.equal(clock.pending(), 0, "触发后队列应清空");
  } finally {
    clock.restore();
  }

  assert.equal(globalThis.setTimeout, nativeSetTimeout, "restore 必须还原 setTimeout");
  assert.equal(globalThis.clearTimeout, nativeClearTimeout, "restore 必须还原 clearTimeout");
});

suite.scenario("clearTimeout 能取消尚未触发的回调", () => {
  const clock = createClock();
  try {
    let fired = 0;
    const id = setTimeout(() => {
      fired += 1;
    }, 5);
    clearTimeout(id);

    assert.equal(clock.pending(), 0);
    assert.equal(clock.tickAll(), 0);
    assert.equal(fired, 0, "已取消的回调不得执行");
  } finally {
    clock.restore();
  }
});

suite.scenario("deferred 各自独立结算", async () => {
  const first = deferred();
  const second = deferred();

  first.resolve("A");
  assert.equal(await first.promise, "A");

  second.reject(new Error("B"));
  await assert.rejects(second.promise, /B/);
});

export default suite;
