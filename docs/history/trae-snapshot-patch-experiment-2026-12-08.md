# Trae 快照补丁真机验证（E-a / E-b / E-c）操作单

> 状态：只读历史（2026-12-08 完结，E-a 通过）

验证对象：`snapshot_update`（账号库当前一代凭据封回快照/实时目录的 `cloudide` 信封
+ 清理 `state.vscdb` 的 UserInfoManager 缓存），以及切换预检 `stale` 时的自动更新路径。
背景与判据见 [`../specs/trae-parity-design.md`](../specs/trae-parity-design.md) §11.1 与
[`trae-import-without-login-2026-11-13.md`](trae-import-without-login-2026-11-13.md) §4.3。

**这是「写真实客户端登录态」的功能**：请按顺序执行，失败按 §4 回滚，不要跳步。
历史上的教训（[09-29 探针](trae-login-materialize-probe-2026-09-29.md)）：
「注释里写了风险」不算验收，必须在真机上看着客户端走完。

## 结果记录（2026-12-08）

E-a **通过**（文件层判据 + 用户确认）：

- 执行方式：对 QYJ（uid `3810270489353475`）用维护工具（`examples/trae_snapshot_tool`）
  先执行快照补丁——客户端当时未运行且实时目录也属于该账号，补丁按设计**先同步
  实时目录、再更新快照槽位**——随后直接启动 Trae CN；
- 客户端启动后 `live_uid` 仍为 QYJ、代次保持 `current`（未被登出、未被迫轮换）；
  `storage.json` 被客户端按自身格式重写、`iCubeServerData` 保留；
- 客户端日志中 `corrupted` / `logout` / `UserInfoNotMatch` / `invalid` 均为 0 次
  （仅 fetch aborted、cue-server ping、punycode 弃用三类无害启动报错）；
- **用户确认：窗口显示 QYJ 已登录，真实对话请求正常响应。**

E-b：转为**长期观察**——客户端在 JWT 到期（12-17）前自行续期后仍保持登录即通过。
E-c：未执行（E-a 一次通过；写前留档已生成：
`backups/storage/trae_merged/2026-12-08T03-25-28.json` 与
`backups/vscdb/trae_merged/3810270489353475-live-*.vscdb`，需要时仍可按 §3 回滚）。

---

## 0. 前置

1. 用**包含本轮改动的本地构建**运行 AccSwitch（`npm run tauri:dev`
   或 `npm run build:app` 后用产物），不要用旧发行版。
2. 选定一个界面显示「快照较旧」或「凭据不同源」之外的 **`stale`** 账号；
   该账号必须**在本机保存过完整快照**（卡片更新快照不会出现「快照不存在」类报错）。
3. 完全关闭该产品线的 Trae 客户端（托盘退出，确认任务管理器无残留进程）。
4. 记下两个留档目录（回滚用）：
   - `~/.buddy-switch/trae/backups/storage/<variant>/`
   - `~/.buddy-switch/trae/backups/vscdb/<variant>/`
   切换日志：`~/.buddy-switch/trae/logs/switcher.log`（国际版为 `switcher.global.log`）。

## 1. E-a：补丁被客户端接受（主判据）

1. 在账号卡片上切换到该账号并确认重启。
2. **预期**：切换进度里出现「已用账号库最新凭据更新快照」，随后客户端正常启动。
3. 判据（全部满足才算通过）：
   - 客户端显示**目标账号**已登录，没有被弹「登录已失效」；
   - `%APPDATA%\<客户端目录>\User\globalStorage\storage.json` 里
     `iCubeServerData://icube.cloudide` 重新出现（客户端自行拉取）；
   - 在客户端里发一条真实请求（对话 / Builder），有正常模型响应；
   - 保持 2–3 分钟不登出。
4. 记录：时间、账号 uid、以上四项结果。

## 2. E-b：refresh 链可用（长期观察）

补丁写入的 `token` 与 `refreshToken` 来自**同一条**账号库一代（工具的无头请求
已验证该代可用），因此本项不再是即时实验：

- 在 JWT 到期前正常使用该客户端，确认客户端自动续期后仍然登录；
- 若到期时被登出，记录日期与 `switcher.log` / 客户端日志，按 §4 回滚并反馈。

## 3. E-c：回滚路径可用（在 E-a 之后做，或 E-a 失败时直接做）

1. 关闭客户端。
2. 从 §0.4 的留档目录取**补丁前**最新一份 `storage.json` 与 `<uid>-*.vscdb`，
   覆盖回 `%APPDATA%\<客户端目录>\User\globalStorage\`；
3. 删除同目录下 `state.vscdb-wal` / `state.vscdb-shm`（若存在）；
4. 启动客户端，确认恢复为补丁前状态（登录态或「未登录」均可，与补丁前一致即回滚成功）。

## 4. E-a 失败（客户端登出 / 显示别的账号）时的处置

1. 立刻按 §3 回滚（备份是写前自动生成的，见留档目录）；
2. 若回滚后仍异常：在该客户端手动重新登录目标账号（账号仍在账号库里，
   工具侧凭据未受影响），再「保存登录态」；
3. 把以下三样发回排查：
   - `switcher.log` 中「自动更新快照 / 快照写入后复核」相关行；
   - 客户端目录下 `logs/` 最新一份主进程日志中登出 / corrupted 相关行；
   - `storage.json` 里 `iCubeAuthInfo://icube.cloudide` 解出的
     **键名清单**（不要贴值）。

## 5. 通过后的收尾

- 把本文移入 `docs/history/`，状态改为「只读历史」，并在首段写明三组结果；
- 同步更新 `docs/README.md` 的索引行；
- 通过 E-a 之后才允许把同类写入扩展到「直接启动的实时目录」（下一阶段）。
