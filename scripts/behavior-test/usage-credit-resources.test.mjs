import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("usage-credit-resources");
const { creditRegions, creditResourcesByAccount } = await loadModule({
  entry: "@/lib/usage-credit-resources",
});
const local = { accountId: "shared", region: "cn" };
const overseas = { accountId: "shared", region: "global" };
const cn = { shared: { resources: [{ remaining: 7 }] }, removed: { resources: [{ remaining: 100 }] } };
const global = { shared: { resources: [{ remaining: 11 }] } };

suite.scenario("单区只请求并汇总本区账号，忽略另一地区的同名账号和残留缓存", () => {
  for (const [target, row, expected] of [["cn", local, cn.shared], ["global", overseas, global.shared]]) {
    assert.deepEqual(creditRegions(target), [target]);
    const entries = creditResourcesByAccount(target, [local, overseas], cn, global);
    assert.equal(entries.size, 1);
    assert.equal(entries.get(row), expected);
  }
});

suite.scenario("合并时按账号归属匹配，两个区域的同名账号各自保留", () => {
  assert.deepEqual(creditRegions("all"), ["cn", "global"]);
  const entries = creditResourcesByAccount("all", [local, overseas], cn, global);
  assert.deepEqual([...entries.values()], [cn.shared, global.shared]);
});

suite.scenario("旧版统计缺少区域字段，单区禁止跨区回落，合并时兼容两区", () => {
  const legacy = { accountId: "shared" };
  assert.equal(creditResourcesByAccount("cn", [legacy], {}, global).size, 0);
  assert.equal(creditResourcesByAccount("all", [legacy], {}, global).get(legacy), global.shared);
  assert.equal(creditResourcesByAccount("all", [legacy], cn, global).get(legacy), cn.shared);
});

export default suite;
