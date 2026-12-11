/**
 * 文案域：**Trae 产品线 · 组件**（中文，键的权威之一）。
 *
 * 归属文件：
 * `src/components/trae-account-card.tsx`、`src/components/trae-oauth-login-dialog.tsx`、
 * `src/components/trae-import-accounts-dialog.tsx`、`src/components/trae-export-accounts-dialog.tsx`、
 * `src/components/gateway/trae-{model-list,request-log,integration-guide,account-pool-card,api-key-table}.tsx`
 *
 * ⚠️ 命名空间用 `trae`（不是 `traeComponents`）：与页面域共用前缀、靠二级段区分
 * （`trae.page.*` / `trae.comp.*`），因为两者本就是同一产品的文案。
 *
 * 键前缀：`trae.comp.`
 */
export const zh = {
  // =====================================================================
  // trae-types.ts —— 程序位 / 标识的展示名
  // =====================================================================
  // 品牌名中英同形，仍走词表：新增程序位时 `TranslationKey` 会编译期提醒补英文条目。
  //
  // ★★ 命名规则（用户确认，2026-10-13 更正）：**国内版带 ` CN` 后缀、国际版不带后缀**。
  // 六个名字**逐字等于客户端自己的字符串**（`nameAlias` / `nameShort`，本机 `product.json`
  // 实测）⇒ 一个都不是我们编的：
  //
  //   | 程序位 | 国内版 | 国际版 |
  //   |:---|:---|:---|
  //   | TraeWork | `TraeWork CN` | `TraeWork` |
  //   | TraeCode | `TraeCode CN` | `TraeCode` |
  //   | Trae（合并版） | `Trae CN` | `Trae` |
  //
  // ⚠️ 更正前的约定是「国际版带 `AI` 后缀」—— 那是**错的**：它凭空造了
  // `Trae AI` / `TraeWork AI` 这类客户端根本不用的名字，而且 `Trae AI` 会同时指
  // 国际 TraeCode 与国际合并版（Key 归属下拉里两个同名选项）。
  // 六个名字两两不同有两条护栏：Rust `region::tests::六个程序位的展示名两两不同`
  // + 跨语言门禁（本表兜底值 vs `region.rs` 的 `display_name`）。
  //
  // ⚠️ `traeWork` / `traeCode` / `trae` 三个**区域无关**的键（`traeProgramLabel` 用）
  // 保持不带区域后缀的家族名；带区域的那几个键见下。
  // 合并后的客户端（issue #20）：客户端自己就叫 `Trae CN` / `Trae`。
  // 两者是**各自独立的变体**（`trae_merged` / `global_trae_merged`），
  // 标识与快照目录都与 `traeCode*` 不同。
  "trae.program.trae": "Trae",
  "trae.program.traeCn": "Trae CN",
  "trae.program.traeGlobal": "Trae",

  // =====================================================================
  // Trae 侧的**区域名**（用户 2026-10-13 定：用客户端自己的产品名）
  // =====================================================================
  // 取客户端在该区域的 `nameShort`：国内版客户端叫 `Trae CN`、国际版叫 `Trae`。
  //
  // ⚠️ 与 `shared.region.version.*`（`国内版` / `国际版`）**分工不同**，别混：
  //   - `shared.region.version.*` 是**跨平台**的区域**词**，用于**组合**标签
  //     （作用域芯片 = 平台 + 区域词，见 `scope-chip.tsx` ⇒「Trae 国内版」）。
  //     它也被 WorkBuddy 读（`region.ts`），所以**不能**改成 Trae 产品名
  //     （会变成「Trae Trae CN」与「WorkBuddy Trae CN」）。
  //   - `trae.region.*` 是 Trae 侧**单独**说「哪个区域」时用的**名**（Key 归属提示、
  //     后端文案、`env_status.variantLabel`）—— 与后端 `TraeRegion::display_name` 同源。
  //
  // ⚠️ 它与 `trae.program.traeCn` / `trae.program.traeGlobal`（合并版程序位）
  // **逐字相同**（`Trae CN` / `Trae`）—— 客户端的产品名本就同时指这两件事，
  // 用户明确选择如此。两者分属**区域轴**与**程序位轴**，别去重。
  "trae.region.cn": "Trae CN",
  "trae.region.global": "Trae",

  // =====================================================================
  // trae-account-card.tsx —— Trae 账号卡片
  // =====================================================================
  // ---- JWT 状态 ----
  /* ★ 2026-10-29（用户要求与 WB / Qoder 统一）：`hours.unknown/expired/minutes/hours/days`
     与 `jwt.valid` / `jwt.warn` / `jwt.expired` / `jwt.validTip` 已删 —— 状态词改用
     `shared.stat.credentialOk` / `shared.stat.credentialExpired`，到期时刻由「凭据到期」
     行给出，不再显示剩余天数。`unparsable` 保留：WB / Qoder 没有这一态，不能编「有效」。 */
  "trae.comp.card.jwt.unparsable": "无法解析",

  // ---- 到期 ----
  "trae.comp.card.expiry.permanent": "长期有效",
  "trae.comp.card.expiry.short": "{date} 到期",
  // ⚠️ 2026-10-12：卡片按原型删掉「大数字行 + 近期到期逐包列表」后，
  // `expiry.cooldownUntil` / `expiry.earliest` / `expiry.none` / `expiry.noneShort`
  // 与 `section.expiring` / `package.tip` / `package.remaining` / `package.empty`
  // 均已无引用，一并删除。

  // ---- 正文行标签 ----
  "trae.comp.card.label.device": "设备",
  "trae.comp.card.label.jwtExpiry": "JWT 到期",
  "trae.comp.card.label.addedAt": "加入时间",
  "trae.comp.card.label.updatedAt": "最近更新",
  "trae.comp.card.label.group": "分组",

  // ---- 状态标签 ----
  "trae.comp.card.chip.checked": "已签到",
  // ★ 2026-10-12：与 WorkBuddy 卡片**同一组槽位**（原型对两个平台用同一个渲染器）。
  // ★ 2026-10-26：`chip.toolsInUse`（使用中 {n} 个工具）随卡片去重一并删除 ——
  //   页脚程序位行已直接显示哪些工具在亮，计数是重复信息（与 WB 侧同批）。
  "trae.comp.card.chip.expired": "凭据已过期",
  "trae.comp.card.chip.needRelogin": "需重新登录",
  // ★ 2026-10-26（复刻 WB）：`chip.expiringToday / Tomorrow / Date / TipTitle / TipLine / TipMore`
  //   六条已删 —— Trae 的临期不再是一枚徽章，改成指标行里的一段文字，文案与 tooltip 都走
  //   共享的 `nextExpiryLabel` / `expiryTooltipLines`（与 WB 逐字一致）。
  "trae.comp.card.chip.unchecked": "今日未签到",
  "trae.comp.card.chip.cooling": "冷却中",
  "trae.comp.card.chip.jwtAuto": "自动刷新 JWT",
  "trae.comp.card.chip.jwtManual": "支持刷新 JWT",
  "trae.comp.card.cooldown.until": " · 至 {time}",
  "trae.comp.card.cooldown.fallback": "冷却中（{type}）",
  "trae.comp.card.chip.authRejected": "凭据被拒（可自愈）",
  "trae.comp.card.chip.snapshotStale": "快照较旧",
  "trae.comp.card.snapshotStaleTip":
    "客户端登录快照（{time} 保存）的凭据比账号库旧，不代表当前客户端登录已失效。切换后可能需要重新登录；请先在 Trae 客户端确认该账号的登录状态并「保存登录态」",
  "trae.comp.card.chip.snapshotDivergent": "凭据不同源",
  "trae.comp.card.snapshotDivergentTip":
    "客户端登录快照（{time} 保存）与账号库不属于同一条登录会话，无法判断新旧。切换后可能需要重新登录；请先在 Trae 客户端确认该账号的登录状态并「保存登录态」",
  // 缺快照 / 读不出：卡片上就说清「下一步做什么」，不要等到用户点了切换才讲（§12.4）。
  "trae.comp.card.chip.snapshotMissing": "缺少登录快照",
  "trae.comp.card.snapshotMissingTip":
    "该账号还没有登录态快照。可以直接点「切换」尝试用账号库凭据在本机重建（实验）；重建不可用时，需在对应客户端登录该账号并完全退出，再回到本页自动补存。",
  "trae.comp.card.chip.snapshotUnverifiable": "登录态无法确认",
  "trae.comp.card.snapshotUnverifiableTip":
    "读不出客户端登录态（客户端可能正在运行，或凭据文件被占用）。请关闭客户端后点「刷新」重试；仍读不出时可以继续切换，但可能要在客户端重新登录",
  // ---- 冷却态 → 用户动作（唯一口径，见 src/lib/trae-cooldown.ts） ----
  "trae.comp.card.cooldown.hint.sessionDead":
    "上游已作废这个会话（12153）。请重新登录；凭据换新后这条标记会自动消失，也可在菜单里「解除冷却」",
  "trae.comp.card.cooldown.hint.authRejected":
    "上游拒了这份 access token，但没有作废会话 —— 多半是过期，保活刷新一轮就会自己恢复（约 60 秒）",
  "trae.comp.card.cooldown.hint.planLimit": "套餐额度已用尽，等额度重置或换一个账号",
  "trae.comp.card.cooldown.hint.transient":
    "限流或上游抖动，冷却到期后自动恢复；到期后第一条成功请求会立刻清掉它",
  "trae.comp.card.cooldown.age.justNow": "刚刚",
  "trae.comp.card.cooldown.age.minutes": "{minutes} 分钟前",
  "trae.comp.card.cooldown.age.hours": "{minutes} 小时前",
  "trae.comp.card.cooldown.age.days": "{minutes} 天前",

  // ---- 程序切换控件 ----
  "trae.comp.card.currentOf": "{label} 当前账号",
  "trae.comp.card.switch.tip": "切换为 {label} 当前账号（会重启 {label}）",
  "trae.comp.card.switch.missing": "未检测到 {label}",
  // 「装了但没数据目录」是第三种形态，与「没装」的下一步动作**完全不同**：
  // 装了要去启动一次，没装要去安装。合成一句话会让用户按错的指引操作。
  "trae.comp.card.switch.noDataDir": "{label} 还没有客户端数据目录 —— 先启动一次 {label} 并登录，再保存登录态",
  "trae.comp.card.switch.aria": "切换到 {label}",
  "trae.comp.card.switch.ariaBusy": "正在切换到 {label}",
  "trae.comp.card.switch.busy": "切换中…",
  // ⚠️ 2026-10-10：原「跨区域程序位引导切区域」两条文案（`regionHint` / `guideRegion`）已删除。
  //    用户要求**国内版不显示国际版的程序位** ⇒ `programsFor` 只返回本区域程序位，
  //    跨区域按钮永远不出现，那两条文案再无引用（`guideRegion` 在此之前就已无引用）。

  // ---- 操作菜单 ----
  "trae.comp.card.manage.aria": "管理账号 {name}",
  "trae.comp.card.manage.title": "更多账号操作",
  "trae.comp.card.selectAria": "选择账号 {name}",
  "trae.comp.card.menu.save": "保存登录态",
  "trae.comp.card.menu.refreshJwt": "刷新 JWT",
  "trae.comp.card.menu.refreshCredits": "刷新积分",
  "trae.comp.card.menu.checkin": "手动签到",
  "trae.comp.card.menu.thaw": "解除冷却",
  "trae.comp.card.menu.delete": "删除账号",

  // ---- 积分区 ----
  "trae.comp.card.credits.remaining": "剩余积分",
  // issue #44：原文案让用户「点右上角菜单『刷新积分』」，而菜单里根本没有这一项 ——
  // 现在提示只说事实，出口是同一行右侧那枚真的能点的按钮。
  "trae.comp.card.credits.notQueried": "尚未查询到积分",
  "trae.comp.card.credits.refresh": "刷新积分",
  "trae.comp.card.section.info": "账号信息",
  "trae.comp.card.package.fallback": "积分包",
  // P4：抽屉 `DetailPack` 的「已用 / 到期」文本（与 WorkBuddy 抽屉同形，各平台自持文案）。
  "trae.comp.card.package.used": "已用 {n}",
  "trae.comp.card.package.expired": "已到期",

  // ---- 操作说明（作为「更多」菜单项的 `title`）----
  // P4：卡片瘦身把页脚的「保存登录态 / 刷新 JWT」两枚按钮收回菜单（菜单本就有同名项），
  // 原来的说明文案改挂在菜单项的 `title` 上 —— 不可用时的**原因**不能一起丢掉。
  // ★ 必须说明「会先关客户端」：备份是文件拷贝，客户端运行时 Cookie / leveldb / SQLite WAL
  //   被独占锁定，此时拷出来的快照是坏的（切过去会变成未登录）。用户得知道客户端会重启一次。
  "trae.comp.card.action.saveTip": "把客户端此刻的登录态保存到该账号名下（切换时用它恢复）；会先关闭并重新打开客户端",
  // 保存的目标只能是「该账号此刻登录着的那个程序位」—— 一个都没有时后端守卫也会拒绝，
  // 所以就地禁用并说明，别让用户点了再吃一句看不懂的拒绝。
  "trae.comp.card.action.saveNoLogin": "该账号当前没有登录在任何 Trae 客户端上 —— 先在客户端里登录它，再保存",
  "trae.comp.card.action.refreshJwtTip": "用 refresh token 换一份新的 JWT",
  // issue #44：这条说明挂在两个入口上（积分提示行的按钮 / 菜单项）—— 要写清「只动这一个账号」，
  // 否则用户仍会以为必须全选账号才能刷。
  "trae.comp.card.action.refreshCreditsTip": "只重新查询该账号的剩余积分，不必全选账号批量刷新",
  "trae.comp.card.footer.updatedAt": "{time} 更新",
  "trae.comp.card.footer.noUpdate": "未记录更新时间",
  // ★ 2026-10-26：`footer.updatedTip` 已删 —— 卡片指标行不再显示「N 天前」，
  //   更新时间只在详情抽屉的信息区出现。

  // ---- 卡片头部与指标行（原型 `.acct-top` / `.acct-metrics`）----
  // ★ 与 WorkBuddy 卡片**同名同义**（`wbAccounts.card.currentLogin` / `.metric.*`）：
  //   两个产品分区的卡片是同一套结构，文案也不该各写一版。
  // ★ 2026-10-26：`metric.expiry`（「到期」）已删 —— 指标行不再有独立的「到期」格，
  //   临期改用共享的 `nextExpiryLabel`（「21.07 积分 10-31 09:23 到期」）。
  "trae.comp.card.currentLogin": "当前登录",
  "trae.comp.card.metric.credits": "积分",
  // ★ 2026-10-28（用户要求）：与 WB 同口径的「优先」标记 —— 指标行末位的纯文字。
  "trae.comp.card.priority": "优先",
  "trae.comp.card.priorityTip": "建议优先使用",
  // ★ 2026-10-26：没有积分明细（`creditPackages` 为空）时的临期兜底 —— 只报时刻、不编金额。
  //   `creditsExpireAt` 是账号列表本来就带的，任何时刻都能给出「什么时候到期」。
  "trae.comp.card.expiryOn": "{date} 到期",
  "trae.comp.card.expiryOnTip": "积分到期时间（尚未刷新积分明细，因此不含金额）",

  // ---- 详情抽屉的信息区块（由 TraeAccountsPage 装配后注入）----
  // ★ 2026-10-27（用户要求「参考 WorkBuddy，去掉概览里重复的积分 / 凭据区块」）：
  //   概览只留一个「账号信息」块，`section.credits` / `section.credential` 随区块一并删除。
  "trae.comp.card.detail.section.account": "账号信息",

  // ---- 详情（P4 起由共享抽屉 `account-detail-drawer.tsx` 承载）----
  // （★ 2026-10-27：菜单的「查看详情」入口已删 —— 详情走卡片本体点击，键一并移除。）
  // ★ 2026-10-29：抽屉副标题改由共享 `shared.drawer.subtitleUid` 生成（只显示 UID）
  //   ⇒ `trae.comp.card.detail.subtitle` 已删除。
  // ★ 2026-10-27：概览不再重复账号 ID（抽屉副标题已带 UID），「凭据到期」只在凭据页签展示。
  "trae.comp.card.detail.jwtExpiry": "凭据到期",
  "trae.comp.card.detail.jwtAutoRefresh": "自动刷新 JWT",
  "trae.comp.card.detail.deviceId": "设备标识",
  "trae.comp.card.detail.cooldown": "冷却",
  "trae.comp.card.detail.none": "无",
  "trae.comp.card.detail.jwtAutoOn": "本次将续期",
  "trae.comp.card.detail.jwtAutoOff": "到期前自动续期",
  "trae.comp.card.detail.jwtAutoDisabled": "已关闭（仅可手动刷新）",
  "trae.comp.card.detail.noRefreshToken": "无 refresh token",

  // =====================================================================
  // trae-oauth-login-dialog.tsx —— OAuth 网页登录
  // =====================================================================
  "trae.comp.oauth.title": "OAuth 网页登录 · {variant}",
  "trae.comp.oauth.desc.lead": "在浏览器中登录",
  "trae.comp.oauth.desc.mid": "并授权，应用会自动接住回调并把账号采集到",
  "trae.comp.oauth.desc.tail": "的账号库，无需粘贴任何令牌。",
  "trae.comp.oauth.error.fallback": "登录失败",
  "trae.comp.oauth.error.timeout": "等待授权超时（{seconds} 秒）。请确认浏览器里已完成授权；若已授权但仍超时，通常是授权页没有把回调打回本机监听端口（端口见下方）。可先关闭弹窗后重试；若反复超时，请确认本机 17388 端口未被其它程序占用。也可改用「导入本机账号」。",
  "trae.comp.oauth.start": "开始 {variant} 网页登录",
  "trae.comp.oauth.startBusy": "正在为 {variant} 发起登录…",
  "trae.comp.oauth.waiting": "正在等待授权，请在浏览器完成登录…",
  "trae.comp.oauth.remaining": "剩余 {time}",
  "trae.comp.oauth.callback": "本机回调监听：",
  "trae.comp.oauth.result": "已添加账号：{name}",
  "trae.comp.oauth.close": "关闭",
  "trae.comp.oauth.done": "完成",
  "trae.comp.oauth.retry": "重新发起登录",
  "trae.comp.oauth.retryBusy": "正在发起登录…",
  "trae.comp.oauth.launch": "启动 {variant} 客户端",
  "trae.comp.oauth.launchBusy": "正在启动 {variant} 客户端…",
  // ---- 远程 / 无客户端部署（issue #62）：授权页要探 127.0.0.1:17388 ----
  "trae.comp.oauth.tunnel.title": "远程部署要多一步：授权页会探本机 {port}",
  "trae.comp.oauth.tunnel.desc": "Trae 授权页停在「认证中」时会去探 127.0.0.1:{port} 确认客户端在线。服务器上没有这个端口，而你点授权的浏览器在自己电脑上 —— 先在自己电脑开一条端口转发接过去，转发后别关终端：",
  "trae.comp.oauth.tunnel.copy": "复制命令",
  "trae.comp.oauth.tunnel.copied": "已复制",
  "trae.comp.oauth.pasteCallback.title": "回调没打回来？把地址栏整串贴进来",
  "trae.comp.oauth.pasteCallback.hint": "授权完成后浏览器会跳向 127.0.0.1:{port}/authorize?… 并打不开 —— 把那一整串地址复制到这里，由服务端补完兑换。",
  "trae.comp.oauth.pasteCallback.placeholder": "http://127.0.0.1:{port}/authorize?authCodeInfo=…",
  "trae.comp.oauth.pasteCallback.submit": "提交回调",
  "trae.comp.oauth.pasteCallback.busy": "正在兑换…",
  "trae.comp.oauth.keyNote": "另外：Trae 的换 token 与续期都用客户端 storage.json 里的 icube 设备私钥。本机没有客户端就没有这把钥匙 —— 把装了客户端那台机器的 storage.json 拷到服务器同一路径，或改用「导入备份」（备份不含私钥，续期会失败，只能用到 access_token 过期）。",
  "trae.comp.oauth.launchOk": "已启动 {variant} 客户端。等它写完设备凭据（首次启动还会弹出登录页，按提示登录一次），再点「重新发起登录」。",

  // =====================================================================
  // trae-import-accounts-dialog.tsx —— 导入账号
  // =====================================================================
  "trae.comp.import.title": "导入账号",
  "trae.comp.import.desc": "选择 Trae 账号备份 JSON，勾选要导入的账号。普通备份不含客户端登录态，换机后可能需要重新登录。",
  "trae.comp.import.uid": "UID · {uid}",
  "trae.comp.import.item": "第 {index} 项",
  "trae.comp.import.chooseFile": "选择文件",
  "trae.comp.import.parsing": "正在解析…",
  "trae.comp.import.summary": "共 {total} 个账号，已选 {count} 个",
  "trae.comp.import.selectAll": "全选",
  "trae.comp.import.deselectAll": "取消全选",
  "trae.comp.import.missingJwt": "缺少 JWT",
  "trae.comp.import.cancel": "取消",
  "trae.comp.import.busy": "导入中…",
  "trae.comp.import.submit": "导入勾选账号",

  // =====================================================================
  // 登录态迁移包（trae-import-accounts-dialog / trae-export-accounts-dialog）
  //
  // 与「导出账号」是两件事：账号导出只有 JWT + refresh_token，目标机仍要重新登录一次；
  // 迁移包带的是客户端登录态本体（含设备身份），导入后直接可切。
  // =====================================================================
  "trae.comp.carrier.detected": "检测到登录态迁移包（账号 {uid}）",
  "trae.comp.carrier.meta": "来源 {app} · 导出于 {time}",
  "trae.comp.carrier.explain": "导入后会在本机落成该账号的登录态快照，之后可尝试直接点「切换」；跨机效果尚未完成验证。",
  "trae.comp.carrier.noSessionDb": "迁移包里没有会话库（state.vscdb）。若本机曾登录过其他账号，切换后可能被客户端判为不一致而登出——建议回到源机重新导出。",
  "trae.comp.carrier.import": "导入登录态",
  "trae.comp.carrier.importing": "导入中…",
  "trae.comp.carrier.done": "已导入，可尝试点「切换」验证",
  "trae.comp.carrier.skipped": "本机已有该账号的快照，未覆盖（只增不改）",
  "trae.comp.carrier.doneBtn": "完成",
  "trae.comp.carrier.createdAccount": "已在账号库中新增该账号（凭据取自迁移包）",
  "trae.comp.export.packLogin": "同时打包登录态（跨机效果尚未完成验证）",
  "trae.comp.export.packLoginHint": "需先关闭 Trae 客户端，且只能打包「当前正登录着的那个账号」；仅可勾选一个账号。",
  "trae.comp.export.carrierPacked": "已打包登录态（设备 {device} · {files} 个文件）",

  // =====================================================================
  // trae-client-login-guide-dialog.tsx —— 缺快照时的客户端登录引导
  //
  // 只做「登录之后的自动化」：打开客户端 → 轮询本机登录态 → 检测到完整现场后
  // 交给 switch_account 关闭 / 保存 / 恢复。前端不写任何客户端文件。
  // =====================================================================
  "trae.comp.loginGuide.title": "先在 {client} 登录该账号",
  "trae.comp.loginGuide.desc":
    "账号 {name} 已加入账号库，但本机还没有它的客户端登录态。请在 {client} 里登录该账号；检测到登录完成后会先保存登录态，再自动完成切换。",
  "trae.comp.loginGuide.launch": "打开 {client} 并登录",
  "trae.comp.loginGuide.launchBusy": "正在启动 {client}…",
  "trae.comp.loginGuide.waiting": "正在等待 {client} 登录 {name}…",
  "trae.comp.loginGuide.waitHint":
    "登录后无需手动关闭客户端；检测到登录完成会自动关闭并保存。请先保存客户端里未保存的内容。",
  "trae.comp.loginGuide.checkNow": "我已登录，开始检测",
  "trae.comp.loginGuide.ready": "已检测到 {name} 的完整登录态",
  "trae.comp.loginGuide.countdown": "{seconds} 秒后自动继续切换",
  "trae.comp.loginGuide.cancelCountdown": "取消自动继续",
  "trae.comp.loginGuide.continueNow": "立即继续",
  "trae.comp.loginGuide.warningBody":
    "继续后会先优雅关闭 {client}、保存当前登录态，再恢复目标账号的登录态。未保存的文件可能丢失，请先保存。",
  "trae.comp.loginGuide.useCarrier": "改用登录态迁移包",
  "trae.comp.loginGuide.cancel": "取消",
  "trae.comp.loginGuide.error.unknownAccount":
    "账号库里已经没有该账号（可能已被删除），请刷新后重试。",
  "trae.comp.loginGuide.error.launchFailed": "启动 {client} 失败：{error}",
  "trae.comp.loginGuide.error.readFailed": "读取客户端登录状态失败：{error}",
  "trae.comp.loginGuide.rebuild.hint":
    "实验功能：用账号库里的凭据在本机直接重建登录态，不必先在客户端登录。开始前请先完全退出 {client}（含托盘图标）——重建会轮换该账号的 refresh token；随后的切换会关闭客户端，完成后是否重开由下方「自动重开」勾选决定。只在该账号还没有快照时可用。",
  "trae.comp.loginGuide.rebuild.action": "本机重建登录态并切换（实验）",
  "trae.comp.loginGuide.rebuild.confirm": "确认重建并切换",
  "trae.comp.loginGuide.rebuild.busy": "正在重建登录态…",
  "trae.comp.loginGuide.rebuild.continueAnyway": "直接继续切换（不重建）",
  "trae.comp.loginGuide.rebuild.failed":
    "重建并切换未完成：{error}。可重试重建，或在槽位已生成时直接继续切换。",
  "trae.comp.loginGuide.rebuild.blocked": "另一个操作正在进行，请稍后再试。",

  // =====================================================================
  // trae-export-accounts-dialog.tsx —— 导出账号
  // =====================================================================
  "trae.comp.export.title": "导出账号",
  "trae.comp.export.desc": "勾选要导出的 Trae 账号，导出为 JSON 文件。普通备份不含客户端登录态，换机后可能需要重新登录。",
  "trae.comp.export.uid": "UID · {uid}",
  "trae.comp.export.reveal.windows": "在资源管理器中显示",
  "trae.comp.export.reveal.linux": "在文件管理器中显示",
  "trae.comp.export.reveal.mac": "在 Finder 中显示",
  "trae.comp.export.saveTitle": "导出 Trae 账号",
  "trae.comp.export.warningTitle": "安全提示",
  "trae.comp.export.warningBody": "导出文件含 Cloud-IDE-JWT，等同密码，请勿上传网盘或发送给他人。",
  "trae.comp.export.empty": "暂无账号可导出。",
  "trae.comp.export.summary": "共 {total} 个账号，已选 {count} 个",
  "trae.comp.export.selectAll": "全选",
  "trae.comp.export.deselectAll": "取消全选",
  "trae.comp.export.successTitle": "导出成功",
  "trae.comp.export.done": "完成",
  "trae.comp.export.cancel": "取消",
  "trae.comp.export.submit": "导出勾选账号",
} as const;
