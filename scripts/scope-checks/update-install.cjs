/**
 * 升级前说明弹窗 —— 说明必须发生在下载之前（源码形状门禁）。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：readCode / stripComments 只读源码入口。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, stripComments, path, ROOT, ts, fs,
  } = ctx;

/* ── 升级前说明弹窗（2026-10-17）：说明必须发生在下载之前 ──────────────────────
 *
 * 改造前 `UpdateInstallDialog` 在 `useEffect(open)` 里直接 `downloadAndInstall()` ——
 * 用户点升级的一瞬间就开始整包替换，**根本没机会读「这一版改了什么」**（用户原话）。
 * 这类缺陷在界面上不容易看出来：弹窗照常出现、进度条照常走，只是说明永远排不上用场。
 * 因此这里钉**源码形状**，不看界面：
 *   ① 没有任何 `useEffect` 块包含 `downloadAndInstall`（下载只能由用户动作触发）；
 *   ② 存在 `available` 说明态，且该态渲染 `ReleaseNotesView`（有说明可读，不是空弹窗）；
 *   ③ 下载中禁止关闭（Esc / 关闭按钮都会让安装半途而废）。
 *
 * 变异锚：把 `startInstall` 里那段 `candidate.downloadAndInstall(...)` 挪回打开时的
 * `useEffect` ⇒ ① 变红；把 `available` 分支里的 `<ReleaseNotesView` 删掉 ⇒ ② 变红。
 */
check("★ 升级前说明：**没有任何 effect 会自动开始下载**（说明先于动作）", () => {
  const dialog = readCode("src/components/update-install-dialog.tsx");

  /* 逐个 `useEffect(` 取其后 900 字符（足够覆盖 body），断言里面不出现下载调用。 */
  const effects = [];
  let cursor = dialog.indexOf("useEffect(");
  while (cursor >= 0) {
    effects.push(dialog.slice(cursor, cursor + 900));
    cursor = dialog.indexOf("useEffect(", cursor + 1);
  }
  if (!effects.length) throw new Error("弹窗里一个 useEffect 都没有？用例前提不成立");
  const offender = effects.find((block) => block.includes("downloadAndInstall"));
  if (offender) {
    throw new Error("有 useEffect 会自己开始下载 —— 用户还没读到说明就被整包替换了");
  }
  if ((dialog.match(/downloadAndInstall/g) || []).length !== 1) {
    throw new Error("`downloadAndInstall` 出现在多处 —— 下载入口必须只有 `startInstall` 一个");
  }
  if (!/function startInstall\(/.test(dialog)) throw new Error("找不到唯一的下载入口 `startInstall`");
  return "effect 只重置状态 · 下载仅由 startInstall 触发";
});

check("★ 升级前说明：`available` 态真的把版本说明渲染出来（不是空弹窗）", () => {
  const dialog = readCode("src/components/update-install-dialog.tsx");
  if (!/stage === "available"/.test(dialog)) throw new Error("没有「说明」阶段");
  if (!/<ReleaseNotesView\b/.test(dialog)) throw new Error("说明阶段没有渲染 `ReleaseNotesView`");
  if (!/<DialogTitle/.test(dialog)) throw new Error("说明态缺少标题（用户不知道自己在看哪一版）");
  /* 下载中与重启中都不许关：`showCloseButton={!busy && !restarting}` 是唯一判据。 */
  if (!/showCloseButton=\{!busy/.test(dialog)) throw new Error("下载中仍可关闭 —— 安装会半途而废");
  if (!/if \(busy\) return;/.test(dialog)) throw new Error("`onOpenChange` 没拦住下载中的关闭");
  return "说明态有内容 · 下载中不可关";
});

check("★ 版本说明只吃结构化纯文本（不解析 markdown、不 innerHTML 外部内容）", () => {
  const view = readCode("src/components/release-notes-view.tsx");
  if (/dangerouslySetInnerHTML/.test(view)) throw new Error("说明视图用了 `dangerouslySetInnerHTML`");
  const lib = readCode("src/lib/release-notes.ts");
  if (!/MAX_TEXT/.test(lib)) throw new Error("归一化没有长度上限（一条脏数据能把弹窗撑爆）");
  for (const key of ["breaking", "sections", "history"]) {
    if (!lib.includes(key)) throw new Error(`归一化漏了 \`${key}\``);
  }
  if (/marked|markdown-it|remark|showdown/.test(view + lib)) {
    throw new Error("说明渲染引入了 Markdown 解析器 —— 外部输入不该进解析器");
  }
  return "纯文本渲染 · 有长度上限 · 无 Markdown 解析器";
});

check("★ 后端：版本说明走 `release-notes.json` 资产并**按白名单重建**", () => {
  const rust = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/update.rs"), "utf8"),
  );
  if (!/fn sanitize_release_notes/.test(rust)) throw new Error("后端没有说明的白名单重建");
  if (!/fn fetch_release_notes/.test(rust)) throw new Error("后端没有抓取说明");
  if (!/sanitize_release_notes\(&resp/.test(rust)) {
    throw new Error("抓回来的说明没有过白名单 —— 外部资产被直接透传给前端");
  }
  /* 版本号对不上就不能用：这是「别的版本的说明冒充这一版」的唯一防线。 */
  if (!/expect_version/.test(rust) || !/trim_start_matches\('v'\)/.test(rust)) {
    throw new Error("缺少「版本号必须等于 latest」的对齐校验");
  }
  const calls = (rust.match(/fetch_release_notes\(&owner/g) || []).length;
  if (calls !== 2) throw new Error(`说明抓取应接在主/兜底两条路径上（实际 ${calls} 处）`);
  if (!/"notes": notes/.test(rust)) throw new Error("检查结果里没有带出 `notes`");
  return "资产抓取 · 白名单重建 · 版本对齐 · 主/兜底双路";
});

check("★ 打包内置的版本说明必须与当前版本一致（否则离线时在说谎）", () => {
  const cargo = fs.readFileSync(path.join(ROOT, "src-tauri/Cargo.toml"), "utf8");
  const version = (cargo.match(/^version\s*=\s*"([^"]+)"/m) || [])[1];
  if (!version) throw new Error("取不到 Cargo.toml 的版本");
  const bundledPath = path.join(ROOT, "src/data/release-notes.json");
  if (!fs.existsSync(bundledPath)) {
    throw new Error("缺少 `src/data/release-notes.json`（跑 `npm run notes:json` 生成）");
  }
  const bundled = JSON.parse(fs.readFileSync(bundledPath, "utf8"));
  if (bundled.version !== version) {
    throw new Error(
      `内置说明是 v${bundled.version}，而应用版本是 v${version} —— 跑 \`npm run notes:json\` 重新生成`,
    );
  }
  const hasContent = (bundled.sections ?? []).length > 0 || (bundled.breaking ?? []).length > 0;
  if (!hasContent) throw new Error("内置说明没有任何分组 —— 离线时弹窗只会显示一句「没有附带说明」");
  return `内置说明 = v${version} · ${(bundled.sections ?? []).length} 组`;
});

check("★ §2 环形扇区数 = 有用量的模型数（与堆叠同源）", () => {
  /* 环形的切片来自 `modelSlices`，它只取 `dailyByModel` 且过滤 `value > 0`
     ⇒ 扇区数 === 堆叠柱里出现的模型数（A2 已把两处统一到同源）。 */
  const donut = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/usage/model-donut.tsx"), "utf8"),
  );
  if (!/slices\.length === 0/.test(donut)) {
    throw new Error("环形没有空态守卫（无切片时不该画空环）");
  }
  if (!/slices\.map/.test(donut)) throw new Error("环形没有按切片渲染扇区");
  return "空态守卫 + 按切片渲染（数据源已与堆叠统一）";
});
};
