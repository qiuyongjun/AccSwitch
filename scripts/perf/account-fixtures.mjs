/**
 * 账号页性能采样用的**合成数据**（E08）。
 *
 * ## 为什么必须合成
 *
 * 真实账号库来自用户机器：账号数不可控、字段随真实登录态变化、还可能含凭据。
 * 采样要可复现，就必须固定「账号数 + 字段形状 + 排序」，并在结果里记录种子。
 *
 * ## 边界
 *
 * 这些对象只用于 **CDP 拦截 `/api/*` 后返回**，不写任何真实账号库，也不含真实
 * 凭据（`accessTokenMasked` 是固定掩码字符串，token 布尔位固定）。
 * 形状必须与 `src/lib/api/qoder-gateway.ts` 的 `QoderAccountView` 对齐 ——
 * 页面按这些字段决定渲染分支，缺字段会静默走空态，测出来的就不是账号页。
 */

const DOMAIN = "qoder.com";
const REGION = "qoder-cn";

/** 一条合成账号。索引参与 uid / 名称，保证不同账号数的数据集可区分。 */
export function qoderAccount(index, { region = REGION, domain = DOMAIN } = {}) {
  const n = String(index + 1).padStart(3, "0");
  return {
    uid: `perf-uid-${n}`,
    name: `perf-account-${n}`,
    nickname: `合成账号 ${n}`,
    domain,
    region,
    source: index % 3 === 0 ? "local" : "pat",
    remark: index % 4 === 0 ? `备注 ${n}` : null,
    group: index % 5 === 0 ? "压测分组" : null,
    expiresAt: 1_900_000_000_000 + index * 60_000,
    hasAccessToken: index % 7 !== 0,
    hasRefreshToken: index % 7 !== 0,
    hasPersonalToken: index % 3 === 0,
    accessTokenMasked: "perf****mask",
    credential: {
      access: index % 7 !== 0 ? "perf****mask" : null,
      refresh: index % 7 !== 0 ? "perf****mask" : null,
      pat: index % 3 === 0,
      unrecognized: false,
    },
    credentialSummary: index % 7 === 0 ? "仅 PAT" : "OAuth",
    hasCredential: true,
    domainMismatch: false,
    addedAt: "2026-11-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    lastCheckin: index % 2 === 0 ? "2026-12-08 10:05:00" : null,
    lastCheckinToday: index % 2 === 0,
  };
}

/** `get_qoder_accounts` 的完整返回。 */
export function qoderAccountsPayload(count, options = {}) {
  const { region = REGION, domain = DOMAIN } = options;
  return {
    region,
    domain,
    accounts: Array.from({ length: count }, (_, index) => qoderAccount(index, { region, domain })),
    foreignDomainCount: 0,
  };
}

/** `get_qoder_local_sources`：固定四条，覆盖四态。 */
export function qoderLocalSourcesPayload(options = {}) {
  const { region = REGION, domain = DOMAIN } = options;
  return {
    region,
    domain,
    sources: [
      { kind: "cli", label: "Qoder CLI", path: "~/.qoder", state: "ready", detail: null },
      { kind: "ide", label: "Qoder IDE", path: "~/Library/Application Support/Qoder", state: "ready", detail: null },
      { kind: "desktop", label: "Qoder 桌面端", path: "~/AppData/Roaming/Qoder", state: "empty", detail: null },
      { kind: "legacy", label: "旧版目录", path: "~/.qoder-legacy", state: "missing", detail: null },
    ],
  };
}

/** `qoder_program_status`：四个程序位，两两不同的 state。 */
export function qoderProgramsPayload(options = {}) {
  const { region = REGION } = options;
  return {
    region,
    programs: [
      { id: "ide", label: "Qoder IDE", state: "ready", detail: null, running: false, currentUid: "perf-uid-001" },
      { id: "cli", label: "Qoder CLI", state: "ready", detail: null, running: false, currentUid: null },
      { id: "desktop", label: "Qoder 桌面端", state: "missing", detail: null, running: false, currentUid: null },
      { id: "extension", label: "Qoder 扩展", state: "empty", detail: null, running: false, currentUid: null },
    ],
  };
}

/** 签到状态行（`qoder_checkin_status`）。 */
export function qoderCheckinStatusPayload(count, options = {}) {
  const { region = REGION } = options;
  return {
    region,
    unavailable: false,
    reason: null,
    summary: { total: count, checked: Math.floor(count / 2), claimable: 0 },
    accounts: Array.from({ length: count }, (_, index) => ({
      uid: `perf-uid-${String(index + 1).padStart(3, "0")}`,
      name: `合成账号 ${String(index + 1).padStart(3, "0")}`,
      ok: true,
      status: index % 2 === 0 ? "checked" : "unchecked",
      todayCheckedIn: index % 2 === 0,
      windowOpen: true,
      active: true,
    })),
  };
}

/** 逐账号签到映射（`qoder_checkin_status_map`）。 */
export function qoderCheckinStatusMapPayload(count) {
  const map = {};
  for (let index = 0; index < count; index += 1) {
    const key = `perf-uid-${String(index + 1).padStart(3, "0")}`;
    map[key] = {
      ok: true,
      checkedToday: index % 2 === 0,
      status: index % 2 === 0 ? "checked" : "unchecked",
    };
  }
  return map;
}

/** 额度视图（`qoder_credits`）：部分成功，覆盖失败行渲染。 */
export function qoderCreditsPayload(count, options = {}) {
  const { region = REGION } = options;
  return {
    region,
    summary: {
      okAccounts: count - 1,
      failedAccounts: 1,
      remaining: count * 1000,
      total: count * 2000,
    },
    accounts: Array.from({ length: count }, (_, index) => ({
      uid: `perf-uid-${String(index + 1).padStart(3, "0")}`,
      name: `合成账号 ${String(index + 1).padStart(3, "0")}`,
      ok: index !== count - 1,
      ...(index === count - 1 ? { error: "合成失败（压测）" } : {}),
      remaining: 1000,
      used: 1000,
      total: 2000,
      expiresAt: 1_900_000_000_000,
      expiresForever: false,
      plan: "Pro",
    })),
  };
}

/** 逐日用量（`qoder_usage`）：空窗口，避免为采样制造无关数据。 */
export function qoderUsagePayload(options = {}) {
  const { region = REGION } = options;
  return {
    region,
    unit: "credits",
    days: [],
    totals: { credits: 0, requests: 0, sessions: 0, models: 0 },
    byModel: [],
    source: { kind: "local", paths: [], sessions: 0, exists: false, tokenCountsAvailable: false, note: "" },
  };
}

/**
 * 按 URL 路径返回合成响应；未知 `/api/*` 返回空对象并计入 `unknown`。
 *
 * @returns {{ body: unknown, matched: boolean }}
 */
export function responseForPath(pathname, { count, region = REGION, domain = DOMAIN }) {
  const options = { region, domain };
  switch (pathname) {
    case "/api/qoder/accounts":
      return { body: qoderAccountsPayload(count, options), matched: true };
    case "/api/qoder/local-sources":
      return { body: qoderLocalSourcesPayload(options), matched: true };
    case "/api/qoder/programs":
      return { body: qoderProgramsPayload(options), matched: true };
    case "/api/qoder/checkin/status":
      return { body: qoderCheckinStatusPayload(count, options), matched: true };
    case "/api/qoder/checkin/status-map":
      return { body: qoderCheckinStatusMapPayload(count), matched: true };
    case "/api/qoder/credits":
      return { body: qoderCreditsPayload(count, options), matched: true };
    case "/api/qoder/usage":
      return { body: qoderUsagePayload(options), matched: true };
    default:
      return { body: {}, matched: false };
  }
}
