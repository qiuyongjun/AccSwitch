//! Phase 0 真机验证（一次性）：把账号库材料反向恢复到官方客户端，并验证客户端可用。
//!
//! 仅在 `ACC_SWITCH_PHASE0=1` 时执行；会关闭/重启 WorkBuddy 与 Trae、切换登录账号，
//! 结束后切回原账号。失败时把已收集的问题汇总 panic。
//!
//! 可选环境变量（**源码里不写死任何真实账号**）：
//! - `ACC_SWITCH_PHASE0_TARGET`：把 WorkBuddy 切回指定 uid；
//! - `ACC_SWITCH_PHASE0_UID`：401 兜底用例要验证的 WorkBuddy 账号 uid（未设置则跳过）。
//!
//! 运行：
//! ```text
//! ACC_SWITCH_PHASE0=1 cargo test -p buddy-switch-core --test phase0_restore -- --ignored --nocapture
//! ```

use std::time::Duration;

use buddy_switch_core::modules::account;
use buddy_switch_core::modules::auth_file;
use buddy_switch_core::modules::credits;
use buddy_switch_core::modules::region::Region;
use buddy_switch_core::modules::switch;
use buddy_switch_core::modules::trae::account as trae_account;
use buddy_switch_core::modules::trae::credits as trae_credits;
use buddy_switch_core::modules::trae::icube::{tc_decrypt, TcMode};
use buddy_switch_core::modules::trae::profile as trae_profile;
use buddy_switch_core::modules::trae::variant::TraeVariant;
use serde_json::{json, Value};

const CLIENT_BOOT_WAIT_MS: u64 = 12_000;
const CLIENT_SETTLE_WAIT_MS: u64 = 4_000;

fn enabled() -> bool {
    std::env::var("ACC_SWITCH_PHASE0").ok().as_deref() == Some("1")
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn wb_auth_uid() -> String {
    auth_file::read_auth_file_for(Region::Cn)
        .and_then(|doc| {
            doc.pointer("/account/uid")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default()
}

fn wb_auth_session() -> String {
    auth_file::read_auth_file_for(Region::Cn)
        .and_then(|doc| {
            doc.pointer("/auth/sessionState")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default()
}

/// 读客户端实时登录态（Trae CN）：返回 `(uid, 裸 JWT)`。
fn trae_live_jwt() -> Option<(String, String)> {
    let appdata = std::env::var("APPDATA").ok()?;
    let path = std::path::PathBuf::from(appdata)
        .join("Trae CN")
        .join("User")
        .join("globalStorage")
        .join("storage.json");
    let object: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    let b64 = object.get("iCubeAuthInfo://icube.cloudide")?.as_str()?;
    let plain = tc_decrypt(b64, TcMode::Aes).ok()?;
    let info: Value = serde_json::from_str(&plain).ok()?;
    Some((
        info.get("userId")?.as_str()?.to_string(),
        info.get("token")?.as_str()?.to_string(),
    ))
}

async fn assert_wb_upstream(label: &str, failures: &mut Vec<String>) {
    let Some(imported) = auth_file::import_from_auth_file_for(Region::Cn) else {
        failures.push(format!("{label}: 读不出客户端认证文件"));
        return;
    };
    let credit = credits::get_credit_expiry_for(Region::Cn, &imported).await;
    let ok = credit.get("ok").and_then(Value::as_bool).unwrap_or(false);
    println!(
        "[WB] {label}: 客户端文件→上游 ok={ok} remaining={:?} error={:?}",
        credit.get("remaining"),
        credit.get("error")
    );
    if !ok {
        failures.push(format!("{label}: 恢复后客户端凭据上游不可用: {credit}"));
    }
}

async fn assert_trae_upstream(label: &str, uid: &str, failures: &mut Vec<String>) {
    match trae_live_jwt() {
        Some((live_uid, token)) => {
            println!("[Trae] {label}: 客户端 uid={live_uid}");
            if live_uid != uid {
                failures.push(format!(
                    "{label}: 客户端登录 uid 不符（{live_uid} != {uid}）"
                ));
            }
            match trae_credits::calc_remaining_credits(&token).await {
                Ok((credits, _, _, _)) => {
                    println!("[Trae] {label}: 客户端凭据上游可用，剩余积分={credits}")
                }
                Err(error) => failures.push(format!("{label}: 客户端凭据上游不可用: {error}")),
            }
        }
        None => failures.push(format!("{label}: 读不出客户端登录态")),
    }
}

#[tokio::test]
#[ignore = "真机反向恢复验证：WorkBuddy 交叉切换并验证客户端保持登录"]
async fn phase0_workbuddy_roundtrip_only() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let mut failures: Vec<String> = Vec::new();
    let accounts = account::load_accounts_for(Region::Cn);
    assert!(accounts.len() >= 2, "需要至少两个 WorkBuddy 账号");
    let original_uid = wb_auth_uid();
    let original = accounts
        .iter()
        .find(|a| a["uid"].as_str() == Some(original_uid.as_str()))
        .cloned()
        .unwrap_or_else(|| {
            panic!(
                "当前客户端登录账号 {original_uid} 不在账号库：拒绝执行（避免切到任意账号后无法回到原现场）"
            )
        });
    let target = accounts
        .iter()
        .find(|a| a["id"] != original["id"])
        .cloned()
        .expect("目标账号");
    let original_id = original["id"].as_str().expect("原账号 id").to_string();
    let target_id = target["id"].as_str().expect("目标账号 id").to_string();
    println!(
        "[WB] 原账号={:?} ({})，目标={:?} ({})",
        original["nickname"], original_uid, target["nickname"], target["uid"]
    );

    match switch::switch_account_for(Region::Cn, None, &target_id, true, &[]) {
        Ok(_) => println!("[WB] 切到目标: 成功"),
        Err(error) => failures.push(format!("WB 切到目标失败: {error}")),
    }
    if failures.is_empty() {
        sleep_ms(CLIENT_BOOT_WAIT_MS);
        let uid = wb_auth_uid();
        println!("[WB] 目标恢复后 uid={uid}");
        if uid != target["uid"].as_str().unwrap_or_default() {
            failures.push(format!("WB 恢复后认证文件 uid 不是目标（{uid}）"));
        }
        assert_wb_upstream("目标恢复后", &mut failures).await;
    }
    match switch::switch_account_for(Region::Cn, None, &original_id, true, &[]) {
        Ok(_) => {
            sleep_ms(CLIENT_BOOT_WAIT_MS);
            let uid = wb_auth_uid();
            println!("[WB] 切回后 uid={uid}");
            if uid != original_uid {
                failures.push(format!("WB 切回后 uid 不一致（{uid} != {original_uid}）"));
            }
            assert_wb_upstream("切回后", &mut failures).await;
        }
        Err(error) => failures.push(format!("WB 切回原账号失败: {error}")),
    }

    if !failures.is_empty() {
        panic!("WorkBuddy 反向恢复验证失败:\n{}", failures.join("\n"));
    }
    println!("[Phase0-WB] 交叉切换与恢复全部通过");
}

#[tokio::test]
#[ignore = "真机恢复：按 ACC_SWITCH_PHASE0_TARGET 指定 uid 切回账号"]
async fn workbuddy_switch_to_account_env() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let uid = std::env::var("ACC_SWITCH_PHASE0_TARGET").expect("需要 ACC_SWITCH_PHASE0_TARGET");
    println!("[WB] 切回目标 uid={uid}");
    switch::switch_account_for(Region::Cn, None, &uid, true, &[])
        .unwrap_or_else(|error| panic!("切回失败: {error}"));
    sleep_ms(CLIENT_BOOT_WAIT_MS);
    let now = wb_auth_uid();
    println!("[WB] 切回后 uid={now}");
    assert_eq!(now, uid, "切回后认证文件 uid 不符");
    let mut failures = Vec::new();
    assert_wb_upstream("切回后", &mut failures).await;
    assert!(failures.is_empty(), "{failures:?}");
}

#[tokio::test]
#[ignore = "真机验收：WorkBuddy 401 必须兜底到认证文件里的有效会话"]
async fn workbuddy_401_falls_back_to_auth_file() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let Some(uid) = std::env::var("ACC_SWITCH_PHASE0_UID")
        .ok()
        .map(|uid| uid.trim().to_string())
        .filter(|uid| !uid.is_empty())
    else {
        println!("未设置 ACC_SWITCH_PHASE0_UID（要验证的 WorkBuddy 账号 uid），跳过");
        return;
    };
    let saved = account::find_account_for(Region::Cn, &uid).expect("账号应存在");
    // 只在**内存**里模拟一代失效凭据（不落盘）：refreshedAt 设得比认证文件新，
    // 避免走「采纳更新一代」；这样只能靠新的 401 → 认证文件兜底链路救回。
    let mut bad = saved.clone();
    bad["access_token"] = json!("invalid-access-token-for-phase0");
    bad["refresh_token"] = json!("invalid-refresh-token-for-phase0");
    bad["expiresAt"] = json!(chrono::Utc::now().timestamp_millis() + 86_400_000);
    bad["refreshedAt"] = json!(chrono::Utc::now().timestamp_millis() + 1);
    let credit = credits::get_credit_expiry_for(Region::Cn, &bad).await;
    println!(
        "[WB-401] ok={:?} error={:?}",
        credit.get("ok"),
        credit.get("error")
    );
    assert_eq!(
        credit.get("ok").and_then(Value::as_bool),
        Some(true),
        "401 必须兜底到认证文件并恢复: {credit}"
    );
    let after = account::find_account_for(Region::Cn, &uid).expect("账号应存在");
    assert_ne!(
        after.get("access_token").and_then(Value::as_str),
        Some("invalid-access-token-for-phase0"),
        "失效令牌不得写回账号库"
    );
}

#[tokio::test]
#[ignore = "真机验收：Trae 穷尽恢复探针（账号库 → 快照 → 客户端实时）"]
async fn trae_exhaustive_recovery_probe() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let Some((uid, _)) = trae_live_jwt() else {
        println!("读不出 Trae 客户端登录态，跳过（需要客户端已登录）");
        return;
    };
    let outcome = buddy_switch_core::modules::trae::account::recover_jwt_exhaustive_for(
        TraeVariant::TraeMerged,
        &uid,
    )
    .await
    .expect("当前账号材料有效，穷尽恢复应成功");
    println!("[Trae-recover] source={:?}", outcome.source);
}

#[tokio::test]
#[ignore = "真机修复：把客户端当前登录凭据导入账号库（会改写 accounts.json）"]
async fn workbuddy_reimport_after_client_login() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let meta = account::import_local_for(Region::Cn).expect("导入本地账号应成功");
    let uid = meta
        .get("uid")
        .and_then(Value::as_str)
        .expect("导入结果应带 uid")
        .to_string();
    println!("[WB-fix] imported uid={uid} meta={meta}");
    let saved = account::find_account_for(Region::Cn, &uid).expect("账号库应能查到");
    println!(
        "[WB-fix] saved domain={:?} token_is_envelope={} expiresAt={:?} needs_relogin={:?}",
        saved.get("domain"),
        saved
            .get("access_token")
            .map(|v| v.is_object())
            .unwrap_or(false),
        saved.get("expiresAt"),
        saved.get("needs_relogin"),
    );
    let credit = credits::get_credit_expiry_for(Region::Cn, &saved).await;
    println!(
        "[WB-fix] upstream ok={:?} error={:?}",
        credit.get("ok"),
        credit.get("error")
    );
    assert_eq!(
        credit.get("ok").and_then(Value::as_bool),
        Some(true),
        "导入后上游必须可用: {credit}"
    );
}

#[tokio::test]
#[ignore = "真机反向恢复验证：只读检查客户端当前登录材料是否可用"]
async fn phase0_workbuddy_fresh_login_probe() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let Some(imported) = auth_file::import_from_auth_file_for(Region::Cn) else {
        panic!("读不出 WorkBuddy 认证文件");
    };
    println!(
        "[WB-probe] uid={:?} domain={:?} token_is_envelope={} access_exp={:?} refresh_exp={:?}",
        imported.get("uid"),
        imported.get("domain"),
        imported
            .get("access_token")
            .map(|v| v.is_object())
            .unwrap_or(false),
        imported.get("expiresAt"),
        imported.get("refreshExpiresAt"),
    );
    let credit = credits::get_credit_expiry_for(Region::Cn, &imported).await;
    println!(
        "[WB-probe] upstream ok={:?} remaining={:?} error={:?}",
        credit.get("ok"),
        credit.get("remaining"),
        credit.get("error")
    );
}

#[tokio::test]
#[ignore = "真机反向恢复验证：只读检查客户端当前登录材料是否可用"]
async fn phase0_trae_live_material_is_upstream_usable() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let Some((uid, _)) = trae_live_jwt() else {
        println!("读不出 Trae 客户端登录态，跳过（需要客户端已登录）");
        return;
    };
    let mut failures = Vec::new();
    assert_trae_upstream("当前客户端", &uid, &mut failures).await;
    if !failures.is_empty() {
        panic!("Trae 客户端材料不可用:\n{}", failures.join("\n"));
    }
}

#[tokio::test]
#[ignore = "真机反向恢复验证：会关闭/重启客户端并切换登录账号"]
async fn phase0_reverse_restore_roundtrip() {
    if !enabled() {
        println!("未设置 ACC_SWITCH_PHASE0=1，跳过");
        return;
    }
    let mut failures: Vec<String> = Vec::new();

    // ================= WorkBuddy =================
    let accounts = account::load_accounts_for(Region::Cn);
    assert!(accounts.len() >= 2, "需要至少两个 WorkBuddy 账号");
    let original_uid = wb_auth_uid();
    let original = accounts
        .iter()
        .find(|a| a["uid"].as_str() == Some(original_uid.as_str()))
        .cloned()
        .unwrap_or_else(|| {
            panic!(
                "当前客户端登录账号 {original_uid} 不在账号库：拒绝执行（避免切到任意账号后无法回到原现场）"
            )
        });
    let target = accounts
        .iter()
        .find(|a| a["id"] != original["id"])
        .cloned()
        .expect("目标账号");
    let original_id = original["id"].as_str().expect("原账号 id").to_string();
    let target_id = target["id"].as_str().expect("目标账号 id").to_string();
    println!(
        "[WB] 原账号={:?} ({})，目标={:?} ({})",
        original["nickname"], original_uid, target["nickname"], target["uid"]
    );

    match switch::switch_account_for(Region::Cn, None, &target_id, true, &[]) {
        Ok(report) => println!("[WB] 切到目标: ok={:?}", report.get("ok")),
        Err(error) => failures.push(format!("WB 切到目标失败: {error}")),
    }
    if failures.is_empty() {
        sleep_ms(CLIENT_BOOT_WAIT_MS);
        let uid = wb_auth_uid();
        let session = wb_auth_session();
        println!(
            "[WB] 恢复后 uid={uid} session={}",
            if session.is_empty() {
                "<空>"
            } else {
                &session[..session.len().min(8)]
            }
        );
        if uid != target["uid"].as_str().unwrap_or_default() {
            failures.push(format!("WB 恢复后认证文件 uid 不是目标（{uid}）"));
        }
        if session.is_empty() {
            failures.push("WB 恢复后认证文件没有 sessionState".to_string());
        }
        assert_wb_upstream("恢复后", &mut failures).await;
        sleep_ms(CLIENT_SETTLE_WAIT_MS);
        let settled = wb_auth_uid();
        if settled != uid {
            failures.push(format!("WB 客户端启动后登录态漂移: {uid} → {settled}"));
        }
    }
    // 无论上面成败都切回原账号；用登录态与上游可用性做最终确认。
    match switch::switch_account_for(Region::Cn, None, &original_id, true, &[]) {
        Ok(_) => {
            sleep_ms(CLIENT_BOOT_WAIT_MS);
            let uid = wb_auth_uid();
            println!("[WB] 切回后 uid={uid}");
            if uid != original_uid {
                failures.push(format!("WB 切回后 uid 不一致（{uid} != {original_uid}）"));
            }
            assert_wb_upstream("切回后", &mut failures).await;
        }
        Err(error) => failures.push(format!("WB 切回原账号失败: {error}")),
    }

    // ================= Trae =================
    let entries = trae_account::entries_for(TraeVariant::TraeMerged);
    assert!(entries.len() >= 2, "需要两个 Trae 账号");
    let current = trae_profile::overview_for(TraeVariant::TraeMerged)
        .get("currentAccount")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let trae_original = entries
        .iter()
        .find(|(uid, _)| *uid == current)
        .cloned()
        .unwrap_or_else(|| {
            panic!(
                "Trae 当前客户端账号 {current:?} 不在账号库：拒绝执行（避免切到任意账号后无法回到原现场）"
            )
        });
    let trae_target = entries
        .iter()
        .find(|(uid, _)| *uid != trae_original.0)
        .cloned()
        .expect("Trae 目标账号");
    println!(
        "[Trae] 原账号={} ({})，目标={} ({})",
        trae_original.1.name, trae_original.0, trae_target.1.name, trae_target.0
    );

    let run_switch = |user_id: String| {
        let options = trae_profile::SwitchOptions {
            user_id,
            launch: true,
            proxy_port: None,
            reset_device: false,
            variant: TraeVariant::TraeMerged,
            allow_stale_snapshot: true,
        };
        tokio::task::spawn_blocking(move || {
            trae_profile::switch_account(&options, |step| {
                println!("[Trae] {} {} {}", step.stage, step.status, step.message);
            })
        })
    };

    let to_target = run_switch(trae_target.0.clone()).await.expect("blocking");
    if !to_target.success {
        failures.push(format!("Trae 切到目标失败: {:?}", to_target.error));
    } else {
        sleep_ms(CLIENT_BOOT_WAIT_MS);
        assert_trae_upstream("恢复后", &trae_target.0.clone(), &mut failures).await;
        sleep_ms(CLIENT_SETTLE_WAIT_MS);
        let now = trae_profile::overview_for(TraeVariant::TraeMerged)
            .get("currentAccount")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if now != trae_target.0 {
            failures.push(format!(
                "Trae 客户端启动后登录态漂移: {} → {now}",
                trae_target.0
            ));
        }
    }

    let back = run_switch(trae_original.0.clone()).await.expect("blocking");
    if !back.success {
        failures.push(format!("Trae 切回原账号失败: {:?}", back.error));
    } else {
        sleep_ms(CLIENT_BOOT_WAIT_MS);
        assert_trae_upstream("切回后", &trae_original.0, &mut failures).await;
    }

    if !failures.is_empty() {
        panic!("Phase 0 验证失败:\n{}", failures.join("\n"));
    }
    println!("[Phase0] WorkBuddy / Trae 反向恢复与切回全部通过");
}
