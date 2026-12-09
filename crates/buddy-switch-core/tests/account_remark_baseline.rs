//! 账号备注的**行为基线**（E01 的首条真实用例）。
//!
//! ## 为什么要有这条（在 E06 抽服务之前）
//!
//! E06 要把「Tauri 命令 / HTTP 路由各自实现的备注逻辑」抽成 core 的公共函数。
//! 抽之前必须先有一条**从公共 API 出发、走真实路径**的基线：否则重构后只能证明
//! 「新代码自洽」，证明不了「与旧行为一致」。
//!
//! 这条用例刻意不复用 `account.rs` 里的单元测试：那些测试用私有
//! `set_remark_in_path` 直接指定文件路径，绕过了 `accounts_file_for` 的 region 派生。
//! 这里从 `set_account_remark_for(region, …)` 出发，覆盖「region → 文件」这一段。
//!
//! ## 它守住的四条业务约束
//!
//! 1. 备注**去首尾空白**，落盘的就是去空白后的文本；
//! 2. 备注是**字段级更新**：`access_token` / `refresh_token` 不得被抹掉；
//! 3. 空白备注 = **删除键**，不是写空串；
//! 4. 返回的 meta 是**脱敏白名单**，不含 token；账号不存在必须报错。
//!
//! 前三条任一被破坏，症状都是「用户账号当场失效且没有报错」或「账号库多出脏字段」。

mod common;

use buddy_switch_core::modules::account::set_account_remark_for;
use buddy_switch_core::modules::region::Region;
use common::{read_accounts_file, seed_accounts, TempEnv};
use serde_json::json;

/// CN 账号：设置 → 读回 → 清空 → 读回。
#[test]
fn remark_roundtrip_preserves_tokens_and_clears_on_blank() {
    let _env = TempEnv::new();
    let path = seed_accounts(
        Region::Cn,
        &[json!({
            "id": "a1",
            "uid": "u1",
            "nickname": "小明",
            "access_token": "AT",
            "refresh_token": "RT",
        })],
    );

    // ① 去首尾空白 + 字段级更新。
    let meta =
        set_account_remark_for(Region::Cn, "a1", Some("  10/03 解禁  ")).expect("设置备注应成功");
    assert_eq!(meta["remark"], "10/03 解禁", "备注应去首尾空白");
    assert!(
        meta.get("access_token").is_none(),
        "返回的 meta 是脱敏白名单，不得泄露 token"
    );

    let raw = read_accounts_file(&path);
    assert_eq!(raw[0]["remark"], "10/03 解禁");
    assert_eq!(raw[0]["access_token"], "AT", "token 不得被抹掉");
    assert_eq!(raw[0]["refresh_token"], "RT", "token 不得被抹掉");

    // ② 空白备注 = 删除该键，而不是留一个空串。
    set_account_remark_for(Region::Cn, "a1", Some("   ")).expect("清空备注应成功");
    let cleared = read_accounts_file(&path);
    assert!(
        cleared[0].get("remark").is_none(),
        "空备注应删除字段，账号库不该多出空串"
    );
    assert_eq!(cleared[0]["access_token"], "AT");

    // ③ uid 也能定位；不存在的账号必须报错，不能静默成功。
    assert!(
        set_account_remark_for(Region::Cn, "u1", Some("按 uid 定位")).is_ok(),
        "uid 与 id 必须走同一套定位谓词"
    );
    assert!(
        set_account_remark_for(Region::Cn, "nope", None).is_err(),
        "账号不存在必须报错"
    );
}

/// 备注必须落在**本 region 的文件**里，不得串到另一区域。
///
/// 这条守的是 `accounts_file_for(region)` 的派生：CN 与 Global 是两个独立账号库，
/// 写错文件名会让两个区域的备注互相覆盖（真机上表现为「改了国内版，国际版也变了」）。
#[test]
fn remark_is_region_scoped() {
    let _env = TempEnv::new();
    let cn = seed_accounts(
        Region::Cn,
        &[json!({ "id": "same", "access_token": "CN-AT" })],
    );
    let global = seed_accounts(
        Region::Global,
        &[json!({ "id": "same", "access_token": "GL-AT" })],
    );

    set_account_remark_for(Region::Cn, "same", Some("国内备注")).expect("设置 CN 备注");
    set_account_remark_for(Region::Global, "same", Some("国际备注")).expect("设置 Global 备注");

    assert_eq!(read_accounts_file(&cn)[0]["remark"], "国内备注");
    assert_eq!(read_accounts_file(&global)[0]["remark"], "国际备注");
    assert_eq!(read_accounts_file(&cn)[0]["access_token"], "CN-AT");
    assert_eq!(read_accounts_file(&global)[0]["access_token"], "GL-AT");
}
