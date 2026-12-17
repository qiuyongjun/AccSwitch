//! 定时任务的**运行时**调度：派发、按点循环、启动补跑。
//!
//! 与 [`super::schedule`] 的分工：`schedule` 只管配置与「下一次几点触发」这类**纯函数**
//! （可在无 tokio 运行时的单测里验证）；本模块管**真的去跑**。
//!
//! ⚠️ 历史缺陷（本模块存在的原因）：排程循环此前**只写在 `buddy-switch-server` 二进制里**，
//! 而桌面端（`src-tauri`）的 `spawn_background_loops` 是四个**写死周期**的循环（签到 30 分钟 /
//! 旅行 30 分钟 / 领取 15 分钟 / 保活每天一次）。于是设置页「定时任务排程」的 13 个控件
//! （六类开关 + 六份小时表 + 活跃上报次数）在桌面端**全部空转**——最典型的是「活跃地图」
//! 从未执行，用户在官网对照连登热力图发现始终没点亮。
//!
//! 现在桌面端与服务端**共用这一份**实现：两端只负责 `spawn`，排程语义只有一份，不会漂移。

use serde_json::{json, Value};
use std::time::Duration;

/// Trae 分区（第二条产品线）的定时签到。**与上面的 `checkin` 是两套**：
/// 前者签 WorkBuddy 的账号库，它签 Trae 的区域账号库，两者数据、端点、凭据全不相通。
///
/// 刻意走 `trae::handlers` 而不是 `trae::checkin`：签到选项的解析链
/// 「请求参数 > 用户设置 > 内置默认」在 handlers 里单点承担，绕过去就会让设置页的
/// 「重试次数 / 跳过已签 / 跳过过期」对自动签到失效（本仓库已踩过三次的假控件）。
use super::trae::handlers as trae_handlers;
use super::{
    activity, cat, checkin, config, qoder, refresh,
    region::Region,
    schedule::{self, ScheduleConfig, ScheduleTask},
    school, travel,
};

/// 其他进程的保存不会发来通知，最多一分钟重读一次。
const CONFIG_RECHECK_MS: u64 = 60_000;

/// 哪些任务在**进程启动时补跑一轮**。
///
/// 只补「今天该做但还没做」的几类：签到核验（WorkBuddy 与 Trae 各一）、Trae JWT 续期、
/// 旅行派出+领取、保活。活跃上报 / 开学季 / 夜猫子不在其中——它们是「每天至多一次」的
/// 积分动作，交给排程小时表即可，启动就跑会让「我明明设了 10 点」的语义失效。
///
/// Trae 签到**在其中**：排程定在 9 点、而用户 10 点才开这个应用是常态，
/// 不补跑就会变成「打开时已过点，今天整天不签」——那等于「自动签到」对多数人不生效。
/// 它有自己的开关且**默认关闭**（见 `schedule::default_schedule`），
/// 因此补跑不会让任何人被突如其来的外部请求影响。
///
/// Trae JWT 续期**也在其中**（2026-10-14 新增）：它是「凭据到期前必须有人换」的动作，
/// 而到期时刻由**上游签发时决定**、与我们的小时表无关 —— 应用恰好没开在那两个整点是
/// 常态，不补跑就等于「续期看运气」。它只对**真的快到期**的账号发请求
/// （`account::needs_jwt_refresh`），没有到期账号时这一轮只是读一遍账号库。
const STARTUP_TASKS: [ScheduleTask; 7] = [
    ScheduleTask::Checkin,
    ScheduleTask::TraeCheckin,
    ScheduleTask::TraeJwtRefresh,
    ScheduleTask::Travel,
    ScheduleTask::Keepalive,
    // Qoder 两条与 Trae 两条**同判据**：签到默认关（opt-in）、保活默认开。
    ScheduleTask::QoderCheckin,
    ScheduleTask::QoderKeepalive,
];

/// 启动补跑的任务清单（**纯函数**）：受各自排程开关约束，关掉的任务一次都不跑。
///
/// 为什么必须显式按开关过滤：桌面端此前的启动补跑是**无条件**的，于是「关闭某类任务」
/// 的开关在桌面端形同虚设（关了照样跑）。抽成纯函数后可用单测钉住这一点。
pub fn startup_tasks(cfg: &ScheduleConfig) -> Vec<ScheduleTask> {
    STARTUP_TASKS
        .into_iter()
        .filter(|task| task.enabled(cfg))
        .collect()
}

/// 派发一类定时任务并返回它的执行结果。
///
/// 返回值供「立即执行」这类手动入口展示：各业务模块自身的返回原样内嵌，便于定位到具体
/// region / 账号（例如活跃上报会带回每个账号的 `reported` 与 `streakDays`）。
///
/// CN / Global 的 region 隔离在此收敛：签到 / 旅行 / 开学季 / 夜猫子只有 CN 有对应上游
/// （Global 侧由各模块自行返回结构化 `unsupported`，独立降级）；活跃上报与保活按 region
/// 各自执行。
pub async fn run_scheduled_task(task: ScheduleTask) -> Value {
    match task {
        ScheduleTask::Checkin => {
            let mut regions = Vec::new();
            for region in Region::all() {
                regions.push(
                    checkin::run_checkin_cycle_for(
                        region,
                        checkin::CheckinCycleMode::PeriodicRecovery,
                    )
                    .await,
                );
            }
            json!({ "task": task.as_str(), "regions": regions })
        }
        // 一趟派出 + 一趟领奖闭环。
        ScheduleTask::Travel => {
            let dispatched = travel::run_travel_cycle().await;
            let claimed = travel::run_travel_claim_cycle().await;
            json!({ "task": task.as_str(), "dispatched": dispatched, "claimed": claimed })
        }
        ScheduleTask::Activity => {
            let mut regions = Vec::new();
            for region in Region::all() {
                regions.push(activity::run_activity_cycle_for(region).await);
            }
            json!({ "task": task.as_str(), "regions": regions })
        }
        ScheduleTask::Keepalive => {
            let mut regions = Vec::new();
            for region in Region::all() {
                regions.push(refresh::run_keepalive_cycle_for(region).await);
            }
            json!({ "task": task.as_str(), "regions": regions })
        }
        ScheduleTask::School => {
            json!({ "task": task.as_str(), "result": school::run_school_cycle_for(Region::Cn).await })
        }
        ScheduleTask::Cat => {
            json!({ "task": task.as_str(), "result": cat::run_cat_cycle_for(Region::Cn).await })
        }
        // Trae 的账号体系与 WorkBuddy **没有 region 交集**（`Region` 只有 CN/Global，
        // 而 Trae 的区域是它自己那本账号库的轴），因此这里不套 `Region::all()` 循环：
        // 遍历哪个区域由 `trae::handlers::run_scheduled_checkin` 自己决定（两本库各签一轮）。
        ScheduleTask::TraeCheckin => {
            json!({ "task": task.as_str(), "result": trae_handlers::run_scheduled_checkin().await })
        }
        // 同上：Trae 的账号库按**变体**分家（不是 `Region`），遍历哪几条由
        // `run_jwt_refresh_cycle` 自己决定（`all_specs()` 全 6 条，含国际版与 TraeCode）。
        ScheduleTask::TraeJwtRefresh => {
            json!({ "task": task.as_str(), "result": trae_handlers::run_jwt_refresh_cycle().await })
        }
        // Qoder 的账号库同样按它**自己的区域轴**分家（`QoderRegion`，不是 `Region`）——
        // 两者恰好都是 cn/global，但语义不同（`Region` 是 WorkBuddy 的轴）。
        // 显式遍历 `QoderRegion::all()` 而不是复用 `Region::all()`：一旦哪天真加了
        // 第三个区域，这里不会静默少签一个。
        ScheduleTask::QoderCheckin => {
            let mut regions = Vec::new();
            for region in qoder::region::QoderRegion::all() {
                regions.push(qoder::checkin::run_cycle_for(region).await);
            }
            json!({ "task": task.as_str(), "regions": regions })
        }
        ScheduleTask::QoderKeepalive => {
            let mut regions = Vec::new();
            for region in qoder::region::QoderRegion::all() {
                regions.push(qoder::refresh::run_keepalive_cycle_for(region).await);
            }
            json!({ "task": task.as_str(), "regions": regions })
        }
    }
}

/// 同一轮等待和复核都从原起点计算，避免刚到点就被当成明天的任务。
fn planned_fire(task: ScheduleTask, cfg: &ScheduleConfig, from: i64) -> Option<i64> {
    schedule::next_fire_with_jitter(task.times(cfg), task.jitter(cfg), task.as_str(), from)
}

/// 尚未到期的计划：`at` 是触发时刻，`from` 是算出它时的起点。
///
/// `from` 必须与 `at` 一起保留：抖动偏移按候选基准日派生；跨过午夜后若用新的 `now`
/// 重算，`D 日 23:59 + 25 分钟`（= `D+1 日 00:24`）会被算丢，改成等下一晚。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PendingFire {
    at: i64,
    from: i64,
}

/// 依据当前配置与已有待执行计划，求本轮仍应等待的计划（纯函数，可测）。
///
/// - 已有计划且同一份配置从原起点 `from` 仍算出同一 `at` ⇒ **原样保留**（跨午夜不丢）；
/// - 否则（从未计划 / 配置被改期或关闭 / 另一进程写盘改了排程）⇒ 从 `now` 重算。
fn resolve_pending_fire(
    task: ScheduleTask,
    cfg: &ScheduleConfig,
    pending: Option<PendingFire>,
    now: i64,
) -> Option<PendingFire> {
    if let Some(plan) = pending {
        if planned_fire(task, cfg, plan.from) == Some(plan.at) {
            return Some(plan);
        }
    }
    planned_fire(task, cfg, now).map(|at| PendingFire { at, from: now })
}

/// 保存排程会中断等待。到点仍需复核，防止另一进程已关闭或改期。
///
/// 等待期间每 [`CONFIG_RECHECK_MS`] 醒来重读配置是必要的（其他进程保存不会发通知），
/// 但**重读不能丢弃尚未到期的计划**：抖动后的时点可能落在次日（例如 `23:59` + 25 分钟
/// = 次日 `00:24`），午夜后从新的 `now` 重算会跳过这次执行、改等下一晚。因此计划连同
/// 计算起点一起保存在 [`PendingFire`] 里，只有失效（改期 / 关闭）或到点执行后才重算。
pub async fn schedule_loop(task: ScheduleTask) {
    let mut changes = schedule::schedule_changes().subscribe();
    let mut pending: Option<PendingFire> = None;
    loop {
        let cfg = schedule::load_schedule_config();
        let now = config::now_ms();
        pending = resolve_pending_fire(task, &cfg, pending, now);
        let wait_ms = pending
            .map(|plan| (plan.at - now).max(0) as u64)
            .unwrap_or(CONFIG_RECHECK_MS)
            .min(CONFIG_RECHECK_MS);
        tokio::select! {
            _ = changes.changed() => {}
            _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
        }
        let Some(plan) = pending else { continue };
        let current = schedule::load_schedule_config();
        // 到点仍需复核，防止另一进程已关闭或改期（不会发进程内通知）。
        if planned_fire(task, &current, plan.from) != Some(plan.at) {
            pending = None;
            continue;
        }
        if config::now_ms() < plan.at {
            continue;
        }
        pending = None;
        let _ = run_scheduled_task(task).await;
    }
}

/// 启动补跑：进程刚起来时先跑一轮「今天该做但还没做」的事，
/// 避免「排程定在 10 点、但应用 11 点才打开」导致当天整天不跑。
///
/// 每类是否补跑**受它自己的排程开关约束**：关掉的任务一次都不跑。
pub async fn run_startup_maintenance() {
    if let Err(error) = config::compact_checkin_logs() {
        eprintln!("[签到] 历史日志整理失败: {error}");
    }
    // 回收站清扫：**复用本入口**（`TaskKind::StartupMaintenance`），不新增调度器。
    //
    // 回收站条目带 30 天 `expires_at`，另有 200 条上限；两者都需要一个「低频、每进程至少跑一次」
    // 的时机来落地。启动补跑正好满足：它天然在进程起来时执行一次，且不依赖任何排程开关
    // （软删除的过期清理不该被用户的「签到/旅行」开关影响）。
    //
    // WorkBuddy 与 Trae 是**两套互不相通**的账号库与回收站，各自清扫，互不吞噬计数。
    let wb_swept = super::account::sweep_all_trash();
    let trae_swept = super::trae::account::sweep_all_trash();
    if wb_swept + trae_swept > 0 {
        eprintln!("[回收站] 启动清扫过期条目: WorkBuddy {wb_swept} / Trae {trae_swept}");
    }
    let cfg = schedule::load_schedule_config();
    for task in startup_tasks(&cfg) {
        let _ = run_scheduled_task(task).await;
    }
    // 自动反向恢复：客户端上次因会话过期登出、而本机仍有有效材料时，写回客户端文件。
    let _ = super::auto_restore::maybe_run().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 保存其他任务不漏跑本轮，取消、改期则旧时点失效。
    #[test]
    fn pending_fire_follows_current_schedule() {
        let mut cfg = schedule::default_schedule();
        let task = ScheduleTask::Checkin;
        cfg.checkin_enabled = true;
        cfg.checkin_times = vec![schedule::TimeOfDay::parse("10:00").unwrap()];
        let start = 1_780_000_000_000;
        let original = planned_fire(task, &cfg, start).unwrap();
        cfg.travel_enabled = !cfg.travel_enabled;
        assert_eq!(planned_fire(task, &cfg, start), Some(original));
        cfg.checkin_times = vec![schedule::TimeOfDay::parse("09:00").unwrap()];
        assert_ne!(planned_fire(task, &cfg, start), Some(original));
        cfg.checkin_enabled = false;
        assert_eq!(planned_fire(task, &cfg, start), None);
    }

    /// ★ 跨午夜的抖动计划必须保留（2026-12-17 评审 P2）。
    ///
    /// `23:59` + 25 分钟抖动 = 次日 `00:24`。午夜后从新的 `now` 重算只会得到下一晚
    /// `23:59`（新一天自己的抖动），把昨晚尚未到期的 `00:24` 丢掉 —— 对应
    /// `schedule_loop` 每 60 秒醒来重读配置的真实路径。
    #[test]
    fn pending_fire_survives_midnight_for_cross_day_jitter() {
        use crate::modules::cst;

        let mut cfg = schedule::default_schedule();
        let task = ScheduleTask::Checkin;
        cfg.checkin_enabled = true;
        cfg.checkin_times = vec![schedule::TimeOfDay::parse("23:59").unwrap()];
        cfg.checkin_jitter_minutes = 25;

        // 抖动由 salt + 日期确定性派生：找一天偏移恰好为 +25 分钟。
        let day0 = cst::cst_ms(2026, 10, 17, 0, 0);
        let mut found = None;
        for day in 0..400i64 {
            let date = cst::cst_date(day0 + day * 86_400_000);
            let base = cst::cst_hm_ms(date, 23, 59).expect("合法时点");
            let at = schedule::next_fire_with_jitter(
                &cfg.checkin_times,
                25,
                "checkin",
                base - 60_000,
            )
            .expect("有候选时点");
            if at - base == 25 * 60_000 {
                found = Some((date, base));
                break;
            }
        }
        let (date, base) = found.expect("400 天内应有一天抖动为 +25 分钟");
        let before_midnight = base - 30 * 60_000; // 23:29
        let expected = cst::cst_hm_ms(date.succ_opt().expect("次日"), 0, 24).expect("00:24");
        assert_eq!(planned_fire(task, &cfg, before_midnight), Some(expected));

        let first = resolve_pending_fire(task, &cfg, None, before_midnight).expect("应有计划");
        assert_eq!(
            first,
            PendingFire {
                at: expected,
                from: before_midnight,
            }
        );

        // 午夜后 00:05：从现在重算会得到下一晚，不能覆盖尚未到期的 00:24 计划。
        let after_midnight = expected - 19 * 60_000;
        assert_ne!(
            planned_fire(task, &cfg, after_midnight),
            Some(expected),
            "用例前提：午夜后从新 now 重算确实会丢掉原计划"
        );
        let kept = resolve_pending_fire(task, &cfg, Some(first), after_midnight).expect("仍有计划");
        assert_eq!(kept, first, "跨过午夜后必须保留尚未到期的计划");
        assert!(kept.at > after_midnight);

        // 其他任务变化不影响本任务计划；保存排程/周期复核仍按原起点得同一时刻。
        let mut other_changed = cfg.clone();
        other_changed.travel_enabled = !other_changed.travel_enabled;
        assert_eq!(
            resolve_pending_fire(task, &other_changed, Some(kept), after_midnight),
            Some(kept)
        );
        assert_eq!(planned_fire(task, &cfg, kept.from), Some(kept.at));

        // 改期 / 关闭会令旧计划失效，并从当前时刻重算。
        let mut changed = cfg.clone();
        changed.checkin_times = vec![schedule::TimeOfDay::parse("08:00").unwrap()];
        let next = resolve_pending_fire(task, &changed, Some(kept), after_midnight)
            .expect("改期后应有新计划");
        assert_ne!(next.at, expected);
        assert!(next.at > after_midnight);
        assert_eq!(next.from, after_midnight);
        changed.checkin_enabled = false;
        assert_eq!(
            resolve_pending_fire(task, &changed, Some(kept), after_midnight),
            None
        );
    }

    /// 启动补跑必须**逐类**受自己的排程开关约束。
    ///
    /// 可证伪性：若把 `startup_tasks` 的开关过滤去掉（回到「无条件补跑」的旧行为），
    /// 第三条断言（全关 → 空）会红；若改成「任一开关关闭就全部不补跑」，
    /// 「关 travel 不影响另外两类」与「关 keepalive 不能带走 Trae 签到」两条会红。
    #[test]
    fn startup_tasks_are_gated_per_task_by_its_own_switch() {
        let cfg = schedule::default_schedule();
        // ⚠️ Trae 签到**默认关闭**（它会对用户没授权过的外部服务发请求），
        // 因此默认状态下它不在补跑清单里。这条同时钉住了「默认不替用户做他没授权的事」。
        // ⚠️ 反之 Trae JWT 续期**默认开启**（`refresh_token` 的唯一用途就是续期，
        // 是用户走网页登录时明确交出来的）⇒ 它必须在默认清单里，否则「自动续期」
        // 又只剩小时表那两次机会（应用没开就整天不续）。
        assert_eq!(
            startup_tasks(&cfg),
            vec![
                ScheduleTask::Checkin,
                ScheduleTask::TraeJwtRefresh,
                ScheduleTask::Travel,
                ScheduleTask::Keepalive,
                ScheduleTask::QoderKeepalive,
            ],
            "默认状态下（两条签到默认关闭、两条保活默认开启）启动补跑应恰好是这五类"
        );

        // 打开 Trae 签到后它**必须**进入补跑清单，否则「排程定在 9 点、10 点才开应用」
        // 会让这个开关一整天都不生效。
        let mut with_trae = cfg.clone();
        with_trae.trae_checkin_enabled = true;
        assert_eq!(
            startup_tasks(&with_trae),
            vec![
                ScheduleTask::Checkin,
                ScheduleTask::TraeCheckin,
                ScheduleTask::TraeJwtRefresh,
                ScheduleTask::Travel,
                ScheduleTask::Keepalive,
                ScheduleTask::QoderKeepalive,
            ],
            "Trae 签到开启后必须进入启动补跑"
        );

        // Qoder 签到同判据：默认不在清单里，打开后必须在。
        let mut with_qoder = cfg.clone();
        with_qoder.qoder_checkin_enabled = true;
        assert_eq!(
            startup_tasks(&with_qoder),
            vec![
                ScheduleTask::Checkin,
                ScheduleTask::TraeJwtRefresh,
                ScheduleTask::Travel,
                ScheduleTask::Keepalive,
                ScheduleTask::QoderCheckin,
                ScheduleTask::QoderKeepalive,
            ],
            "Qoder 签到开启后必须进入启动补跑"
        );

        // 关掉 JWT 续期 ⇒ 它**必须**从补跑清单消失（否则开关形同虚设）。
        let mut no_jwt = cfg.clone();
        no_jwt.trae_jwt_refresh_enabled = false;
        assert_eq!(
            startup_tasks(&no_jwt),
            vec![
                ScheduleTask::Checkin,
                ScheduleTask::Travel,
                ScheduleTask::Keepalive,
                ScheduleTask::QoderKeepalive,
            ],
            "关掉 Trae JWT 续期后它不得再补跑（逐类 gating）"
        );

        let mut all_off = cfg.clone();
        all_off.checkin_enabled = false;
        all_off.travel_enabled = false;
        all_off.keepalive_enabled = false;
        all_off.trae_jwt_refresh_enabled = false;
        all_off.qoder_keepalive_enabled = false;
        assert!(
            startup_tasks(&all_off).is_empty(),
            "全关时启动补跑必须为空（否则开关形同虚设）"
        );

        let mut travel_off = cfg.clone();
        travel_off.travel_enabled = false;
        assert_eq!(
            startup_tasks(&travel_off),
            vec![
                ScheduleTask::Checkin,
                ScheduleTask::TraeJwtRefresh,
                ScheduleTask::Keepalive,
                ScheduleTask::QoderKeepalive,
            ],
            "gating 必须是逐类的：关 travel 不影响另外几类"
        );

        // 逐类 gating 的第二个探针：一条线关闭时**不能**把另一条线一起带走。
        let mut trae_on_keepalive_off = cfg.clone();
        trae_on_keepalive_off.trae_checkin_enabled = true;
        trae_on_keepalive_off.keepalive_enabled = false;
        assert_eq!(
            startup_tasks(&trae_on_keepalive_off),
            vec![
                ScheduleTask::Checkin,
                ScheduleTask::TraeCheckin,
                ScheduleTask::TraeJwtRefresh,
                ScheduleTask::Travel,
                ScheduleTask::QoderKeepalive,
            ],
            "关 keepalive 不能带走 Trae 签到 / Trae JWT 续期"
        );

        // 活跃上报 / 开学季 / 夜猫子**不在**启动补跑里（交给排程小时表）。
        let only_others = schedule::ScheduleConfig {
            checkin_enabled: false,
            travel_enabled: false,
            keepalive_enabled: false,
            trae_jwt_refresh_enabled: false,
            qoder_keepalive_enabled: false,
            ..cfg.clone()
        };
        assert!(startup_tasks(&only_others).is_empty());
    }

    /// 启动补跑的集合必须**恰好**是这七类；新增进来必须有意为之。
    ///
    /// Trae 签到是 2026-09-22 有意加进来的第四类，Trae JWT 续期是 2026-10-14 有意加进来的
    /// 第五类，Qoder 签到 / 保活是 2026-10-19 有意加进来的第六、七类（理由见
    /// [`STARTUP_TASKS`] 的文档），都不是顺手带上的 ——
    /// 这条断言的作用就是让下次有人想加第八类时被迫说明理由。
    #[test]
    fn startup_task_set_is_exactly_the_intended_families() {
        let labels: Vec<&str> = STARTUP_TASKS.iter().map(|t| t.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "checkin",
                "trae_checkin",
                "trae_jwt_refresh",
                "travel",
                "keepalive",
                "qoder_checkin",
                "qoder_keepalive"
            ]
        );
    }
}
