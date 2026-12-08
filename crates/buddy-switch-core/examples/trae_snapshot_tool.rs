//! 维护/复验工具：查看快照与账号库的代次，或对真实槽位执行快照补丁。
//!
//! E-a 真机验证（2026-12-08）即用本工具执行；结果与配方见
//! `docs/history/trae-snapshot-patch-experiment-2026-12-08.md`。
//!
//! ```text
//! cargo run -p buddy-switch-core --example trae_snapshot_tool -- status
//! cargo run -p buddy-switch-core --example trae_snapshot_tool -- patch <uid>
//! # 国际版加 --variant trae_global（或其它别名，见 TraeVariant::parse）
//! ```
use buddy_switch_core::modules::trae::{
    account, credential_sync, icube, jwt, platform, snapshot_update, variant::TraeVariant,
};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut variant = TraeVariant::default();
    let mut positional: Vec<String> = Vec::new();
    let mut index = 0;
    while index < args.len() {
        if args[index] == "--variant" {
            index += 1;
            let parsed = args.get(index).and_then(|name| TraeVariant::parse(name));
            let Some(parsed) = parsed else {
                eprintln!("未知变体：{:?}", args.get(index));
                std::process::exit(2);
            };
            variant = parsed;
        } else {
            positional.push(args[index].clone());
        }
        index += 1;
    }

    match positional.first().map(String::as_str) {
        Some("status") => status(variant),
        Some("patch") => {
            let Some(uid) = positional.get(1) else {
                eprintln!("patch 需要 uid");
                std::process::exit(2);
            };
            match snapshot_update::patch_snapshot_credentials_for(variant, uid) {
                Ok(outcome) => println!("updated={} message={}", outcome.updated, outcome.message),
                Err(error) => {
                    eprintln!("快照补丁失败: {error}");
                    std::process::exit(1);
                }
            }
        }
        _ => {
            eprintln!("用法: status | patch <uid> [--variant <name>]");
            std::process::exit(2);
        }
    }
}

fn status(variant: TraeVariant) {
    println!(
        "variant={} client_running={}",
        variant.as_str(),
        platform::is_running_for(variant)
    );
    match icube::cloudide_auth_info_for(variant) {
        Ok(info) => {
            let uid = info
                .user_id
                .clone()
                .filter(|uid| !uid.is_empty())
                .or_else(|| jwt::parse(&info.token).user_id);
            println!("live_uid={uid:?}");
        }
        Err(error) => println!("live_uid=无（{error:?}）"),
    }
    for record in account::load_accounts_for(variant).accounts {
        let uid = account::resolve_user_id(&record);
        if uid.is_empty() {
            continue;
        }
        let info = credential_sync::inspect_for(variant, &uid);
        println!(
            "uid={uid} name={:?} state={} snapshot_exp={:?} account_exp={:?} saved_at={:?} has_rt={}",
            record.name,
            info.state.as_str(),
            info.snapshot_exp,
            info.account_exp,
            info.snapshot_saved_at,
            record
                .refresh_token
                .as_deref()
                .map(str::trim)
                .is_some_and(|token| !token.is_empty()),
        );
    }
}
