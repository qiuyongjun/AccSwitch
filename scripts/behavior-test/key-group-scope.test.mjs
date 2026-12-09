/**
 * 分组授权作用域的行为基线（审查 P1 / P2）。
 *
 * 钉住三件事：
 * 1. 带产品前缀的授权**不会**命中另一个产品的同名分组；
 * 2. 旧的无前缀条目仍按并集命中（升级不收回历史权限）；
 * 3. 组名两侧空白不影响命中（Qoder 导入会保留原始空格）。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("key-group-scope");

async function loadHelpers() {
  const module = await loadModule({ entry: "@/lib/key-group-scope" });
  for (const name of ["groupGrantKey", "isGroupGranted", "grantGroup", "revokeGroup", "effectiveScopeCount"]) {
    assert.equal(typeof module[name], "function", `未导出 ${name}`);
  }
  return module;
}

suite.scenario("带前缀的授权只命中本产品", async () => {
  const { isGroupGranted, grantGroup, groupGrantKey } = await loadHelpers();

  const grants = grantGroup([], "wb", "主力");
  assert.deepEqual(grants, [groupGrantKey("wb", "主力")], "新授权使用无歧义编码");
  assert.equal(isGroupGranted(grants, "wb", "主力"), true);
  assert.equal(
    isGroupGranted(grants, "qoder", "主力"),
    false,
    "同一把 Key 允许 Qoder 时，WB 的分组授权不得放行 Qoder 的同名分组",
  );
  assert.equal(isGroupGranted(grants, "trae", "主力"), false);
});

suite.scenario("旧组名里的冒号按名字本身处理", async () => {
  const { isGroupGranted } = await loadHelpers();

  const legacyColon = ["客户:甲"];
  assert.equal(isGroupGranted(legacyColon, "wb", "客户:甲"), true);
  assert.equal(
    isGroupGranted(legacyColon, "wb", "甲"),
    false,
    "冒号不是产品分隔符 —— 旧组名不能被拆成「产品 + 组」",
  );

  const legacyLookalike = ["wb:主力"];
  assert.equal(
    isGroupGranted(legacyLookalike, "wb", "主力"),
    false,
    "旧组名恰好叫 `wb:主力` 时，不能被解释成 wb 的「主力」",
  );
  assert.equal(
    isGroupGranted(legacyLookalike, "wb", "wb:主力"),
    true,
    "它只是一个名字恰好含冒号的旧组",
  );
});

suite.scenario("旧的无前缀条目保持原语义，重新勾选后收紧", async () => {
  const { isGroupGranted, grantGroup, revokeGroup, groupGrantKey } = await loadHelpers();

  const legacy = ["主力"];
  assert.equal(isGroupGranted(legacy, "wb", "主力"), true);
  assert.equal(
    isGroupGranted(legacy, "qoder", "主力"),
    true,
    "旧条目在升级后仍按原并集语义命中（不能静默收回权限）",
  );

  const revoked = revokeGroup(legacy, "wb", "主力");
  assert.deepEqual(revoked, [], "取消授权必须同时移除旧的裸条目");

  const regranted = grantGroup(revoked, "wb", "主力");
  assert.deepEqual(regranted, [groupGrantKey("wb", "主力")]);
  assert.equal(isGroupGranted(regranted, "qoder", "主力"), false, "重新勾选后不再跨产品");
});

suite.scenario("组名两侧空白不影响命中", async () => {
  const { isGroupGranted, grantGroup, revokeGroup, groupGrantKey } = await loadHelpers();

  const grants = grantGroup([], "qoder", "  主力  ");
  assert.deepEqual(grants, [groupGrantKey("qoder", "主力")], "保存时去空白");

  assert.equal(
    isGroupGranted(grants, "qoder", " 主力 "),
    true,
    "账号上的组名带空格也必须命中（后端同样 trim 后比较）",
  );
  assert.deepEqual(revokeGroup(grants, "qoder", "主力"), []);
});

suite.scenario("重复授权不产生重复条目，空组名不写入", async () => {
  const { grantGroup } = await loadHelpers();

  const once = grantGroup([], "wb", "主力");
  assert.deepEqual(grantGroup(once, "wb", "主力"), once, "重复勾选应幂等");
  assert.deepEqual(grantGroup([], "wb", "   "), [], "空组名不得写入");
});

suite.scenario("生效账号数 = 显式名单 ∪ 分组当前成员", async () => {
  const { effectiveScopeCount, groupGrantKey } = await loadHelpers();
  const policy = {
    scopeMode: "selected",
    scopeAccounts: ["a"],
    scopeGroups: [groupGrantKey("wb", "主力")],
  };
  const accounts = [
    { id: "a" },
    { id: "b", group: "主力" },
    { id: "c", group: " 主力 " },
    { id: "d", group: "备用" },
  ];

  assert.equal(effectiveScopeCount(policy, accounts, "wb"), 3, "a + 组内 b/c");
  assert.equal(
    effectiveScopeCount(policy, accounts, "qoder"),
    1,
    "Qoder 视图下 WB 的分组授权不计入（徽标不能虚报）",
  );
  assert.equal(
    effectiveScopeCount({ ...policy, scopeMode: "all" }, accounts, "wb"),
    accounts.length,
    "全部账号模式显示账号总数",
  );
});

export default suite;
