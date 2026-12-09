//! 账号写操作服务层的**行为基线**（E06 · 第 1 次提交）。
//!
//! 这些用例只调用 `account_service::set_remark`，不经过任何宿主。它们钉住的是
//! 「抽函数前后行为一致」这件事：桌面端与 webui 之后都只做参数映射，语义由这里
//! 保证。
//!
//! ## 为什么值得单独测
//!
//! 备注是**字段级更新**，最危险的错法不是「没写进去」，而是「整条记录写回」——
//! `account_meta` 是脱敏白名单，不含 token；一旦用它整条覆盖，账号当场失效且没有
//! 任何报错。所以每条成功路径都要断言 token 还在。
//!
//! ## Trae 路径怎么在不造账号的前提下验证
//!
//! 先在 WorkBuddy 账号库放一条同 id 的账号，再用 `trae-cn` 调同一个 id：
//! 若服务层错误地走了 WB 分支，就会成功并改掉 WB 的备注；正确实现应返回
//! 「账号不存在」（Trae 库为空），且 WB 文件一个字节都不变。

mod common;

use buddy_switch_core::modules::account_service::set_remark;
use buddy_switch_core::modules::region::Region;
use common::{read_accounts_file, seed_accounts, TempEnv};
use serde_json::json;

#[test]
fn wb_remark_trims_clears_and_preserves_credentials() {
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

    let meta = set_remark("wb-cn", "a1", Some("  10/03 解禁  ")).expect("设置备注");
    assert_eq!(meta["remark"], "10/03 解禁", "备注应去首尾空白");
    assert!(meta.get("access_token").is_none(), "meta 不得泄露 token");

    let raw = read_accounts_file(&path);
    assert_eq!(raw[0]["access_token"], "AT", "token 不得被抹掉");
    assert_eq!(raw[0]["refresh_token"], "RT");

    set_remark("wb-cn", "a1", Some("   ")).expect("清空备注");
    let cleared = read_accounts_file(&path);
    assert!(cleared[0].get("remark").is_none(), "空备注应删除字段");
    assert_eq!(cleared[0]["access_token"], "AT");

    assert!(set_remark("wb-cn", "u1", Some("按 uid 定位")).is_ok());
    assert!(
        set_remark("wb-cn", "nope", None).is_err(),
        "账号不存在必须报错"
    );
}

#[test]
fn wb_remark_is_region_scoped() {
    let _env = TempEnv::new();
    let cn = seed_accounts(
        Region::Cn,
        &[json!({ "id": "same", "access_token": "CN-AT" })],
    );
    let global = seed_accounts(
        Region::Global,
        &[json!({ "id": "same", "access_token": "GL-AT" })],
    );

    set_remark("wb-cn", "same", Some("国内备注")).expect("CN 备注");
    set_remark("wb-global", "same", Some("国际备注")).expect("Global 备注");

    assert_eq!(read_accounts_file(&cn)[0]["remark"], "国内备注");
    assert_eq!(read_accounts_file(&global)[0]["remark"], "国际备注");
    assert_eq!(read_accounts_file(&cn)[0]["access_token"], "CN-AT");
    assert_eq!(read_accounts_file(&global)[0]["access_token"], "GL-AT");
}

#[test]
fn trae_scope_never_touches_the_wb_store() {
    let _env = TempEnv::new();
    let path = seed_accounts(Region::Cn, &[json!({ "id": "a1", "access_token": "AT" })]);

    let error = set_remark("trae-cn", "a1", Some("不该写进来")).expect_err("Trae 库为空应报错");
    assert_eq!(error, "账号不存在", "应走 Trae 分支，而不是 WB 的账号库");

    let raw = read_accounts_file(&path);
    assert!(
        raw[0].get("remark").is_none(),
        "Trae 作用域的备注绝不允许落到 WorkBuddy 账号库"
    );
}

#[test]
fn qoder_scope_is_rejected_with_a_diagnosable_message() {
    let _env = TempEnv::new();

    let error = set_remark("qoder-cn", "a1", Some("x")).expect_err("Qoder 作用域应被拒");
    assert!(
        error.contains("只服务 WorkBuddy / Trae"),
        "文案应可诊断：{error}"
    );
    assert!(
        error.contains("qoder_*"),
        "应指向 Qoder 自己的命令族：{error}"
    );
}

#[test]
fn missing_account_id_and_unknown_scope_are_rejected_before_any_write() {
    let _env = TempEnv::new();
    let path = seed_accounts(Region::Cn, &[json!({ "id": "a1", "access_token": "AT" })]);

    assert_eq!(
        set_remark("wb-cn", "   ", Some("x")).expect_err("空 id 应报错"),
        "缺少 accountId"
    );
    assert!(
        set_remark("wb-nope", "a1", Some("x")).is_err(),
        "非法 scope 必须 fail-closed，不能落到默认区域"
    );

    let raw = read_accounts_file(&path);
    assert!(
        raw[0].get("remark").is_none(),
        "被拒绝的请求不得产生任何写入"
    );
}
