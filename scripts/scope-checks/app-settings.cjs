/**
 * 应用级设置 —— 关闭到托盘 + 自动检查更新（源码接线判据）。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：readCode / scope 只读入口。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, WB_PAGE, TRAE_PAGE, path, ROOT, scope, ts, fs,
  } = ctx;

/* ── 应用级设置：关闭到托盘 + 自动检查更新（2026-10-13）───────────────────────
 *
 * 这两项此前只是原型里的两行文案：界面摆不出开关，摆了也没接线。本轮补上实现，
 * 而它们的正确性**不能靠「界面上能点」证明**：
 *  ① 「关闭窗口是隐藏还是退出」发生在 Rust 侧的 `WindowEvent::CloseRequested`，
 *     渲染层完全不参与 ⇒ CDP 测不到，只能在**源码接线**上钉死；
 *  ② 「自动检查更新」摆一个开关很容易，但真正决定行为的是 `App.tsx` 的轮询读不读它
 *     ⇒ 只断言「开关存在」是**永远绿**（开关在、轮询照跑，界面上看不出来）。
 *
 * 变异锚：① `tray.rs` 把 `app_prefs::close_to_tray()` 换回常量 `true` ⇒ 第一条红；
 *         ② `App.tsx` 的 `AppFooter` 去掉 `if (!autoCheck) return` ⇒ 第二条红；
 *         ③ `AppFooter` 删掉 `visibilitychange` / `focus` 补查 ⇒ 第二条红
 *            （隐藏窗口里 setInterval 被节流，回到应用时结论是陈的）。
 */
check("★ 关闭窗口的去向由 app_prefs::close_to_tray() 决定（不是常量隐藏）", () => {
  const tray = readCode("src-tauri/src/tray.rs");
  const fn = tray.match(/pub fn on_window_event[\s\S]*?\n}/);
  if (!fn) throw new Error("tray.rs 找不到 on_window_event");
  if (!/app_prefs::close_to_tray\(\)/.test(fn[0])) {
    throw new Error("on_window_event 没有读 app_prefs::close_to_tray()（关窗去向又变成常量）");
  }
  if (!/\.exit\(0\)/.test(fn[0])) {
    throw new Error("close_to_tray=false 时没有显式退出 —— 关窗后进程仍留在托盘");
  }
  if (!/prevent_close\(\)/.test(fn[0])) {
    throw new Error("「隐藏到托盘」那条路没了（prevent_close + hide 必须保留）");
  }
  /* ★ 默认值必须 = 改这个设置**之前**的行为（一律隐藏），否则升级后所有老用户的
     「点关闭」会静默变成「退出应用」。 */
  const prefs = readCode("crates/buddy-switch-core/src/modules/app_prefs.rs");
  if (!/"close_to_tray":\s*true/.test(prefs)) {
    throw new Error("app_prefs 默认值不再是 close_to_tray = true（会静默改变老用户的关闭行为）");
  }
  return "宿主读偏好 · false 显式退出 · true 隐藏 · 默认值未变";
});

check("★ 自动检查更新：开关必须接到轮询（摆了开关不等于接了）", () => {
  const settings = readCode("src/components/app-settings.tsx");
  if (!/useAutoCheckUpdate\(\)/.test(settings)) {
    throw new Error("应用设置里没有「自动检查更新」开关");
  }
  const app = readCode("src/App.tsx");
  if (!/useAutoCheckUpdate\(\)/.test(app)) {
    throw new Error("App.tsx 没有读自动检查更新偏好 —— 开关拨了轮询照跑");
  }
  if (!/AUTO_CHECK_UPDATE_INTERVAL_MS/.test(app)) {
    throw new Error("App.tsx 的轮询没用 AUTO_CHECK_UPDATE_INTERVAL_MS（间隔会与设置说明漂移）");
  }
  if (!/if \(!autoCheck\)/.test(app)) {
    throw new Error("App.tsx 没有在偏好为 false 时短路 —— 关掉后仍在自动查");
  }
  /* ★ 隐藏窗口里 `setInterval` 会被 WebView 节流（最小化 / 收托盘 / 被盖住），
     用户回到应用时看到的可能还是几十分钟前的结论。所以「重新可见」必须补一次。
     变异：删掉这两个监听 ⇒ 本条红；把它们挪到 `if (!autoCheck) return` 之前
     ⇒ 「关掉后仍在自动查」那条红。 */
  if (!/document\.addEventListener\("visibilitychange"/.test(app)) {
    throw new Error("没有监听 visibilitychange —— 最小化 / 托盘恢复后要干等下一个 30 分钟");
  }
  if (!/window\.addEventListener\("focus"/.test(app)) {
    throw new Error("没有监听 focus —— 窗口一直可见但用户刚切回来时不会补查");
  }
  if (!/removeEventListener\("visibilitychange"/.test(app)) {
    throw new Error("visibilitychange 监听没有在 cleanup 里移除（effect 重跑会累积监听）");
  }
  if (!/document\.visibilityState === "visible"/.test(app)) {
    throw new Error("visibilitychange 没有判 visibilityState —— 切走（hidden）时也会发请求");
  }
  /* 补查**不得**传 force：焦点切换是高频事件，强制刷新会变成 GitHub 请求风暴。
     节流交给后端缓存（`update.rs::CACHE_TTL_SECS`，5 分钟）。 */
  if (/checkUpdate\([^)]*true/.test(app)) {
    throw new Error("App.tsx 的自动检查传了 force —— 每次 alt-tab 都会真发请求");
  }
  const pref = readCode("src/lib/update-preference.ts");
  if (!/AUTO_CHECK_UPDATE_INTERVAL_MS\s*=\s*30 \* 60 \* 1000/.test(pref)) {
    throw new Error("间隔常量不是 30 分钟 —— 与开关说明「每 30 分钟检查一次」不符");
  }
  return "开关 ↔ 轮询同源 · 关掉即短路 · 间隔 30 分钟 · 可见/聚焦补查（不传 force）";
});

check("★ 2026-10-27 刷新口径：Trae 快照在积分落盘后读取 + 三层结果判定", () => {
  const page = readCode(TRAE_PAGE);
  /* 顺序：积分（批量）与签到并行 ⇒ 结束后**再**读账号快照。
     变异：把 `loadAllWithResult()` 放回 `Promise.allSettled` 里 ⇒ 快照先回来，
     积分后落盘 ⇒ 刷新结束仍显示旧值（用户报障原文「刷新后积分还是旧值」）。 */
  if (
    !/await Promise\.allSettled\(\[[\s\S]{0,400}?traeRefreshCredits\(undefined, variant\)[\s\S]{0,400}?\]\);[\s\S]{0,500}?await loadAllWithResult\(\)/.test(
      page,
    )
  ) {
    throw new Error("Trae 一键刷新没有「先积分、后读快照」—— 快照可能读到积分落盘前的旧值");
  }
  if (!/snapshotResult\.ok/.test(page)) {
    throw new Error("Trae 一键刷新没有把「快照读取失败」计入结果判定");
  }
  if (!/credits\.value\.failed/.test(page) || !/checkinFailed/.test(page)) {
    throw new Error("Trae 一键刷新没有按积分 / 签到逐层判定 —— 部分失败会被报成全部成功");
  }
  /* 单账号积分刷新：落盘后必须同步页面快照。 */
  if (!/traeRefreshCredits\(account\.userId, variant\)[\s\S]{0,300}?loadAllWithResult\(\)/.test(page)) {
    throw new Error("Trae 单账号积分刷新后没有同步页面快照（只弹 toast、数字不变）");
  }
  /* 失败必须传给刷新状态管理层：错误 toast 在 `refreshBusy.run` **外面**。
     变异：把 catch 塞回任务内部 ⇒ 任务总是 resolve ⇒ 失败项仍亮「已更新」。 */
  for (const [name, code] of [
    ["Trae", page],
    ["WB", readCode(WB_PAGE)],
  ]) {
    if (
      !/refreshBusy\.run\([\s\S]{0,2500}?toast\.success[\s\S]{0,150}?\}\);\s*\}\s*catch \(e\)/.test(code)
    ) {
      throw new Error(`${name} 单账号刷新的错误 toast 又回到了任务内部 —— 失败项会亮「已更新」`);
    }
  }
  /* 缓存 key 与 loader 必须**成对**捕获：loader 按 key 存档，调用时用闭包里的旧 key 反查；
     `load` 参数里不得再出现惰性的 `loaderRef.current()`。 */
  const cached = readCode("src/lib/use-cached-resource.ts");
  if (/load\(key,\s*\(\)\s*=>\s*loaderRef\.current\(\)/.test(cached)) {
    throw new Error("缓存层仍把 loaderRef.current() 作为 load 的惰性参数 —— 切区后会把新区域数据写进旧 key");
  }
  if (/loaderRef\.current/.test(cached)) {
    throw new Error("缓存层仍保留单一 loaderRef —— 切区后旧 key 会读到新区域的 loader");
  }
  if (!/const loadOnce = loaderByKey\.current\.get\(key\) \?\? loader;[\s\S]{0,80}?load\(key, \(\) => loadOnce\(\)/.test(cached)) {
    throw new Error("缓存层没有按键保存 loader（key 与 loader 必须同一时刻捕获）");
  }
  /* 被取代的刷新必须显式回报，不能当成成功。 */
  const resources = readCode("src/stores/resources.ts");
  if (!/superseded: boolean/.test(resources) || !/isStale\(\)\) return \{ ok: false, superseded: true/.test(resources)) {
    throw new Error("资源缓存没有回报 superseded —— 被后发请求取代的刷新仍会被调用方当成成功");
  }
  if (!/snapshotResult\.superseded/.test(page)) {
    throw new Error("Trae 一键刷新没有处理「快照被取代」—— 过期结果会被说成已刷新");
  }
  /* 签到成功必须替换旧的失败条目（失败不是可继承的事实）。 */
  if (/if \(!entry\?\.ok \|\| entry\.todayCheckedIn\) continue;/.test(page)) {
    throw new Error("签到成功仍跳过 ok:false 的旧条目 —— 抽屉会继续显示「读不到」");
  }
  if (!/ok: true, todayCheckedIn: true, source: "ledger"/.test(page)) {
    throw new Error("签到成功没有用已确认事实替换旧的失败条目");
  }
  return "积分+签到并行 · 快照回读在后 · 三层判定 · 单账号落盘后同步快照 · 失败不亮已更新 · key/loader 成对 · superseded · 签到覆盖失败条目";
});
};
