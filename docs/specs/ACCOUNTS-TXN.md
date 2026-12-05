# 账号库写事务（`accounts_txn`）

> 状态：现行（2026-10-28）
> 依据：[`crates/buddy-switch-core/src/modules/accounts_txn.rs`](../../crates/buddy-switch-core/src/modules/accounts_txn.rs)

## 1. 这份文档解决的问题

Qoder / Trae 的账号库都是**一个 JSON 文件、整份读、整份写**。每个写函数（续期回写、备注、分组、
签到记录、软删除、导入）都是同一个形态：

```
load 整份  →  改一条  →  save 整份
```

没有互斥时会发生三类事故，且**都不会报错**：

| 事故 | 触发方式 | 症状 |
|:--|:--|:--|
| **丢更新** | 批量续期并发 3 条，或后台保活与手动续期撞车 | 后写者用旧快照整份覆盖，先写者刚落盘的令牌被回滚；两个请求都报成功 |
| **跨进程覆盖** | 桌面端与本地 WebUI 指向同一数据目录，各自 load/save | 同上，但进程内锁完全无效 |
| **损坏库被抹平** | 写路径用**容错读**，库解析失败回落空库后整份写回 | 账号库损坏 → 下一次写操作把剩下账号全部清空 |

第 3 条与并发无关，但同属「整份写」这条路径，所以一并收敛：**写路径的读必须 fail-closed**。

## 2. 三层保护

| 层 | 机制 | 覆盖 |
|:--|:--|:--|
| 进程内互斥 | 按**账号库文件路径**分键的 `std::sync::Mutex` | 同一进程内的所有读改写 |
| 同线程重入 | thread-local 深度计数 | `add_manual` → 写分组 这类嵌套调用（`std::sync::Mutex` 不可重入，直接抢锁会自锁） |
| 跨进程 | 读时记原文，写前重读比对；不一致返回冲突哨兵并**重跑整段** | 两个进程写同一份库 |

锁键用**路径**而不是 `region` / `variant` 枚举，是刻意的：Trae 的国内两条产品线共用一本区域库
（`paths::scoped_file`），按枚举分键会出现「两个调用方各拿一把锁、却写同一个文件」的假互斥；
按路径分键则天然对齐。

跨进程那一层是**乐观**的：比对与 `rename` 之间仍有微秒级窗口，严格互斥需要 OS 文件锁。
本项目不引入平台相关锁的取舍理由写在模块头：账号库写入频率极低（单次几百字节），
乐观重试已把「毫秒级读改写窗口」压到「微秒级比对窗口」。

## 3. 使用纪律（写新代码时照这个来）

1. **任何「读整份 → 改 → 写整份」都必须进 `accounts_txn`**。裸调 `load_*_checked_for` +
   `save_accounts_for` 仍然会丢更新——两个调用之间没有互斥。
2. **闭包里不能写 `return`**。`return` 从**外层函数**返回，会跳过事务收尾（深度计数不归零
   ⇒ 该线程此后同路径写操作全部不加锁，且没有任何报错）。现有实现一律拆成 `*_inner` 函数。
3. **事务内不要 `.await`**。持锁跨 await 会拖住整进程的账号库写操作，且 `std::sync::Mutex`
   跨 await 触发 `Send` 约束。网络请求留在事务外，只有「落盘那一段」进事务。
4. **写路径的读用 `load_*_checked_for`**（失败即 `Err`）。容错读 `load_accounts_for` 只给
   只读展示用：库坏了界面也要能打开，但绝不能拿空库去覆盖。
5. **重试要求修改可重放**：`set_*` / `record_*` 都只做字段级赋值。新增写函数时不要写
   「读出来 +1 再存回去」这类非幂等逻辑（冲突重跑会重复累加）。

## 4. 覆盖范围

已进事务：

- Qoder：`upsert_account_for`、`set_tokens_for`、`set_remark_for`、`set_group_for`、
  `record_checkin_for`、`trash_account_for`、`restore_account_for`
- Trae：`add_manual_for`、`import_local_for`、`trash_for_region`、`restore_for_region`、
  `update_for`、`set_remark_for`、`login_with_exchanged_tokens_for`、
  `apply_refreshed_tokens_for`、`import_accounts_for`
- 续期串行：Qoder `refresh_for`（原有，键 `region:uid`）、Trae `refresh_jwt_for`（2026-10-28 新增，
  键 `variant:uid`）
- **WorkBuddy（2026-12-05 补齐，安全审计 P1）**：`upsert_account_for`（= 后台令牌刷新的落盘
  入口）、`save_collected_account_for`、`set_remark_in_path`、`set_group_in_path`、
  `touch_last_used_in_path`、`trash_account_for`、`restore_account_for`、`purge_account_for`。
  WB 此前**完全没有**接入本模块，恰好它是「备份导入」与「令牌刷新」共用同一份库的产品线
  ⇒ 两者交错时必现「刷新成功但 token 被回滚 / 导入的账号被抹掉」。

**写事务的调用方（不只是写函数本身）**：任何「读整份 → 合并 → 写整份」都必须整段进事务，
不能只指望 `save` 处的锁 —— 那保护不了两次调用之间的窗口。当前这类调用方：

- 账号级导入 `export_import::import_accounts_for`
- 全局备份导入 `backup::import_backup`（经分区表的 `merge_commit`）
- 从备份恢复 `backup::restore_backup_text`（经 `replace_commit`）

WB 侧的写路径读统一用 `account::load_accounts_checked_for`（损坏 ⇒ `Err`，不回落空库）；
`save_accounts_to_path` 写前调 `accounts_txn::ensure_unchanged_io` —— 它把冲突哨兵编码成
`io::Error`，调用方 `map_err(|e| e.to_string())` 之后 `with_txn` 仍能识别并重跑，
不必把整条 `io::Result` 链改成 `Result<_, String>`。

### 4.1 闸门是**按路径共用**的（2026-12-05 安全审计 P1 收尾）

进程内互斥表已从本模块搬到 `crates/buddy-switch-core/src/modules/file_gate.rs`
（`accounts_txn::gate_for` 只是转发）。原因：账号库不是唯一「整份读改写」的文件 ——

```
备份导入：write_json_section(trae/api_gateway_keys.json)   ← core 直接写文件
管理面：  TraeApiKeyStore::revoke(id)                     ← gateway 的读改写
```

两边写同一个文件却各持各的锁（甚至一边没有锁）时，导入读到「吊销前」的快照，落盘把刚写的
`revoked_at` 整份覆盖 —— **已吊销的 Key 复活**，且两边都返回成功。

现状：

| 写入方 | 用的闸门 |
|:--|:--|
| 账号库（三产品线 + 回收站） | `accounts_txn::with_txn` → `file_gate::gate_for(path)` |
| WB / Trae / Qoder / 统一 四套 `ApiKeyStore` | `file_gate::gate_for(键库路径)` |
| 备份导入的网关分区 | `backup_sections::merge_gateway_committed`（**逐文件**锁内读 → 合并 → 写） |

⚠️ 备份导入的网关分区必须**逐子文件**做完整段读改写，不能沿用「整段 read → 合并 → 整段
write」：那三步之间没有互斥，窗口仍在（锁只保护了写，读到的还是旧快照）。

### 4.2 包装错误时**不得吞掉冲突哨兵**

`with_txn` 的重试判据是 `error == CONFLICT`（整串相等）。任何中间层给错误加前缀
（`format!("保存账号库失败：{error}")`）都会让哨兵变成普通错误 ⇒ 不重试 ⇒
「跨进程乐观重试」在**备份导入 / 恢复**这条窗口最大的路径上完全失效。

统一走 `accounts_txn::io_error_message(error, context)`：哨兵原样上抛，其余加人话前缀。

### 4.3 写回路径的「容器读」**不得登记读基准**

Trae / Qoder 的账号库是容器（`AccountsFile`），写回时要保留容器上的其余字段
（Trae 的 `device_bindings`、将来的新键）。但写回**不能**再用
`load_accounts_checked_for*`：那个函数会 `record_read`，把 `ensure_unchanged` 的比对基准
刷新成「此刻」——

```
事务内 read#1（登记 v1）→ 别的进程写 v2 → 写回时再 checked 读（登记 v2）
→ ensure_unchanged 比 v2 == v2 ⇒ 通过 ⇒ v1 基础上算出的结果覆盖 v2（丢更新）
```

所以另开两个入口：`trae::account::load_accounts_container_for_region` /
`qoder::account::load_accounts_container_for`。它们**严格读**（损坏 ⇒ `Err`，不回落空容器）
但**不碰基准**；中间若有他人写入，随后的 `save_*` 会比对到 read#1 那份原文并返回冲突，
由事务重跑。回归用例：`backup_sections::tests::trae_write_detects_a_concurrent_writer`
（变异验证：把写回改回 checked 读 ⇒ 用例变红）。

**刻意未覆盖**（已知残留，改动前先读这一段）：

| 对象 | 现状 | 理由 |
|:--|:--|:--|
| `groups.json`（分组 / 成员关系） | 进程内被账号库事务顺带串行，跨进程无保护 | 不是凭据；丢失后果可修（重新分组），且改动面会扩散到整套分组 API |
| 回收站文件 | 同上 | 软删除的中间态；`qoder::trash` 的写入顺序已保证「两边都有」而不是丢一边 |
| `region_migrate` | 只把目标库的读改成 fail-closed，未包写事务 | 启动期一次性迁移，既有备份；并发窗口可接受 |
| **`config` 分区**（签到 / 旅行 / 轮换 / 切换 / Trae 设置 / Qoder 设置） | 写函数各自**整份覆盖**且**未接 `file_gate`**；备份导入的「读 → 合并 → 写」三步之间无互斥 | 非凭据、非安全；最坏是「用户刚改的一项设置被导入覆盖」，导入前有强制快照可回滚。修法与代价见 §4.4 |

### 4.4 `config` 分区为什么还没进闸门（已知债务）

#### 现场形态

`backup_sections::write_config` 对 WB 分四次调用 `config::save_checkin_config` /
`save_travel_config` / `save_auto_rotate_config` / `save_switch_config`，Trae / Qoder 则各写
一份设置文件。这些写函数的形态并不统一，但**没有一个持闸门**：

| 写函数 | 形态 | 并发下的后果 |
|:--|:--|:--|
| WB 四个 `save_*_config` | 起点是 `default_*_config()`，**不读盘** ⇒ 整份覆盖 | 与导入的「读 → 写」交错时，用户在 t1 的修改被 t0 基础上算出的整份覆盖 |
| Trae `settings::save` | 整份覆盖 | 同上 |
| Trae `settings::patch` | 读现有 → 改几个键 → 写（**不持锁**） | 与导入交错时丢更新；两个 patch 并发也会互相覆盖 |
| Qoder 设置 | `write_json_section` 整份写 | 同 `settings::save` |

WB 那四个的起点尤其值得注意 —— 它们连「现值」都不看：

```rust
// config.rs:600 / 630 —— merge_checkin_config 的起点是 default_checkin_config()，
// 不是文件里的现值；save_travel_config 同理（起点是 {"enabled": true}）。
pub fn save_checkin_config(cfg: &Value) -> std::io::Result<()> {
    let merged = merge_checkin_config(cfg);   // ← 不读盘
    atomic_write(&checkin_config_file(), &content)
}
```

于是导入这条路径的时序是：

```text
导入侧 read_config（拿到 t0 的现值）
  → 用户在设置页改了一项（save_* 整份覆盖，t1）
  → 导入侧 write_config（把 t0 基础上算出的整份写回，t2）
⇒ 用户 t1 的修改消失，两边都返回成功
```

与「密钥复活」同形，但**后果不是一个量级**：配置不含凭据、不影响鉴权，且导入前强制快照
（D18）能原样恢复。这就是它没被列为 P1 的原因 —— **不是判断它没问题，而是它的爆炸半径
明显小于密钥与账号库**。

另有一处与并发无关的既有行为，记录在此免得被误当成新缺陷：`save_travel_config` 从
`default_travel_config()` 重建（只保留 `enabled`），所以导入旅行配置写出来的是一份
「默认 + enabled」的文件；如果将来给旅行配置加字段，这里会静默丢字段。

#### 为什么这轮不修

修它不是一个「加一行 `with_lock`」的改动：

1. 七个写入点（WB 四个 `save_*_config` + Trae `settings::save` / `settings::patch` + Qoder 设置写）
   都要接 `file_gate`，否则导入侧加了锁、用户侧没加，等于没锁；
2. `save_*` 现在**不读盘**（起点是默认值），要让「锁内读 → 合并 → 写」成立，得先把它们改成
   「以现值为起点、只覆盖来件里出现的字段」—— 这是行为变更，会牵动设置页的保存语义；
3. 导入侧要像网关那样逐文件事务化（`merge_gateway_committed` 的形状），并且 WB 的四个子项
   目前是四次独立写：第 3 个失败时前两个已落盘（部分失败态，重试幂等，但不是原子的）。

#### 修法（两步，可分开做）

- **第一步（关窗口，不改语义）**：导入侧不再「先 `read_config` 再 `write_config`」，而是
  逐文件「**锁内**读 → 合并 → 写」（与 `merge_gateway_committed` 同构）；同时那七个写入点都接
  `file_gate::with_lock(目标文件)`。`save_*` 仍是「默认值 + 已知字段」的整份覆盖 —— 语义没变，
  但它和导入的读改写不再交错，丢更新窗口关闭。
- **第二步（改语义，单独评审）**：把 `save_*` 改成「锁内读现有 → 只覆盖来件字段 → 写」，
  并给 `save_travel_config` 补上「保留未知字段」（现在它是从 `{"enabled": true}` 重建）。

#### 验收判据

债务已经有**可执行的现状固化**：
`backup_sections::tests::config_import_still_clobbers_a_concurrent_save_known_debt`
—— 它把「A 读 → B 改 → A 整份写回」的时序固定下来，断言 B 的修改**被覆盖**（现在通过）。
这不是在给错误行为背书，而是：

1. 证明丢更新是**确定性**的，不是「理论上可能」；
2. 谁把配置写路径接进闸门，这条会红 —— 红的时候把断言翻成「B 的修改仍在」，
   并把上面「刻意未覆盖」表里那一行删掉，即为完成。

第一步（关窗口）完成即可让这条转红；第二步（改语义）另开一条用例覆盖「未知字段保留」。

## 5. 验证方式

`accounts_txn` 的单元测试里有一条**并发丢更新**用例（8 线程各追加一条，断言 8 条全在）。
它是本次修复的回归护栏，且被验证过「真的会红」：把锁临时短路成 `return f()` 后，
同一用例的失败形态是

```
left: [2]                                  // 只剩最后一个写者的条目
right: [0, 1, 2, 3, 4, 5, 6, 7]
```

这正是线上事故的形态（后写者整份覆盖），不是理论推演。
