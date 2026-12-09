//! 集成测试共用的夹具入口。
//!
//! ## 为什么这里只是「转出 + 少量组合」
//!
//! 进程级环境隔离的实现在 [`buddy_switch_testkit`]：lib 的 `#[cfg(test)]` 模块对
//! `tests/*.rs` 不可见（集成测试是独立 crate），所以那份实现必须是普通 crate。
//! 本模块只做两件事：
//!
//! 1. 把 `TempEnv` / `env_lock` 转出，让测试文件只依赖 `common`；
//! 2. 提供「按 region 铺账号库」这类**只对集成测试有意义**的组合夹具。
//!
//! 使用方式：
//!
//! ```ignore
//! mod common;
//! use common::TempEnv;
//!
//! let _env = TempEnv::new(); // drop 时先还原环境变量，再删目录（含 panic 路径）
//! ```

#![allow(dead_code, unused_imports)] // 每个测试文件只用到其中一部分转出项。

use std::path::{Path, PathBuf};

use buddy_switch_core::modules::region::{accounts_file_for, Region};
use serde_json::Value;

pub use buddy_switch_testkit::{env_lock, HomeOverrideGuard, TempEnv};

/// 把账号直接写进隔离 home 的账号库，返回实际写入的路径。
///
/// 刻意「写真实文件」而不是调私有的 `save_accounts_to_path`：
/// 集成测试只能看公共 API，而**路径派生**（`accounts_file_for`）本身就是要验证的
/// 行为之一 —— 用私有写入函数等于把被测对象当成夹具。
pub fn seed_accounts(region: Region, accounts: &[Value]) -> PathBuf {
    let path = accounts_file_for(region);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("账号库父目录应能创建");
    }
    let bytes = serde_json::to_vec_pretty(accounts).expect("账号 fixture 应能序列化");
    std::fs::write(&path, bytes).expect("账号 fixture 应能写入");
    path
}

/// 读回账号库原文。
///
/// 不做形状校验（那是被测代码的事）：断言「字段是否被删除」必须看原始 JSON，
/// 走 `load_accounts` 会先被默认值补全，`remark` 缺失与空串就分不出来了。
pub fn read_accounts_file(path: &Path) -> Vec<Value> {
    let bytes = std::fs::read(path).expect("账号库应可读");
    serde_json::from_slice(&bytes).expect("账号库应是合法 JSON")
}
