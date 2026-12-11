//! 本机凭据重建客户端登录态：**构造 → 自检 → 写快照槽位**（2026-12-10）。
//!
//! ## 这个模块负责什么
//!
//! 把「本机授权得到的凭据（`jwt` + `refresh_token`）」变成客户端会接受的
//! `iCubeAuthInfo://icube.cloudide` 明文结构（B 步），并在缺快照时把它写成一个
//! **真实快照槽位**（D 步：[`materialize_snapshot_for`] → [`persist_rebuilt_slot`]）。
//! 写盘只落在 `profiles/<uid>` 槽位里，**绝不写客户端真实 userData**；
//! 把槽位恢复到客户端仍是既有 `profile::switch_account` 的职责。
//! 沙箱验证与探针见 `docs/specs/CLIENTLESS-AUTH-PLAN.md` §2.1 的 C 步与
//! `scripts/rebuild-sandbox.cmd`。
//!
//! 设计依据：`docs/specs/CLIENTLESS-AUTH-PLAN.md` §2.1、
//! `docs/history/trae-import-without-login-2026-11-13.md` §1.2。
//!
//! ## 三个事实都取自客户端源码，不是推断
//!
//! 取证对象：本机 `Trae CN` 的 `resources/app/out/main.js`（3.9 MB，符号名保留，
//! 2026-12-10 直读）。行内记号用函数名，便于下次换版本时按名重查。
//!
//! | 事实 | 客户端出处 |
//! |:--|:--|
//! | `GetUserInfo` 的 URL / 头 / body / 响应取 `Result` | `icubeRequestService.getUserInfo()`：`POST ${host}/cloudide/api/v3/trae/GetUserInfo`，头只有 `Content-Type` + `x-cloudide-token`，body 为 `{ReqSource, IDEVersion, GetUIDFusionInfo:true}` |
//! | 区域由**国家码**本地算出，不请求服务端 | `countryService.buildStoreRegionByUidCountry()`：`USTTP` 名单命中 ⇒ `USTTP`，否则 `SG` |
//! | `cloudide` 是 `gk()` 的确定性映射，`account` 是 `$L()` | 键名与取值见下文的构造函数 |
//!
//! ## 与 11-13 文档的两处差异（以本机源码为准）
//!
//! 1. 文档 §4.2 写「头带 `Authorization` + `x-cloudide-token`」，本版本客户端
//!    `getUserInfo` 的 `getHeaders()` **只发 `x-cloudide-token`**。多发一个头不会被
//!    上游拒绝，但既然源码可读，就按源码的形状来，少一个可变因素。
//! 2. 文档没提 `account.storeCountryCode`。客户端 `$L()` **总会写这个键**
//!    （`countryCode ?? ""`），而它的校验式 `Que()` 把**空值**判为「需要更新」
//!    （`NEED_UPDATE`，启动后重取并回写）。重建路线的目标是「启动即可用、不触发重取」，
//!    因此本模块**拒绝空国家码**（见 [`build_cloudide_plain`]）。
//!
//! ## 明确不做
//!
//! - **不落盘**：本模块没有任何 `std::fs` 调用；写 `storage.json` / 删 `state.vscdb`
//!   缓存是 C 步的事，且必须先在沙箱目录做。
//! - **不判断能不能切**：判据在 [`super::profile::client_login_state_of`]（读盘与
//!   写盘前自检共用同一套字段约定）；本模块是构造方，只在写盘前调用它自检。
//! - **不构造设备身份**：`icube-dc` 私钥不可自举，本机已有则直接用（`super::icube`）。
//! - **不在本模块里判定 uid 融合**：按 `UIDFusionInfo.OldUID` 归一是
//!   [`parse_user_info`] 的职责（C 步真机更正）；融合信息原样写进
//!   `cloudide.uidFusionInfo`，供客户端下次续期使用。
//!
//! ## 已知边界
//!
//! - `USTTP` 名单取客户端默认值（`AS/GU/MP/PR/UM/US/VI`）；客户端允许 boot config
//!   覆盖（`region.usttp`），本模块不读配置。差异影响仅限「这些地区被算成 `SG`」。
//! - `buildStoreRegionByUidCountry()` 的签名还收 `userTag` / `MigrateToSG`，但本版本
//!   **未使用**这两个入参；本模块因此也不收，避免制造「它们影响结果」的错觉。
//!   若上游版本开始使用，本模块的对拍测试会先红。

use chrono::{SecondsFormat, TimeZone, Utc};

use super::variant::TraeVariant;
use serde_json::{json, Map, Value};

/// `GetUserInfo` 的路径（host 由调用方按变体取，见 [`super::endpoints_for`]）。
pub(crate) const USER_INFO_PATH: &str = "/cloudide/api/v3/trae/GetUserInfo";

/// 美国关税区（`USTTP`）国家码名单 —— 客户端 `countryService` 的默认值。
///
/// 客户端可用 boot config `region.usttp` 覆盖；本模块固定用默认表，理由见模块头。
const USTTP_COUNTRIES: [&str; 7] = ["AS", "GU", "MP", "PR", "UM", "US", "VI"];

/// 区域字面值（`Pt` 枚举，源码 `t.CN="CN", t.SG="SG", t.USTTP="USTTP"`）。
pub(crate) const REGION_CN: &str = "CN";
pub(crate) const REGION_SG: &str = "SG";
pub(crate) const REGION_USTTP: &str = "USTTP";

/// `account.scope` 的写死值（客户端 `yt.MARSCODE`，**不是**服务端字段）。
pub(crate) const ACCOUNT_SCOPE: &str = "marscode";
/// `account.loginScope` 的写死值。
///
/// ★ 2026-12-10 按**真机快照**更正：客户端写的是小写 `trae`（`di.TRAE = "trae"`），
/// 不是大写。这个值直接进客户端校验与后续比较，写错就是「结构不符」。
pub(crate) const ACCOUNT_LOGIN_SCOPE: &str = "trae";
/// `account.userTag` 的缺省值（客户端 `_o.ROW`）。
pub(crate) const DEFAULT_USER_TAG: &str = "row";
/// CN 产品线的 `userTag`（客户端 `_o.CN = "cn"`，真机快照实测就是 `cn`）。
pub(crate) const CN_USER_TAG: &str = "cn";

/// `GetUserInfo` 响应里我们**用得到**的字段。
///
/// 只保留参与构造 / 判定的字段：多留字段会让「这份结构依赖服务端下发什么」
/// 变得不可审查，而这正是 2026-09-29 判「造不出」的起因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UserInfo {
    /// `cloudide.userId` 的直接来源。
    ///
    /// ★ 2026-12-10 按真机更正：账号可能命中 **uid 融合** —— 服务端 `Result.UserID`
    /// 是新 uid（如 `265435225785415`），而客户端写进 `cloudide.userId` 的是
    /// `UIDFusionInfo.OldUID`（槽位 uid）。取错会让沙箱里的账号与槽位对不上。
    pub user_id: String,
    /// uid 融合信息（客户端写在 `cloudide.uidFusionInfo`，camelCase 四键）。
    ///
    /// 原样保留：客户端的 `eL()` 下次续期还要用它算 `userId`。
    pub uid_fusion: Option<Value>,
    /// `Result.ScreenName` → `account.username`。
    pub screen_name: String,
    pub avatar_url: String,
    pub description: String,
    /// `Result.NonPlainTextEmail`（客户端 `?? ""`）。
    pub non_plain_text_email: String,
    pub non_plain_text_mobile: String,
    /// `Result.StoreCountry`：区域算法的**唯一**输入。
    pub store_country: String,
    /// `Result.StoreCountrySrc` → `account.storeCountrySrc`。
    pub store_country_src: String,
    /// `Result.AIRegion` → `userRegion.region` / `_aiRegion`。
    pub ai_region: String,
    /// `Result.TenantID`：空 / 缺失时 `account.cloudIdeTenantId` **整个键不写**
    /// （客户端是 `TenantID || void 0`）。
    pub tenant_id: Option<String>,
    /// `Result.MigrateToSG`：客户端写 `?? false`，但「缺失」与 `false` 在校验式里不同源，
    /// 故保留 `Option` 以便构造时如实还原。
    pub migrate_to_sg: Option<bool>,
}

/// 店铺区域：客户端 `buildStoreRegionByUidCountry()` 的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StoreRegion {
    /// `CN` / `SG` / `USTTP`。
    pub region: &'static str,
    /// 原样回填的国家码（`account.storeCountryCode`）。
    pub country_code: String,
    /// 客户端写死 `"uid"`（表示「按 uid 归属算出来的」）。
    pub country_code_src: &'static str,
}

/// `ExchangeToken` 响应里构造 `cloudide` 需要的数值。
///
/// 都按 **epoch 毫秒**保存：客户端用 `new Date(ms)`，用秒会在 1970 年附近打转。
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ExchangeFacts<'a> {
    /// `Result.Token`（裸 JWT，**不带** `Cloud-IDE-JWT ` 前缀）。
    pub token: &'a str,
    /// `Result.RefreshToken`。
    pub refresh_token: &'a str,
    /// `Result.TokenExpireAt`（毫秒）。
    pub token_expire_at_ms: Option<i64>,
    /// `Result.TokenExpireDuration`（毫秒）：只有 `TokenExpireAt` 已过期时才用。
    pub token_expire_duration_ms: Option<i64>,
    /// `Result.RefreshExpireAt`（毫秒）⇒ `refreshExpiredAt`。
    pub refresh_expire_at_ms: Option<i64>,
}

impl<'a> ExchangeFacts<'a> {
    /// 从 `ExchangeToken` 的**响应体**里取数值，token 由调用方给。
    ///
    /// 键名按客户端源码：`TokenExpireAt` / `TokenExpireDuration` / `RefreshExpireAt`。
    /// 找不到就是 `None` —— 本模块不猜默认值（猜错了会把「已过期」写成「长期有效」）。
    ///
    /// 仅测试使用（对拍 `exchange_facts_reads_epoch_and_normalizes_seconds`）；
    /// 生产路径由命令层拿到 exchange 响应后按字段直接构造。
    #[cfg(test)]
    pub(crate) fn from_body(body: &Value, token: &'a str, refresh_token: &'a str) -> Self {
        // 客户端取的是 `r.Result`（`exchangeToken` 返回 `r.Result`），不是信封顶层。
        // 兼容两种形态：有 `Result` 就在里面找，没有就按顶层找。
        let source = body.get("Result").unwrap_or(body);
        Self {
            token,
            refresh_token,
            token_expire_at_ms: epoch_ms(source, "TokenExpireAt"),
            token_expire_duration_ms: duration_ms(source, "TokenExpireDuration"),
            refresh_expire_at_ms: epoch_ms(source, "RefreshExpireAt"),
        }
    }

    /// 从一份**已存在**的 `cloudide` 明文回填（沙箱探针用，见 [`super::rebuild`] 模块头的 C 步）。
    ///
    /// 用途：把「客户端此刻真实的令牌与时效」原样搬进新构造的现场，只替换 `account` 等
    /// 结构字段。这样探针**不必调用 `ExchangeToken`** —— 那次调用会轮换 refresh_token，
    /// 把客户端自己手里的凭据作废（零副作用原则）。
    ///
    /// `token` / `refreshToken` / `expiredAt` / `refreshExpiredAt` 任一缺失即返回 `None`：
    /// 缺了就不是一份可用现场，回填只会掩盖问题。
    ///
    /// 仅测试使用（C 步沙箱探针）：生产重建走真实 exchange，不回填客户端现场。
    #[cfg(test)]
    pub(crate) fn from_cloudide_plain(plain: &'a Value) -> Option<ExchangeFacts<'a>> {
        let token = plain.get("token")?.as_str().filter(|s| !s.is_empty())?;
        let refresh_token = plain.get("refreshToken")?.as_str()?;
        let refresh_expire_at_ms = plain
            .get("refreshExpiredAt")
            .and_then(Value::as_str)
            .and_then(iso_to_ms);
        if refresh_expire_at_ms.is_none() {
            return None;
        }
        Some(ExchangeFacts {
            token,
            refresh_token,
            token_expire_at_ms: plain
                .get("expiredAt")
                .and_then(Value::as_str)
                .and_then(iso_to_ms),
            // 已存在的现场没有「时长」可用：`expiredAt` 就是权威值（客户端同款语义）。
            token_expire_duration_ms: None,
            refresh_expire_at_ms,
        })
    }
}

/// 按产品线算店铺区域（客户端 `buildStoreRegionByUidCountry()` 的逐字复刻）。
///
/// ## 两条分支（不是同一个公式的两种写法）
///
/// | `cn_line` | 客户端依据 | 输出 |
/// |:--|:--|:--|
/// | `true`（CN 产品线） | `provider === YINLI` 分支 | `region = CN`、`countryCode = ""`、`countryCodeSrc = ""`（**国家码被丢弃**） |
/// | `false`（国际） | 主分支 | `USTTP` 名单命中 ⇒ `USTTP`，否则 `SG`；`countryCode` 原样回填 |
///
/// ★ 2026-12-10 按真机快照更正：CN 账号的 `account` 是
/// `storeRegion: "CN"` / `storeCountryCode: ""` / `storeCountrySrc: ""`，
/// 正是 `YINLI` 分支的输出。此前按主分支算成 `SG` 是错的。
pub(crate) fn store_region_for(country_code: &str, cn_line: bool) -> StoreRegion {
    if cn_line {
        return StoreRegion {
            region: REGION_CN,
            country_code: String::new(),
            country_code_src: "",
        };
    }
    let upper = country_code.to_uppercase();
    let region = if USTTP_COUNTRIES.contains(&upper.as_str()) {
        REGION_USTTP
    } else {
        REGION_SG
    };
    StoreRegion {
        region,
        country_code: country_code.to_string(),
        country_code_src: "uid",
    }
}

/// `account.userTag` 的缺省值：CN 产品线 `cn`，国际 `row`（客户端 `_o` 枚举）。
pub(crate) fn default_user_tag(cn_line: bool) -> &'static str {
    if cn_line {
        CN_USER_TAG
    } else {
        DEFAULT_USER_TAG
    }
}

/// `account` 富对象（客户端 `$L()` 的逐字复刻）。
///
/// 字段顺序无意义，但**字段集合与缺省值**必须一致：客户端 `Que()` 校验的是
/// 「这些键在不在、值合不合法」，少一个就判缓存损坏 ⇒ 强制登出（2026-09-29 事故）。
pub(crate) fn account_object(
    user: &UserInfo,
    user_tag: Option<&str>,
    region: &StoreRegion,
) -> Value {
    let mut account = Map::new();
    account.insert("username".into(), json!(user.screen_name));
    account.insert("iss".into(), json!(""));
    account.insert("iat".into(), json!(0));
    account.insert("organization".into(), json!(""));
    account.insert("work_country".into(), json!(""));
    account.insert("email".into(), json!(user.non_plain_text_email));
    account.insert("avatar_url".into(), json!(user.avatar_url));
    account.insert("description".into(), json!(user.description));
    account.insert("scope".into(), json!(ACCOUNT_SCOPE));
    account.insert("loginScope".into(), json!(ACCOUNT_LOGIN_SCOPE));
    // `TenantID || void 0`：空串同样视为「没有」，键不写。
    if let Some(tenant) = user.tenant_id.as_deref().filter(|id| !id.is_empty()) {
        account.insert("cloudIdeTenantId".into(), json!(tenant));
    }
    account.insert(
        "nonPlainTextMobile".into(),
        json!(user.non_plain_text_mobile),
    );
    account.insert("storeCountryCode".into(), json!(region.country_code));
    account.insert("storeCountrySrc".into(), json!(user.store_country_src));
    account.insert("storeRegion".into(), json!(region.region));
    account.insert(
        "userTag".into(),
        json!(user_tag.unwrap_or(DEFAULT_USER_TAG)),
    );
    account.insert(
        "migrateToSG".into(),
        json!(user.migrate_to_sg.unwrap_or(false)),
    );
    Value::Object(account)
}

/// 构造 `iCubeAuthInfo://icube.cloudide` 的**明文**（客户端 `gk()` 的逐字复刻）。
///
/// 入参 `host` 必须与授权 / 续期用的 API 主机同源（`endpoints_for(variant).icube_base`），
/// 否则客户端会用错误的 host 去续期。`now_ms` 显式传入，便于单测钉死 ISO 字符串。
///
/// 失败而不是降级的两种情况（都是「客户端必然判坏」或「服务端数据缺失」）：
///
/// 1. `token` 为空 ⇒ 写进去的是一份永远登不上的现场；
/// 2. `refresh_expire_at_ms` 缺失 ⇒ 客户端 `new Date(NaN).toISOString()` 会抛错。
///
/// 空 `store_country` **不在**拒绝项里（2026-12-10 按真机快照更正）：CN 产品线的
/// 账号本来就是 `storeCountryCode: ""`，客户端自己写的现场也这样；校验式最多判一次
/// `NEED_UPDATE`，属稳定态而非损坏。此前的「三种」是纯源码推断的产物。
pub(crate) fn build_cloudide_plain(
    facts: ExchangeFacts<'_>,
    user: &UserInfo,
    user_tag: Option<&str>,
    region: &StoreRegion,
    host: &str,
    now_ms: i64,
) -> Result<Value, String> {
    if facts.token.trim().is_empty() {
        return Err("ExchangeToken 未返回 Token，无法构造登录态".into());
    }
    if user.user_id.trim().is_empty() {
        return Err("GetUserInfo 未返回 UserID，无法构造登录态".into());
    }
    // ★ 空国家码**不再拒绝**（2026-12-10 按真机快照更正）：CN 产品线的账号本来就是
    //   `storeCountryCode: ""` / `storeCountrySrc: ""`，客户端自己写的现场也这样。
    //   客户端校验式会因此判一次 `NEED_UPDATE`（启动后重取），但那是稳定态，不是损坏。
    let Some(refresh_expire_at) = facts.refresh_expire_at_ms else {
        return Err(
            "ExchangeToken 响应缺 RefreshExpireAt：客户端会用 `new Date(undefined)` 写坏 \
             refreshExpiredAt，因此拒绝构造"
                .into(),
        );
    };
    let expired_at = expired_at_iso(
        facts.token_expire_at_ms,
        facts.token_expire_duration_ms,
        now_ms,
    );

    let mut cloudide = Map::new();
    cloudide.insert("token".into(), json!(facts.token));
    cloudide.insert("refreshToken".into(), json!(facts.refresh_token));
    cloudide.insert("expiredAt".into(), json!(expired_at));
    cloudide.insert("refreshExpiredAt".into(), json!(iso_ms(refresh_expire_at)));
    cloudide.insert("tokenReleaseAt".into(), json!(iso_ms(now_ms)));
    cloudide.insert("userId".into(), json!(user.user_id));
    cloudide.insert("host".into(), json!(host));
    cloudide.insert(
        "userRegion".into(),
        json!({ "region": user.ai_region, "_aiRegion": user.ai_region }),
    );
    cloudide.insert("account".into(), account_object(user, user_tag, region));
    // uid 融合时客户端会写这个键；缺了它，下一次续期的 `eL()` 会把 userId 算成新 uid。
    if let Some(fusion) = &user.uid_fusion {
        cloudide.insert("uidFusionInfo".into(), fusion.clone());
    }
    Ok(Value::Object(cloudide))
}

/// `GetUserInfo` 的请求（URL + body）。头只有两个，见 [`fetch_user_info`]。
///
/// `ReqSource` 恒为 `"IDE"`：`"Lite"` 是客户端 Lite 形态的取值，本仓不管理那种安装。
pub(crate) fn user_info_request(api_host: &str, ide_version: &str) -> (String, Value) {
    let url = format!("{}{USER_INFO_PATH}", api_host.trim_end_matches('/'));
    let body = json!({
        "ReqSource": "IDE",
        "IDEVersion": ide_version,
        "GetUIDFusionInfo": true,
    });
    (url, body)
}

/// 解析 `GetUserInfo` 的响应体：取 `Result`，并先把火山信封错误分类出来。
pub(crate) fn parse_user_info(body: &Value) -> Result<UserInfo, String> {
    if let Some(code) = dig_string(body, &["ResponseMetadata", "Error", "Code"]) {
        if code != "0" {
            let message = dig_string(body, &["ResponseMetadata", "Error", "Message"])
                .unwrap_or_else(|| "未知错误".into());
            let standard = dig_string(body, &["ResponseMetadata", "Error", "StandardCode"])
                .unwrap_or_default();
            return Err(if standard.is_empty() {
                format!("GetUserInfo 被拒绝（code={code}）：{message}")
            } else {
                format!("GetUserInfo 被拒绝（code={code}/{standard}）：{message}")
            });
        }
    }
    let result = body
        .get("Result")
        .filter(|value| value.is_object())
        .ok_or("GetUserInfo 响应缺少 Result")?;

    // uid 融合：客户端 `eL()` 的规则是 `uidFusion.oldUid || UserID`。
    // 真机实测（2026-12-10）：`UserID` 是新 uid、`OldUID` 是槽位 uid，两者不同。
    let fusion = result
        .get("UIDFusionInfo")
        .filter(|value| value.is_object());
    let old_uid = fusion
        .and_then(|value| value.get("OldUID"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty());
    let user_id = old_uid
        .map(str::to_string)
        .unwrap_or_else(|| text(result, "UserID"));
    if user_id.is_empty() {
        return Err("GetUserInfo 的 Result 既没有 OldUID 也没有 UserID".into());
    }
    // 只保留客户端会写回 `cloudide` 的四个键（camelCase），不把整个融合对象原样塞进去。
    let uid_fusion = fusion.map(|value| {
        let mut fusion_out = Map::new();
        // 真机是 `BusinessUID` / `NewUID` / `OldUID`（大写 UID），兼容驼峰写法。
        for (sources, target) in [
            (
                &["BusinessUID", "BusinessUid", "businessUid"][..],
                "businessUid",
            ),
            (&["NewUID", "NewUid", "newUid"][..], "newUid"),
            (&["OldUID", "OldUid", "oldUid"][..], "oldUid"),
            (&["BusinessStatus", "businessStatus"][..], "businessStatus"),
        ] {
            if let Some(found) = sources.iter().find_map(|key| value.get(*key)) {
                fusion_out.insert(target.to_string(), found.clone());
            }
        }
        Value::Object(fusion_out)
    });
    Ok(UserInfo {
        user_id,
        uid_fusion,
        screen_name: text(result, "ScreenName"),
        avatar_url: text(result, "AvatarUrl"),
        description: text(result, "Description"),
        non_plain_text_email: text(result, "NonPlainTextEmail"),
        non_plain_text_mobile: text(result, "NonPlainTextMobile"),
        store_country: text(result, "StoreCountry"),
        store_country_src: text(result, "StoreCountrySrc"),
        ai_region: text(result, "AIRegion"),
        tenant_id: result
            .get("TenantID")
            .and_then(Value::as_str)
            .map(str::to_string),
        migrate_to_sg: result.get("MigrateToSG").and_then(Value::as_bool),
    })
}

/// 发一次 `GetUserInfo`。**只发请求**：不读盘、不写盘、不改账号库。
///
/// 头按客户端源码：`Content-Type: application/json` + `x-cloudide-token`。
/// 不发 `x-device-id` / `x-app-id` —— 客户端这条请求也不发（它与 ExchangeToken 不同）。
///
/// 生产读者：[`materialize_snapshot_gated`] 的归属校验（D 步）；C 步沙箱探针也用它。
pub(crate) async fn fetch_user_info(
    api_host: &str,
    token: &str,
    ide_version: &str,
) -> Result<UserInfo, String> {
    let (url, body) = user_info_request(api_host, ide_version);
    let response = super::credits::trae_http_client()
        .post(&url)
        .header("content-type", "application/json")
        .header("x-cloudide-token", token)
        .json(&body)
        .send()
        .await
        .map_err(|error| {
            format!(
                "GetUserInfo 请求失败: {}",
                crate::modules::net::describe_transport_error(&error)
            )
        })?;
    let status = response.status().as_u16();
    let value: Value = response
        .json()
        .await
        .map_err(|error| format!("GetUserInfo 响应不是 JSON (HTTP {status}): {error}"))?;
    if status >= 400 {
        return Err(format!(
            "GetUserInfo 返回 HTTP {status}（HTTP 状态与业务码不一致时以状态为准）"
        ));
    }
    parse_user_info(&value)
}

/// 毫秒 → 客户端 `toISOString()` 同形（`2026-12-10T03:00:00.000Z`）。
fn iso_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_default()
}

/// 客户端 ISO 串 → 毫秒（[`iso_ms`] 的逆运算；解析不了就 `None`）。
///
/// 仅测试使用（沙箱探针回填现场时效）。
#[cfg(test)]
fn iso_to_ms(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|time| time.timestamp_millis())
}

/// 客户端 `O$e()`：`TokenExpireAt` 已过期且给了时长 ⇒ `now + 时长`，否则用原值。
///
/// 这条分支不是防御性代码：客户端用它把「刚换到的 token 已经写成过期」这种情况
/// 按新时效重算，我们若只抄原值，写进去的现场会立刻被判过期。
fn expired_at_iso(expire_at_ms: Option<i64>, duration_ms: Option<i64>, now_ms: i64) -> String {
    match (expire_at_ms, duration_ms) {
        (Some(expire_at), Some(duration)) if now_ms > expire_at => iso_ms(now_ms + duration),
        (Some(expire_at), _) => iso_ms(expire_at),
        (None, Some(duration)) => iso_ms(now_ms + duration),
        // 两个都没有：客户端此时写出来的是 `new Date(undefined).toISOString()`（抛错）。
        // 这里给空串而不是编一个时间，让它在上游表现为「token 已过期」而不是「长期有效」。
        (None, None) => String::new(),
    }
}

/// 从 JSON 里取 epoch **毫秒**（接受数字或数字字符串；秒级自动升位）。
///
/// 仅测试使用（`ExchangeFacts::from_body` 的解析辅助）。
#[cfg(test)]
fn epoch_ms(value: &Value, key: &str) -> Option<i64> {
    let raw = raw_i64(value, key)?;
    // 客户端这里用的是毫秒；若上游给了秒级，升位后才是 `new Date(ms)` 的语义。
    Some(if raw > 0 && raw < 100_000_000_000 {
        raw * 1000
    } else {
        raw
    })
}

/// 取**时长**（毫秒）。不做秒→毫秒升位：时长与时间戳量纲不同，
/// 同一个启发式会把 `86_400_000`（1 天）错算成 1000 天。
///
/// 仅测试使用（`ExchangeFacts::from_body` 的解析辅助）。
#[cfg(test)]
fn duration_ms(value: &Value, key: &str) -> Option<i64> {
    raw_i64(value, key)
}

/// 取整数值（数字或数字字符串）。
///
/// 仅测试使用（`ExchangeFacts::from_body` 的解析辅助）。
#[cfg(test)]
fn raw_i64(value: &Value, key: &str) -> Option<i64> {
    value
        .get(key)
        .and_then(|item| item.as_i64().or_else(|| item.as_str()?.trim().parse().ok()))
}

/// 按路径取值并转字符串（数字也接受）。
fn dig_string(value: &Value, path: &[&str]) -> Option<String> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    if let Some(text) = current.as_str() {
        return Some(text.to_string());
    }
    current.as_i64().map(|number| number.to_string())
}

/// `Result` 里的字符串字段（缺失 / 非字符串 ⇒ 空串，与客户端 `?? ""` 同义）。
fn text(result: &Value, key: &str) -> String {
    result
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_user() -> UserInfo {
        UserInfo {
            user_id: "1189017012674171".into(),
            screen_name: "Jackey".into(),
            avatar_url: "https://cdn.example/avatar.png".into(),
            description: "desc".into(),
            non_plain_text_email: "amFja2V5".into(),
            non_plain_text_mobile: "MTM4".into(),
            store_country: "CN".into(),
            store_country_src: "uid".into(),
            ai_region: "cn".into(),
            tenant_id: None,
            migrate_to_sg: None,
            uid_fusion: None,
        }
    }

    fn facts() -> ExchangeFacts<'static> {
        ExchangeFacts {
            token: "header.payload.signature",
            refresh_token: "rt-1",
            token_expire_at_ms: Some(1_900_000_000_000),
            token_expire_duration_ms: Some(86_400_000),
            refresh_expire_at_ms: Some(1_930_000_000_000),
        }
    }

    /// 设备条目可用性：同 deviceId 下空值 / 解不开 / **缺私钥**的条目必须被跳过
    /// （评审 P2，2026-12-11 复核）。
    ///
    /// 可证伪：把 `usable_device_entry` 退回「能解开就算可用」⇒ 缺私钥断言与
    /// 「跳过首条」断言红，槽位会拿到「写得进、下次续期签不了」的设备材料。
    #[test]
    fn device_entry_requires_a_signable_credential() {
        let variant = TraeVariant::TraeMerged;
        let key = format!("{}dev-1", crate::modules::trae::icube::ICUBE_DC_PREFIX);
        let envelope = serde_json::json!(
            crate::modules::trae::icube::test_support::synthetic_device_envelope()
        );
        assert!(usable_device_entry(variant, &key, &envelope));
        assert!(
            !usable_device_entry(variant, &key, &Value::Null),
            "空值不得当作可用设备"
        );
        assert!(
            !usable_device_entry(variant, &key, &serde_json::json!("not-a-valid-envelope")),
            "解不开的信封不得当作可用设备"
        );
        // 能解开、但明文只剩公钥：exchange 会去别的目录取钥，槽位却无法用它签名。
        let public_only = serde_json::json!(crate::modules::trae::icube::tc_encrypt(
            r#"{"publicKeyPEM":"-----BEGIN PUBLIC KEY-----"}"#,
            crate::modules::trae::icube::TcMode::Aes,
        )
        .expect("合成信封加密失败"));
        assert!(
            !usable_device_entry(variant, &key, &public_only),
            "缺私钥的条目不得当作可用设备"
        );
        // P2 现场：同一 deviceId 首条可解密但缺私钥、次条完整 —— 挑选必须落到次条。
        let entries = [(key.clone(), public_only), (key.clone(), envelope)];
        let picked = entries
            .iter()
            .find(|(key, value)| usable_device_entry(variant, key, value))
            .expect("必须挑到完整可签名的那一条");
        assert_eq!(picked.0, key, "被挑中的应是同 deviceId 的可用条目");
        assert!(
            !usable_device_entry(variant, "iCubeAuthInfo://other", &serde_json::json!("x")),
            "非 icube-dc 键不是设备条目"
        );
    }

    /// 区域算法：`USTTP` 名单命中（大小写不敏感）⇒ `USTTP`，其余一律 `SG`。
    ///
    /// 反例（改坏会红）：把 `CN` 也当 `USTTP`、或漏掉 `to_uppercase()`
    /// （下游 `US`/`us` 会算出两个区域，客户端按区域分家）。
    #[test]
    fn store_region_maps_usttp_and_sg() {
        for code in ["US", "us", "PR", "vi", "GU", "AS", "MP", "UM"] {
            let region = store_region_for(code, false);
            assert_eq!(region.region, REGION_USTTP, "{code} 应属 USTTP");
            assert_eq!(region.country_code, code, "国家码必须原样回填");
            assert_eq!(region.country_code_src, "uid");
        }
        for code in ["CN", "DE", "JP", "", "cn"] {
            let region = store_region_for(code, false);
            assert_eq!(region.region, REGION_SG, "{code} 应回落到 SG");
        }
        // CN 产品线走客户端 `YINLI` 分支：区域固定 `CN`，国家码被**丢弃**（真机实测）。
        let cn = store_region_for("CN", true);
        assert_eq!(cn.region, REGION_CN);
        assert!(cn.country_code.is_empty(), "CN 线不保留国家码");
        assert_eq!(cn.country_code_src, "");
        assert_eq!(default_user_tag(true), "cn");
        assert_eq!(default_user_tag(false), "row");
    }

    /// `account` 必须逐字段对上客户端 `$L()`：缺一个键，客户端就判缓存损坏。
    #[test]
    fn account_object_matches_client_formula() {
        let user = sample_user();
        let region = store_region_for("CN", false);
        let account = account_object(&user, None, &region);

        assert_eq!(account["username"], json!("Jackey"));
        assert_eq!(account["email"], json!("amFja2V5"));
        assert_eq!(
            account["avatar_url"],
            json!("https://cdn.example/avatar.png")
        );
        assert_eq!(account["scope"], json!("marscode"), "scope 是写死常量");
        assert_eq!(account["loginScope"], json!("trae"), "真机快照是小写");
        assert_eq!(account["storeCountryCode"], json!("CN"));
        assert_eq!(account["storeRegion"], json!("SG"));
        assert_eq!(account["userTag"], json!("row"), "缺省 userTag 必须是 row");
        assert_eq!(account["migrateToSG"], json!(false));
        assert_eq!(account["iat"], json!(0));
        assert_eq!(account["iss"], json!(""));
        assert!(
            account.get("cloudIdeTenantId").is_none(),
            "TenantID 缺失时该键整个不写（客户端 `TenantID || void 0`）"
        );

        // 显式给 userTag / migrateToSG / TenantID 时必须原样落进去。
        let mut user = user;
        user.tenant_id = Some("tenant-1".into());
        user.migrate_to_sg = Some(true);
        let account = account_object(&user, Some("usttp"), &region);
        assert_eq!(account["userTag"], json!("usttp"));
        assert_eq!(account["migrateToSG"], json!(true));
        assert_eq!(account["cloudIdeTenantId"], json!("tenant-1"));
    }

    /// 写回门槛：归属证明不了就不写库（评审 P1，2026-12-10）。
    ///
    /// 反例（改坏会红）：把 `may_write_back` 写成恒 `true`（或让 `||` 变成 `&&`）
    /// ⇒ 第四段失败：refresh 属 B、记录属 A 时会把 B 的凭据写进 A。
    #[test]
    fn writeback_requires_proven_ownership() {
        assert!(may_write_back(true, true), "两条证据都在：必须写回");
        assert!(
            may_write_back(true, false),
            "JWT 声明已钉死归属（GetUserInfo 暂时失败）：必须写回，否则轮换被丢弃"
        );
        assert!(
            may_write_back(false, true),
            "GetUserInfo 已确认（JWT 不含 data.id）：必须写回"
        );
        assert!(
            !may_write_back(false, false),
            "两条证据都没有：必须拒绝写回，不能把 B 的凭据写进 A"
        );
    }

    /// 写盘前自检与构造侧同源：合法构造必须放行，缺字段必须拒绝并报出字段名。
    ///
    /// 反例（改坏会红）：
    /// - 把 `ensure_storage_switchable` 改成恒 `Ok` ⇒ 第二段失败（客户端不接受的现场照写）；
    /// - 判据换成旧口径 `is_complete` ⇒ 第一段失败（重建现场永远没有 `iCubeServerData`）。
    #[test]
    fn rebuilt_storage_must_pass_the_switchable_judgement() {
        let encrypt = |plain: &Value| {
            let envelope = crate::modules::trae::icube::tc_encrypt(
                &plain.to_string(),
                crate::modules::trae::icube::TcMode::Aes,
            )
            .expect("加密");
            json!({ crate::modules::trae::icube::CLOUDIDE_KEY: envelope })
        };
        let region = store_region_for("CN", true);
        let plain = build_cloudide_plain(
            facts(),
            &sample_user(),
            Some(CN_USER_TAG),
            &region,
            "https://api.trae.cn",
            1_800_000_000_000,
        )
        .expect("合法构造");

        assert!(
            ensure_storage_switchable(&encrypt(&plain)).is_ok(),
            "合法构造必须通过写盘前自检（换成旧口径 is_complete 会在这里误杀）"
        );

        let mut broken = plain.clone();
        broken["account"]
            .as_object_mut()
            .expect("account 必须是对象")
            .remove("storeRegion");
        let error = ensure_storage_switchable(&encrypt(&broken)).expect_err("缺字段必须拒绝");
        assert!(
            error.contains("storeRegion"),
            "错误必须报出缺失字段: {error}"
        );
    }

    /// `cloudide` 顶层必须对上客户端 `gk()`：键集合、`userRegion` 双子键、
    /// ISO 时间形态（`...T...Z`，毫秒三位）。
    #[test]
    fn cloudide_plain_matches_client_formula() {
        let user = sample_user();
        let region = store_region_for("CN", false);
        let now = 1_800_000_000_000;
        let plain = build_cloudide_plain(facts(), &user, None, &region, "https://api.trae.cn", now)
            .expect("必须能构造");

        assert_eq!(plain["token"], json!("header.payload.signature"));
        assert_eq!(plain["refreshToken"], json!("rt-1"));
        assert_eq!(plain["userId"], json!("1189017012674171"));
        assert_eq!(plain["host"], json!("https://api.trae.cn"));
        assert_eq!(plain["userRegion"]["region"], json!("cn"));
        assert_eq!(plain["userRegion"]["_aiRegion"], json!("cn"));
        assert_eq!(plain["account"]["scope"], json!("marscode"));

        // ISO 形态：客户端 `new Date(ms).toISOString()` 的等价输出。
        assert_eq!(plain["tokenReleaseAt"], json!(iso_ms(now)));
        assert_eq!(plain["refreshExpiredAt"], json!(iso_ms(1_930_000_000_000)));
        assert_eq!(plain["expiredAt"], json!(iso_ms(1_900_000_000_000)));
        assert!(
            plain["tokenReleaseAt"].as_str().unwrap().ends_with('Z'),
            "必须是 UTC ISO 串"
        );
    }

    /// 客户端 `O$e()` 的分支：`TokenExpireAt` 已过期且有时长 ⇒ 按 `now + 时长` 重算。
    ///
    /// 反例：只抄原值 ⇒ 写进客户端的是一份「刚登录即过期」的现场。
    #[test]
    fn expired_at_rewrites_past_timestamp_with_duration() {
        let now = 1_800_000_000_000;
        let past = now - 1_000;
        let duration = 3_600_000;

        assert_eq!(
            expired_at_iso(Some(past), Some(duration), now),
            iso_ms(now + duration),
            "过去的到期时间必须按 now + 时长重算"
        );
        assert_eq!(
            expired_at_iso(Some(now + duration), Some(duration), now),
            iso_ms(now + duration),
            "未来的到期时间保持原值"
        );
        assert_eq!(
            expired_at_iso(Some(past), None, now),
            iso_ms(past),
            "没有时长就只能如实写原值（不编造）"
        );
    }

    /// 三种「构造出来必被客户端判坏」的输入必须**明确失败**，不能降级写出文件。
    #[test]
    fn build_rejects_states_the_client_would_reject() {
        let user = sample_user();
        let region = store_region_for("CN", false);
        let now = 1_800_000_000_000;

        // ① 空 Token。
        let mut empty_token = facts();
        empty_token.token = "";
        let error = build_cloudide_plain(empty_token, &user, None, &region, "h", now).unwrap_err();
        assert!(error.contains("Token"), "{error}");

        // ② 空国家码**允许**（CN 线真机就是 ""）：必须构造成功，且键仍在。
        let empty_country = store_region_for("", true);
        let built = build_cloudide_plain(facts(), &user, Some("cn"), &empty_country, "h", now)
            .expect("CN 线的空国家码是合法现场");
        assert_eq!(built["account"]["storeCountryCode"], json!(""));
        assert_eq!(built["account"]["storeRegion"], json!("CN"));

        // ③ 缺 RefreshExpireAt ⇒ refreshExpiredAt 无法写成合法 ISO。
        let mut no_refresh_exp = facts();
        no_refresh_exp.refresh_expire_at_ms = None;
        let error =
            build_cloudide_plain(no_refresh_exp, &user, None, &region, "h", now).unwrap_err();
        assert!(error.contains("RefreshExpireAt"), "{error}");

        // ④ 缺 UserID（GetUserInfo 解析层已拦一次，构造层再拦一次）。
        let mut no_uid = sample_user();
        no_uid.user_id.clear();
        let error = build_cloudide_plain(facts(), &no_uid, None, &region, "h", now).unwrap_err();
        assert!(error.contains("UserID"), "{error}");
    }

    /// 请求形状：URL 去掉 host 尾斜杠、body 三个键与客户端一致。
    #[test]
    fn user_info_request_matches_client_shape() {
        let (url, body) = user_info_request("https://api.trae.cn/", "1.107.1");
        assert_eq!(
            url, "https://api.trae.cn/cloudide/api/v3/trae/GetUserInfo",
            "双斜杠会让部分网关 404"
        );
        assert_eq!(body["ReqSource"], json!("IDE"), "Lite 形态不在本仓范围");
        assert_eq!(body["IDEVersion"], json!("1.107.1"));
        assert_eq!(body["GetUIDFusionInfo"], json!(true));
        assert_eq!(body.as_object().unwrap().len(), 3, "body 只发这三个键");
    }

    /// 响应解析：`Result` 取字段；信封错误码与缺 `Result` 都必须报可读原因。
    #[test]
    fn parse_user_info_reads_result_and_reports_errors() {
        let body = json!({
            "ResponseMetadata": { "Error": { "Code": "0" } },
            "Result": {
                "UserID": "1189017012674171",
                "ScreenName": "Jackey",
                "AvatarUrl": "https://cdn.example/a.png",
                "Description": "d",
                "NonPlainTextEmail": "e",
                "NonPlainTextMobile": "m",
                "StoreCountry": "CN",
                "StoreCountrySrc": "uid",
                "AIRegion": "cn",
                "TenantID": "t-1",
                "MigrateToSG": false,
            }
        });
        let user = parse_user_info(&body).expect("必须能解析");
        assert_eq!(user.user_id, "1189017012674171");
        assert_eq!(user.store_country, "CN");
        assert_eq!(user.ai_region, "cn");
        assert_eq!(user.tenant_id.as_deref(), Some("t-1"));
        assert_eq!(user.migrate_to_sg, Some(false));

        // 缺 MigrateToSG 时保留 None（校验式区分「缺失」与 false）。
        let mut body_no_flag = body.clone();
        body_no_flag["Result"]
            .as_object_mut()
            .unwrap()
            .remove("MigrateToSG");
        assert_eq!(parse_user_info(&body_no_flag).unwrap().migrate_to_sg, None);

        // 信封错误：必须带 code 与原文，便于用户判断是重试还是重新授权。
        let rejected = json!({
            "ResponseMetadata": { "Error": {
                "Code": "20405",
                "StandardCode": "040004",
                "Message": "device proof required",
            }}
        });
        let error = parse_user_info(&rejected).unwrap_err();
        assert!(
            error.contains("20405") && error.contains("040004"),
            "{error}"
        );
        assert!(error.contains("device proof required"), "{error}");

        // uid 融合（真机 2026-12-10 实测形状）：`UserID` 是新 uid，`OldUID` 才是槽位 uid。
        // 客户端 `eL()` 的规则是 `uidFusion.oldUid || UserID`，取错会让沙箱账号对不上槽位。
        let fused = json!({
            "ResponseMetadata": { "Error": { "Code": "0" } },
            "Result": {
                "UserID": "265435225785415",
                "ScreenName": "QYJ",
                "UIDFusionInfo": {
                    "BusinessStatus": 3,
                    "BusinessUID": "265435225785415",
                    "NewUID": "265435225785415",
                    "OldUID": "3810270489353475",
                    "PlatformMigrated": true,
                },
            }
        });
        let user = parse_user_info(&fused).expect("融合账号必须能解析");
        assert_eq!(user.user_id, "3810270489353475", "userId 必须取 OldUID");
        let fusion = user.uid_fusion.as_ref().expect("融合信息必须保留");
        assert_eq!(fusion["oldUid"], json!("3810270489353475"));
        assert_eq!(fusion["newUid"], json!("265435225785415"));
        assert_eq!(
            fusion.get("platformMigrated"),
            None,
            "只保留客户端写回 cloudide 的四个键"
        );

        // 构造侧必须把融合信息带进 cloudide，否则下一次续期会把 userId 算成新 uid。
        let region = store_region_for("", true);
        let plain =
            build_cloudide_plain(facts(), &user, Some("cn"), &region, "h", 1_800_000_000_000)
                .expect("融合账号必须能构造");
        assert_eq!(plain["userId"], json!("3810270489353475"));
        assert_eq!(plain["uidFusionInfo"]["oldUid"], json!("3810270489353475"));

        // 没有 Result：不能返回空 UserInfo 让上层写出坏现场。
        let error = parse_user_info(&json!({ "ResponseMetadata": { "Error": { "Code": "0" }}}))
            .unwrap_err();
        assert!(error.contains("Result"), "{error}");
    }

    /// `ExchangeFacts::from_body` 必须认毫秒、认字符串、并把秒级升位。
    ///
    /// 反例：把秒当毫秒用 ⇒ `expiredAt` 落在 1970 年，客户端一启动就 refresh。
    #[test]
    fn exchange_facts_reads_epoch_and_normalizes_seconds() {
        let body = json!({
            "Result": {
                "TokenExpireAt": 1_900_000_000_000_i64,
                "TokenExpireDuration": "86400000",
                "RefreshExpireAt": 1_930_000_000_i64,
            }
        });
        let facts = ExchangeFacts::from_body(&body, "t", "r");
        assert_eq!(facts.token_expire_at_ms, Some(1_900_000_000_000));
        assert_eq!(facts.token_expire_duration_ms, Some(86_400_000));
        assert_eq!(
            facts.refresh_expire_at_ms,
            Some(1_930_000_000_000),
            "秒级 RefreshExpireAt 必须升位成毫秒"
        );

        // 缺字段一律 None，不猜。
        let facts = ExchangeFacts::from_body(&json!({"Result": {}}), "t", "r");
        assert!(facts.token_expire_at_ms.is_none());
        assert!(facts.token_expire_duration_ms.is_none());
        assert!(facts.refresh_expire_at_ms.is_none());
    }

    /// `from_cloudide_plain` 必须与 `build_cloudide_plain` 往返一致（沙箱探针的正路）。
    ///
    /// 反例：ISO 解析失配 ⇒ 回填出来的 `refreshExpiredAt` 缺失，探针会以「拒绝构造」失败，
    /// 而不是静默写出一份时效错误的现场。
    #[test]
    fn exchange_facts_round_trip_from_cloudide_plain() {
        let user = sample_user();
        let region = store_region_for("CN", false);
        let now = 1_800_000_000_000;
        let plain = build_cloudide_plain(facts(), &user, None, &region, "https://api.trae.cn", now)
            .expect("构造");

        let back = ExchangeFacts::from_cloudide_plain(&plain).expect("必须能回填");
        assert_eq!(back.token, "header.payload.signature");
        assert_eq!(back.refresh_token, "rt-1");
        assert_eq!(back.token_expire_at_ms, Some(1_900_000_000_000));
        assert_eq!(back.refresh_expire_at_ms, Some(1_930_000_000_000));

        // 再构造一次，除 tokenReleaseAt（时间戳）外必须逐字段相同。
        let rebuilt =
            build_cloudide_plain(back, &user, None, &region, "https://api.trae.cn", now + 1)
                .expect("再构造");
        for key in [
            "token",
            "refreshToken",
            "expiredAt",
            "refreshExpiredAt",
            "userId",
            "host",
        ] {
            assert_eq!(rebuilt[key], plain[key], "往返后 {key} 变了");
        }
        assert_eq!(rebuilt["account"], plain["account"]);

        // 缺 refreshExpiredAt 的现场不能回填（否则会写出非法 ISO）。
        let mut broken = plain.clone();
        broken.as_object_mut().unwrap().remove("refreshExpiredAt");
        assert!(ExchangeFacts::from_cloudide_plain(&broken).is_none());
    }

    // -----------------------------------------------------------------------
    // C 步：沙箱写盘探针（默认不跑；见 `scripts/rebuild-sandbox.cmd`）
    // -----------------------------------------------------------------------

    /// 只读诊断：打印目标账号**快照里的 `account`** 与 `GetUserInfo` 的实际字段。
    ///
    /// 用途：当 `stage` 因 `StoreCountry` 为空被拒时，先分清「接口没给」还是
    /// 「客户端自己也没写」。**不写任何文件**，不出令牌。
    ///
    /// 运行：`ACC_DIAG_UID=<uid> cargo test -p buddy-switch-core --lib sandbox_diagnostics -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "只读诊断：打印快照 account 与 GetUserInfo 字段"]
    async fn sandbox_diagnostics() {
        use crate::modules::trae::icube::{self, TcMode, CLOUDIDE_KEY};
        use crate::modules::trae::{endpoints_for, platform, variant::TraeVariant};

        let uid = std::env::var("ACC_DIAG_UID").expect("必须设置 ACC_DIAG_UID");
        let variant = TraeVariant::TraeMerged;
        // `ACC_DIAG_STORAGE` 指向任意 storage.json（如写前留档）；缺省读该账号的快照槽位。
        let storage_path = match std::env::var("ACC_DIAG_STORAGE") {
            Ok(path) => std::path::PathBuf::from(path),
            Err(_) => {
                let snapshot = crate::modules::trae::paths::profile_dir_for(variant, &uid)
                    .filter(|dir| dir.is_dir())
                    .expect("本机没有该账号的快照槽位");
                icube::storage_path_in_dir(&snapshot)
            }
        };
        let object: Value =
            serde_json::from_str(&std::fs::read_to_string(&storage_path).expect("读 storage.json"))
                .expect("storage.json 不是 JSON");
        let plain: Value = serde_json::from_str(
            &icube::tc_decrypt(
                object
                    .get(CLOUDIDE_KEY)
                    .and_then(Value::as_str)
                    .expect("没有 cloudide"),
                TcMode::Aes,
            )
            .expect("解不开"),
        )
        .expect("明文不是 JSON");

        println!(
            "[diag] 快照 cloudide 顶层键: {:?}",
            plain
                .as_object()
                .map(|m| m.keys().cloned().collect::<Vec<_>>())
        );
        println!(
            "[diag] 快照 account = {}",
            plain.get("account").cloned().unwrap_or(Value::Null)
        );
        {
            use sha2::{Digest, Sha256};
            let fp = |text: &str| format!("{:x}", Sha256::digest(text.as_bytes()));
            println!(
                "[diag] token fp = {}  refresh fp = {}",
                plain
                    .get("token")
                    .and_then(Value::as_str)
                    .map(fp)
                    .unwrap_or_default(),
                plain
                    .get("refreshToken")
                    .and_then(Value::as_str)
                    .map(fp)
                    .unwrap_or_default()
            );
        }
        println!(
            "[diag] 快照 uidFusionInfo = {}",
            plain.get("uidFusionInfo").cloned().unwrap_or(Value::Null)
        );
        println!(
            "[diag] 快照 expiredAt = {}  refreshExpiredAt = {}",
            plain.get("expiredAt").unwrap_or(&Value::Null),
            plain.get("refreshExpiredAt").unwrap_or(&Value::Null)
        );
        println!(
            "[diag] 快照 storage 键: {:?}",
            object
                .as_object()
                .map(|m| m.keys().cloned().collect::<Vec<_>>())
        );

        let token = plain
            .get("token")
            .and_then(Value::as_str)
            .expect("快照无 token");
        let api_host = endpoints_for(variant).icube_base;
        let meta = platform::client_install_meta_for(variant).expect("读不到 manifest");
        match fetch_user_info(api_host, token, &meta.app_version).await {
            Ok(user) => println!("[diag] GetUserInfo: {user:?}"),
            Err(error) => println!("[diag] GetUserInfo 失败: {error}"),
        }

        // 原始响应只看两样：`Result` 的键集合与 `UIDFusionInfo`（其余字段含个人资料，不打）。
        let (url, body) = user_info_request(api_host, &meta.app_version);
        if let Ok(response) = crate::modules::trae::credits::trae_http_client()
            .post(&url)
            .header("content-type", "application/json")
            .header("x-cloudide-token", token)
            .json(&body)
            .send()
            .await
        {
            if let Ok(raw) = response.json::<Value>().await {
                let result = raw.get("Result").cloned().unwrap_or(Value::Null);
                println!(
                    "[diag] Result 键: {:?}",
                    result
                        .as_object()
                        .map(|m| m.keys().cloned().collect::<Vec<_>>())
                );
                println!(
                    "[diag] Result.UIDFusionInfo = {}",
                    result.get("UIDFusionInfo").cloned().unwrap_or(Value::Null)
                );
            }
        }
    }

    /// 沙箱探针：把「真实现场的令牌与时效 + 新构造的 `account`」写进**隔离 userData**，
    /// 供人工启动客户端验证 V1–V4。
    ///
    /// 环境变量（脚本会设好）：`ACC_SANDBOX_MODE=stage|verify`、`ACC_SANDBOX_DIR`、
    /// `ACC_SANDBOX_UID`、可选 `ACC_SANDBOX_VARIANT`（缺省 `trae_merged`）。
    ///
    /// 令牌来源（两者都只读）：客户端当前登录着目标账号 ⇒ 用它；否则用该账号在本机的
    /// 登录态快照槽位。**都不调 `ExchangeToken`**（它会轮换 refresh_token）。
    ///
    /// # 零副作用纪律（为什么这里不调 `ExchangeToken`）
    ///
    /// `ExchangeToken` 会**轮换 refresh_token**，把客户端自己手里的凭据作废。
    /// 本探针只用真实现场已有的令牌与时效，只替换 `account` / `userRegion` 等结构字段 ——
    /// 这样「构造的 account 结构能不能被客户端接受」这个变量才被单独验证，
    /// 且不改变任何既有凭据。
    ///
    /// 写入范围：`ACC_SANDBOX_DIR/User/globalStorage/storage.json` 与同目录的一份
    /// `accswitch-stage-meta.json`（只存 uid / 时间 / 令牌指纹，**不存令牌本身**）。
    ///
    /// # 判据映射
    ///
    /// | 验证项 | 证据 |
    /// |:--|:--|
    /// | V1 首次启动 | `verify` 时沙箱出现 `iCubeServerData`（客户端重建了派生缓存） |
    /// | V3 再次启动 | `verify` 时 `cloudide.userId` 仍是目标 uid |
    /// | V4 到期续期 | 令牌指纹与 `stage` 写入的不同 ⇒ 客户端自己完成过一次 refresh（**只报告，不强断**） |
    /// | V2 真实请求 | 探针看不到，由人在客户端内发一次请求确认 |
    #[tokio::test]
    #[ignore = "需真机：请先完全退出 Trae，再用 scripts/rebuild-sandbox.cmd 运行"]
    async fn sandbox_rebuild_probe() {
        use crate::modules::trae::carrier::USERTAG_KEY;
        use crate::modules::trae::icube::{
            self, TcMode, CLOUDIDE_KEY, ICUBE_DC_PREFIX, SERVER_DATA_KEY,
        };
        use crate::modules::trae::{endpoints_for, platform, profile, variant::TraeVariant};

        let read_env = |key: &str| {
            std::env::var(key)
                .unwrap_or_else(|_| panic!("必须设置 {key}（用 scripts/rebuild-sandbox.cmd 运行）"))
        };
        let mode = read_env("ACC_SANDBOX_MODE");
        let sandbox = std::path::PathBuf::from(read_env("ACC_SANDBOX_DIR"));
        let uid = read_env("ACC_SANDBOX_UID");
        let variant = match std::env::var("ACC_SANDBOX_VARIANT").as_deref() {
            Ok("trae_cn") => TraeVariant::Trae,
            Ok("trae_work") => TraeVariant::TraeWork,
            Ok("global") => TraeVariant::Global,
            Ok("global_trae_code") => TraeVariant::GlobalTraeCode,
            Ok("global_trae_merged") => TraeVariant::GlobalTraeMerged,
            _ => TraeVariant::TraeMerged,
        };
        let meta_path = sandbox.join("accswitch-stage-meta.json");
        let token_fingerprint = |token: &str| {
            use sha2::{Digest, Sha256};
            format!("{:x}", Sha256::digest(token.as_bytes()))
        };

        match mode.as_str() {
            "stage" => {
                assert!(
                    !platform::is_running_for(variant),
                    "客户端仍在运行：请**完全退出** {} 后再跑 stage",
                    variant.display_name()
                );
                let real_dir = platform::detect_data_dir_for(variant)
                    .expect("未找到客户端 userData 目录（请先启动过一次客户端）");
                assert!(
                    sandbox != real_dir && !sandbox.starts_with(&real_dir),
                    "沙箱目录不能是真实 userData，也不能位于其内部：{}",
                    sandbox.display()
                );

                // ① 取「令牌现场」：客户端当前登录着 target 就用它；否则退到该账号在本机的
                //    登录态快照槽位。两者都**只读**：不解密改密文、不调 ExchangeToken。
                let real_storage = icube::storage_path_in_dir(&real_dir);
                let real_object: Value =
                    serde_json::from_str(&std::fs::read_to_string(&real_storage).unwrap_or_else(
                        |e| panic!("读真实现场 {} 失败: {e}", real_storage.display()),
                    ))
                    .expect("真实现场 storage.json 不是 JSON");
                let real_envelope = real_object
                    .get(CLOUDIDE_KEY)
                    .and_then(Value::as_str)
                    .expect("真实现场没有 cloudide：请先在客户端登录目标账号");
                let real_plain: Value = serde_json::from_str(
                    &icube::tc_decrypt(real_envelope, TcMode::Aes)
                        .expect("真实现场 cloudide 解不开"),
                )
                .expect("cloudide 明文不是 JSON");
                let live_uid = real_plain
                    .get("userId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();

                // 令牌明文与设备材料分开持有：`facts` 借用明文，故它在整个 stage 期间存活。
                let (source_plain, device_object) = if live_uid == uid {
                    println!("[stage] 令牌来源：真实现场（当前登录着 {uid}）");
                    (real_plain.clone(), real_object.clone())
                } else {
                    // 目标账号不在当前现场 ⇒ 只读它的快照槽位。
                    let snapshot = crate::modules::trae::paths::profile_dir_for(variant, &uid)
                        .filter(|dir| dir.is_dir())
                        .unwrap_or_else(|| {
                            panic!(
                                "客户端当前登录的是 {live_uid}，且本机没有 {uid} 的登录态快照：\
                                 请先在客户端登录 {uid} 并完全退出，或先导入它的迁移包"
                            )
                        });
                    let snap_object: Value = serde_json::from_str(
                        &std::fs::read_to_string(icube::storage_path_in_dir(&snapshot))
                            .expect("读快照 storage.json 失败"),
                    )
                    .expect("快照 storage.json 不是 JSON");
                    let snap_plain: Value = serde_json::from_str(
                        &icube::tc_decrypt(
                            snap_object
                                .get(CLOUDIDE_KEY)
                                .and_then(Value::as_str)
                                .expect("快照里没有 cloudide"),
                            TcMode::Aes,
                        )
                        .expect("快照 cloudide 解不开"),
                    )
                    .expect("快照 cloudide 明文不是 JSON");
                    assert_eq!(
                        snap_plain.get("userId").and_then(Value::as_str),
                        Some(uid.as_str()),
                        "快照槽位里的账号与目标 uid 不一致"
                    );
                    println!("[stage] 令牌来源：快照槽位 {}", snapshot.display());
                    (snap_plain, snap_object)
                };
                let facts = ExchangeFacts::from_cloudide_plain(&source_plain)
                    .unwrap_or_else(|| panic!("令牌来源的时效字段不全（token/refreshExpiredAt）"));

                // ② 只读请求：拿账号资料（不轮换任何凭据）。
                let api_host = endpoints_for(variant).icube_base;
                let meta = platform::client_install_meta_for(variant)
                    .expect("读不到客户端 manifest.json（appVersion）");
                let user = fetch_user_info(api_host, facts.token, &meta.app_version)
                    .await
                    .expect("GetUserInfo 失败（见错误原文）");

                // ③ 构造 + 加密。
                let cn_line = variant.region() == crate::modules::trae::region::TraeRegion::Cn;
                let region = store_region_for(&user.store_country, cn_line);
                let user_tag = default_user_tag(cn_line);
                let now_ms = chrono::Utc::now().timestamp_millis();
                let plain =
                    build_cloudide_plain(facts, &user, Some(user_tag), &region, api_host, now_ms)
                        .expect("构造 cloudide 失败");
                let envelope =
                    icube::tc_encrypt(&plain.to_string(), TcMode::Aes).expect("加密失败");

                // ④ 沙箱只有三个 icube 键 + 原生启动标志；设备身份与 usertag 从**令牌来源**
                //    原样搬运（快照里那一份与令牌同源；真实现场则就是本机那一条）。
                let mut written = Map::new();
                written.insert(CLOUDIDE_KEY.to_string(), Value::String(envelope));
                for (key, value) in device_object.as_object().expect("storage.json 必须是对象")
                {
                    if key.starts_with(ICUBE_DC_PREFIX) || key == USERTAG_KEY {
                        written.insert(key.clone(), value.clone());
                    }
                }
                written.insert("iCubeNativeAppStartSetup".to_string(), Value::Bool(true));

                if let Some(parent) = icube::storage_path_in_dir(&sandbox).parent() {
                    std::fs::create_dir_all(parent).expect("建沙箱目录失败");
                }
                std::fs::write(
                    icube::storage_path_in_dir(&sandbox),
                    Value::Object(written).to_string(),
                )
                .expect("写沙箱 storage.json 失败");
                std::fs::write(
                    &meta_path,
                    json!({
                        "uid": uid,
                        "variant": variant.as_str(),
                        "writtenAtMs": now_ms,
                        "tokenFingerprint": token_fingerprint(facts.token),
                        "expiredAt": plain["expiredAt"],
                    })
                    .to_string(),
                )
                .expect("写 stage-meta 失败");

                // ⑤ 写后自检：必须「可切换、但不完整」。两条都不能放宽。
                let state = profile::assess_client_login_state(&sandbox);
                assert!(
                    state.is_switchable(),
                    "构造结果不可切换（blocker={:?}）",
                    state.blocker()
                );
                assert!(
                    !state.is_complete(),
                    "沙箱里不应出现 iCubeServerData —— 它是客户端启动后才重建的派生缓存"
                );

                println!("[stage] PASS  uid={uid}  variant={}", variant.as_str());
                println!("[stage] 沙箱: {}", sandbox.display());
                println!(
                    "[stage] account: storeRegion={} storeCountryCode={} userTag={}",
                    region.region, region.country_code, plain["account"]["userTag"]
                );
                println!("[stage] 下一步: rebuild-sandbox.cmd launch  → 在客户端内确认账号并随便发一次请求 → 退出后 rebuild-sandbox.cmd verify");
            }
            "verify" => {
                let object: Value = serde_json::from_str(
                    &std::fs::read_to_string(icube::storage_path_in_dir(&sandbox))
                        .expect("沙箱 storage.json 不存在：先跑 stage"),
                )
                .expect("沙箱 storage.json 不是 JSON");
                let state = profile::assess_client_login_state(&sandbox);
                assert!(
                    state.is_complete(),
                    "V1 未通过：客户端没有重建 iCubeServerData（未登录 / 未完成启动 / 启动即被登出）"
                );
                let plain: Value = serde_json::from_str(
                    &icube::tc_decrypt(
                        object
                            .get(CLOUDIDE_KEY)
                            .and_then(Value::as_str)
                            .expect("没有 cloudide"),
                        TcMode::Aes,
                    )
                    .expect("cloudide 解不开"),
                )
                .expect("cloudide 明文不是 JSON");
                assert_eq!(
                    plain.get("userId").and_then(Value::as_str),
                    Some(uid.as_str()),
                    "V3 未通过：沙箱里的账号变了"
                );
                assert!(
                    object.get(SERVER_DATA_KEY).is_some(),
                    "V1 未通过：缺 iCubeServerData"
                );

                let staged: Value = serde_json::from_str(
                    &std::fs::read_to_string(&meta_path).expect("缺 stage-meta.json：先跑 stage"),
                )
                .expect("stage-meta 不是 JSON");
                let staged_fp = staged
                    .get("tokenFingerprint")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let current_fp = token_fingerprint(
                    plain
                        .get("token")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                );

                println!("[verify] PASS  V1 派生缓存已重建 / V3 账号未变");
                if current_fp == staged_fp {
                    println!(
                        "[verify] WARN  V4 无证据：令牌与 stage 写入的相同（客户端尚未触发续期）"
                    );
                } else {
                    println!("[verify] PASS  V4 令牌已轮换 ⇒ 客户端自己完成过一次续期");
                }
                println!(
                    "[verify] 首个 iCubeServerData 观察时间（mtime）: {:?}",
                    std::fs::metadata(icube::storage_path_in_dir(&sandbox))
                        .and_then(|m| m.modified())
                        .ok()
                );
            }
            other => panic!("未知 ACC_SANDBOX_MODE={other}（只接受 stage|verify）"),
        }
    }
}

// ---------------------------------------------------------------------------
// D 步：把重建接进切换流程（2026-12-10）
// ---------------------------------------------------------------------------

/// 重建一个账号的登录态**快照槽位**：`账号库凭据 → exchange → GetUserInfo → 构造 → 原子写槽位`。
///
/// ## 为什么必须 exchange
///
/// `cloudide` 里的 `refreshExpiredAt` 只有 `ExchangeToken` 会返回，账号库不存它；
/// 没有它客户端会写出非法 ISO（`new Date(undefined)`）。exchange 会**轮换**
/// `refresh_token`，因此结果必须写回账号库（事务内），否则下一次续期拿的是已失效的旧值。
///
/// ## 前置条件（不满足就明确报错，绝不半途写盘）
///
/// 1. 客户端**已关闭**（运行中写 `state.vscdb` / storage.json 会得到坏现场）；
/// 2. 账号在账号库里，且有 `refresh_token`（只粘过 JWT 的账号重建不了，须重新授权）；
/// 3. 本机有 `icube-dc` 设备身份（否则续期签不出 `DeviceProof`）；
/// 4. **槽位不存在**（只增不改：覆盖既有可用登录态是 09-29 事故那一类破坏）。
///
/// 失败时不留半个槽位：所有写入都先落在 `.staging` 里，成功后一次 `rename`。
pub(crate) async fn materialize_snapshot_for(
    variant: TraeVariant,
    user_id: &str,
) -> Result<Value, String> {
    let uid = user_id.trim().to_string();
    if !crate::modules::trae::paths::safe_slot_name(&uid) {
        return Err(format!("非法的账号 ID: {uid}"));
    }
    if super::platform::is_running_for(variant) {
        return Err("客户端正在运行：请完全退出后再重建登录态".into());
    }
    // 快路径：已有槽位就没必要往下走（真正的「只增不改」判据在写盘锁内再核一次）。
    if crate::modules::trae::paths::profile_dir_for(variant, &uid)
        .is_some_and(|slot_dir| slot_dir.is_dir())
    {
        return Err(format!(
            "{uid} 已有登录态快照：重建会覆盖它，已拒绝（只增不改）"
        ));
    }

    // ★ 与自动续期共用同一把按键闸门（评审 P1，2026-12-10）。
    //
    // 重建和后台续期做的是**同一件危险事**：拿一份 refresh token 去 exchange，
    // 上游会轮换它。绕过闸门 ⇒ 两条路径并发消费同一份材料，后手必然拿到已失效的
    // 旧 token；更坏的是它换回的那一代会被先写回，把正在用的会话顶掉。
    super::account::with_refresh_gate(variant, &uid, materialize_snapshot_gated(variant, &uid))
        .await
}

/// [`materialize_snapshot_for`] 的**闸门内实现**：调用方必须已持有该账号的续期闸门。
async fn materialize_snapshot_gated(variant: TraeVariant, uid: &str) -> Result<Value, String> {
    // ⓪' 客户端必须**仍然**关闭（评审 P1，2026-12-10）。
    //
    // 入口处查过一次，但那是在**等闸门之前**：闸门可能被自动续期 / 401 恢复占用数秒
    // 到数十秒，期间用户完全可能把客户端拉起来。进锁后不复核 ⇒ 会读到正在写入的
    // `storage.json`（半写或旧值），并据此构造槽位。这里把「前置条件」变成
    // 「进锁时的事实」，与 ⓪ 的槽位复核同一个理由：进锁前的判断都可能是过期的。
    if super::platform::is_running_for(variant) {
        return Err("客户端正在运行：请完全退出后再重建登录态".into());
    }
    // ⓪ 槽位存在性必须**在闸门内**再判一次。
    //
    // 两次并发重建会在这里排队：后到者若进来就 exchange，会把前一个刚写好的槽位里的
    // refresh token 再轮换作废 —— 槽位看起来完好，一续期就掉线，且「只增不改」让用户
    // 无法重建第二次。拿到闸门后先看槽位，能省掉一整轮网络与一次不可逆的轮换。
    if crate::modules::trae::paths::profile_dir_for(variant, uid)
        .is_some_and(|slot_dir| slot_dir.is_dir())
    {
        return Err(format!(
            "{uid} 已有登录态快照：重建会覆盖它，已拒绝（只增不改）"
        ));
    }

    // ① 账号库材料 + **读取时**的凭据指纹（写回事务要拿它比对）。
    let accounts = super::account::load_accounts_for(variant);
    let record = accounts
        .accounts
        .iter()
        .find(|record| super::account::resolve_user_id(record) == uid)
        .ok_or_else(|| "账号不在账号库中，请先授权添加".to_string())?;
    // 原样存的两个值：事务里的比较是**字面相等**，归一化过的 JWT 会对不上。
    let stored_jwt = record.jwt.clone();
    let stored_refresh = record.refresh_token.clone();
    let refresh = stored_refresh
        .as_deref()
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| {
            "该账号没有 refresh_token（仅粘贴过 JWT），无法本地重建，请重新授权".to_string()
        })?;
    let old_jwt_raw = super::jwt::normalize(&stored_jwt).to_string();
    let bound_device = accounts.device_bindings.get(uid).cloned();
    let expected_store = (stored_jwt, stored_refresh.clone());

    // ①' 本机前置材料先读齐（全部只读、与账号无关）。
    //
    // 放在网络**之前**是有意的：exchange 会轮换 refresh token 且不可撤销。若等换完
    // 才发现缺 manifest / 缺设备身份，这次轮换就白丢了 —— 账号会拿着已作废的
    // refresh token 进入「下次续期必然失败」的状态。
    let api_host = crate::modules::trae::endpoints_for(variant).icube_base;
    let meta = super::platform::client_install_meta_for(variant).ok_or_else(|| {
        "读不到客户端 manifest.json（IDEVersion），无法请求 GetUserInfo".to_string()
    })?;
    let real_dir = super::platform::detect_data_dir_for(variant)
        .ok_or_else(|| "未找到客户端 userData 目录，请先启动一次客户端".to_string())?;
    let real_storage = super::icube::storage_path_in_dir(&real_dir);
    let real_object: Value = serde_json::from_str(
        &std::fs::read_to_string(&real_storage)
            .map_err(|error| format!("读真实现场 {} 失败: {error}", real_storage.display()))?,
    )
    .map_err(|error| format!("真实现场 storage.json 不是 JSON: {error}"))?;
    // usertag 原样搬运（不解密、不重组）；设备条目**暂不搬** —— 等 ② 的 exchange
    // 告诉我们「实际用了哪一台」，再按 deviceId 精确挑选（评审 P2，2026-12-11）。
    //
    // 同一变体可能有多个候选目录（TraeWork 遗留程序位），各自装着**不同设备**：
    // 从首个目录搬设备 A、续期却用账号绑定的设备 B，流程能成功，客户端后续续期
    // 却会被上游判 20403/20405 —— 是「建成功、事后掉线」里最难排查的一类。
    let usertag_carried: Vec<(String, Value)> = real_object
        .as_object()
        .ok_or_else(|| "真实现场 storage.json 不是对象".to_string())?
        .get(super::carrier::USERTAG_KEY)
        .map(|value| vec![(super::carrier::USERTAG_KEY.to_string(), value.clone())])
        .unwrap_or_default();
    // 本机全部候选目录里的设备条目（首个候选目录在前，其余按活跃度降序）。
    let local_devices = local_device_entries(variant, &real_dir, &real_object);
    if !local_devices
        .iter()
        .any(|(key, value, _)| usable_device_entry(variant, key, value))
    {
        return Err(
            "本机没有可用的设备身份（icube-dc 为空、解不开或缺少私钥）：重建后无法续期，请先启动一次客户端"
                .into(),
        );
    }

    // ② 续期：拿新鲜 access token（并轮换 refresh）。
    let exchanged = super::account::exchange_token_for(variant, refresh, bound_device.as_deref())
        .await
        .map_err(|error| {
            format!(
                "续期失败：{}",
                super::account::refresh_error_message(&error)
            )
        })?;
    let token = super::jwt::normalize(&exchanged.jwt).to_string();
    let rotated = exchanged.refresh_token.clone();
    let device_id = exchanged.device_id.clone().or(bound_device);

    // ②' 槽位里的设备材料必须与**本次续期实际使用**的那台设备成套（评审 P2，2026-12-11）。
    //
    // `exchanged.device_id` 是 exchange 真正拿去签名的那一台（按账号绑定精确取钥）；
    // 只从「首个候选目录」搬设备，恰好赶上两个候选目录装着不同设备时，槽位里就会是
    // 另一台设备的私钥 —— 流程成功，客户端下次续期 20403/20405。
    let carried_device: Vec<(String, Value)> = match exchanged.device_id.as_deref() {
        Some(used) => {
            let wanted = format!("{}{used}", super::icube::ICUBE_DC_PREFIX);
            // 同一 deviceId 可能有多条（不同候选目录 / 空值残留）：exchange 按
            // **活跃度**顺序取钥，成功签名的那一条必定完整可解析；而本表把
            // **写侧目录**排在最前 —— 首条可能只是「能解开」（exchange 根本没用它）。
            // 因此这里必须按**完整可用性**挑选，否则槽位会搬进写侧目录里缺私钥的
            // 同 ID 条目：「写得进、客户端下次续期签不了」（评审 P2，2026-12-11 复核）。
            let (key, value, _) = local_devices
                .iter()
                .find(|(key, value, _)| key == &wanted && usable_device_entry(variant, key, value))
                .ok_or_else(|| {
                    format!(
                        "本次续期使用的设备（{}）在本机候选目录里没有完整可签名的条目（空值、解不开或缺私钥），无法构造可续期的槽位",
                        super::store::mask(used)
                    )
                })?;
            vec![(key.clone(), value.clone())]
        }
        None => {
            // exchange 没带设备凭证（本机有 icube-dc，但取钥失败 / 绑定设备不在本机）：
            // 沿用「写侧目录那一条」的既有回落，并留痕 —— 这条路径拿到的是猜的。
            let mut fallback: Vec<(String, Value)> = local_devices
                .iter()
                .filter(|(key, value, dir)| {
                    dir.as_path() == real_dir.as_path() && usable_device_entry(variant, key, value)
                })
                .map(|(key, value, _)| (key.clone(), value.clone()))
                .collect();
            if fallback.is_empty() {
                if let Some((key, value, _)) = local_devices
                    .iter()
                    .find(|(key, value, _)| usable_device_entry(variant, key, value))
                {
                    fallback.push((key.clone(), value.clone()));
                }
            }
            super::store::append_log(
                &super::paths::checkin_log_file_for(variant),
                &format!(
                    "重建槽位：本次续期未使用设备凭证，设备材料回落本机候选条目（{} 条）",
                    fallback.len()
                ),
            );
            fallback
        }
    };

    // ③ 归属预判（本地，**不做裁决**）：只记下「JWT 声明就是本账号」这个事实。
    //
    // 它唯一的用途是 ⑤ 的兜底：`GetUserInfo` 暂时失败时，只有声明已证明归属才敢写回。
    // **不**在这里直接拒绝 —— 命中 uid 融合的账号有两个 uid（`OldUID` 是槽位 uid、
    // `Result.UserID` 是新 uid），JWT 声明落在哪一侧没有可靠结论，拿它当硬判据会把
    // 正常账号挡在「请重新授权」上。真正的裁决统一交给 ④（`parse_user_info` 已按
    // `OldUID` 归一）。
    let claim_proven = super::jwt::parse(&token).user_id.as_deref() == Some(uid);

    // ④ 权威归属校验：`GetUserInfo` 是拿**新 token** 问出来的，返回的 uid 就是它的主人。
    //    `parse_user_info` 已按 `OldUID` 归一 —— 命中 uid 融合的账号比对的是槽位 uid。
    let user_info = fetch_user_info(api_host, &token, &meta.app_version).await;
    let ownership_confirmed = match &user_info {
        Ok(user) if user.user_id != uid => {
            return Err(format!(
                "GetUserInfo 返回的账号（{}）与槽位（{uid}）不一致，已中止且未写回任何凭据",
                user.user_id
            ));
        }
        Ok(_) => true,
        Err(_) => false,
    };

    // ⑤ 轮换结果写回账号库（事务内 + 读取时指纹；失败即中止，
    //    避免「手里是新 token、库里是旧 token」）。
    //
    //    写回门槛是「归属已被证明」，而不是「流程走到了这一步」：
    //    - `GetUserInfo` 确认 ⇒ 写；
    //    - `GetUserInfo` 暂时失败、但 JWT 声明已是本账号 ⇒ 也写：这次轮换若丢弃，
    //      账号就拿着已作废的 refresh token，下一次续期必然失败（用户看到「又掉线」）；
    //    - 两者都证明不了 ⇒ **不写**，宁可让用户重新授权，也不把 B 的凭据写进 A。
    if may_write_back(claim_proven, ownership_confirmed) {
        let wrote = super::account::apply_refreshed_tokens_for(
            variant,
            uid,
            &exchanged.jwt,
            rotated.clone(),
            device_id.as_deref(),
            Some(&expected_store),
            exchanged.refresh_expires_at,
            Some((old_jwt_raw.as_str(), Some(refresh))),
        )?;
        if !wrote {
            // 并发采纳已推进：本轮的响应作废，直接放弃（调用方重试即可）。
            return Err("续期期间账号库被其他来源推进，已放弃本次重建，请重试".into());
        }
    }
    // 写回后账号库的**那一代**：落盘前必须复核它没被再次推进（否则槽位里会是
    // 一份已被轮换掉的 refresh token）。
    let expected_after = (
        exchanged.jwt.clone(),
        rotated.clone().or_else(|| stored_refresh.clone()),
    );
    let user = user_info.map_err(|error| format!("GetUserInfo 失败（{error}）"))?;

    // ⑥ 构造 + 加密。
    let cn_line = variant.region() == crate::modules::trae::region::TraeRegion::Cn;
    let region = store_region_for(&user.store_country, cn_line);
    let user_tag = default_user_tag(cn_line);
    let refresh_for_plain = rotated.as_deref().unwrap_or(refresh);
    let facts = ExchangeFacts {
        token: &token,
        refresh_token: refresh_for_plain,
        token_expire_at_ms: super::jwt::parse(&token)
            .exp_timestamp
            .map(|seconds| seconds * 1000),
        token_expire_duration_ms: None,
        refresh_expire_at_ms: exchanged.refresh_expires_at.map(|seconds| seconds * 1000),
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    let plain = build_cloudide_plain(facts, &user, Some(user_tag), &region, api_host, now_ms)?;
    let envelope = super::icube::tc_encrypt(&plain.to_string(), super::icube::TcMode::Aes)
        .map_err(|error| format!("加密 cloudide 失败: {error}"))?;

    // ⑦ 组装槽位 `storage.json`：新 cloudide 信封 + ①' 原样搬来的设备身份 / usertag。
    let mut written = Map::new();
    written.insert(
        super::icube::CLOUDIDE_KEY.to_string(),
        Value::String(envelope),
    );
    for (key, value) in usertag_carried.iter().chain(carried_device.iter()) {
        written.insert(key.clone(), value.clone());
    }
    written.insert("iCubeNativeAppStartSetup".to_string(), Value::Bool(true));

    // ⑧' 写盘前复核设备一致性（评审 P2，2026-12-11）：槽位里的设备必须就是本次续期
    //     实际签名的那一台，且条目本身**可用**（非空、能解开、含私钥）—— 只看 ID 或
    //     只看「能解开」都拦不住同 ID 的缺私钥条目。不一致的槽位「能建成功」，却在
    //     客户端下一次续期时才暴露（20403/20405），所以宁可在这里中止。
    if let Some(used) = exchanged.device_id.as_deref() {
        let wanted = format!("{}{used}", super::icube::ICUBE_DC_PREFIX);
        if !written
            .get(&wanted)
            .is_some_and(|value| usable_device_entry(variant, &wanted, value))
        {
            return Err(format!(
                "写盘前复核失败：槽位缺少本次续期实际使用设备（{}）的可用条目，已中止",
                super::store::mask(used)
            ));
        }
    }

    // ⑧ 写盘前自检：用**生产判据**复核自己刚构造的结果。
    //
    // A 步把「客户端认不认这份登录态」拆成 `is_switchable`，但 D 步接线时没有消费点，
    // 它长期只有单测在读 —— 构造侧改了 `account_object` 却没有人拦得住。这里让判据
    // 第一次进入生产路径：判据说不可切换就**不写盘**，比写出一份「启动即重取 / 被判损坏」
    // 的现场便宜得多（09-29 事故的形态）。
    let storage = Value::Object(written);
    ensure_storage_switchable(&storage)?;

    // ⑨ 原子写槽位：**锁 + 租约 + 锁内复核**都在 blocking 池里做。
    //
    //    锁可能被「整目录复制的切换 / 保存」持有数秒，绝不能在异步 worker 上等；
    //    锁内复核见 `persist_rebuilt_slot`（账号是否还在、凭据代次是否还是写回的这一代）。
    let uid_owned = uid.to_string();
    let expected = expected_after;
    let slot = tokio::task::spawn_blocking(move || {
        persist_rebuilt_slot(variant, &uid_owned, storage, &expected)
    })
    .await
    .map_err(|error| format!("重建写盘任务失败: {error}"))??;

    Ok(json!({
        "uid": uid,
        "slot": slot.to_string_lossy(),
        "variant": variant.as_str(),
        "storeRegion": region.region,
        "userTag": user_tag,
        "refreshRotated": rotated.is_some(),
        "tokenExpiresAt": plain["expiredAt"],
    }))
}

/// 本机**全部候选目录**里的 `icube-dc` 设备条目：`(key, value, 所在目录)`。
///
/// `primary_dir` / `primary_object` 是写侧目录（[`super::platform::detect_data_dir_for`]）
/// 已读出的那份，排在首位；其余候选目录按活跃度降序补在后面。
///
/// 存在的理由（评审 P2，2026-12-11）：同一变体可能有多个候选目录（TraeWork 遗留
/// 程序位），各自装着**不同设备**。重建槽位必须挑选 exchange **实际使用**的那一台，
/// 不能想当然拿首个目录的 —— 否则槽位与续期材料不是同一台设备，客户端下次续期
/// 会被上游判 20403/20405。
fn local_device_entries(
    variant: TraeVariant,
    primary_dir: &std::path::Path,
    primary_object: &Value,
) -> Vec<(String, Value, std::path::PathBuf)> {
    let mut out: Vec<(String, Value, std::path::PathBuf)> = Vec::new();
    let mut push_from = |dir: &std::path::Path, object: &Value| {
        if let Some(map) = object.as_object() {
            for (key, value) in map {
                if key.starts_with(super::icube::ICUBE_DC_PREFIX) {
                    out.push((key.clone(), value.clone(), dir.to_path_buf()));
                }
            }
        }
    };
    push_from(primary_dir, primary_object);
    for dir in super::platform::data_dirs_by_activity_for(variant) {
        if dir.as_path() == primary_dir {
            continue;
        }
        let path = super::icube::storage_path_in_dir(&dir);
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(object) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        push_from(&dir, &object);
    }
    out
}

/// 设备条目能否用于续期签名：`icube-dc` 键 + 能解开 + 明文含完整设备凭据。
///
/// 判据直接复用 [`super::icube::device_entry_is_signable`]（与 exchange 取钥同一套
/// 解析），**不**在这里另写「能解开就算可用」：同一 `deviceId` 下写侧目录的条目可能
/// 只剩公钥，而 exchange 按活跃度取到的是另一目录里带私钥的那条 —— 只看「能解开」
/// 会把缺私钥的条目搬进槽位，写盘检查也拦不住（评审 P2，2026-12-11 复核）。
fn usable_device_entry(variant: TraeVariant, key: &str, value: &Value) -> bool {
    super::icube::device_entry_is_signable(variant, key, value)
}

/// 轮换后的凭据是否允许写回账号库。
///
/// 门槛是「归属已被证明」，不是「流程走到了这一步」。两条证据任一成立即可：
/// `GetUserInfo` 的权威确认（`ownership_confirmed`），或 JWT 声明已把 uid 钉死
/// （`claim_proven`）。两者都证明不了 ⇒ 拒绝写回，宁可让用户重新授权，
/// 也不把 B 的凭据写进 A 的记录（评审 P1，2026-12-10）。
fn may_write_back(claim_proven: bool, ownership_confirmed: bool) -> bool {
    claim_proven || ownership_confirmed
}

/// 写盘前自检：构造结果必须是客户端**接受**的结构（不是「看起来完整」）。
///
/// 与 `profile::client_login_state_of` 共用判据，因此构造侧改字段、判据侧改口径，
/// 都会让本函数的单测先红。**不要**在这里换成旧口径 `is_complete`：重建现场永远
/// 没有 `iCubeServerData`，那是「能否回灌」的判据，不是「客户端认不认」的判据。
fn ensure_storage_switchable(storage: &Value) -> Result<(), String> {
    let state = super::profile::client_login_state_of(storage);
    if state.is_switchable() {
        return Ok(());
    }
    let reason = state
        .blocker()
        .map(|blocker| blocker.describe())
        .unwrap_or_else(|| "未知原因".to_string());
    Err(format!(
        "构造出的登录态会被客户端判为不可切换（{reason}），已中止写盘"
    ))
}

/// 把构造好的 `storage.json` 原子写成一个快照槽位（只增不改）。
///
/// ## 四层纪律（评审 P2，2026-12-10）
///
/// 1. **进程内互斥 + 跨进程租约**：与切换 / 保存 / 采纳同一套顺序（先
///    `profile::profile_op_lock`、再 `profile_lease::try_acquire`）。网络等待
///    （exchange / GetUserInfo）可覆盖数秒到数十秒，期间用户可能删除账号、另一条
///    路径正在保存同一份登录态 —— 没有互斥时重建会把**含凭据的孤儿槽位**写回已删除
///    账号的目录，并发保存还会互相清掉对方的 `.staging`。
/// 2. **锁内复核**：账号仍在库中、凭据代次仍是写回的那一代。代次被推进说明手里这份
///    refresh token 已被轮换作废，写进槽位只会得到一份「启动即掉线」的登录态。
/// 3. **提交后复核**：删除是软删除、不持本锁，`复核 2 → rename` 之间仍有窗口；
///    rename 之后再查一次账号，已删除就撤掉刚写的槽位。读失败时保留（不误删）。
/// 4. **staging → rename**：任何一步失败都不留半个槽位，也绝不覆盖已存在的槽位
///    （既有的可用登录态比「新构造的」更可信）。
///
/// `expected_store` = 本函数写入方**刚写回账号库的那一代**（`(jwt, refresh_token)`，
/// 与事务内比较口径一致：字面相等）。
fn persist_rebuilt_slot(
    variant: TraeVariant,
    uid: &str,
    storage: Value,
    expected_store: &(String, Option<String>),
) -> Result<std::path::PathBuf, String> {
    if !crate::modules::trae::paths::safe_slot_name(uid) {
        return Err(format!("非法的账号 ID: {uid}"));
    }
    // 顺序固定：先进程锁、再租约（与 profile 侧全部写路径一致，避免两个进程互等）。
    let _guard = super::profile::profile_op_lock();
    let _lease = match super::profile_lease::try_acquire(variant, "rebuild_snapshot")? {
        Some(lease) => lease,
        None => return Err("另一个进程正在操作登录态（切换 / 保存），请稍后重试".into()),
    };
    // 复核①：账号仍在库中（期间可能被删除 / 永久清理）。
    // 用**严格读**：账号库损坏时不能当成「账号没了」—— 那会把一次可修复的读失败
    // 报成「已被删除」，让用户以为记录丢了。
    let accounts = super::account::load_accounts_checked_for(variant)?;
    let record = accounts
        .accounts
        .iter()
        .find(|record| super::account::resolve_user_id(record) == uid)
        .ok_or_else(|| "重建期间账号已被删除，已放弃写入槽位".to_string())?;
    // 复核②：凭据代次未推进。
    if record.jwt != expected_store.0 || record.refresh_token != expected_store.1 {
        return Err(
            "重建期间账号凭据已被其他来源更新（续期 / 重新授权），已放弃本次重建，请重试".into(),
        );
    }
    let target = write_rebuilt_slot_locked(variant, uid, storage)?;
    // 复核③（**提交之后**，评审 P2，2026-12-10）：删除是**软删除**、只改账号库、
    // 不持本锁（`account::delete_for`），所以「复核① → rename」之间仍有窗口。
    // 这里在 rename 之后再确认一次；账号确实不在了就撤掉刚写的槽位。
    if let Err(error) = ensure_account_still_present(variant, uid) {
        let _ = std::fs::remove_dir_all(&target);
        return Err(error);
    }
    Ok(target)
}

/// 提交后复核：账号是否仍在库中。
///
/// 只有「确认不存在」才报错；**读失败返回 `Ok`** —— 读失败不等于账号被删，
/// 误删一份可用材料比留下一个孤儿槽位更糟。
pub(crate) fn ensure_account_still_present(variant: TraeVariant, uid: &str) -> Result<(), String> {
    match super::account::load_accounts_checked_for(variant) {
        Ok(accounts) => {
            if accounts
                .accounts
                .iter()
                .any(|record| super::account::resolve_user_id(record) == uid)
            {
                Ok(())
            } else {
                Err("重建期间账号已被删除，已撤销刚写入的槽位".into())
            }
        }
        Err(_) => Ok(()),
    }
}

/// [`persist_rebuilt_slot`] 的**无锁实现**：调用方必须已持有进程锁与跨进程租约。
fn write_rebuilt_slot_locked(
    variant: TraeVariant,
    uid: &str,
    storage: Value,
) -> Result<std::path::PathBuf, String> {
    if !crate::modules::trae::paths::safe_slot_name(uid) {
        return Err(format!("非法的账号 ID: {uid}"));
    }
    let target = crate::modules::trae::paths::profile_dir_for(variant, uid)
        .ok_or_else(|| format!("非法的账号 ID: {uid}"))?;
    if target.is_dir() {
        return Err(format!("{uid} 已有登录态快照，已拒绝覆盖"));
    }
    let work_dir = super::profile::snapshot_work_dir_for(variant.region());
    std::fs::create_dir_all(&work_dir).map_err(|error| format!("创建快照暂存目录失败: {error}"))?;
    let staging = work_dir.join(format!("{uid}-{}.staging", uuid::Uuid::new_v4().simple()));
    let _ = std::fs::remove_dir_all(&staging);

    let write = || -> Result<(), String> {
        let global = staging.join("User").join("globalStorage");
        std::fs::create_dir_all(&global).map_err(|error| format!("创建槽位目录失败: {error}"))?;
        std::fs::write(global.join("storage.json"), storage.to_string())
            .map_err(|error| format!("写 storage.json 失败: {error}"))?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("创建快照根目录失败: {error}"))?;
        }
        std::fs::rename(&staging, &target).map_err(|error| format!("换入槽位失败: {error}"))
    };
    write().inspect_err(|_| {
        let _ = std::fs::remove_dir_all(&staging);
    })?;
    Ok(target)
}

// -----------------------------------------------------------------------
// D 步：槽位写入与命令层开关
// -----------------------------------------------------------------------

/// 造一条账号库记录（落盘的锁内复核要求账号存在），返回该记录的凭据指纹。
///
/// 仅测试使用：生产路径的账号由授权 / 导入写入，重建只读不造。
#[cfg(test)]
fn seed_account(variant: TraeVariant, uid: &str) -> (String, Option<String>) {
    let jwt = crate::modules::trae::jwt::authorization_header("seed-token");
    let refresh = "seed-refresh-token".to_string();
    let mut file = crate::modules::trae::account::load_accounts_for(variant);
    file.accounts
        .push(crate::modules::trae::account::RawAccount {
            name: uid.to_string(),
            user_id: Some(uid.to_string()),
            jwt: jwt.clone(),
            refresh_token: Some(refresh.clone()),
            added_at: None,
            updated_at: None,
            remark: None,
        });
    crate::modules::trae::account::save_accounts_for(variant, &file).expect("写账号库");
    (jwt, Some(refresh))
}

/// 重建槽位必须是「原子 + 只增不改」：先 staging 再 rename，已存在就拒绝。
///
/// 反例（改坏会红）：直接往 `profiles/<uid>` 写 ⇒ 中途失败留下半个槽位，
/// 后续切换把半个槽位当有效登录态恢复（09-29 那类破坏的同型）。
#[test]
fn rebuilt_slot_is_atomic_and_refuses_to_overwrite() {
    let _env = crate::modules::trae::test_support::TempEnv::empty();
    let variant = TraeVariant::TraeMerged;
    let expected = seed_account(variant, "rebuilt-uid");
    let storage = json!({ "iCubeAuthInfo://icube.cloudide": "x" });

    let slot =
        persist_rebuilt_slot(variant, "rebuilt-uid", storage.clone(), &expected).expect("首次写入");
    assert!(
        slot.join("User")
            .join("globalStorage")
            .join("storage.json")
            .is_file(),
        "storage.json 必须落在槽位里"
    );

    let error = persist_rebuilt_slot(variant, "rebuilt-uid", storage, &expected).unwrap_err();
    assert!(error.contains("已有登录态快照"), "{error}");

    // 非法 uid（路径上跳）必须拒绝，不能写到 profiles/ 之外。
    assert!(persist_rebuilt_slot(variant, "../escape", json!({}), &expected).is_err());
}

/// 落盘前必须复核**账号仍在**：网络等待期间账号被删除 ⇒ 拒绝写槽位。
///
/// 反例（改坏会红）：只信进入重建时读到的那份账号快照 ⇒ 在已删除账号的目录里
/// 留下一个含凭据的孤儿槽位（删除路径已清理过它，重建又把它写回来）。
#[test]
fn rebuilt_slot_refuses_after_the_account_is_deleted() {
    let _env = crate::modules::trae::test_support::TempEnv::empty();
    let variant = TraeVariant::TraeMerged;
    let expected = seed_account(variant, "gone-uid");

    // 模拟「重建期间的删除」：账号库清空，槽位目录也已被清理。
    crate::modules::trae::account::save_accounts_for(variant, &Default::default())
        .expect("清空账号库");

    let error = persist_rebuilt_slot(variant, "gone-uid", json!({}), &expected).unwrap_err();
    assert!(error.contains("已被删除"), "{error}");
    assert!(
        !crate::modules::trae::paths::profile_dir_for(variant, "gone-uid")
            .expect("合法 uid")
            .exists(),
        "拒绝时必须不留槽位"
    );
}

/// 提交后复核：`rename` 之后账号才被删除 ⇒ 判据必须报「已被删除」。
///
/// 组合路径（persist 内自动撤销）依赖「rename 与复核之间删除账号」的时序，单线程
/// 无法稳定复现；这里钉住判据本身，撤销动作在 `persist_rebuilt_slot` 的调用点执行。
/// 组合路径由真机脚本覆盖（见 `CLIENTLESS-AUTH-PLAN.md` §2.1 的复审修复记录）。
#[test]
fn post_commit_check_detects_account_deleted_after_write() {
    let _env = crate::modules::trae::test_support::TempEnv::empty();
    let variant = TraeVariant::TraeMerged;
    let uid = "post-commit-uid";
    let expected = seed_account(variant, uid);
    let slot = persist_rebuilt_slot(
        variant,
        uid,
        json!({ "iCubeAuthInfo://icube.cloudide": "x" }),
        &expected,
    )
    .expect("首次写入");

    assert!(
        ensure_account_still_present(variant, uid).is_ok(),
        "账号仍在库时必须放行"
    );

    crate::modules::trae::account::delete_for(variant, uid, false).expect("软删除");
    let error = ensure_account_still_present(variant, uid).expect_err("删除后必须报错");
    assert!(error.contains("已被删除"), "{error}");
    assert!(slot.is_dir(), "判据只负责报错，撤销由 persist 完成");
}

/// 落盘前必须复核**凭据代次**：期间被续期 / 重新授权推进 ⇒ 拒绝写槽位。
///
/// 反例（改坏会红）：写进槽位的 refresh token 已被上游轮换掉 ⇒ 客户端启动时
/// 显示该账号、一续期就掉线（比「没有快照」更难排查）。
#[test]
fn rebuilt_slot_refuses_when_credentials_moved_on() {
    let _env = crate::modules::trae::test_support::TempEnv::empty();
    let variant = TraeVariant::TraeMerged;
    let expected = seed_account(variant, "rotated-uid");

    // 模拟「网络等待期间另一条路径把凭据推进了一代」。
    let mut file = crate::modules::trae::account::load_accounts_for(variant);
    let record = file
        .accounts
        .iter_mut()
        .find(|record| record.user_id.as_deref() == Some("rotated-uid"))
        .expect("种子账号");
    record.jwt = crate::modules::trae::jwt::authorization_header("newer-token");
    record.refresh_token = Some("newer-refresh-token".into());
    crate::modules::trae::account::save_accounts_for(variant, &file).expect("推进账号库");

    let error = persist_rebuilt_slot(variant, "rotated-uid", json!({}), &expected).unwrap_err();
    assert!(error.contains("凭据已被其他来源更新"), "{error}");
    assert!(
        !crate::modules::trae::paths::profile_dir_for(variant, "rotated-uid")
            .expect("合法 uid")
            .exists(),
        "拒绝时必须不留槽位"
    );
}

/// 命令层的两个判据必须同源：`missing_snapshot_for` 与 `wants_missing_snapshot_rebuild`。
#[test]
fn missing_snapshot_flag_and_probe_agree() {
    use crate::modules::trae::handlers;
    let _env = crate::modules::trae::test_support::TempEnv::empty();
    let variant = TraeVariant::TraeMerged;

    assert!(
        handlers::missing_snapshot_for(variant, "no-such-uid"),
        "没槽位就是缺"
    );
    let expected = seed_account(variant, "has-slot");
    persist_rebuilt_slot(variant, "has-slot", json!({}), &expected).expect("写槽位");
    assert!(!handlers::missing_snapshot_for(variant, "has-slot"));

    assert!(
        !handlers::wants_missing_snapshot_rebuild(&json!({})),
        "默认关闭"
    );
    assert!(handlers::wants_missing_snapshot_rebuild(
        &json!({ "rebuildMissingSnapshot": true })
    ));
}

/// 只读：打印引导框此刻看到的 readiness（与前端 `trae_login_readiness` 同一个函数）。
///
/// 运行：`ACC_READY_UID=<uid> cargo test -p buddy-switch-core --lib readiness_probe -- --ignored --nocapture`
///
/// D63 三条边界验收用：`hasSnapshot=false` 且 `clientStateComplete=false` 时，引导框必须
/// 继续等待；两者任一为 true 才会 ready 并在 3 秒后自动继续。
#[ignore = "只读：需 ACC_READY_UID"]
#[test]
fn readiness_probe() {
    let variant = match std::env::var("ACC_READY_VARIANT").as_deref() {
        Ok("trae") => TraeVariant::Trae,
        Ok("work") => TraeVariant::TraeWork,
        Ok("global") => TraeVariant::Global,
        Ok("merged") => TraeVariant::TraeMerged,
        Ok("") | Err(_) => TraeVariant::default(),
        Ok(other) => panic!("未知 ACC_READY_VARIANT={other}（trae|work|global|merged）"),
    };
    let uid = std::env::var("ACC_READY_UID").expect("必须设置 ACC_READY_UID");
    let value = crate::modules::trae::handlers::login_readiness_for(variant, &uid)
        .expect("读取 readiness 失败");
    println!(
        "[ready] {}",
        serde_json::to_string_pretty(&value).unwrap_or_default()
    );
    let flag = |key: &str| value.get(key).and_then(Value::as_bool).unwrap_or(false);
    let verdict = value.get("verdict").and_then(Value::as_str).unwrap_or("?");
    let (snapshot, complete) = (flag("hasSnapshot"), flag("clientStateComplete"));
    println!(
        "[ready] verdict={verdict} hasSnapshot={snapshot} clientStateComplete={complete} → {}",
        if snapshot || complete {
            "引导框会 ready（3 秒后自动继续）"
        } else {
            "引导框会继续等待（不会自动切换）"
        }
    );
}

/// V4 **只读预检**：不联网、不轮换、不写盘，只回答「`v4_refresh_probe` 会不会因前置条件失败」。
///
/// 运行：
/// ```bat
/// set ACC_V4_UID=<uid>
/// set ACC_V4_VARIANT=merged   :: 可选：trae|work|global|merged
/// cargo test -p buddy-switch-core --lib v4_precheck -- --ignored --nocapture
/// ```
///
/// 四项判据（任一 FAIL 都会在末尾断言失败并给出处理建议）：
/// 1. 槽位 `cloudide` 可解，且 `refreshToken` 与**账号库同一代**；
/// 2. `refreshExpiredAt` 未过期（过期 ⇒ 探针必然失败，不必白跑真机）；
/// 3. 本机 `icube-dc` 存在，且与账号库 `device_bindings` 一致（不一致 ⇒ 20405）；
/// 4. 客户端是否在运行（仅告警：在运行说明现场可能不是最新，探针前必须退出）。
///
/// 为什么先做这一步：探针会轮换 refresh 且不可撤销。预检把「关客户端 → 跑 → 失败 →
/// 重新授权」这条代价高昂的路径，压缩成一次零风险的读取。
#[ignore = "只读预检：需 ACC_V4_UID；不联网、不轮换、不写盘"]
#[test]
fn v4_precheck() {
    use crate::modules::trae::account;
    use crate::modules::trae::icube;
    use crate::modules::trae::paths;
    use crate::modules::trae::platform;

    let variant = match std::env::var("ACC_V4_VARIANT").as_deref() {
        Ok("trae") => TraeVariant::Trae,
        Ok("work") => TraeVariant::TraeWork,
        Ok("global") => TraeVariant::Global,
        Ok("merged") => TraeVariant::TraeMerged,
        Ok("") | Err(_) => TraeVariant::default(),
        Ok(other) => panic!("未知 ACC_V4_VARIANT={other}（trae|work|global|merged）"),
    };
    let uid = std::env::var("ACC_V4_UID").expect("必须设置 ACC_V4_UID");
    let mut failures: Vec<String> = Vec::new();

    // ① 槽位与 cloudide 明文
    let slot = paths::profile_dir_for(variant, &uid).expect("非法 uid");
    let storage_path = icube::storage_path_in_dir(&slot);
    let plain = match std::fs::read_to_string(&storage_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|object| {
            object
                .get(icube::CLOUDIDE_KEY)
                .and_then(Value::as_str)
                .map(str::to_string)
        }) {
        Some(envelope) => {
            println!("[v4-precheck] 槽位: {}", slot.display());
            match icube::tc_decrypt(&envelope, icube::TcMode::Aes)
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            {
                Some(plain) => plain,
                None => {
                    failures.push("槽位 cloudide 解不开".into());
                    Value::Null
                }
            }
        }
        None => {
            failures.push(format!(
                "槽位不存在或缺 cloudide: {}",
                storage_path.display()
            ));
            Value::Null
        }
    };
    let slot_refresh = plain.get("refreshToken").and_then(Value::as_str);
    if slot_refresh.is_none() && !plain.is_null() {
        failures.push("cloudide 缺 refreshToken".into());
    }

    // ② 与账号库同代；③ 设备绑定（一起读一次账号库）
    let accounts = account::load_accounts_for(variant);
    match accounts
        .accounts
        .iter()
        .find(|record| account::resolve_user_id(record) == uid)
    {
        None => failures.push("账号不在账号库".into()),
        Some(record) => match (slot_refresh, record.refresh_token.as_deref()) {
            (Some(slot_token), Some(account_token)) if slot_token == account_token => {
                println!("[v4-precheck] 槽位与账号库同代: PASS");
            }
            (Some(_), Some(_)) => failures
                .push("槽位与账号库不是同一代 refresh：先切到该账号一次，让代次闸门对齐".into()),
            (_, None) => failures.push("账号库没有 refresh_token：只能重新授权".into()),
            (None, _) => {}
        },
    }

    // ②' refresh 剩余有效期
    match plain
        .get("refreshExpiredAt")
        .and_then(Value::as_str)
        .and_then(iso_to_ms)
    {
        None => failures.push("cloudide 缺 refreshExpiredAt（无法判断是否过期）".into()),
        Some(ms) => {
            let left_ms = ms - Utc::now().timestamp_millis();
            let when = iso_ms(ms);
            if left_ms <= 0 {
                failures.push(format!("refresh 已于 {when} 过期：探针必然失败"));
            } else {
                println!(
                    "[v4-precheck] refresh 剩余: {:.1} 小时（到期 {when}）",
                    left_ms as f64 / 3_600_000.0
                );
            }
        }
    }

    // ②'' access token 剩余（只报告）：客户端按 `expiredAt` 排续期，这个值决定
    // V4 的自然到期窗口；与 D 步记录的 `tokenExpiresAt` 对得上才说明槽位没被旧值污染。
    if let Some(ms) = plain
        .get("expiredAt")
        .and_then(Value::as_str)
        .and_then(iso_to_ms)
    {
        println!(
            "[v4-precheck] access token 剩余: {:.1} 小时（到期 {}）",
            (ms - Utc::now().timestamp_millis()) as f64 / 3_600_000.0,
            iso_ms(ms)
        );
    }

    // ③' 本机设备身份与账号库绑定
    match icube::device_identity_for(variant) {
        Err(error) => failures.push(format!(
            "本机取不到 icube-dc 设备身份（{}）：先启动一次客户端",
            error.user_message(variant)
        )),
        Ok(identity) => match accounts.device_bindings.get(&uid) {
            None => println!(
                "[v4-precheck] 设备身份: {}（账号库无绑定，续期回落活跃目录）",
                identity.device_id
            ),
            Some(device_id) if device_id == &identity.device_id => {
                println!(
                    "[v4-precheck] 设备身份: {}，账号库绑定: 一致",
                    identity.device_id
                );
            }
            Some(device_id) => failures.push(format!(
                "账号库绑定的 deviceId（{device_id}）与本机信封（{}）不一致：续期会 20405，需重新授权",
                identity.device_id
            )),
        },
    }

    // ④ 客户端运行状态（只告警）
    if platform::is_running_for(variant) {
        println!("[v4-precheck] 客户端正在运行：槽位可能不是最新；探针前必须完全退出");
    } else {
        println!("[v4-precheck] 客户端未运行: PASS");
    }

    assert!(
        failures.is_empty(),
        "V4 预检未通过：\n- {}",
        failures.join("\n- ")
    );
    println!("[v4-precheck] 结论: 可以运行 v4_refresh_probe");
}

/// V4：验证「客户端持有登录态时，续期权归客户端」——本工具**不会**抢轮换。
///
/// ## 为什么不能主动验证「到期后能续」
///
/// 原计划是用槽位 refresh 主动 exchange 一次。实际运行时生产路径返回
/// `JwtRefreshSource::ClientOwned`：`credential_sync::live_credential_for` 发现客户端
/// 实时目录里登录着同一个 uid，于是**直接让位**（与 WorkBuddy 的 D57 同一条纪律）——
/// 两边同时轮换 refresh token 会让后手的那个被判「已轮换」，整条会话一起掉。
///
/// 因此**主动轮换在当前设计下不可行**，V4 的真实验证只能等客户端自然到期
/// （当前槽位 access token 到期 `2026-12-24T04:01:40Z`），看它自己续期后是否仍可用。
/// 本探针留下的是**前置纪律**的回归：让位必须发生，且不得改写凭据。
///
/// ## 只读（2026-12-11 复核）
///
/// 本探针**不调用** `refresh_jwt_forced_for`：那条路径会先
/// `adopt_newest_available_for`（客户端凭据更新时**写账号库**），再返回
/// `ClientOwned`；既不是只读，也会让「账号库未变」的断言误报失败。这里改用生产
/// 路径同一判据 [`account::live_session_owns`] 验证让位，不联网、不采纳、不写盘。
///
/// 运行：`ACC_V4_UID=<uid> cargo test -p buddy-switch-core --lib v4_refresh_probe -- --ignored --nocapture`
///
/// 失败含义：`live_session_owns` 为 false 说明客户端现场已不属于该账号（例如槽位
/// 来自导入、客户端未登录），此时本断言不再适用，需要重新判断 V4 的验证方式，
/// 而不是修探针。
#[ignore = "只读：验证 ClientOwned 让位；需 ACC_V4_UID"]
#[tokio::test]
async fn v4_refresh_probe() {
    use crate::modules::trae::account;
    use crate::modules::trae::credential_sync;
    use crate::modules::trae::icube;
    use crate::modules::trae::paths;
    use crate::modules::trae::platform;

    let variant = match std::env::var("ACC_V4_VARIANT").as_deref() {
        Ok("trae") => TraeVariant::Trae,
        Ok("work") => TraeVariant::TraeWork,
        Ok("global") => TraeVariant::Global,
        Ok("merged") => TraeVariant::TraeMerged,
        Ok("") | Err(_) => TraeVariant::default(),
        Ok(other) => panic!("未知 ACC_V4_VARIANT={other}（trae|work|global|merged）"),
    };
    let uid = std::env::var("ACC_V4_UID").expect("必须设置 ACC_V4_UID");
    assert!(
        !platform::is_running_for(variant),
        "请先完全退出客户端再运行（本探针只读，但要求现场稳定）"
    );

    let slot = paths::profile_dir_for(variant, &uid).expect("非法 uid");
    let storage_path = icube::storage_path_in_dir(&slot);
    let object: Value = serde_json::from_str(
        &std::fs::read_to_string(&storage_path)
            .unwrap_or_else(|error| panic!("读槽位 {} 失败: {error}", storage_path.display())),
    )
    .expect("槽位 storage.json 不是 JSON");
    let envelope = object
        .get(icube::CLOUDIDE_KEY)
        .and_then(Value::as_str)
        .expect("槽位里没有 cloudide：先完成一次重建或切换");
    let plain: Value = serde_json::from_str(
        &icube::tc_decrypt(envelope, icube::TcMode::Aes).expect("槽位 cloudide 解不开"),
    )
    .expect("槽位 cloudide 明文不是 JSON");
    let slot_refresh = plain
        .get("refreshToken")
        .and_then(Value::as_str)
        .expect("cloudide 缺 refreshToken")
        .to_string();
    let before_jwt = plain
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    assert!(
        !before_jwt.is_empty(),
        "槽位 cloudide 缺 token：不是一份可用现场"
    );

    let account_before = account::find_for(variant, &uid).expect("账号不在账号库");
    assert_eq!(
        account_before.refresh_token.as_deref(),
        Some(slot_refresh.as_str()),
        "槽位与账号库不是同一代凭据：先切到该账号一次，让代次闸门对齐"
    );

    // ★ 只读探针的现场归属检查（评审 P2，2026-12-11 复核）。
    //
    // 这里**不调用** `refresh_jwt_forced_for`：它会先采纳客户端较新的凭据（写账号库），
    // 再返回 ClientOwned；既不是只读，也会让下面「账号库未变」的断言误报失败。
    // 改用生产路径同一判据 `account::live_session_owns`（只读）验证让位纪律。
    let live = credential_sync::live_credential_for(variant);
    assert_eq!(
        live.as_ref().map(|live| live.user_id.as_str()),
        Some(uid.as_str()),
        "客户端现场登录的不是该账号：本探针只读，拒绝在错账号现场续期；\
         请先在客户端登录该账号并完全退出"
    );
    assert!(
        account::live_session_owns(variant, &uid),
        "客户端现场登录着该账号时必须让位；若为 false，说明现场已不属于该账号，\
         请重新判断 V4 的验证方式（见 §2.1「V4 主动探针」）"
    );
    // 只读探针不得改写账号库：判据与生产同源，但不采纳、不轮换、不写盘。
    let account_after = account::find_for(variant, &uid).expect("只读检查后账号消失");
    assert_eq!(
        account_after.jwt, account_before.jwt,
        "只读探针不得改写账号库 JWT"
    );
    assert_eq!(
        account_after.refresh_token, account_before.refresh_token,
        "只读探针不得轮换或改写 refresh token"
    );
    println!("[v4] PASS 客户端持有登录态：续期权归客户端（只读判定，未联网、未轮换）");
    println!("[v4] 结论：V4 无法用工具主动验证；真实到期验证等 access token 到期（§2.1）");
}

/// A→B→A 三连切（手动）：验证重建出的槽位在跨账号切换时不会被代次闸门挡住。
///
/// 运行：
/// ```bat
/// set ACC_ABC_UIDS=<uidA>,<uidB>
/// cargo test -p buddy-switch-core --lib abc_switch_probe -- --ignored --nocapture
/// ```
///
/// 前置：客户端已退出；两个账号**都有**可用槽位（各跑一次重建 / 保存登录态）。
/// 断言：每次 `switch_account` 成功，且 `credential` 步骤不出现 `fail`；最终现场回到 A。
/// 切换用 `launch=false`，不启动客户端 —— 跑完由人启动确认。
#[ignore = "会改写真实客户端登录态：确认客户端已退出后手动运行"]
#[tokio::test]
async fn abc_switch_probe() {
    use crate::modules::trae::platform;
    use crate::modules::trae::profile;

    let variant = match std::env::var("ACC_ABC_VARIANT").as_deref() {
        Ok("trae") => TraeVariant::Trae,
        Ok("work") => TraeVariant::TraeWork,
        Ok("global") => TraeVariant::Global,
        Ok("merged") => TraeVariant::TraeMerged,
        Ok("") | Err(_) => TraeVariant::default(),
        Ok(other) => panic!("未知 ACC_ABC_VARIANT={other}（trae|work|global|merged）"),
    };
    let raw = std::env::var("ACC_ABC_UIDS").expect("必须设置 ACC_ABC_UIDS=<uidA>,<uidB>");
    let uids: Vec<String> = raw
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect();
    assert_eq!(uids.len(), 2, "ACC_ABC_UIDS 必须是两个 uid");
    assert!(
        !platform::is_running_for(variant),
        "请先完全退出客户端：三连切会改写真实登录态"
    );

    for (round, uid) in [&uids[0], &uids[1], &uids[0]].iter().enumerate() {
        let options = profile::SwitchOptions {
            user_id: (*uid).clone(),
            launch: false,
            variant,
            ..Default::default()
        };
        let outcome = profile::switch_account(&options, |step| {
            println!(
                "[abc {}] {} {} {}",
                round + 1,
                step.stage,
                step.status,
                step.message
            );
        });
        assert!(
            outcome.success,
            "第 {} 次切到 {uid} 失败: {}",
            round + 1,
            outcome.error.as_deref().unwrap_or_default()
        );
        let gate_failed = outcome
            .steps
            .iter()
            .any(|step| step.stage == "credential" && step.status == "fail");
        assert!(!gate_failed, "第 {} 次切换的代次闸门判 fail", round + 1);
    }

    let (live_uid, complete) = profile::live_snapshot_state_for(variant);
    assert_eq!(
        live_uid.as_deref(),
        Some(uids[0].as_str()),
        "三连切后现场应回到 A"
    );
    println!("[abc] PASS 三连切完成，最终现场 uid={live_uid:?} complete={complete}");
}

/// D 步端到端（手动）：重建槽位 → 走既有 `switch_account`（默认不启动客户端）。
///
/// 运行：`ACC_D_STEP_UID=<uid> cargo test -p buddy-switch-core --lib d_step_materialize_and_switch -- --ignored --nocapture`
///
/// 前置：客户端已退出；目标账号**没有**槽位（否则 `materialize` 按「只增不改」拒绝）。
#[tokio::test]
#[ignore = "会重建槽位并改写真实客户端登录态：确认客户端已退出后手动运行"]
async fn d_step_materialize_and_switch() {
    let uid = std::env::var("ACC_D_STEP_UID").expect("必须设置 ACC_D_STEP_UID");
    let variant = TraeVariant::TraeMerged;

    let report = materialize_snapshot_for(variant, &uid)
        .await
        .expect("重建失败（见原因）");
    println!("[d] 重建成功: {report}");

    let options = crate::modules::trae::profile::SwitchOptions {
        user_id: uid.clone(),
        launch: false,
        variant,
        ..Default::default()
    };
    let outcome = crate::modules::trae::profile::switch_account(&options, |step| {
        println!("[d] step {} {}", step.stage, step.message);
    });
    assert!(
        outcome.success,
        "切换失败: {:?}",
        outcome.error.unwrap_or_default()
    );

    let dir =
        crate::modules::trae::platform::detect_data_dir_for(variant).expect("客户端 userData 目录");
    let state = crate::modules::trae::profile::assess_client_login_state(&dir);
    println!(
        "[d] 客户端现场: switchable={} complete={}",
        state.is_switchable(),
        state.is_complete()
    );
    assert!(
        state.is_switchable(),
        "恢复后的现场不可切换: {:?}",
        state.blocker()
    );
}
