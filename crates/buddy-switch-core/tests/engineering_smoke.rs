//! Windows 工程冒烟（E09）：临时目录隔离、路径派生、账号事务、备注服务。
//!
//! ## 平台门控为什么不是文件首行 `#![cfg(windows)]`
//!
//! crate 级 `cfg` 为假时**整个 crate 为空**，连占位用例也会被裁掉 —— 非 Windows 上
//! 会得到一个 0 用例的空二进制，绿得看不出「其实没跑」。这里用模块级门控：
//! Windows 上跑 4 条真实用例，其它平台跑 1 条**会打印跳过原因**的占位用例。
//!
//! ## 为什么只用临时目录
//!
//! 这 4 条会写账号库、做事务、调备注服务。任何一条误写真实用户目录，后果都是
//! 「开发者本机账号被改」。`TempEnv` 把 `BUDDY_SWITCH_HOME` 指向临时目录，并在
//! drop 时先还原环境变量、再删目录（含 panic 路径）。
//!
//! ## 跑法
//!
//! ```bash
//! cargo test -p buddy-switch-core --test engineering_smoke -- --test-threads=1
//! # 或本地脚本（会额外检查工具链）：pwsh scripts/check-rust-smoke.ps1
//! ```

#[cfg(windows)]
mod common;

#[cfg(not(windows))]
#[test]
fn skipped_outside_windows() {
    println!(
        "engineering_smoke: 非 Windows 平台跳过 —— 本套件只验证 Windows 的\
         路径派生 / 账号事务 / 备注语义；其余平台由各自的门禁覆盖。"
    );
}

#[cfg(windows)]
mod windows_smoke {
    use super::common::{read_accounts_file, seed_accounts, TempEnv};
    use buddy_switch_core::modules::account_service::set_remark;
    use buddy_switch_core::modules::region::{accounts_file_for, accounts_trash_file_for, Region};
    use buddy_switch_core::modules::{accounts_txn, config};
    use serde_json::json;

    /// 隔离生效：所有派生路径都落在临时 home 下，写入不会到达真实用户目录。
    #[test]
    fn isolated_home_redirects_every_store_path() {
        let marker = format!("engineering-smoke-{}.txt", std::process::id());
        let real_store = dirs::home_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join(".buddy-switch")
            .join(&marker);

        {
            let env = TempEnv::new();

            assert_eq!(
                config::home_dir(),
                env.home(),
                "home_dir() 必须读到临时覆盖，而不是真实用户目录"
            );
            assert!(
                config::store_dir().starts_with(env.home()),
                "store_dir() 必须落在隔离目录内：{}",
                config::store_dir().display()
            );

            std::fs::create_dir_all(config::store_dir()).expect("创建隔离 store 目录");
            std::fs::write(config::store_dir().join(&marker), b"smoke").expect("写入隔离目录");
            assert!(config::store_dir().join(&marker).exists());
        }

        assert!(
            !real_store.exists(),
            "隔离目录的写入泄漏到了真实用户目录：{}",
            real_store.display()
        );
    }

    /// 路径派生：账号库 / 回收站按区域选文件名，且都在 store 目录下。
    #[test]
    fn store_paths_are_derived_from_region() {
        let _env = TempEnv::new();
        let store = config::store_dir();

        let cn = accounts_file_for(Region::Cn);
        let global = accounts_file_for(Region::Global);
        assert_eq!(
            cn.file_name().and_then(|name| name.to_str()),
            Some("accounts.json")
        );
        assert_eq!(
            global.file_name().and_then(|name| name.to_str()),
            Some("accounts.global.json")
        );
        assert_eq!(cn.parent(), Some(store.as_path()));
        assert_eq!(global.parent(), Some(store.as_path()));
        assert_ne!(cn, global, "两个区域必须是两个文件");

        let trash_cn = accounts_trash_file_for(Region::Cn);
        let trash_global = accounts_trash_file_for(Region::Global);
        assert_eq!(
            trash_cn.file_name().and_then(|name| name.to_str()),
            Some("accounts.trash.json")
        );
        assert_eq!(
            trash_global.file_name().and_then(|name| name.to_str()),
            Some("accounts.trash.global.json")
        );
        assert_eq!(trash_cn.parent(), Some(store.as_path()));
    }

    /// 账号事务：失败不改文件；可重入（嵌套调用不自锁）。
    #[test]
    fn account_txn_is_reentrant_and_keeps_file_on_error() {
        let _env = TempEnv::new();
        let path = seed_accounts(Region::Cn, &[json!({ "id": "a1", "access_token": "AT" })]);
        let before = std::fs::read_to_string(&path).expect("读账号库");

        let failed: Result<(), String> =
            accounts_txn::with_txn(&path, || Err("smoke failure".to_string()));
        assert!(failed.is_err(), "事务内报错应原样返回");
        assert_eq!(
            std::fs::read_to_string(&path).expect("读账号库"),
            before,
            "失败的事务不得改动账号库"
        );

        let nested = accounts_txn::with_txn(&path, || {
            accounts_txn::with_txn(&path, || Ok(9)).map(|value| value + 1)
        })
        .expect("嵌套事务应可执行且不自锁");
        assert_eq!(nested, 10);
    }

    /// 备注服务（E06）：去空白、保 token、Qoder 作用域拒答。
    #[test]
    fn remark_service_roundtrip() {
        let _env = TempEnv::new();
        let path = seed_accounts(Region::Cn, &[json!({ "id": "a1", "access_token": "AT" })]);

        let meta = set_remark("wb-cn", "a1", Some("  冒烟备注  ")).expect("设置备注");
        assert_eq!(meta["remark"], "冒烟备注");
        assert!(meta.get("access_token").is_none(), "meta 不得泄露 token");

        let raw = read_accounts_file(&path);
        assert_eq!(raw[0]["access_token"], "AT", "备注不得抹掉凭据");

        assert!(
            set_remark("qoder-cn", "a1", Some("x")).is_err(),
            "Qoder 作用域必须被拒，不能落到 WorkBuddy 账号库"
        );
    }
}
