/**
 * Qoder「过期 ≠ 必须重新登录」的行为基线（2026-12-17 评审 P2）。
 *
 * 账号的 `expiresAt` 只描述当前 access token 的到期时刻；带刷新令牌或 PAT 的账号
 * 后端会在签到 / 查询时自动续期。前端如果把「时间已过期」直接当成「需重新登录」，
 * 会禁用签到按钮、把本可自动恢复的账号挡在恢复链路之外。
 *
 * 这里钉住统一判定：
 * 1. 过期 + 有刷新令牌 / PAT ⇒ 不判需重登，签到入口放行（由后端先尝试自动恢复）；
 * 2. 过期 + 无任何续期材料 ⇒ 才判需重登并禁用签到；
 * 3. 未过期 / 到期未知（null） ⇒ 不判失效。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("qoder-credential-recovery");

async function loadHelper() {
  const module = await loadModule({ entry: "@/lib/qoder-credential" });
  assert.equal(
    typeof module.qoderCredentialNeedsRelogin,
    "function",
    "未导出 qoderCredentialNeedsRelogin",
  );
  assert.equal(
    typeof module.qoderCredentialRenewable,
    "function",
    "未导出 qoderCredentialRenewable",
  );
  return module;
}

const NOW = 1_800_000_000_000;

suite.scenario("过期但带刷新令牌或 PAT：不判需重新登录，签到入口放行以尝试自动恢复", async () => {
  const { qoderCredentialRenewable, qoderCredentialNeedsRelogin } = await loadHelper();
  const showCheckin = (account) =>
    account.hasCredential && !qoderCredentialNeedsRelogin(account, NOW);

  const refreshOnly = {
    expiresAt: NOW - 60_000,
    hasRefreshToken: true,
    hasPersonalToken: false,
    hasCredential: true,
  };
  const patOnly = {
    expiresAt: NOW - 60_000,
    hasRefreshToken: false,
    hasPersonalToken: true,
    hasCredential: true,
  };
  const both = {
    expiresAt: NOW - 60_000,
    hasRefreshToken: true,
    hasPersonalToken: true,
    hasCredential: true,
  };

  for (const [label, account] of [
    ["刷新令牌", refreshOnly],
    ["PAT", patOnly],
    ["刷新令牌 + PAT", both],
  ]) {
    assert.equal(qoderCredentialRenewable(account), true, label + " 应被识别为可续期");
    assert.equal(
      qoderCredentialNeedsRelogin(account, NOW),
      false,
      label + " 账号登录时间过期不能直接判为需重新登录",
    );
    assert.equal(
      showCheckin(account),
      true,
      label + " 账号必须保留签到入口（后端会先尝试自动恢复）",
    );
  }
});

suite.scenario("过期且无任何续期材料：判为需重新登录并禁用签到", async () => {
  const { qoderCredentialRenewable, qoderCredentialNeedsRelogin } = await loadHelper();
  const showCheckin = (account) =>
    account.hasCredential && !qoderCredentialNeedsRelogin(account, NOW);

  const accessOnlyExpired = {
    expiresAt: NOW - 1,
    hasRefreshToken: false,
    hasPersonalToken: false,
    hasCredential: true,
  };
  assert.equal(qoderCredentialRenewable(accessOnlyExpired), false);
  assert.equal(
    qoderCredentialNeedsRelogin(accessOnlyExpired, NOW),
    true,
    "没有续期材料的过期账号才需要重新登录",
  );
  assert.equal(showCheckin(accessOnlyExpired), false, "无法自动恢复时应禁用签到并提示重新登录");
});

suite.scenario("未过期或到期未知不判失效", async () => {
  const { qoderCredentialNeedsRelogin } = await loadHelper();
  assert.equal(
    qoderCredentialNeedsRelogin(
      { expiresAt: NOW + 1, hasRefreshToken: false, hasPersonalToken: false },
      NOW,
    ),
    false,
    "到期时刻晚于当前时刻不判失效",
  );
  assert.equal(
    qoderCredentialNeedsRelogin(
      { expiresAt: NOW, hasRefreshToken: false, hasPersonalToken: false },
      NOW,
    ),
    false,
    "恰好等于当前时刻不算已过期",
  );
  assert.equal(
    qoderCredentialNeedsRelogin(
      { expiresAt: null, hasRefreshToken: false, hasPersonalToken: false },
      NOW,
    ),
    false,
    "到期未知不能编成已过期",
  );
});

export default suite;
