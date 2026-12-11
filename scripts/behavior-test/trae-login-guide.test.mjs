/** Trae 引导的真实状态规则：输入虚构登录态，不启动或修改客户端。 */
import { assert, createSuite, deferred, loadModule } from "./support.mjs";

const suite = createSuite("trae-login-guide");

/** 每条场景独立持有状态，测试直接使用组件使用的 reducer。 */
async function freshGuide() {
  const module = await loadModule({ entry: "@/lib/trae-login-guide" });
  let state = module.createTraeLoginGuideState();
  const send = (action) => {
    state = module.traeLoginGuideReducer(state, action);
  };
  return {
    state: () => state,
    send,
    observe(overrides = {}) {
      send({
        type: "readiness",
        targetUserId: "target",
        readiness: {
          userId: "target",
          verdict: "needs_carrier",
          hasSnapshot: false,
          clientStateComplete: false,
          ...overrides,
        },
      });
    },
    polling: () => module.shouldPollTraeLoginGuide(state),
    countdownActive: () => module.isTraeLoginCountdownActive(state),
  };
}

suite.scenario("错账号现场继续等待，其他账号的迟到就绪响应不能触发切换", async () => {
  const guide = await freshGuide();
  guide.observe({ verdict: "live_client", clientLoggedIn: true });
  guide.observe({ userId: "other", hasSnapshot: true, clientStateComplete: true });
  guide.observe({ verdict: "needs_carrier" });
  assert.equal(guide.state().phase, "waiting");
  assert.equal(guide.state().countdown, null, "uid 出现不能代替写侧完整性");
  assert.equal(guide.polling(), true, "错账号应继续等待用户登录目标账号");
});

suite.scenario("半登录态不自动继续，连续两次完整现场后才进入倒计时", async () => {
  const guide = await freshGuide();
  for (let poll = 0; poll < 4; poll += 1) {
    guide.observe({ verdict: "live_client", clientLoggedIn: true });
  }
  assert.equal(guide.state().phase, "waiting", "缺服务端缓存时 uid 匹配仍不能切换");
  guide.observe({ clientStateComplete: true, clientLoggedIn: false });
  assert.equal(guide.state().phase, "waiting", "第一份完整现场不足以证明稳定");
  guide.observe({ clientStateComplete: true, clientLoggedIn: false });
  assert.equal(guide.state().phase, "ready", "写侧已完整时无关活跃目录不得阻断");
  assert.equal(guide.state().countdown, 3);
  assert.equal(guide.polling(), false);
});

suite.scenario("完整现场中断后重新累计，不把两次不连续就绪当成稳定", async () => {
  const guide = await freshGuide();
  guide.observe({ clientStateComplete: true });
  guide.observe({ clientStateComplete: false });
  guide.observe({ clientStateComplete: true });
  assert.equal(guide.state().phase, "waiting");
  guide.observe({ clientStateComplete: true });
  assert.equal(guide.state().phase, "ready");
});

suite.scenario("瞬时读盘失败打断稳定窗口，恢复后仍需两次完整读取", async () => {
  const guide = await freshGuide();
  guide.observe({ clientStateComplete: true });
  guide.send({ type: "poll-failed" });
  assert.equal(guide.polling(), true, "瞬时读取失败不能终止引导");
  guide.observe({ clientStateComplete: true });
  assert.equal(guide.state().phase, "waiting", "失败期间现场未知，不能继续沿用旧稳定计数");
  guide.observe({ clientStateComplete: true });
  assert.equal(guide.state().phase, "ready");
});

suite.scenario("重建期间及失败后冻结，槽位生成和迟到响应不能自动重试", async () => {
  const guide = await freshGuide();
  const pending = deferred();
  const lateRead = pending.promise.then((response) => guide.observe(response));
  guide.send({ type: "rebuild-started" });
  assert.equal(guide.polling(), false);
  pending.resolve({ hasSnapshot: true, clientStateComplete: true });
  await lateRead;
  assert.equal(guide.state().phase, "waiting");
  guide.send({ type: "rebuild-failed" });
  guide.observe({ hasSnapshot: true });
  guide.observe({ hasSnapshot: true });
  guide.send({ type: "countdown-tick" });
  assert.equal(guide.polling(), false, "生成槽位也不能解除失败冻结");
  assert.equal(guide.countdownActive(), false);
  assert.equal(guide.state().countdown, null);

  guide.send({ type: "check-again" });
  assert.equal(guide.polling(), true, "只有用户重新检测才恢复自动流程");
  guide.observe({ hasSnapshot: true });
  assert.equal(guide.state().phase, "waiting");
  guide.observe({ hasSnapshot: true });
  assert.equal(guide.state().phase, "ready");
});

suite.scenario("取消倒计时后迟到 tick 不会恢复自动继续，手动继续仍可完成", async () => {
  const guide = await freshGuide();
  guide.observe({ hasSnapshot: true });
  guide.observe({ hasSnapshot: true });
  guide.send({ type: "countdown-tick" });
  guide.send({ type: "cancel-countdown" });
  guide.send({ type: "countdown-tick" });
  guide.observe({ hasSnapshot: true });
  assert.equal(guide.state().countdown, null);
  assert.equal(guide.countdownActive(), false);
  assert.equal(guide.state().phase, "ready", "取消自动继续不撤销已完整的现场");
  guide.send({ type: "continued" });
  assert.equal(guide.state().continued, true);
});

suite.scenario("倒计时三轮后只继续一次，继续后重复 tick 不再允许自动提交", async () => {
  const guide = await freshGuide();
  guide.observe({ clientStateComplete: true });
  guide.observe({ clientStateComplete: true });
  let switches = 0;
  for (let tick = 0; tick < 6; tick += 1) {
    guide.send({ type: "countdown-tick" });
    if (guide.countdownActive() && guide.state().countdown === 0) {
      switches += 1;
      guide.send({ type: "continued" });
    }
  }
  assert.equal(switches, 1);
  assert.equal(guide.state().countdown, 0);
  assert.equal(guide.countdownActive(), false);
});

suite.scenario("账号被删除时停在错误，重新打开不继承就绪或失败冻结", async () => {
  const guide = await freshGuide();
  guide.observe({ verdict: "unknown_account", hasSnapshot: true });
  guide.observe({ hasSnapshot: true, clientStateComplete: true });
  assert.equal(guide.state().phase, "error");
  assert.equal(guide.polling(), false);
  assert.equal(guide.countdownActive(), false);
  guide.send({ type: "reset" });
  assert.equal(guide.state().phase, "waiting");
  assert.equal(guide.polling(), true);
  guide.send({ type: "rebuild-started" });
  guide.send({ type: "rebuild-failed" });
  guide.send({ type: "continued" });
  guide.send({ type: "reset" });
  assert.equal(guide.polling(), true);
  assert.equal(guide.state().countdown, null);
  assert.equal(guide.state().continued, false);
});

export default suite;
