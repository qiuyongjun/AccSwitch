/**
 * `lib/resource-keys.ts` 的行为基线（E02）。
 *
 * ## 为什么纯函数也要测
 *
 * 工厂的价值全在「**逐字兼容**」：键是跨挂载缓存的身份，改一个字符就等于把所有
 * 在途快照作废（用户看到一次全页重载），而页面本身**照常工作**——没有断言就
 * 发现不了。这里同时钉住两件事：
 *
 * 1. 每个区域 / 作用域产出的字面值；
 * 2. 两平台 × 两区域的键两两不碰撞（漏了区域维度就会互相串味）。
 *
 * 编译期的收窄（返回模板字面量类型、`QoderScope` 排除 `wb-*`）由 `tsc` 负责，
 * 这里只验证运行时的字符串。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("resource-keys");

async function loadResourceKeys() {
  const module = await loadModule({ entry: "@/lib/resource-keys" });
  assert.equal(typeof module.resourceKeys, "object", "未导出 resourceKeys");
  return module.resourceKeys;
}

suite.scenario("Trae 账号列表键与改造前逐字一致", async () => {
  const keys = await loadResourceKeys();

  assert.equal(keys.trae.accountList("cn"), "trae:account-list:cn");
  assert.equal(keys.trae.accountList("global"), "trae:account-list:global");
});

suite.scenario("Qoder 账号与来源键与改造前逐字一致", async () => {
  const keys = await loadResourceKeys();

  assert.equal(keys.qoder.accounts("qoder-cn"), "qoder:accounts:qoder-cn");
  assert.equal(keys.qoder.accounts("qoder-global"), "qoder:accounts:qoder-global");
  assert.equal(
    keys.qoder.localSources("qoder-cn"),
    "qoder:local-sources:qoder-cn",
    "注意是 local-sources（连字符），不是 localSources",
  );
  assert.equal(keys.qoder.localSources("qoder-global"), "qoder:local-sources:qoder-global");
  assert.equal(
    keys.qoder.usageCredits("qoder-cn"),
    "qoder:usage-credits:qoder-cn",
    "账号页与积分页共用这把整区额度视图键（改动等于让两侧缓存静默分裂）",
  );
  assert.equal(keys.qoder.usageCredits("qoder-global"), "qoder:usage-credits:qoder-global");
});

suite.scenario("两平台 × 两区域的键两两不碰撞", async () => {
  const keys = await loadResourceKeys();
  const all = [
    keys.trae.accountList("cn"),
    keys.trae.accountList("global"),
    keys.qoder.accounts("qoder-cn"),
    keys.qoder.accounts("qoder-global"),
    keys.qoder.localSources("qoder-cn"),
    keys.qoder.localSources("qoder-global"),
    keys.qoder.usageCredits("qoder-cn"),
    keys.qoder.usageCredits("qoder-global"),
  ];

  assert.equal(new Set(all).size, all.length, `键发生碰撞：${all.join(", ")}`);
  for (const key of all) {
    assert.ok(key.length > 0);
    assert.equal(key, key.trim(), "键不得带首尾空白（会与同义键分裂成两份缓存）");
  }
});

export default suite;
