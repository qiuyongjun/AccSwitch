# 无客户端部署：登录授权与网关可用性（issue #62）

> 状态：**已落地**（2026-10-20，前端 + 后端命令）。仅剩前端组件测试基建（§4 第 12 项）。
> §2.1 本机凭据重建登录态：**A–E 已落地**；2026-12-10 的 C 步沙箱、QYJ / LF 重建切换与
> A→B→A 三连切已有真机记录（无需先在客户端登录即可切换、显示目标账号、对话正常）。
> 2026-12-11 已移除独立重新登录引导，E 步已实现一次检查后复用重启 / 显式重建确认，
> 2026-12-12 已补 LF 重建、确认取消、真实保存与两账号对话记录，Tauri 普通 / 保存确认在最小窗口可达；
> 自然旧库缓存、失效恢复和部分窗口行为仍待验收。后端错账号 / 半登录态守卫与保存前确认保留。
> V4 只验证了续期调度与只读让位判据，**真实客户端自然续期未验证**。
> 并发续期 / 重新授权也没有真机验收结论。
> 本机重建保持实验性；已有真机记录、隔离自动验证和待人工项分列于 §2.1，不能互相替代。
> 原型：[`../prototype/`](../prototype/)；门禁：`docs/prototype/verify-clientless.cjs`。
> 缘起：用户在服务器上部署（`/root/...`），本机没装任何平台的客户端。账号页只给「重新检测 / 从本机导入」两条路 —— 登录不了，网关也就没有上游账号可用。

## 1. 问题定性

不是「少一个入口」，是**少了一个维度**：旧设计把「没装客户端」当成异常态（未检测到 → 劝你去装），而服务器 / 容器部署里它是**正常形态**。

客户端提供的只有三件事：登录态来源、程序位切换、本地会话与用量文件。**账号与网关只依赖凭据本身**，与客户端是否同机无关。把这两类能力混在一张「未检测到客户端」的红字卡片里，等于告诉服务器用户「你用不了」。

判据用 `scope.installed === false`（本机没这个客户端），**不引入「是不是服务器」的新概念** —— 桌面用户也可能只装了其中一个平台，两种情形 UI 与行为完全一致。

## 2. 三家可行性（实测结论，不是猜测）

| 平台 | 授权形态 | 无客户端能否登录 | 无客户端能否续期 | 依据 |
|:--|:--|:--|:--|:--|
| WorkBuddy | `auth/state` + 服务端轮询 | ✅ 能 | ✅ 能 | 只要 `refresh_token`，无设备证明（`modules/oauth.rs`） |
| Qoder | 设备授权 PKCE + 轮询 | ✅ 能 | ✅ 能 | 设备指纹本程序自造（`qoder/oauth.rs` / `qoder/device.rs`） |
| Trae | 授权页回调 + PKCE | 缺设备身份时不能；已提供设备材料时可授权 | 缺匹配的设备私钥时不能保证 | AuthCode 兑换使用 deviceId + 公钥，**不发 DeviceProof**；refresh 使用匹配私钥签名。授权页还要探 `127.0.0.1:17388`（`trae/oauth.rs`、`trae/icube.rs`）。本机凭据可重建客户端登录态（已落地并真机确认，V4 待验证），零客户端仍不可行，见 §2.1 |

**Trae 的现有路径**（授权入库与客户端可切换是两种结果）：

1. 把装有客户端那台机器的 `storage.json` 拷到服务器同一路径 —— 之后授权 + 续期都正常（授权页仍需 `ssh -L 17388` 或手工粘贴回调链接）；
2. 不在这台机器登录，用「导入备份」搬已有账号 —— 普通账号导出只带账号记录；全局导出即使包含凭据也会剥离 `deviceBindings`。本地自动备份 / 导入前回滚快照保留绑定，但这些备份都**不携带设备私钥与客户端登录态**。有效 access token 可供已有 API 能力使用，不能据此保证客户端切换或后续续期。
3. **登录态迁移包**（2026-11-13 新增，`crates/buddy-switch-core/src/modules/trae/carrier.rs`）——
   在「已经登录着该账号」的机器上导出单文件（`storage.json` 的 icube 三键密文 + `state.vscdb` 系列），
   目标机把它落成一个**真实快照槽位**后走既有切换流程。它解决的是第 2 条缺的那半截：**设备私钥随账号走**。
   ⚠️ **状态：已实现，未经真机验证**。未验证项：
   - **E1–E3**：跨机复用同一 `deviceId` 是否被上游风控（`20403`）、切换后客户端是否被登出 / 串号；
   - **E4（恢复完整性）**：载体槽位只含 `storage.json` + `state.vscdb` 系列，而
     `profile::restore_from_slot_in_dir` 对 `CORE_ENTRIES` 里缺失的**目录类**条目是跳过
     （`copy_entry` 返回 `Ok(0)`），既不清也不覆盖 ⇒ 目标机上一账号的
     `Local Storage/leveldb`、`Network/`、`Session Storage/`、`Partitions/*` 会原样保留。
     `profile.rs` 已记录「leveldb 与 storage.json / state.vscdb 不同源会导致切换后账号不变」，
     该冲突需真机判定后再决定清除 / 空占位 / 维持现状；**本次不改既有恢复流程**。
   与 `switch_account` 的关系：载体落地后只是一份快照，**没有新增「写客户端状态」的路径**。
   入口与语义：**导出**在「导出账号」对话框勾选「同时打包登录态」（桌面端、单账号、客户端须已关闭）；
   **导入**在「导入账号」对话框自动识别（导入时会把账号记录补进账号库，凭据取自包内密文）。
   三条纪律：只增不改（槽位已存在则跳过）、只搬运不构造（不解密重组 `cloudide`）、明确不搬
   `Local State` / `Network` / `machineid` / `aha`（DPAPI 绑机器，搬过去只会变成解不开的乱码）。
   **导入侧安全边界**（2026-11-13 加固）：`carrier::read_carrier_text` 收口全部不可信字段
   （`files[].path` 会话库白名单、非登录态键拒绝、`deviceId` 与 `icube-dc` 键一致性、体积 / 数量上限），
   `write_slot` 写入前二次校验；凭据解析前置于落盘，注册失败会撤销本次新建的槽位。

> 想让 Trae 真正「零客户端」：需要自举设备身份（自建 EC 密钥对 + 走通上游 enroll）。那是独立 spike，不在本次范围，见 §6。

### 2.1 本机凭据重建客户端登录态（2026-12-10 落地 · 真机确认）

> 状态：**A–E 已落地**（2026-12-11 收尾）；C 步 V1–V3、QYJ / LF 重建切换与 A→B→A 已有真机记录。
> E 步已实现一次检查后显式确认（2026-12-11），替代独立登录引导；2026-12-12 已补确认取消、
> LF 重建成功及 Tauri 最小窗口普通确认记录，剩余边界见本节验收记录。
> V4 真实自然续期及并发续期 / 重新授权仍待人工验收，见本节验收表。
> 事实依据吸收自
> `docs/history/trae-import-without-login-2026-11-13.md`（只读历史，结论以其 §1.1–§1.3 为准），
> 并补上该文未覆盖的实现阻塞点（下节第 1–3 条，其中第 3 条是该文与后续复核都容易漏的失效面）。
> 适用场景：机器上装过该产品线的客户端，但目标账号从未在本机登录过（本机授权添加 / 导入账号）。

**一句话结论**：在「该产品线的客户端至少启动过一次」的机器上，用本机授权得到的凭据
（`jwt` + `refresh_token`）可以在本地重建一份客户端接受的登录态；**跨机仍不可行**，
必须走登录态迁移包（§2 第 3 条）或重新授权。据此，「必须登录一次」可降级为
「必须**启动**过一次」——这是比「客户端登录一次」更弱的约束，但不是零约束。

#### 前提为什么成立

| 事实 | 证据 | 含义 |
|:--|:--|:--|
| 本机授权强制绑定本机设备身份 | `trae/oauth.rs:555-570`：`ClientFacts::load_for` 读 `icube::device_identity_for`，取不到**直接失败、不降级** | AuthCode 兑换声明的 `DeviceID` / `DevicePublicKey` 就是本机信封那一对，凭据天然与本机私钥配套 |
| AuthCode 本路径不发 DeviceProof | `trae/icube.rs:19-30`（两路径私钥分工红线） | 授权不需要私钥；需要私钥的是 refresh，而私钥就在本机 |
| 设备身份与「是否登录」无关 | `trae/icube.rs:107`：`icube-dc` 在客户端**首次启动**即写入 | 前提是「启动过」，不是「登录过」；这也解释了为什么该键不能当作登录过的证据 |
| `account` 富对象可确定性构造 | 11-13 文档 §1.2（`pS` / `bO` 公式，`scope` 恒为 `marscode`） | 不再依赖服务端下发不可知字段，09-29 的「造不出」判定已失效 |
| `iCubeServerData` 是派生缓存 | 同上 §1.1（客户端自身迁移逻辑不搬它） | 构造时**允许缺失**，客户端启动后自行重建 |

#### 实施前必须处理的三个阻塞点

1. ✅ **已在 A 步处理。** 旧判据 `client_state_looks_complete` 只要求 `cloudide` **且**
   `iCubeServerData`，重建写盘后必然没有 `serverData`，于是自动补存跳过、预检查不放行、
   回滚校验把新现场判坏。A 步把它拆成「可切换」/「可读取」两档：`is_switchable` 按
   `cloudide` 结构判定，旧函数保留为「可读取」档的薄封装，**既有调用点一个未改**。
2. ✅ **已在 A 步处理。** `carrier.rs` 模块头原写「这三样都拿不到、也造不出」，那是 09-29
   的结论（已被 11-13 文档 §1.2 推翻），现已按「`account` 可构造、同源缓存可删可建、
   跨机只搬不动设备私钥」更正；模块边界仍是「只搬运，不构造」，但理由不再是「不可能」。
3. ⚠️ **未决（本质是能力边界，不是待办）。** 账号库的 `uid → device_id` 绑定
   （`account.rs:104-113`，`device_bindings`）指向授权当时的设备；本机**重装 / 清空
   `storage.json`** 会让 `icube-dc` 换一条 ⇒ 旧 `refresh_token` 撞 `20405`，
   本地重建同样失败。所以「重新授权」不只是跨机兜底，也是**本机重装的兜底**。

#### 落地顺序（不可跳步）

| 步 | 内容 | 判据 |
|:--|:--|:--|
| A | 文档与判据：改 `carrier.rs` 模块头、拆 `client_state_looks_complete` | 零行为改动可单测；R1 相关用例仍全绿 |
| B | 补 `GetUserInfo`（`/cloudide/api/v3/trae/GetUserInfo`）与 `buildStoreRegionByUidCountry` 的本地推导，**只做纯函数 + 单测，不写盘** | 由 `ExchangeToken` 响应 + `GetUserInfo` 响应能拼出与客户端 `gk()` / `$L()` **逐字段一致**的 `cloudide`（11-13 §1.2 的三个字段不够，见 A/B 交付）；缺字段时报明确错误而非降级 |
| C | 沙箱验证 | 见下节判据表 |
| D | C 步 V1–V3 通过后接一个**显式「实验性」入口**到 `switch_account` 的缺快照分支 | V4 自然续期未验收前保持实验性；失败原因放入现有页头状态条（2026-12-22 起切换不再叠加 toast），重新授权或客户端登录只作文字提醒 |
| E | 一次检查后的切换确认 | 缺快照预检后读取一次 readiness；完整现场走普通重启确认 / 自动补存，其余显式确认「重建并切换」；保存按钮保留关闭前确认，先关客户端再备份 |

#### 进度（2026-12-11 收尾）

| 步 | 状态 | 证据 |
|:--|:--|:--|
| A | ✅ 已落地（2026-12-10） | 判据分级 + 旧口径回归护栏，见下 |
| B | ✅ 已落地（2026-12-10） | `trae/rebuild.rs` 构造层 + 9 条对拍单测，见下 |
| C | ✅ 通过（2026-12-10，V1/V2/V3；V4 调度已排定） | 沙箱 `probe` 取证 + 客户端日志，见「C 步结果」 |
| D | ✅ 已落地并**真机确认**（2026-12-10） | QYJ / LF 重建槽位 → 切换恢复 → 显示目标账号、对话正常；QYJ ↔ LF 的 A→B→A 三连切通过 |
| E | ✅ 已实现，2026-12-12 补部分真机验收 | 一次检查后的重启 / 重建确认替代独立登录引导；`trae-switch` 套件 9 项通过；确认取消、LF 重建及 Tauri 最小窗口普通确认已有记录，剩余边界见下 |

**A 步交付**

- **分级判据**：`trae/profile.rs` 新增 `ClientLoginState` / `CloudideBlocker` /
  `assess_client_login_state`；`client_state_looks_complete` 改为「完整」一档的薄封装，
  **语义与改动前逐字节等价**，全部既有调用点**未改动**（仍按旧档判定，行为不变）。
- **可切换的判据**（按客户端校验式 `Que()` 取，2026-12-10 直读源码并按真机更正）：`cloudide` 可解、
  `userId` 非空、`account.storeCountryCode` **键存在**（值可为空）、`storeRegion` / `userTag` **非空**、
  `migrateToSG` 存在（`userTag == "usttp"` 时豁免）；`scope` 非 `marscode` 的账号在校验式里
  **短路**为「无需更新」，判据同样短路。缺哪个就报哪个（`CloudideBlocker`）。
  ⚠️ 口径说明：缺这些字段触发的是 `NEED_UPDATE`（客户端启动后重取并回写），**不是**立即登出
  —— 09-29 的登出来自 `UserInfoManager` 的解析失败路径。本判据采用更严口径
  （重建要求「启动即可用、不触发重取」），文案上不得说成「必然登出」。
- **测试**：4 条主用例 + 2 条补正（`migrateToSG` 的 usttp 例外、外来 `scope` 与空国家码），
  含一条**旧口径回归护栏**（防止有人把结构校验塞进旧判据）。

**B 步交付**

- **构造层**：`trae/rebuild.rs` 提供 `parse_user_info` / `user_info_request` /
  `fetch_user_info` / `store_region_for` / `account_object` / `build_cloudide_plain`，
  `ExchangeFacts` 从 `ExchangeToken` 响应取时效（**毫秒**，秒级自动升位）。
  B 步构造函数不读写文件；后续 C/D 步的沙箱与槽位写入另行处理，不能把整个模块称为纯构造层。
- **按源码更正了两条文档事实**：① `GetUserInfo` 的头只有 `Content-Type` +
  `x-cloudide-token`（11-13 §4.2 写的「Authorization + x-cloudide-token」双头不成立）；
  ② `account` 还必须有 `storeCountryCode` **键**（11-13 §1.2 记的三个字段不完整；C 步确认 CN 线的值可为空）。
  判据侧与构造侧现在共用同一套字段约定。
- **构造侧主动拒绝两种「必被客户端判坏」的输入**：空 Token、缺 `RefreshExpireAt`
  （客户端会写出非法 ISO）。空 `StoreCountry` 曾按源码推断为第三种拒绝项，C 步真机更正为
  「CN 线合法值就是空串」，现已放行（见下方「五条更正」）。
- **测试**：9 条对拍（区域算法 / `account` 字段集 / `cloudide` 顶层 / 过期重算 / 请求形状 /
  响应解析 / 时效归一 / 回填往返 / 拒绝构造），`modules::trae::` **585 条全绿**，
  `cargo check` 零告警。`is_switchable` 与 `fetch_user_info` 当时无生产读者，靠临时
  `allow(dead_code)` 压住；D 步接线后两者分别成为**写盘前自检**与**归属校验**的生产读者，
  临时豁免已于同日收尾时全部删除（编译器恢复对整模块的 dead_code 检查）。
- **已收敛与能力边界**：uid 融合已在 C 步按 `OldUID` 归一，并保留 `uidFusionInfo` 供客户端续期；
  `USTTP` 国家名单仍取客户端默认值，未读 boot config 的 `region.usttp` 覆盖。

#### D 步：接进切换流程（2026-12-10，后端已接）

**接法**：`profile::switch_account` 是**同步**的（内部要递归复制 9 类文件、杀/启进程），
而重建必须发两次网络请求（`ExchangeToken` + `GetUserInfo`）。因此重建放在**命令层的异步段**，
时序固定为：

```
请求(rebuildMissingSnapshot=true) → 缺快照? → rebuild::materialize_snapshot_for（异步）
   → 成功：生成真实槽位 → 既有 switch_account（同步，零改动）
   → 失败：直接返回原因（现有页头状态条展示，不自动降级或再次切换；2026-12-22 起不再叠加 toast）
```

| 环节 | 做法 | 理由 |
|:--|:--|:--|
| 开关 | 请求体 `rebuildMissingSnapshot: true`；缺省 `false` | 老请求行为**完全不变**；实验能力必须显式开启 |
| 两条通道 | Tauri `trae_switch_account` 与 HTTP `POST /api/trae/switch` 共用 `handlers::wants_missing_snapshot_rebuild` | 避免两边认不同字段名的漂移 |
| 续期闸门 | 整个重建包在 `account::with_refresh_gate` 内（与自动续期 / 401 恢复**同一把按键锁**） | 重建同样 exchange 并轮换 refresh token；绕过闸门会与后台续期并发消费同一份材料 |
| 归属校验 | `GetUserInfo`（`parse_user_info` 已按 `OldUID` 归一）在**写回之前**定论；JWT 声明只作兜底 —— 它暂时失败且声明已匹配本账号时，才允许写回轮换结果 | 先写后查会先污染 A 的凭据再报不一致；融合账号有两个 uid，JWT 声明不能当硬判据（会把正常账号挡成「请重新授权」） |
| 续期轮换 | `account::apply_refreshed_tokens_for`（**事务内**），`expected_store` = 读取时指纹，父代 = 本次实际使用的材料 | 轮换后不写回 ⇒ 下次续期拿已失效的旧 token；指纹比对 ⇒ 期间被重新授权 / 采纳推进时旧响应作废 |
| 结构自检 | 写盘前用 `profile::client_login_state_of` 复核**内存里**刚组装好的 `storage.json`；判不可切换即中止，不写盘 | A 步的判据此前只有单测在读，构造侧改字段无人拦得住；09-29 的形态正是「看起来完整、客户端判坏」 |
| 写槽位 | `rebuild::persist_rebuilt_slot`：进程锁 + 跨进程租约 + **锁内复核**（账号仍在 / 凭据代次未变）→ `.staging` → `rename`（已存在即拒绝）→ **再复核账号仍在**（已删除则撤销刚写的槽位） | 只增不改；网络等待期间账号可能被删除、凭据可能被再次轮换。删除是**软删除**、只改账号库、不持本锁，所以 `复核 → rename` 之间仍有窗口，提交后必须再查一次（评审 P2，2026-12-10） |
| 失败 | 直接返回 `本地重建登录态失败：<原因>`；前端失败后回读账号与快照，现有页头状态条保留原因（2026-12-22 起不再叠加 toast） | 用户自行再次点击重试；不假报成功，不自动另切一次，页面不停在旧状态 |

**前置条件**（不满足即拒绝，不半途写盘）：客户端已关闭、账号在库且有 `refresh_token`、
本机有 `icube-dc` 设备身份、目标槽位不存在。

**设备材料必须与续期同源（评审 P2，2026-12-11）**：槽位里的 `icube-dc` 不再从「首个候选
目录」整批搬运，而是等 exchange 返回**实际签名用的 `deviceId`** 后，从全部候选目录里精确
挑那一条，并在写盘前复核一致性。同一变体可能有多个候选目录（TraeWork 遗留程序位）装着
不同设备：搬错一台时流程照样成功，客户端下次续期才报 `20403/20405`。同一 `deviceId` 下
可能还有空值 / 解不开 / **缺私钥**的坏条目，而「写侧目录排在候选表最前、exchange 按活跃度
取钥」两者的首条并不保证是同一条 —— 挑选与写盘复核都必须要求条目**完整可签名**
（`icube::device_entry_is_signable`，与 exchange 取钥同一套解析），不能只看 ID 或只看
「能否解开」。缺私钥的条目会让槽位「写得进、客户端下次续期签不了」。

⚠️ 「客户端已关闭」**必须在拿到续期闸门后复核**（评审 P1，2026-12-10）：入口处的检查发生在
等闸门之前，而闸门可能被自动续期 / 401 恢复占用数秒到数十秒，期间用户完全可能把客户端
拉起来。进锁后不复核，就会读到正在写入的 `storage.json` 并据此构造槽位。

**并发纪律（2026-12-10 评审补）**：锁顺序固定为「先续期闸门、再进程锁、最后跨进程租约」，
且**闸门贯穿整个重建**（含落盘）。槽位存在性在**拿到闸门之后**再判一次 —— 两次并发重建
会排队，后到者若进来就 exchange，会把前一个槽位里的 refresh token 再轮换作废。
落盘在 `spawn_blocking` 里做 —— 进程锁可能被整目录复制的切换持有数秒，不能在异步 worker 上等。

**前端入口（现行）**：缺快照预检后读取一次 readiness；已有快照或写侧完整可保存时走普通
重启确认 / 自动补存，否则复用 `RestartConfirmDialog` 显式确认「重建并切换」，提醒先完全退出
客户端。HTTP / 命令调用方仍须显式传 `rebuildMissingSnapshot`；独立登录引导不再作为入口。

**端到端结果（2026-12-10，真实账号 QYJ）**

先把 QYJ 的快照改名移开（可逆，不删除）制造「缺快照」，再跑
`d_step_materialize_and_switch`（`#[ignore]`，改真实客户端）：

```
[d] 重建成功: {"refreshRotated":true,"storeRegion":"CN","userTag":"cn","tokenExpiresAt":"2026-12-24T04:01:40Z",...}
[d] step credential 快照与账号库是同一代凭据
[d] step restore 已恢复 3810270489353475 的登录态（1 个文件）
[d] step verify 已确认客户端当前登录为 3810270489353475
[d] 客户端现场: switchable=true complete=false     ← complete=false 是预期（派生缓存待客户端启动后重建）
```

要点：轮换后的 `refresh_token` 经 `apply_refreshed_tokens_for` **事务写回**，因此账号库与
新槽位同代；恢复只写了 `storage.json` 一个文件（槽位里没有 `state.vscdb`，这版客户端的
该库也没有 `iCubeAuthInfo://` 缓存键，实测确认）。

**真机确认（用户在桌面完成）**：启动真实客户端后显示 QYJ、对话正常；真实 `storage.json`
21 键、`iCubeServerData` 已由客户端重建；会话日志无 `corrupted local storage` / `forcing logout`。
至此「导入/本机凭据 → 无需登录 → 直接可切换、可对话」在本机闭环。

**第二例（2026-12-10 晚，LF）**：首次运行先撞上 `20101/040012`（refresh 已被上游吊销）——
重建按设计拒绝且**未写盘**，现场无新槽位、无残留 `.staging`，证明「失效凭据不能自愈」；
在本应用重新授权后重跑成功：`refreshRotated=true`、`credential 快照与账号库是同一代凭据`、
恢复只写 1 个文件、`verify` 确认客户端当前登录为 LF，启动客户端后对话正常。这一例同时
验证了两件事：① **写盘前自检不会误杀真机构造**（B 步判据与 D 步构造在第二个账号上一致
通过）；② 代次闸门判 `Current` 而不是 `Stale`，重建写回的账号库与槽位确实是同一代。
旧槽位备份（含已作废 refresh）已删除。

**A→B→A 三连切（2026-12-10 晚，QYJ ↔ LF）**：三次 `switch_account` 全部成功，每次
`credential` 都判「快照与账号库是同一代凭据」（无 `Stale` / `Divergent`），restore 分别恢复
5614 / 5615 个文件，最终现场 `uid=QYJ`、`complete=true`。重建出的槽位在跨账号往返中
没有被代次闸门挡住，也没有把「无派生缓存」的重建现场当成坏状态——`complete=false` 只在
重建后首次切换时出现，恢复完整槽位后回到 `true`。

⚠️ 移开的那份旧快照（`<uid>.bak-dstep`）里的 refresh 已被本轮轮换作废：**不要**再恢复它。
QYJ 与 LF 的备份均已在确认新现场可用后删除（2026-12-10）。

#### E 步：一次检查后的切换确认（现行，2026-12-11）

| 项 | 做法 | 说明 |
|:--|:--|:--|
| 一次检查分流 | 刷新缺快照预检，再读取一次 `trae_login_readiness`；`hasSnapshot || clientStateComplete` 时复用普通重启确认并走后端补存 / 切换 | 不轮询、不倒计时；只有 uid 出现不能当成完整可保存，读失败不推断为已就绪 |
| 已失效会话 | 账号为 `SessionDead` 且当前现场不可保存时，手动切换直接提示重新授权，不进入确认 / 切换 | 失效快照恢复后客户端会清空登录（2026-12-11 实例：切到吊销账号后客户端无账号）；目标账号正登录且现场完整（缺快照）时仍允许保存并切换；确认后执行期若目标快照出现即中止，补存凭据「更旧 / 同代 / 无法比对」一律中止：不把账号库旧凭据回写新登录态，也不把无法证实的旧会话报成成功；若自动补存已成功采纳新凭据，1b 的「同代」按本次采纳放行 |
| 实验性重建入口 | 其余情况复用 `RestartConfirmDialog`，用户显式确认「重建并切换」后关闭确认框，后台经 `doSwitchTo(..., rebuildMissingSnapshot: true)` 调后端 | 文案提醒先完全退出客户端；取消不关闭 / 不写入；没有登录轮询或倒计时 |
| 保存登录态前确认 | 保存按钮改为先弹确认：写明「会关闭客户端、完成后重开、未保存编辑会丢、模态挡住约 3 秒转强杀」 | **刻意不渲染「自动重开」勾选**：后端保存后必然重开，给一个改不动的勾选是假承诺 |
| 失败反馈 | 重建 / 切换失败原因在原切换状态条保留到下一次操作（2026-12-22 起不再叠加 toast）；重试由用户再次点击触发 | 不因失败后槽位已存在而自动触发另一次切换；重新授权 / 客户端登录仅作文字提醒 |
| 迁移包入口 | 保留「导入账号」中的独立迁移包识别 / 导入 | 不在切换确认里再嵌入导入向导 |
| 回读失败如实表达 | 切换失败后的状态回读若也失败，错误详情追加「页面状态回读失败，请手动刷新」；原始原因不变 | 回读是尽力而为，但不能让用户以为界面已经是最新状态（评审 P2，2026-12-10） |
| 退出后自动补存 | 未新增进程监听；沿用页面挂载 / 窗口聚焦补存与切换后端补存 | 后端继续在关闭后重新检查账号归属和现场完整性，不采集错账号或半登录态 |

2026-12-10 的独立引导、连续两轮完整判定、3 秒倒计时及失败冻结方案已被本节替代；
相关组件、`src/lib/trae-login-guide.ts` 状态规则和专项测试随本次决定移除。
保存前确认继续使用 `trae.page.accounts.saveLoginConfirm*`，重建确认文案跟随页面确认入口维护。

#### 写盘顺序与验证判据

写盘顺序沿用 11-13 文档 §4.2，要点只有三条，逐条都不能省：

- `storage.json`：`cloudide` 新信封（`tc_encrypt`）→ `icube-dc`（若随包导入）→
  `usertag` 合并写（只改自己那条）→ `iCubeNativeAppStartSetup = true`；
- **`state.vscdb` 里 `UserInfoManager` 的 persistedKey 必须删除**（含 `-wal` / `-shm`）。
  只换 `storage.json` 不删这个键，切换必然被登出（`UserInfoNotMatchError`）——
  这是 09-29 事故的机制，不是可选项；
- 清理 `logs/` 与 SQLite 辅助文件，避免旧事务回放。

沙箱配方：`--user-data-dir` 另建实例（多开能力已取证），或用 `APPDATA` 指向临时目录。
⚠️ `kill_client_for` **隔离不了真实 profile**（11-13 §4.3 教训）：验证前必须人工确认
真实客户端已退出，否则写盘会打在被占用的真机上。

| # | 验证项 | 通过判据（可观测证据） |
|:--|:--|:--|
| V1 | 首次启动 | 沙箱客户端显示目标账号，**未被强制登出**；`storage.json` 出现新的 `iCubeServerData` |
| V2 | 真实请求 | 该客户端内发起一次模型请求成功（证明 `cloudide` 里的 token / account 被上游接受） |
| V3 | 再次启动 | 二次启动仍显示同一账号，无「损坏本地存储」日志 |
| V4 | 客户端自然续期 | 保持目标账号正常登录，让客户端自行续期；仍显示目标账号、模型请求成功，日志排定新的续期且可读到新一代凭据。只读探针只验让位，不代替本项 |

#### C 步运行手册（沙箱，2026-12-10 工具已就绪）

入口：`scripts/rebuild-sandbox.cmd`（Windows；探针本身是 `trae/rebuild.rs` 里
`#[ignore]` 的 `sandbox_rebuild_probe`）。

```bat
scripts\rebuild-sandbox.cmd stage  <uid>   :: 构造 + 写隔离 userData（要求客户端已退出）
scripts\rebuild-sandbox.cmd launch         :: 用 --user-data-dir 启动客户端
scripts\rebuild-sandbox.cmd verify <uid>   :: 启动后取证 V1/V3/V4
scripts\rebuild-sandbox.cmd clean          :: 删除沙箱
```

`clean` 先把 `ACC_SANDBOX_ROOT` 规范化成绝对路径，拒绝盘符根 / `TEMP` / 用户目录 /
仓库根，并且**只删除 `stage` 写过标记（`.accswitch-rebuild-sandbox`）的目录** ——
环境变量误设时宁可不删（评审 P1，2026-12-11）。

`stage` 同样只接管**不存在、或已带该标记**的目录：已存在且无标记的路径直接拒绝
（评审 P1，2026-12-11 复核）。否则误设成 Documents / 仓库父目录时，标记会被写进去，
即使 stage 随后失败，`clean` 也会把整个目录删掉。

**启动方式的实测更正（2026-12-10）**：`Trae CN.exe` 的启动器**拒绝** `--user-data-dir`
与 `--extensions-dir`（报 `bad option`），因此隔离靠**把 `APPDATA` 指向沙箱**：

```bat
set APPDATA=%TEMP%\accswitch-rebuild-sandbox\appdata
"%LOCALAPPDATA%\Programs\Trae CN\Trae CN.exe"
```

脚本的 `launch` 已按此实现；沙箱的用户数据落在
`%TEMP%\accswitch-rebuild-sandbox\appdata\Trae CN\User\globalStorage\storage.json`。
⚠️ 启动必须在**桌面会话**里执行：从非交互会话（自动化 shell）拉起时，客户端
621 ms 后直接退出且不产生进程，连正常启动也一样 —— 这不是沙箱的问题。

**事故记录（2026-12-10）**：当天为排查启动方式，从自动化会话用**真实配置**启动过一次客户端
（621 ms 被中断）。随后用户那一次真实启动里，客户端对当时登录的另一个账号执行了**显式登出**
（`switcher.log` 有登出证据），该账号的 refresh 被服务端判 `20101/040012` 失效，只能重新登录。
教训：**永远不要从自动化会话启动 GUI 客户端**，哪怕只是「试一下能不能起」。

**零副作用纪律**（这决定了探针能验证什么）：

| 不做 | 原因 |
|:--|:--|
| 不调 `ExchangeToken` | 它会**轮换** refresh_token，把客户端手里的凭据作废 |
| 不写真实 userData | 只写 `ACC_SANDBOX_DIR`（默认 `%TEMP%\accswitch-rebuild-sandbox`） |
| 不写账号库 | 本步只验证「构造的 `account` 结构客户端认不认」 |

因此凭据与时效取自**当前客户端现场**（`stage` 要求真实现场登录的正是 `<uid>`），
只替换 `account` / `userRegion` / `iCubeNativeAppStartSetup`。这也意味着：

- ✅ 能验证：客户端是否接受重建的 `account` 结构、是否重建派生缓存、是否自己续期；
- ❌ 不能验证：**导入账号**（账号库里从未在本机登录过的账号）的凭据能否直接用 ——
  那条要用账号库的 `jwt`/`refresh_token`，其中过期的那半必须走 `ExchangeToken`
  （会轮换），轮换后的回写属 D 步，且必须走事务。

判据读取方式：`verify` 用「沙箱出现 `iCubeServerData`」证 V1、「`userId` 未变」证 V3、
「令牌指纹与 `stage` 写入的不同」报 V4（只报告，不强断）。V2 由人在客户端里发一次请求确认。

#### C 步结果（2026-12-10，沙箱实测）

账号 QYJ（`3810270489353475`，CN 线，命中 uid 融合），沙箱
`%TEMP%\accswitch-rebuild-sandbox\appdata\Trae CN`，写入 3 个 icube 键 + `iCubeNativeAppStartSetup`。

| 验证项 | 结论 | 证据 |
|:--|:--|:--|
| V1 首次启动 | ✅ | 客户端在沙箱里重建了 `iCubeServerData`（storage.json 4 → 21 键），日志目录落在沙箱内 |
| V2 真实请求 | ✅ | 界面显示 QYJ，对话正常返回（令牌与 `account` 被上游接受） |
| V3 再次启动 | ✅ | 二次启动仍显示 QYJ；`cloudide.userId` 未变；日志无 `corrupted local storage` / `forcing logout` |
| V4 到期续期 | ◐ 调度已验证 | `[TokenManager] Schedule next JWT token refresh in 302399935 ms, remaining: 604799870` —— 续期已按**我们写入的** `expiredAt` / `tokenReleaseAt` 排定。沙箱现场按约 12-13 排定；**D 步真实重建槽位的 access token 到期是 `2026-12-24T04:01:40Z`**（预检实测），自然到期验证以它为准 |

**V4 让位验证的已有记录（2026-12-10）**：当时尝试主动续期，生产路径返回
`JwtRefreshSource::ClientOwned` —— 客户端实时目录里登录着同一 uid 时主动让位。
这条记录证明单方续期纪律，**没有证明客户端实际续期成功**。现行 `rebuild::v4_refresh_probe`
已经改为纯只读判定（2026-12-11），不再调用生产续期链路；其自动覆盖与人工结果分开记录。

**V4 的真实验证必须由客户端自然续期完成**：2026-12-10 记录的槽位 access token 到期为
`2026-12-24T04:01:40Z`（北京时间 12 月 24 日 12:01:40）；客户端可能按日志调度提前续期，
因此用真实客户端的当前到期时间与调度为准，不能把这一天写成固定执行时间。
保持目标账号正常登录，观察客户端自行续期后仍显示该账号、能正常对话、日志出现新的
`Schedule next JWT token refresh`，以及实时目录的新一代凭据；正常同步后账号库也应推进。
**不要用工具强刷，也不要改写过期时间**，两者都不能代替真实自然续期验收。

**V4 只读预检（2026-12-10 实测）**：`rebuild::v4_precheck` 不联网、不轮换、不写盘，先核对
四项前置条件。账号 QYJ 的结果：槽位与账号库**同代**、设备绑定**一致**、refresh 到期
`2027-06-08`、access token 到期 `2026-12-24T04:01:40Z`（与 D 步记录的 `tokenExpiresAt` 逐字
一致，说明槽位没有被旧值污染）。

`v4_refresh_probe` 本身**不调用** `refresh_jwt_forced_for`（评审 P2，2026-12-11 复核）：
那条路径会先采纳客户端较新的凭据（写账号库）再返回 `ClientOwned`，既不是只读，也会让
「账号库未变」的断言误报失败。探针改用生产路径同一判据 `account::live_session_owns`
（只读）验证让位，不联网、不采纳、不写盘。

客户端日志里 `[updateUserInfo]` 打印的 `cloudide` 与我们写入的逐字段一致（`userId` 取 `oldUid`、
`uidFusionInfo` 四键、`storeRegion: CN`、`userTag: cn`、`loginScope: trae`、`storeCountryCode: ""`），
这是「构造结构被接受」的直接证据，也反证了下面五条更正。

⚠️ 日志里 `[MainThirdPartyTokenService] Failed to refresh: Result is not an array` 与本次账号令牌无关
（第三方 token 服务，未登录的空白 profile 里同样出现），**不要**当成 V1 失败的信号。

#### 验收收尾（2026-12-11）

**已有真机记录**：2026-12-10 的 C 步 V1–V3、QYJ / LF 重建切换、QYJ ↔ LF 的 A→B→A
三连切、V4 调度与当时的让位结果。上述记录不覆盖 2026-12-11 简化后的确认流程或自然续期。

**隔离自动验证范围**：`profile` 的 `live_target_backup_ready_requires_matching_uid_complete_state_and_known_account`
与 `backup_live_target_slot_creates_slot_only_for_matching_complete_state` 使用临时目录验证错账号、
半登录态及失败不留槽位；`rebuild` 的 `device_entry_requires_a_signable_credential` 覆盖设备空值、
解不开、缺私钥与同 ID 挑选。它们验证守卫与材料判据，不覆盖真实编辑器关闭、切换确认和
客户端自然续期。2026-12-11 使用已有测试产物执行 `modules::trae::rebuild::`：**17 通过、7 ignored**；
没有执行任何 ignored 真机探针。

**旧引导的隔离行为记录（已替代）**：当时组件与 `scripts/behavior-test/trae-login-guide.test.mjs`
共用 `src/lib/trae-login-guide.ts` 状态规则，新增 **8 项通过**，当时全套 `check:behavior`
为 **40 通过、0 失败**，覆盖完整性中断、失败冻结与一次性倒计时等旧交互。
这些组件、状态规则与专项测试随 2026-12-11 用户决定移除；旧 8 / 40 项结果不再作为当前
确认流程的完成标准。新流程需按一次检查分流、确认取消、失败反馈和独立迁移入口重新验收。

**当前确认流程的隔离验证（2026-12-11）**：新 `trae-switch` 套件 **9 项通过**；全套
`check:behavior` 当前 **43 场景、0 失败**，其中包含另一个进行中的 `SessionDead` 守卫套件
2 项，不计作本次确认流程新增。TypeScript `--noEmit`、API 契约、scope **307 项**均通过。
新流程已实现；这些结果不覆盖真实确认 UI、客户端自然续期或并发 / 重新授权真机回归。

**布局验证边界**：旧引导的隔离视觉检查曾因运行时初始化失败跳过；该引导已移除，
不再验收其滚动与倒计时。2026-12-12 已实测 Tauri 普通确认框在最小客户端区域（720×520）
中的说明、开关和按钮可达；保存确认的风险说明与按钮也已实测可达，重建确认的小窗口
布局及状态条长错误展示仍需检查，
不能把旧限高样式或状态测试当作新流程视觉证据。

**当前手动探针共 7 条 `#[ignore]`**：`sandbox_diagnostics`、`readiness_probe`、`v4_precheck`、
`v4_refresh_probe` 为只读诊断（前者会请求 `GetUserInfo`）；`sandbox_rebuild_probe` 写隔离沙箱；
`abc_switch_probe`、`d_step_materialize_and_switch` 会改真实客户端登录态。普通测试不会运行这些
探针，历史变更记录中的 ignored 数量只代表当时版本。

**现行流程剩余人工验收**（使用测试账号和可丢弃文件；旧引导结果不能替代）：

| 项目 | 操作 | 通过判据 |
|:--|:--|:--|
| 一次检查与错账号 | 对尚无快照的 A 点击切换，客户端现场属于 B；记录一次 readiness。另测已有快照 / 写侧完整可保存的 A | 错账号不能被当成可补存，进入显式「重建并切换」确认；已有快照或完整匹配现场走普通确认。后端保存守卫继续阻止把 B 存进 A |
| 半登录态与确认取消 | A 首次登录时观察 uid 已出现但现场尚未完整的窗口，点击切换并取消；若未观察到，记「未复现」。再在完整现场点击切换 | `hasSnapshot=false` 且 `clientStateComplete=false` 时不能走普通补存确认；取消无关闭 / 写入。完整后再次点击才走普通确认，不轮询、不倒计时，半份现场不被保存 |
| 重建失败与迁移包 | 完全退出客户端后确认重建；用失效授权 / 缺材料的测试账号观察失败，再从独立「导入账号」入口导入迁移包 | 原因留在现有页头状态条，不自动重试或切换（2026-12-22 起不再叠加 toast）；重新授权 / 客户端登录只作文字提醒，迁移包独立导入仍可使用 |
| 未保存编辑 | 在可丢弃临时文件中输入未保存内容，打开「保存登录态」确认后取消；随后手动保存文件，再确认继续 | 确认框明确说明关闭、重开及未保存内容风险；取消后客户端与编辑内容保留；保存文件后继续能完成备份并重开客户端 |
| 真实客户端自然续期（V4） | 保持目标测试账号正常登录，按当前客户端日志的调度观察其自行续期；续期后发一次模型请求，并只读核对实时凭据与账号库同步结果 | 同一账号仍可对话，日志排定下一次续期，实时目录出现新一代凭据，正常同步后账号库推进。工具让位、只读预检或单独出现调度日志均不能判本项通过 |
| 旧库残留 → 重建 B | 在可丢弃现场让目标 `state.vscdb` 预先含上一账号的 `iCubeAuthInfo://*` 缓存，再对 B 执行重建并切换 | 客户端保持 B 登录、无 `UserInfoNotMatchError` 登出；目标库（含 `.backup`）不再含上一账号缓存 |

记录账号名、客户端版本、时间、凭据指纹与相关日志即可，不需要保存原始令牌。并发续期 /
重新授权仍缺真机回归结论；完成上述项目也不能自动把这两项记为通过。V4 不用工具强刷、
不改写过期时间，保留实验性状态直到真实客户端自然续期有证据。

**2026-12-11 真机记录（v2026.12.111358，早于本日评审补漏及确认流程简化）**：缺快照重建 + 切换 + 对话
（QYJ，14:43，`rotated=true`；槽位与账号库同代、设备一致）、A→B→A 三连切、错账号
（两轮轮询持续等待、零写入、检测点击无副作用）、半登录态（15:08:27 抓到
`clientStateComplete=false` 窗口，完整后才保存）均通过；未保存编辑的确认框文案、
取消不关闭/不写入、保存并重开均通过，「取消后未保存内容保留」因 SOLO 模式未复现，
记跳过待补验。V4 自然续期与「旧库残留 → 重建 B」仍需在包含评审补漏的新验收版上验证；
本记录不覆盖并发续期 / 重新授权，也不能作为新的一次检查与重建确认验收结果；
其中两轮轮询与半登录态等待只代表已替代的独立引导。

#### 评审补漏（2026-12-11）：旧库缓存与设备取钥

> 状态：代码已补、隔离测试通过；**尚未真机验证**。重建功能继续保持实验性，
> 本段不构成「彻底修复」的结论。

**P1 旧库残留认证缓存**：重建槽位只写 `storage.json`，恢复流程原本保留目标机的
`state.vscdb`；若旧库里还有上一账号的 `iCubeAuthInfo://*`（`UserInfoManager` 的
persistedKey），客户端启动时会用新 token 对旧缓存做同源校验并强制登出。
现已落实 §写盘顺序 的第 2 条：

- `restore_from_slot_in_dir` 逐文件判断：槽位**没带** `state.vscdb` / `.backup` 时，
  先对目标机对应库执行「删 `iCubeAuthInfo://*` + 复核」，再覆盖 `storage.json`；
  槽位自带的那份与 `storage.json` 同源，整体覆盖、不清；
- 主库清理失败即**中止恢复**（失败发生在覆盖 `storage.json` 之前）；
  `.backup` 解不开时直接删除；**解不开且删不掉同样中止恢复**（并写 `switcher.log`
  记录删除结果），不带着上一账号缓存继续切；
- 用例：`restore_of_a_rebuilt_slot_purges_the_previous_accounts_user_info_cache`、
  `restore_of_a_full_snapshot_keeps_the_snapshot_db_cache`、
  `restore_aborts_when_the_stale_backup_cannot_be_removed`（profile 套件 90 通过）。
  前两例在临时还原修复前逻辑时先红、恢复后转绿；中止例用 Windows 共享模式占住句柄
  构造「删不掉」，断言失败发生在覆盖 `storage.json` 之前（2026-12-11）。

**P2 设备取钥忽略损坏条目**：`device_secret_by_device_id` 此前遇到同 deviceId 的
损坏条目（空值 / 解不开 / 缺私钥）就提前返回；即使后面候选目录里有完整材料，
重建与续期仍会失败。现在同 id 的坏条目只记录、继续扫完全部候选；全部不可用时
抛出最后一条的真实错误（不再误报「缺失」，下一步是让客户端刷新凭证而不是重新登录）。
无绑定的回落取钥 `device_secret_for` 同样改为**按活跃度跨候选目录扫描**：旧 TraeWork
首个目录的 `storage.json` 损坏时，继续用后面目录里的完整设备材料。
用例：`device_secret_by_device_id_skips_a_damaged_entry_of_the_same_id`、
`device_secret_by_device_id_reports_the_damage_when_no_entry_is_usable`、
`device_secret_for_falls_back_when_the_first_candidate_is_corrupt`
（icube 套件 36 通过）。

> 真机客户端运行时，`auto_restore` 有 2 条用例会读真实进程表而失败（既有已知条件，
> 与本修复无关）；关闭客户端后全绿。

**恢复路径执行期守卫（2026-12-11 第二轮评审）**：失效账号恢复只在前端放行不够。
`require_live_save` 在后端执行期复核，且**只有 `Newer` 且采纳真的推进账号库才放行**：
目标快照在确认后出现即中止（不再恢复既有快照）；补存凭据判 `Stale` 时**绝不**执行
「用账号库更新快照」—— 新登录令牌到期更早时，回写会把失效凭据灌进新登录态（评审 P1）；
`Unverifiable` / `Missing` / `Divergent` 一律中止（评审 P2）。
`Current` 分两种：自动补存已成功采纳时，1b 的同代是**刚采纳的新一代**，必须放行
（否则账号已更新、用户却收到「需要重新授权」）；没有本次采纳指纹时仍按旧会话中止。
普通缺快照切换仍走原补存语义，严格口径只由 `SessionDead` 恢复触发。用例
`switch_require_live_save_refuses_an_existing_snapshot_before_touching_client`、
`switch_requires_adoption_on_the_session_dead_recovery_path`、
`strict_recovery_refuses_to_overwrite_a_stale_live_snapshot`、
`strict_recovery_refuses_a_current_generation_without_a_new_session`、
`strict_recovery_refuses_unverifiable_login_state`、
`exited_client_autosave_adoption_then_strict_gate_succeeds`（profile 套件 96 通过；
严格分支用例在还原旧逻辑时先红，成功路径用例同时钉住「无证据仍须中止」）。
发布说明生成器修正 1–9 日版本漏收，历史说明恢复为 27 条。

**短期真机验收（随下一验收版本）**：① 缺快照重建；② 旧缓存清理（「旧库含 A 缓存 →
重建 B」后客户端保持 B 登录、无 `UserInfoNotMatchError` 登出）；③ 失效账号重新授权后
恢复；④ 确认取消与失败反馈（普通 / 重建确认、错账号 / 半登录态守卫、未保存编辑确认）。
初次安装的 `v2026.12.111611` 早于恢复路径执行期守卫与发布说明修正；本轮已使用
`v2026.12.111744` 继续验收，已覆盖与待补项目分列于下。

**今日验收进度（2026-12-11，v2026.12.111744）**：安装包已本地安装并启动；「确认取消」通过
（取消后客户端进程数与 `switcher.log` 均未变化）。从 Trae 内发起的 QYJ 切换因宿主 IDE 被关闭
而中断，App 刷新后仍显示呆冷冷当前登录，结果未确认；缺快照重建、旧缓存清理与失败反馈待从
Trae 外部继续。

**今日验收进度（2026-12-12，v2026.12.111744，WebUI 通道 + 真实客户端）**：用
`target/release/buddy-switch.exe serve --port 57890`（同一份前端构建、同一 Rust core、真实
`~/.buddy-switch` 与 `%APPDATA%\Trae CN`）驱动，UI 用 Playwright 操作 —— **不是 Tauri 窗口**，
当时未验窗口级行为（托盘、置顶、小窗口限高）。验收前已把账号库、两个快照池与客户端 `User/`
整份备份到 `~/accswitch-acceptance-backup-20261212`。

- ✅ **确认取消**：在「保存登录态前会关闭 Trae CN」确认框点取消，`accounts.json` mtime、
  `switcher.log` 行数、快照池目录与客户端进程数全部未变。
- ✅ **缺快照自动补存**：把 QYJ 槽位移出池子后约 6 秒，`switcher.log` 自行记录
  `[2026-12-12 10:47:20] 自动保存登录态: user=3810270489353475 文件数=323（客户端未运行，缺快照）`，
  槽位恢复为 324 文件（含 `state.vscdb`）—— 缺快照时不再需要用户手动「保存登录态」。
- ✅ **普通切换确认框**：`需要重启 Trae CN` +「未保存的文件可能丢失，请先保存」+
  「切换后自动重开」开关，与 §E 设计一致。
- ✅ **QYJ ↔ LF 共四次真实切换**：`profiles.currentAccount` 依次变为
  `3775080875178424` / `3810270489353475`，客户端被真实重启（2~9 个 `Trae CN.exe` 进程），
  客户端 `logs/<ts>/main.log` 无 `forcing logout` / `corrupted local storage`。
  最后一次回到 QYJ，与验收前一致。当时未复验切换后的模型请求，后续 13:18 已补 QYJ 对话记录。
- ✅ **切换收尾正常（并更正一条自踩的误判）**：干净环境下连做三次切换（QYJ→LF、LF→QYJ、
  以及取消「自动重开」的一次），每次都在 **10 秒内**从「正在切换」转成「已更新」，
  程序位按钮随即恢复；直接 `POST /api/trae/switch` 也稳定返回 200 + `steps` 报告
  （实测 7.4 s / 7.0 s）。此前一度记成「切换请求不返回、状态条永久卡在切换中」——
  复核实为**验收操作造成**：切换在途时杀掉 webui 服务，页面那条请求永远不会返回，而前端
  对「服务断开」没有超时兜底。⇒ 降级为「服务不可达时状态条不收口」的小问题，
  **不是**切换路径的缺陷。
- ⚠️ **环境前提（否则必然误判）**：从 Agent shell 拉起的 Electron 客户端会秒退，
  `Trae CN/debug.log` 只留下一行 `SetPartitionAllocOOMCallback…`。原因是继承了
  `ELECTRON_RUN_AS_NODE=1`；`env -u ELECTRON_RUN_AS_NODE` 后正常（同时清 `NODE_OPTIONS`）。
  第一轮「切换后客户端起不来」即此因，**不是**快照损坏；期间已按原内容重建
  `%APPDATA%\Trae CN`，旧目录留在 `Trae CN.broken-acceptance-1212-1105`。
  清掉该变量后同一份数据可以正常启动，随后四次切换都成功拉起了客户端 ——
  也就是说「客户端秒退」不能单独当作切换失败的判据，先查运行环境。

**后续本机验收（2026-12-12，12:06–12:37）**：现有记录为
`logs/acceptance-continue-*.json` 与真实 `switcher.log`；验收前另备份到
`~/accswitch-acceptance-continue-20261212`。仅凭这些文件不能确认每项操作走 Tauri 还是 WebUI，
以下作为本机客户端与落盘证据，不将整个批次标成 Tauri 验收。

- ✅ **重建确认取消不写盘**：12:07:15 记录账号库、切换日志、客户端主库及 `.backup`
  指纹均与 12:06:35 基线相同，LF 槽位仍不存在。
- ✅ **LF 缺快照重建成功**：`switcher.log` 在 12:08:52 记录本地重建成功、`rotated=true`；
  12:09:46 记录当前账号为 LF，新槽位最初仅含 `User/globalStorage/storage.json`。
- ✅ **注入认证缓存的选择性清理**：在真实客户端主库与 `.backup` 注入认证测试标记及
  非认证 canary 后恢复重建槽位，两库的 `auth_marker` 均为 0，`non_auth_canary` 各保留 1。
  这证明真实恢复链路能清理测试认证键并保留无关测试键；12:05 的原库备份没有认证缓存，
  **不能据此声称自然历史旧库缓存已验收**。12:34 的八库各清理 1 条 canary 是验收清场记录，
  不计作恢复流程删除八库旧认证缓存的证据。
- ✅ **保存确认取消与真实保存**：12:17:06 的取消记录中账号库、切换日志及槽位文件数
  均不变；12:22:48 的 `switcher.log` 另记录 LF 保存 322 文件，已先关闭客户端再备份。
- ✅ **失败后无目标写入**：12:32:48 记录账号库与 12:30:31 基线一致、当前仍为 LF、
  QYJ 槽位仍不存在。记录未包含原始错误及界面收尾，不能替代失败提示持续展示的验收。
- ✅ **客户端未出现已知登出错误**：LF 与 12:35:05 启动的 QYJ 记录中，
  `UserInfoNotMatchError`、`forcing logout`、`corrupted local storage` 均为 0；
  QYJ 日志还确认目标 uid 已加载。

**Tauri 窗口与对话补验（2026-12-12，v2026.12.111744）**：已从当前安装的桌面 UI
确认版本号，并在真实 Tauri 最小客户端区域 720×520（屏幕捕获外框 722×552）中检查普通
切换确认。全部说明、自动重开开关、「取消」与「继续」按钮可达；取消后账号库和
`switcher.log` 的哈希不变、槽位文件总数仍为 973，原有 Trae 进程全部保留。
13:18 在 QYJ 的真实 Trae 客户端使用 `DeepSeek-V4.1-Flash Max` 发起请求，成功返回
`ACCSWITCH_OK`。13:20 从真实 Tauri 切换 QYJ→LF，界面返回「已切换到 LF，Trae CN 已启动」，
磁盘 `current_account` 为 LF；13:22 在 LF 使用 `GLM-5.3 Max` 请求，成功返回
`LF_ACCSWITCH_OK`，补齐本轮两账号对话可用的证据。此记录不覆盖托盘与置顶行为。

**Tauri 回切与最终清场（2026-12-12，13:54–13:55）**：真实 Tauri 从 LF 回切 QYJ，
`current_account.txt` 为 `3810270489353475`；取消自动重开时客户端进程数为 0，完成本轮
QYJ→LF→QYJ。清场前逐库备份到 `~/accswitch-acceptance-final-20261212/135542`，仅删除
精确测试键 `iCubeAuthInfo://accswitch-acceptance-qyj`：客户端主库 / `.backup` 与 QYJ 槽位
两库共删 4 条，LF / `last` 两库原本为 0；检查八库包含 `accswitch-acceptance` 的键均为 0，
随后重新打开 Trae。此为测试数据清场，不计作自然历史缓存修复证据。

**真实未保存编辑与保存确认取消（2026-12-12，13:25–13:28）**：在 Trae IDE 打开临时
验收文件，末尾输入 `UNSAVED_1325`，窗口标题与标签均出现 `●` 未保存标记。Tauri 720×520
保存确认完整显示「先保存文件」及「模态挡住约 3 秒后强制结束」风险，按钮可达。
取消后账号库与 `switcher.log` 哈希、槽位数量均不变，原有客户端进程全部保留；返回 IDE，
`UNSAVED_1325` 与 `●` 仍在。随后手动按 Ctrl+S 保存，`●` 消失。此项已验证真实未保存
编辑的风险提示与取消保护。

**保存并重开后内容保留（2026-12-12，13:39）**：先手动保存上述验收文件，再确认保存
登录态。`switcher.log` 在 13:39:40 记录 LF 保存 323 文件（已先关闭客户端再备份），
应用提示「保存登录态完成」，客户端重新打开两个窗口。新 IDE 窗口中的验收文件仍有
`UNSAVED_1325`，窗口标题与标签均无 `●`，本轮已通过手动保存的文件内容在关闭 / 重开
后保留的验收；不据此声称未保存内容在强制结束后也能保留。

**发布决定（2026-12-12）**：核心实机验收通过，按 `v2026.12.111744` 提交发布。剩余验证与改进继续跟进，不将未覆盖项目记为通过；本机重建保持实验性。

**本轮仍未覆盖**：① 自然历史旧库缓存清理（已有注入测试缓存的选择性清理证据）；
② 失效账号重新授权后恢复；③ 失败原因持续展示、错账号 / 半登录态守卫的完整真机交互；④ 重建确认
的小窗口布局、状态条长错误、托盘及置顶。LF 重建成功、确认取消、真实保存、Tauri
普通 / 保存确认最小窗口可达、未保存编辑取消保护、手动保存的文件重开后内容保留与
两账号对话已补，不再列为完全未覆盖。

**自然续期最新只读观察（2026-12-12）**：最终重开后 QYJ 的
`logs/20261212T135544/main.log` 排定 `302399711.5 ms` 后刷新，access 到期时间为北京时间
**2026-12-19 13:55:53**，按该次日志推算刷新约在 **12 月 16 日 01:55**。与 12:35 的日志
同样约 3.5 天后刷新，具体时间已随当前现场更新；不能据此认定真实自然续期已发生。
该日志中的 `UserInfoNotMatchError`、`forcing logout`、`corrupted local storage` 计数均为 0。
后续以当前日志调度为观察依据；尚无真实自然续期成功记录，不强刷、不改写过期时间。

**长期验收（单独跟踪；完成前重建保持实验性）**：自然续期（V4）、并发续期、重新授权回归
（被客户端登出吊销的账号 OAuth 复登后冷却清除、可切换对话）。

#### 真机实测对构造规则的五条更正（2026-12-10，来自 QYJ 账号）

用 `sandbox_diagnostics`（只读）对拍「客户端自己写的 account」与「`GetUserInfo` 返回」
后，修正了 B 步凭源码推断的五条：

| 项 | 之前（按源码推断） | 实测（客户端自己写的快照） | 影响 |
|:--|:--|:--|:--|
| CN 线 `storeRegion` | `SG`（只建模了非 `YINLI` 分支） | **`CN`** | 区域写错 ⇒ 客户端按错区域续期 |
| CN 线 `userTag` | `row` | **`cn`**（`_o.CN`） | 权益档位算错 |
| `account.loginScope` | `TRAE` | **`trae`**（小写） | 直接进客户端校验与比较 |
| `storeCountryCode` | 空串 ⇒ 拒绝构造 / 判不可切换 | **空串是常态**（CN 线不写国家码） | 会把真实可用现场误判成坏状态 |
| `userId` | 取 `Result.UserID` | **取 `UIDFusionInfo.OldUID`**（账号命中 uid 融合时两者不同），并把 `uidFusionInfo` 写进 `cloudide` | 写错 ⇒ 槽位 uid 与登录账号对不上 |

判据侧同步放宽 `storeCountryCode` 为「只要求键存在」，并保留「缺键 ⇒ 不可切换」
（缺键才会触发 `NEED_UPDATE`）。上述五条均有对拍用例钉住
（`rebuild::tests::*` 与 `profile::tests::client_state_*`）。

失败排查顺序：① `stage` 报「真实现场登录的不是目标账号」⇒ 先在客户端登录该账号并退出；
② `verify` 报 V1 失败 ⇒ 看客户端日志有无 `corrupted local storage`，有则是 `account`
结构仍不合客户端校验（回到 §2.1 字段清单对拍）；③ `verify` 报缺 `stage-meta.json` ⇒ 沙箱被清过。

#### 不解决什么

- **跨机任意凭证**：只有 `jwt` / `refresh_token` 而没有源机设备私钥时，仍不可用；
  这部分继续由迁移包承担，其 `E1–E4` 未验证项不变。
- **本机重装后的旧凭据**：`deviceId` 变更即失效，只能重新授权。
- **自动续期路径的归属判据仍是 fail-open（2026-12-10 登记）**：`ensure_refreshed_uid_matches`
  对「JWT 解析不出 `data.id`」放行（拒绝会让正常账号也续不了期），而自动续期 / 401 恢复
  **没有** `GetUserInfo` 第二道校验。重建路径不受影响：它的写回门槛是
  `ownership_confirmed || claim_proven`，两者都证明不了就不写库。
- **一类特定失败不可重试（2026-12-10 登记）**：exchange 已轮换 refresh、但 `GetUserInfo`
  失败**且** JWT 不含 `data.id` 时，按「不把 B 的凭据写进 A」的原则不写回 ⇒ 账号库握着
  已作废的 refresh，重试与后续续期都会失败，只能重新授权。这是安全优先于可用性的取舍，
  不是缺陷；JWT 带 `data.id` 时走 `claim_proven` 分支照常写回，真机未命中该分支。
- **客户端显式登出即吊销 refresh token（2026-12-11 登记）**：在 Trae 客户端里登出某账号，
  上游会终止该会话，账号库持有的同代 refresh 随之作废；本应用**不会**（也无法）为已登出的
  会话保活，只会在下一次续期/积分刷新（本次约 15 分钟后）拿到 `20101/040012` 时标记
  「需重新登录」。重新授权，或客户端重登后「保存登录态」即可恢复。真机实例：呆冷冷
  15:08 登出、15:23/15:27 报错并置 `SessionDead`；与切换 / 重建无关，是安全优先的预期
  行为，不是同步缺陷。
- **「客户端显示该账号」之外的能力**：网关用量本来就不依赖客户端（§1），不要把它
  当成解锁网关的前提来描述。

## 3. 交互设计（原型已落地）

四处表达，一个核心组件：

| 位置 | 无账号 | 有账号 |
|:--|:--|:--|
| 账号页 | **引导卡**：三条可用路径 + 能力矩阵（可用 / 需要客户端 两列） | **细条**：一句说清「什么受影响、什么不受」 |
| 添加账号抽屉 | 四条路并存；「从本机导入」标注不可用但**不禁用**，点了给替代 | 同左 |
| 授权弹窗 | **一套 UI**：链接 + 二维码 + 倒计时 + 轮询状态；桌面形态只额外帮你开一次浏览器，失败不报错 | — |
| 网关页 | 常驻说明条：网关只依赖池里的凭据，与客户端无关 | 同左 |

授权弹窗是这次的核心：**弹窗本身就是完整路径**，不依赖 `openInBrowser`（服务器上必然失败，旧实现整个流程就断在这里）。Trae 的设备材料与 17388 回调要求见 §2；授权使用公钥，续期需要匹配的私钥。

原型：`docs/prototype/index.html?scope=trae-global&dest=accounts`（无客户端形态）、`&open=auth`（授权弹窗）、`&dest=gateway`（网关说明）。验收：`node docs/prototype/verify-clientless.cjs`（18 条，含 3 个变异）。

## 4. 落地清单

> 图例：✅ 已落地 · ☐ 未开始（后端）。



### 后端

1. ✅ `oauth_start` 的 `expiresIn` 三个平台都已返回（WB / Trae / Qoder 原本就有，前端只是开始用它做倒计时）。
2. ✅ 新增命令 `accounts_paste_credential(scope, text)`（注意是复数 `accounts_` 前缀，与 `accounts_import_local` 同族）：core `auth_file::import_account_from_text_for` 复用文件导入的解析 / 解锁链，落库走 `save_collected_account_for`。只接 WorkBuddy（另两家各有 PAT / JWT 入口，硬编码返回指引）。：按平台解析粘贴内容（WB auth JSON / Qoder PAT / Trae refresh_token 或回调链接），写库前做一次 `verify`，失败回原因为结构化错误码。两端同步：`api.ts` ROUTES + `call()`、`generate_handler!`、server `.route`、`commands.rs`；改完跑 `scripts/check-api-contract.cjs`。
3. ✅ Trae 新增 `trae_oauth_submit_callback(loginId, callbackUrl)`：core `oauth::submit_callback` 与监听路径共用 `parse_callback` / `verify_login_trace` / `perform_login`；成功后通知监听任务收工释放 17388。**没有会话就不兑换**（重启后贴旧链接会明确报「不存在或已过期」）。：解析整串回调地址（`authCodeInfo` + `userInfo` + `host` + `userRegion` + `loginTraceID`），复用现有 exchange 路径；**不回显回调 URL**，插值全转义。
4. ✅ 三个弹窗的 `openInBrowser` 都改成 best-effort（`.catch(() => {})`），失败不再算登录失败。

### 前端

5. ✅ 三页按 `installed` 分流：新组件 `components/clientless-notice.tsx`（`ClientlessEmptyCard` 引导卡 / `ClientlessStrip` 细条 / `GatewayClientlessNotice` 网关条）。WB / Trae 换空态卡；Qoder 保留来源四态诊断、加细条。
6. ✅ 新增 `components/auth-link-panel.tsx`（真二维码，`qrcode` 依赖），WB / Qoder / Trae 三个弹窗全部换用；Trae 去掉自建倒计时，改为单一 `setTimeout` 判超时。，`openInBrowser` 降级为 best-effort；Trae 增限制块与回调粘贴框。二维码用 `qrcode` 类库（原型里是示意点阵，**不参与交付**）。
7. ✅ `local` 不置灰、点了给替代（三页各一句 toast）；WB 抽屉新增「粘贴授权凭据」一档 + 空态卡第三张卡；Trae 弹窗加「粘贴回调链接」输入框。，点击给出替代路径（沿用「未检测到不禁用、可点后解释」的既有约定）。
8. ✅ 三个网关页统一插 `<GatewayClientlessNotice scope>`，文案同源。
9. ✅ 全部走 `shared.authPanel.*` / `shared.srv.*` / `trae.comp.oauth.tunnel.*`，中英双语。

### 文档与门禁

10. ✅ `docs/guides/DOCKER.md`：能力表补「浏览器授权登录 ✅」与「会话/用量 ❌」，新增「容器里怎么登录（没装任何客户端）」一节。：把「从本机客户端导入 ❌」改为「❌ + 替代路径（浏览器授权 / 粘贴凭据 / 导入备份）」，并补一节「容器里怎么登录」。
11. ✅ `docs/README.md` 两处索引（任务表 + 待拍板方案表）。
12. ☐ 前端测试基建（本仓无组件测试框架）—— 暂以 `tsc` + `vite build` + 六项门禁兜底。

## 5. 不做什么

- **不给 Trae 假装「扫码即可」**：零客户端环境确实拿不到设备私钥，UI 必须提前说清，而不是让用户走到最后一步看 20403。本机已有设备身份时的重建属另一回事（§2.1，已落地），不要用它改写这条结论。
- **不改 `no_credential` 的既有语义**：网关侧仍按 cause 区分「认证文件缺失 / 账号库空 / 指定账号不存在 / 池内全不可用」。
- **不引入「运行形态」开关**：判定只看 `installed`，不新增用户可见的设置项。

## 6. 遗留 spike（不在本次）

Trae 设备身份自举：自建 EC P-256 密钥对并验证上游注册流程，使完全没有客户端设备材料的环境也可授权。该方向仍待独立验证；私钥不得明文进入账号库。该方向没有实施计划。

## 7. 变更记录

- **2026-12-11** 用户拍板移除独立重新登录引导：缺快照预检后只读一次 readiness，
  已有快照 / 完整可保存现场走普通重启确认，其余复用 `RestartConfirmDialog` 显式
  「重建并切换」。删除引导组件、轮询、倒计时与专项状态测试；失败原因留现有页头状态条（2026-12-22 起不再叠加 toast），
  重新授权 / 客户端登录只作文字提醒，迁移包保留独立导入入口。旧引导 8 / 40 项行为结果
  不再作为当前完成标准；后端保存守卫、保存前确认及自然续期 / 并发回归边界保留。
- **2026-12-11** 收尾口径统一：设备条目挑选与写盘守卫复用 `icube::device_entry_is_signable`
  （同生产取钥解析，拒绝缺公钥 / 私钥材料）；V4 探针只读验证让位，不调用生产续期。
  首页与进度表明确 A→B→A 已有真机记录；§2.1 分列已有真机、隔离自动验证范围和四项
  当时剩余人工验收，真实自然续期不强刷、不改过期时间，重建继续保持实验性。
- **2026-12-10** 新增 §2.1「本机凭据重建客户端登录态」：复核 2026-11-13 逆向结论在**本机**
  场景的可行性，明确把「必须登录一次」降级为「必须启动过一次」，并登记三条实施阻塞
  （完整性判据 `client_state_looks_complete` 会否决重建结果、`carrier.rs` 模块头结论相反、
  `deviceId` 变更导致旧 `refresh_token` 失效）。**本节初稿仅文档**；
  同日落地 **A 步**（判据分级 + 6 条单测 + `carrier.rs` 模块头更正）与 **B 步**
  （新增 `trae/rebuild.rs` 明文构造层 + 9 条对拍单测，`GetUserInfo` 请求/解析、区域推导、
  `gk()`/`$L()` 复刻），**两处均不改变既有行为**；C 步工具已就绪
  （`scripts/rebuild-sandbox.cmd` + `#[ignore]` 探针）。**C 步同日实测通过**：账号 QYJ 在沙箱里
  首次启动即被接受（派生缓存由客户端重建）、二次启动仍为该账号、续期已按写入的时效排定；
  顺带用真机数据修正了 B 步的五处推断（CN 线 `storeRegion`/`userTag`/`loginScope` 小写、
  空 `storeCountryCode` 合法、`userId` 取 `OldUID`）。
  **D 步后端已接**：`switch` 命令层新增实验开关 `rebuildMissingSnapshot`（缺快照时先本地重建
  槽位再走既有切换，重建含 exchange 轮换的事务回写）。**E 步同日落地**：登录引导框内新增
  实验性重建入口（二次确认，失败就地展示原因），「保存登录态」改为先确认（诚实文案、无假勾选）。
  **同日真机确认**：重建+切换后客户端显示 QYJ、对话正常，真实配置的派生缓存由客户端自行重建。
  实施中按客户端源码更正两条旧结论：`GetUserInfo` 只发 `x-cloudide-token`、
  `account` 还需要 `storeCountryCode` **键存在**（值可为空串，C 步真机更正）与
  `scope == "marscode"`。
  §2 表格与 §5 同步加了指向，避免与新结论冲突。
  **同日收尾（评审复核后）**：① 引导框在重建期间**暂停轮询与倒计时**，并禁用启动客户端 /
  关闭弹窗 / 改用迁移包（否则重建未结束就可能触发普通切换并提前关框），入口文案明写
  「先完全退出客户端」；② 删除 B 步遗留的临时 `allow(dead_code)`——`is_switchable` 与
  `fetch_user_info` 在 D 步已有生产读者，模块级豁免反而会掩盖真正的死代码；同时把
  「客户端认不认这份结构」接入**写盘前自检**（`profile::client_login_state_of`），构造侧
  改字段时不再只有单测能发现；自检与「归属证明不了就不写库」各加 1 条对拍（后者钉住
  `claim_proven || ownership_confirmed` 的真值表），`modules::trae::` **591 条全绿**、
  `cargo check` 零告警；③ 本节状态行、§2.1 状态与
  `DECISIONS.md` D63 的「必须真实登录」论断按真机结论同步更正（D63 的引导 / 补存机制
  在当时仍是跨机与重装场景的兜底；独立引导已于 2026-12-11 被显式确认替代）。
  **同日复审修复（P1/P2，2026-12-10 第二轮）**：① 「客户端已关闭」改为**进闸门后复核**
  （等锁期间用户可能拉起客户端，届时会读到正在写入的现场）；② 槽位 `rename` 后**再复核
  账号仍在库**，已删除则撤销刚写的槽位（删除是软删除、不持本锁，`复核 → rename` 之间有
  窗口）；③ 重建失败后**冻结**轮询与倒计时并保留错误，另给「直接继续切换」入口，避免
  `hasSnapshot` 把失败悄悄变成一次自动切换；④ 回读失败与「保存后是否重开」按实际行为
  改写文案。`modules::trae::` 591 条仍全绿、`cargo check` 零告警。
  **同日补测（2026-12-10 第三轮）**：① 提交后复核抽成 `ensure_account_still_present` 并加单测
  （账号在 ⇒ 放行、软删除后 ⇒ 报错并撤销槽位），组合时序由真机脚本覆盖；② 新增
  `v4_refresh_probe`（`#[ignore]`）：用槽位 refresh 走生产续期并同步槽位，把 V4 从「等自然
  到期」变成可主动执行；② 实测发现**主动续期不可行**——生产路径在客户端持有登录态时返回
  `ClientOwned` 让位（D57 纪律），探针改为验证该让位纪律并通过，V4 的真实验证仍只能等
  access token 自然到期（当前槽位 `2026-12-24`）；③ `live_target_backup_ready` 补注
  「为何用回灌口径而不是 `is_switchable`」，防止后人统一口径；④ 新增 `v4_precheck` 只读预检
  并实测通过（同代 / 设备绑定一致 / access token 12-24 到期），把 V4 的前置检查从
  「关客户端后才知道」提前到「随时可查」。`modules::trae::` **592 条全绿**
  （当次版本为 5 条 ignored；现行 7 条手动探针清单见 §2.1「验收收尾」）。
  **第二账号真机（2026-12-10 晚，LF）**：refresh 先被上游吊销（`20101/040012`），重建拒绝且
  未写盘；在本应用重新授权后重建 + 切换成功，自检通过、代次 `Current`、恢复 1 文件、
  客户端显示 LF 且对话正常；旧槽位备份（含已作废 refresh）已删除。
  **A→B→A 三连切（同日）**：QYJ ↔ LF 往返三次，每次 `credential` 均判同一代、restore 完整、
  最终回 QYJ 且 `complete=true`；新增 `abc_switch_probe`（`#[ignore]`）固定这条回归。
- **2026-10-20** 后端命令落地：`accounts_paste_credential` / `trae_oauth_submit_callback`，
  四处接线齐全（`api.ts` ROUTES + `call()`、`generate_handler!`、server `.route`、命令本体），
  `check:api` 由 221/204/231 → **223/206/233**。新增 core 单测 6 条（粘贴凭据 3 条 + 手工回调护栏 3 条），
  `cargo check` 三个 crate 全过。
- **2026-10-20** 前端落地（WB / Trae / Qoder 三平台的授权弹窗、空态、细条、网关条、抽屉不再置灰）。
  新增依赖 `qrcode@1.5.4` + `@types/qrcode`（纯 JS，无原生模块，仅用于把授权链接渲成二维码）。
  验收：`tsc --noEmit` 对本次改动文件零报错；`vite build` 通过；`check:api` / `check:docker` /
  `check:store-selectors` / `check:npm-platforms` / `check:pages-base` 全绿（`check:agent-sources`
  已于 2026-11-24 随 P15 下线删除）；
  原型门禁 `verify-clientless.cjs` 18/18 + 3 变异。
  未做：`npm run build` 整体无法通过 —— 工作区里另一位并发作者的 `cache-section.tsx` 引用了
  `api.cacheScan` / `api.cacheClear` 而 `api.ts` 尚未落地，与本改动无关。
