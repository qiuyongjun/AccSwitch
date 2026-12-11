/** SessionDead 账号的手动切换入口守卫：只阻断，不调用任何 API。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("trae-switch-guard");

/**
 * 加载真实 `trae-switch` 模块；API 用空 stub —— 守卫是纯本地判定，
 * 一旦它调用了 API，这里会因缺少导出而直接失败。
 */
async function loadGuard() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-switch-trae-guard-"));
  const apiStub = path.join(workDir, "api.mjs");
  fs.writeFileSync(apiStub, "export {};\n", "utf8");
  try {
    return await loadModule({ entry: "@/lib/trae-switch", stubs: { "@/lib/api": apiStub } });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

suite.scenario("SessionDead 账号在手动切换入口被阻断", async () => {
  const { traeSwitchBlockedBySessionDead } = await loadGuard();
  assert.equal(typeof traeSwitchBlockedBySessionDead, "function", "未导出切换守卫");
  assert.equal(
    traeSwitchBlockedBySessionDead({ cooldownType: "SessionDead" }),
    true,
    "refresh 已被上游吊销的账号不得进入切换流程",
  );
});

suite.scenario("普通冷却、无冷却与其他取值不阻断", async () => {
  const { traeSwitchBlockedBySessionDead } = await loadGuard();
  for (const cooldownType of ["SoftRate", "sessiondead", "", null, undefined]) {
    assert.equal(
      traeSwitchBlockedBySessionDead({ cooldownType }),
      false,
      `cooldownType=${String(cooldownType)} 不应被阻断`,
    );
  }
});

export default suite;
