/**
 * 刷新 / 签到 / Trae 凭据等**后增的跨平台契约**检查（2026-10-27 起）。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：readCode / scope 只读入口。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, stripComments, WB_PAGE, TRAE_PAGE, path, ROOT, scope, ts, fs,
  } = ctx;

check("★ 2026-10-27 旅行刷新失败可区分：批量入口返回 failedIds，单账号缺结果即失败", () => {
  const api = readCode("src/lib/api.ts");
  if (!/export async function queryTravelStatuses/.test(api) || !/failedIds/.test(api)) {
    throw new Error("api.ts 没有「成功状态 + 失败账号」的旅行查询入口");
  }
  if (!/getTravelStatusMap[\s\S]{0,400}?queryTravelStatuses/.test(api)) {
    throw new Error("`getTravelStatusMap` 没复用新入口 —— 容错口径与失败口径会分叉");
  }
  const wb = readCode(WB_PAGE);
  if (!/result\.statuses\[a\.id\] === undefined/.test(wb)) {
    throw new Error("WB 单账号旅行刷新没检查结果 —— 读不到时仍会亮「已更新」");
  }
  if (!/result\.failedIds\.length/.test(wb)) {
    throw new Error("WB 批量旅行刷新没有报失败数量 —— 部分失败会被说成全部成功");
  }
  return "批量返回 failedIds · 单账号缺结果即失败 · 后台轮询仍容错";
});

check("★ 2026-10-27 一键刷新冷却按完整 scope 键控（切区不继承、不丢）", () => {
  const quick = readCode("src/components/account-quick-actions.tsx");
  if (!/useEffect\(\(\) => \{[\s\S]{0,300}?setDeadline\(quickRefreshCooldownUntil\[scope\] \?\? 0\)/.test(quick)) {
    throw new Error("切作用域时没有重新读取该作用域的冷却截止时间");
  }
  if (!/const requestScope = scopeRef\.current/.test(quick)) {
    throw new Error("冷却没有捕获「发起请求时」的作用域 —— 切区后旧请求会覆盖当前按钮");
  }
  if (!/scopeRef\.current === requestScope/.test(quick)) {
    throw new Error("冷却完成时没有校验当前作用域 —— 旧请求会盖掉另一个区域的按钮状态");
  }
  const wb = readCode(WB_PAGE);
  if (/quickRefreshCoolingDown\(region\)|startQuickRefreshCooldown\(region\)/.test(wb)) {
    throw new Error("WB 一键刷新仍用裸 region 作为冷却键 —— 与 Trae / Qoder 的完整 scope 不同键");
  }
  if (!/quickRefreshCoolingDown\(scope\)/.test(wb)) {
    throw new Error("WB 一键刷新没有使用完整 scope 冷却键");
  }
  return "完整 scope 键 · 切区重读截止时间 · 只回写发起时的作用域";
});

check("★ 2026-10-27 批量积分契约：保留 refreshed 并新增 total / failed", () => {
  const handlers = readCode("crates/buddy-switch-core/src/modules/trae/handlers.rs");
  if (!/"refreshed": summary\.succeeded[\s\S]{0,80}?"total": summary\.total[\s\S]{0,80}?"failed": summary\.failed/.test(handlers)) {
    throw new Error("批量积分回报没有同时给 refreshed / total / failed —— 前端无法区分部分失败");
  }
  const credits = readCode("crates/buddy-switch-core/src/modules/trae/credits.rs");
  if (!/pub struct RefreshAllSummary/.test(credits) || !/failed: total\.saturating_sub\(succeeded\)/.test(credits)) {
    throw new Error("批量积分刷新的汇总结构缺失 failed 计算");
  }
  return "refreshed + total + failed · 汇总结构带失败数";
});

check("★ 2026-10-28 签到进度事件的区域由后端直传（前端不复刻变体→区域映射）", () => {
  /* 背景：`TraeVariant::as_str()` 有 6 个取值（`trae_work` / `trae_cn` / `trae_merged` /
     `global` / `global_trae_code` / `global_trae_merged`），只有 `region()` 知道谁属哪一区。
     前端曾用 `variant.startsWith("global")` 反推 —— 等于把后端映射复刻一份到前端，
     新增变体时前面那份会静默错，且没有任何测试会红。
     变异：删掉后端 `region` 字段 / 前端只按前缀判断 ⇒ 本条变红。 */
  const checkin = readCode("crates/buddy-switch-core/src/modules/trae/checkin.rs");
  if (!/let event_region = variant\.region\(\)\.as_str\(\)/.test(checkin)) {
    throw new Error("签到事件没有从 `variant.region()` 取区域 —— 前端只能靠字符串前缀猜");
  }
  if (!/object\.insert\("region"\.to_string\(\), json!\(event_region\)\)/.test(checkin)) {
    throw new Error("签到事件没有携带 `region` 字段");
  }
  const page = readCode(TRAE_PAGE);
  if (!/const eventRegion = payload\.region/.test(page)) {
    throw new Error("前端没有优先读 `payload.region` —— 又回到按产品线前缀反推区域");
  }
  if (!/payload\.variant\.startsWith\("global"\)/.test(page)) {
    throw new Error("前缀判断被整体删掉了 —— 老版本后端（无 `region`）的事件会全被丢弃");
  }
  const types = readCode("src/lib/trae-types.ts");
  if (!/region\?: string/.test(types)) {
    throw new Error("`TraeCheckinEvent` 缺 `region` 字段声明");
  }
  return "后端携带 region（`region()` 唯一映射）· 前端优先读它 · 前缀判断仅作老版本兜底";
});

check("★ Qoder 签到展示态：不可签到独立成态，区域级未开放不得落回未签 / 读取失败", () => {
  /* 2026-11-24：把「官方没有签到入口」从「今日未签」里独立出来，来源有两级：
     ① 行 `unavailable: true`（旧通道 404/405/410 的区域级结论，**先于** `ok:false`）；
     ② 账号级 `active === false`（上游没下发活动 / 当前无可领项）。
     第二级必须在窗口未开 / 已签 / 刷新中之后，否则「10 点前」或「刚签过」会被误画成
     不可签到。无前端测试框架，这条静态契约就是判据的唯一护栏。
     变异：删掉任一分支 / 把 `unavailable` 排在 `stale` 之前 / 把区域结论判在
     `ok:false` 之后（菜单会说「读取失败」）⇒ 本条变红。 */
  const page = readCode("src/pages/QoderAccountsPage.tsx");
  const card = readCode("src/components/qoder/qoder-account-card.tsx");
  /* ★ 2026-12-05：签到取值口径（`checkinDisplayOf` / `checkinStateOf` / `checkinSkipClaim`）
     搬到 `useQoderCheckinModel`（纯派生层）—— 判据跟着**实现所在**走；
     锚点文本与顺序断言一条没改，`runCheckin` 侧的断言仍钉页面。 */
  const checkinModel = readCode("src/lib/use-qoder-checkin-model.ts");

  const displayStart = checkinModel.indexOf("const checkinDisplayOf = useCallback(");
  const displayEnd = checkinModel.indexOf("const checkinCampaignMissing = useCallback(");
  if (displayStart < 0 || displayEnd <= displayStart) {
    throw new Error("找不到 `checkinDisplayOf` 的实现块");
  }
  const display = checkinModel.slice(displayStart, displayEnd);
  const anchors = [
    'if (!entry) return checkinUnavailable ? "unavailable" : "unknown";',
    'if (entry.unavailable === true) return "unavailable";',
    'if (!entry.ok) return checkinUnavailable ? "unavailable" : "unknown";',
    'if (entry.windowOpen === false) return "notStarted";',
    'if (entry.todayCheckedIn === true) return "checked";',
    'if (entry.status === "NONE" && entry.stale === true) return "refreshing";',
    'if (entry.active === false) return "unavailable";',
    'return "unchecked";',
  ];
  let last = -1;
  for (const anchor of anchors) {
    const at = display.indexOf(anchor);
    if (at < 0) throw new Error(`checkinDisplayOf 缺少判据：${anchor}`);
    if (at < last) throw new Error(`checkinDisplayOf 判据顺序变了（提前了）：${anchor}`);
    last = at;
  }

  const stateStart = checkinModel.indexOf("function checkinStateOf(");
  /* 收尾锚点用返回体的第一项：`checkinStateOf` 内部本身就有 `return { kind: … }`。 */
  const stateEnd = checkinModel.indexOf("    checkinEntryOf,", stateStart);
  if (stateStart < 0 || stateEnd <= stateStart) {
    throw new Error("找不到 `checkinStateOf` 的实现块");
  }
  const stateOf = checkinModel.slice(stateStart, stateEnd);
  const regionAt = stateOf.indexOf("if (entry.unavailable === true)");
  const unreadableAt = stateOf.indexOf('kind: "unreadable"');
  if (regionAt < 0) {
    throw new Error("菜单判据没有处理行 `unavailable` —— 区域未开放会被说成「签到状态读取失败」");
  }
  if (unreadableAt >= 0 && regionAt > unreadableAt) {
    throw new Error("区域级 `unavailable` 判在读取失败之后 —— 已知结论又被盖成「读不到」");
  }
  if (!/if \(!entry\.ok\) \{[\s\S]{0,260}?checkinUnavailable/.test(stateOf)) {
    throw new Error("单账号读失败没有让区域「不可签到」优先 —— 手动刷新会把徽章翻回未知");
  }
  if (!/reason: t\("shared\.stat\.checkinUnavailable"\)/.test(stateOf)) {
    throw new Error("区域级不可签到没有给出「本区域未开放」的原因");
  }

  if (!/export type QoderCheckinDisplay =[\s\S]{0,320}?\|\s*"unavailable"/.test(card)) {
    throw new Error("`QoderCheckinDisplay` 缺少 `unavailable` —— 不可签到没有独立展示态");
  }
  if (!/if \(checkin === "unavailable"\)/.test(card) || !/chip\.checkinUnavailable/.test(card)) {
    throw new Error("卡片 / 表格徽章没有渲染「不可签到」分支");
  }
  /* ★ 2026-12-05：抽屉签到区（`detailCheckin`）已搬到 `useQoderDetailModel`，
     这两条断言跟着实现走；判据本身不变。 */
  const detailModel = readCode("src/lib/use-qoder-detail-model.ts");
  if (!/unavailable: display === "unavailable"/.test(detailModel)) {
    throw new Error("抽屉签到区没有把 `unavailable` 传给共享抽屉（按钮不会禁用）");
  }
  if (!/return \{ todayCheckedIn: false, unavailable: true \}/.test(detailModel)) {
    throw new Error("区域级未开放没有给抽屉一个「不可签到」的最小对象（会落回「签到状态未知」）");
  }

  /* 批量：已知领取无效的账号**不发起 claim**（campaignMissing / 区域未开放）。
     `active === false` 但仍有活动（名额锁定）的一档必须保留尝试，不能一并跳过。 */
  const skipStart = checkinModel.indexOf("const checkinSkipClaim = useCallback(");
  if (skipStart < 0) throw new Error("缺少 `checkinSkipClaim` —— 批量仍会对无入口账号发写请求");
  const skipEnd = checkinModel.indexOf("const checkinHintOf", skipStart);
  const skip = checkinModel.slice(skipStart, skipEnd);
  if (!/entry\?\.unavailable === true/.test(skip) || !/checkinCampaignMissing\(account\)/.test(skip)) {
    throw new Error("`checkinSkipClaim` 没覆盖「区域未开放 / 上游未下发」两种确定无效");
  }
  if (/entry\.active === false/.test(skip)) {
    throw new Error("`checkinSkipClaim` 把「名额锁定」也跳过了 —— 晚些可能恢复，必须保留尝试");
  }
  if (!/const skippedTargets = targets\.filter\(/.test(page) || !/!skippedTargets\.includes\(account\)/.test(page)) {
    throw new Error("`runCheckin` 没有把已知无效的账号从 runnable 里排除");
  }
  if (!/const skippedTargets = targets\.filter\([\s\S]{0,240}?checkinSkipClaim\(account\)/.test(page)) {
    throw new Error("`skippedTargets` 的过滤没有调用 `checkinSkipClaim` —— 跳过名单与实际判据不同源");
  }
  if (!/const disabled: FailedItem\[\] = skippedTargets\.map/.test(page)) {
    throw new Error("跳过项没有计入「不可签到」桶 —— 回执会漏报这些账号");
  }
  if (!/disabledMissing = skippedTargets\.filter\(checkinCampaignMissing\)\.length/.test(page)) {
    throw new Error("跳过项没有参与「全部未下发」判定 —— 原因会指错");
  }
  if (!/disabledMissing === disabled\.length/.test(page)) {
    throw new Error("toast 原因没有按「全部未下发」判定 —— 混档时会替上游编原因");
  }
  if (!/checkinResult\.disabledMissing === checkinResult\.disabled\.length/.test(page)) {
    throw new Error("结果条原因没有按「全部未下发」判定 —— 混档时会替上游编原因");
  }
  /* 一键入口的可用性必须与 `checkinSkipClaim` 同源：只剩「可能恢复」的不可签到时仍可点，
     否则「保留尝试」永远走不到（2026-11-24 审查发现的口径分叉）。
     抽屉的 `unavailable` 兜底也必须连同「`todayCheckedIn` 字段缺席」一起判，
     否则已知结论会落回「签到状态未知」。 */
  if (
    !/state === "unchecked"[\s\S]{0,160}?state === "unknown"[\s\S]{0,200}?state === "unavailable" && !checkinSkipClaim\(row\)/.test(
      page,
    )
  ) {
    throw new Error("一键签到没把「可能恢复的不可签到」算作待签 —— 与 `checkinSkipClaim` 的口径分叉");
  }
  if (
    !/display === "unavailable" && \(!row \|\| !row\.ok \|\| row\.todayCheckedIn === undefined\)/.test(
      detailModel,
    )
  ) {
    throw new Error("抽屉的不可签到兜底漏了「todayCheckedIn 缺席」—— 会落回状态未知");
  }

  const zh = stripComments(
    fs.readFileSync(path.join(ROOT, "src/locales/domains/qoderPages.zh.ts"), "utf8"),
  );
  if (!/"qoder\.page\.accounts\.chip\.checkinUnavailable": "不可签到"/.test(zh)) {
    throw new Error("徽章词条不是「不可签到」—— 又回到了模糊的旧说法");
  }
  return "区域结论优先于读取失败 · 账号级判据顺序钉死 · 批量跳过已知无效 · 一键入口保留可恢复档 · 原因按全量判定";
});

check("★ Trae 切换前凭据代次检查：旧快照不得写回客户端（2026-12-05 事故防线）", () => {
  /* 事故：OAuth 重登只更新账号库，客户端快照还是上一代；切换把旧 refresh token
     写回客户端 ⇒ 客户端弹「登录已失效」，而账号页只看账号库、显示正常。
     变异：删掉 `credential_sync::inspect_for` / 把它挪到 `kill_client_for` 之后
     ⇒ 本条变红。 */
  const sync = stripComments(
    readCode("crates/buddy-switch-core/src/modules/trae/credential_sync.rs"),
  );
  for (const anchor of [
    "fn classify(",
    "pub fn inspect_for(",
    "pub(crate) fn adopt_newer_tokens_for(",
    "pub(crate) fn adopt_newest_available_for(",
    "fn normalize_epoch_seconds(",
  ]) {
    if (!sync.includes(anchor)) {
      throw new Error(`凭据代次模块缺 \`${anchor}\` —— 预检/采纳链路不完整`);
    }
  }
  if (!/snapshot < account/.test(sync) || !/snapshot > account/.test(sync)) {
    throw new Error("代次判据没有同时覆盖「快照更旧」与「快照更新」两个方向");
  }

  const profile = stripComments(
    readCode("crates/buddy-switch-core/src/modules/trae/profile.rs"),
  );
  const switchStart = profile.indexOf("pub fn switch_account<F>");
  const switchEnd = profile.indexOf("\npub fn ", switchStart + 10);
  if (switchStart < 0 || switchEnd <= switchStart) {
    throw new Error("找不到 `switch_account` 的实现块");
  }
  const switchBody = profile.slice(switchStart, switchEnd);
  const guardAt = switchBody.indexOf("credential_gate_for_switch(");
  const killAt = switchBody.indexOf("platform::kill_client_for(");
  if (guardAt < 0) {
    throw new Error("切换没有做凭据代次检查 —— 旧快照会被写回客户端");
  }
  if (killAt < 0 || guardAt > killAt) {
    throw new Error("凭据代次检查必须**在关闭客户端之前**执行（否则拦不住且已造成中间态）");
  }
  if (!/allow_stale_snapshot/.test(switchBody)) {
    throw new Error("旧快照分支没有「默认拒绝 + 用户确认后放行」的两条路");
  }
  /*
    2026-12-10（方案 B）：代次检查抽成 `credential_gate_for_switch`，
    因为 live 补存后必须**再执行一次**（第 1b 步当时是 Missing）。
    闸门本体仍必须包含 inspect_for / stale_switch_message / allow_stale_snapshot；
    且 live 补存之后必须再次调用它。
  */
  const gateStart = profile.indexOf("fn credential_gate_for_switch(");
  const gateEnd = profile.indexOf("\nfn ", gateStart + 10);
  if (gateStart < 0 || gateEnd <= gateStart) {
    throw new Error("找不到 `credential_gate_for_switch` —— 代次闸门被删了");
  }
  const gateBody = profile.slice(gateStart, gateEnd);
  if (!gateBody.includes("credential_sync::inspect_for(")) {
    throw new Error("代次闸门内部没有 `inspect_for` —— 检查成了空壳");
  }
  if (!/stale_switch_message\(/.test(gateBody) || !/allow_stale_snapshot/.test(gateBody)) {
    throw new Error("旧快照分支没有「默认拒绝 + 用户确认后放行」的两条路");
  }
  const backupAt = switchBody.indexOf("backup_live_target_slot(");
  if (backupAt < 0) {
    throw new Error("找不到 live 目标补存调用");
  }
  if (switchBody.indexOf("credential_gate_for_switch(", backupAt) <= backupAt) {
    throw new Error("live 补存后没有重新执行代次检查 —— 旧一代快照会绕过强制切换确认");
  }
  if (!/adopt_newer_tokens_for\(/.test(profile)) {
    throw new Error("快照更新时没有把较新令牌采纳进账号库");
  }
  if (!/fn should_update_snapshot\(/.test(profile)) {
    throw new Error("自动补存退化成「只补缺」—— 用户自行退出客户端后旧快照不会被更新");
  }
  /* ⚠️ 这里用**原文**而不是 `readCode`：`stripComments` 会把字符串里的 `/*`
     （如 HTTP 头的 `accept: *\/*`）误当注释起点，吞掉后面的函数名 —— 那不是本断言要防的事。 */
  const traeAccount = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/trae/account.rs"),
    "utf8",
  );
  if (
    !/fn refresh_jwt_inner[\s\S]{0,1200}adopt_(?:newer_tokens|newest_available)_for/.test(
      traeAccount,
    )
  ) {
    throw new Error("续期前没有先采纳快照/客户端里更新的一代 —— 会拿被轮换掉的旧 refresh token 去换");
  }
  /* 让位判据于 2026-12-11 收口到 `live_session_owns`（只读探针复用同一条判据）；
     断言接受两种形态，但**必须**仍出现在 `refresh_jwt_inner` 的判定窗口内 ——
     删掉这条判定（或把它挪到 exchange 之后）依然会红。 */
  if (
    !/fn refresh_jwt_inner[\s\S]{0,1600}(?:live_credential_for|live_session_owns\()/.test(
      traeAccount,
    )
  ) {
    throw new Error(
      "续期没有判定「客户端此刻登录着该账号」—— 两边同时轮换 refresh token 会把会话一起弄失效",
    );
  }
  const traeCredits = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/trae/credits.rs"),
    "utf8",
  );
  if (!/fn calc_remaining_with_recovery/.test(traeCredits)) {
    throw new Error("积分查询缺少「同步 + 续期 + 重试一次」的恢复入口（普通 401 会被误判需重新登录）");
  }
  if (
    !/refresh_jwt_(?:typed|forced)_for|JwtRefreshFailure|is_unrecoverable\(/.test(traeCredits)
  ) {
    throw new Error("积分恢复链路没有用类型化续期结果区分「确定失效」与「暂时失败」");
  }
  if (!/CalcCreditsError::Transient/.test(traeCredits)) {
    throw new Error("积分查询没有「暂时性失败」分类 —— 断网/限频会被判死");
  }
  /* ★ 穷尽恢复来源（2026-12-07 评审）：积分 / 签到必须走「账号库 + 快照 + 实时目录」
     的穷尽恢复，而不是只挑一份按到期时间。 */
  for (const [label, file, source] of [
    ["account", traeAccount, "穷尽恢复函数"],
    [
      "credits",
      fs.readFileSync(
        path.join(ROOT, "crates/buddy-switch-core/src/modules/trae/credits.rs"),
        "utf8",
      ),
      "积分恢复"],
    [
      "checkin",
      fs.readFileSync(
        path.join(ROOT, "crates/buddy-switch-core/src/modules/trae/checkin.rs"),
        "utf8",
      ),
      "签到 401 恢复"],
  ]) {
    if (!/recover_jwt_exhaustive_for/.test(file)) {
      throw new Error(`Trae ${source}没有走穷尽来源恢复（${label}）`);
    }
  }
  if (!/device_secret_in_dir/.test(traeAccount)) {
    throw new Error(
      "Trae 穷尽恢复没有从候选来源目录取设备私钥 —— 快照里的续期材料会因取不到钥而失败",
    );
  }
  if (!/exchange_token_from_dir/.test(traeAccount)) {
    throw new Error("Trae 穷尽恢复的 exchange 没有接入「按来源目录取钥」的通道");
  }
  if (!/calc_remaining_credits_for/.test(traeAccount)) {
    throw new Error(
      "Trae 穷尽恢复的探针没有按变体取设备与端点 —— 国际版凭据会被发到国内端点",
    );
  }
  if (!/refresh_token_for_write/.test(traeAccount)) {
    throw new Error(
      "Trae 续期写回在上游未轮换时没有保留候选 RT —— 会留下「新 JWT + 旧失效 RT」",
    );
  }
  if (!/saw_rejection/.test(traeAccount)) {
    throw new Error(
      "Trae 穷尽恢复把非鉴权错误也当永久失效 —— 防护页 / 非 JSON 会要求重新登录",
    );
  }
  const traeProfileSrc = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/trae/profile.rs"),
    "utf8",
  );
  if (
    !/RestoreCheck::Confirmed\s*=>\s*\{[\s\S]{0,600}record_last_client_account_for/.test(
      traeProfileSrc,
    )
  ) {
    throw new Error(
      "切换确认身份后没有同步观察记录 —— 切到 B 后自动恢复可能恢复成上一个账号",
    );
  }
  const switchSrc = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/switch.rs"),
    "utf8",
  );
  /* 2026-12-07：switch 的进程操作改为可注入（`ProcessOps`，测试注入假实现），
     调用形态从 `launch_workbuddy_for(...)` 变成 `(process.launch)(...)` —— 两种
     形态都必须匹配，断言意图不变：**启动报错后的回滚必须先关闭客户端**。 */
  if (
    !/if let Err\(error\) = (?:\(process\.launch\)|launch_workbuddy_for)[\s\S]{0,1200}(?:\(process\.close\)|close_workbuddy_for)/.test(
      switchSrc,
    )
  ) {
    throw new Error(
      "启动报错后的回滚没有先关闭客户端 —— 运行中的客户端可能再次清掉回滚文件",
    );
  }
  const wbCredits = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/credits.rs"),
    "utf8",
  );
  if (
    !/import_from_auth_file_for[\s\S]{0,800}adopt_auth_file_credentials_for/.test(wbCredits)
  ) {
    throw new Error("WorkBuddy 401 没有兜底到认证文件里的当前会话");
  }
  if (!/is_transient_failure/.test(wbCredits)) {
    throw new Error(
      "WorkBuddy 兜底没有传播暂时性失败 —— 断网 / 429 / 5xx 会被误报成账号库原始 401",
    );
  }
  if (!/HTTP_STATUS_KEY/.test(wbCredits)) {
    throw new Error(
      "WorkBuddy 失败分类没有把 HTTP 状态与业务码分开 —— 10085 / 12153 会被当成 5xx",
    );
  }
  if (!/fn is_success[\s\S]{0,500}http_status_of/.test(wbCredits)) {
    throw new Error(
      "WorkBuddy 成功判据没有要求 HTTP 2xx —— 503+业务码0 会被当成成功并采纳凭据",
    );
  }
  if (!/fn is_unauthorized[\s\S]{0,700}http_status_of/.test(wbCredits)) {
    throw new Error(
      "WorkBuddy 鉴权判据没有结合 HTTP 状态 —— 401+无可识别字段不会进入恢复",
    );
  }
  if (!/adopt_verified_credentials_for/.test(wbCredits)) {
    throw new Error(
      "WorkBuddy 401 兜底没有把「验证过的材料 + 账号库指纹」传给采纳链路",
    );
  }
  const autoRestore = stripComments(
    readCode("crates/buddy-switch-core/src/modules/auto_restore.rs"),
  );
  for (const anchor of [
    "pub async fn maybe_run(",
    "fn restore_workbuddy(",
    "async fn restore_trae(",
    // 主动登出 / 会话作废的判据：恢复前必须做上游有效性探针（按变体取端点）。
    "probe_snapshot_credential",
    "calc_remaining_credits_for",
    // 观察记录必须带时刻，并与客户端日志里的显式登出比对先后。
    "latest_client_logout_evidence",
    "last_client_account_observation_for",
    // 与切换 / 保存互斥：拿到切换锁才写客户端目录，且锁内复核。
    "try_profile_op_lock",
  ]) {
    if (!autoRestore.includes(anchor)) {
      throw new Error(`自动反向恢复模块缺 \`${anchor}\``);
    }
  }
  if (
    !/auto_restore::maybe_run/.test(
      stripComments(readCode("crates/buddy-switch-core/src/modules/scheduler.rs")),
    )
  ) {
    throw new Error("启动维护没有调用自动反向恢复 —— 客户端登出后不会自动兜底");
  }

  const page = readCode("src/pages/TraeAccountsPage.tsx");
  const preparation = readCode("src/lib/trae-switch.ts");
  if (!/prepareTraeSwitch\(/.test(page) || !/queries\.traeSwitchPreflight\(/.test(preparation)) {
    throw new Error("切换前没有调用预检命令（前端拿不到「快照较旧」结论）");
  }
  /* 2026-12-11 评审 P2：失效账号恢复必须要求执行期走「保存当前登录态」，且采纳失败
     要中止；只在前端放行、不把标志传到后端会留下「恢复旧快照」的绕过窗口。 */
  if (
    !/requireLiveSave/.test(page) ||
    !/requireLiveSave/.test(readCode("src/lib/api/trae.ts"))
  ) {
    throw new Error("失效账号恢复未把 requireLiveSave 接到后端（执行期补存守卫会丢失）");
  }
  if (
    !/require_live_save/.test(
      readCode("crates/buddy-switch-core/src/modules/trae/profile.rs"),
    )
  ) {
    throw new Error("后端缺少 require_live_save 执行期守卫");
  }
  if (!/allowStaleSnapshot/.test(page)) {
    throw new Error("用户确认后没有把 `allowStaleSnapshot` 传给后端（会永远被拒）");
  }
  if (!/snapshotStaleNotice/.test(page)) {
    throw new Error("确认框没有展示「快照较旧」的警示与日期");
  }

  const card = readCode("src/components/trae-account-card.tsx");
  /* 2026-12-08（§12.4）：快照徽章由「两个 if」改成按状态取值，判据随实现改为
     `switch (account.snapshotState)` 下的四个 case —— 意图不变：卡片必须自己
     说出「快照较旧 / 缺少登录快照 / 登录态无法确认」，不能等切换后才暴露。 */
  for (const state of ["stale", "missing", "unverifiable"]) {
    if (!new RegExp(`case "${state}":`).test(card)) {
      throw new Error(
        `账号卡片/表格没有「${state}」快照标签 —— 用户只能等到切换后才发现`,
      );
    }
  }
  if (!/switch \(account\.snapshotState\)/.test(card)) {
    throw new Error("账号卡片的快照徽章没有按 snapshotState 分支");
  }
  for (const locale of ["zh", "en"]) {
    const text = readCode(`src/locales/domains/traeComponents.${locale}.ts`);
    if (!text.includes("trae.comp.card.chip.snapshotStale")) {
      throw new Error(`traeComponents.${locale} 缺少「快照较旧」词条`);
    }
    for (const key of [
      "trae.comp.card.chip.snapshotMissing",
      "trae.comp.card.chip.snapshotUnverifiable",
    ]) {
      if (!text.includes(key)) {
        throw new Error(`traeComponents.${locale} 缺少「${key}」词条`);
      }
    }
  }
  return "预检在关客户端之前 · 旧快照默认拒绝 · 新快照采纳进账号库 · 卡片有标签";
});
};
