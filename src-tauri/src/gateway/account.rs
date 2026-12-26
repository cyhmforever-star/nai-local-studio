use crate::{
    domain::{AccountState, AccountType, SubscriptionPerks, UsageBatteryState},
    error::{StudioError, StudioResult},
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    tier: u32,
    #[serde(default)]
    active: bool,
    expires_at: Option<Value>,
    account_type: Option<AccountType>,
    training_steps_left: TrainingSteps,
    perks: Option<SubscriptionPerks>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrainingSteps {
    fixed_training_steps_left: u64,
    purchased_training_steps: u64,
}

fn expiry_seconds(value: &Value) -> StudioResult<i64> {
    let raw = value.as_i64().or_else(|| value.as_str()?.parse().ok());
    if let Some(time) = raw {
        return Ok(if time >= 1_000_000_000_000 {
            time / 1000
        } else {
            time
        });
    }
    value
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|time| time.timestamp())
        .ok_or(StudioError::InvalidSubscription)
}

fn usage_battery(body: &Value) -> UsageBatteryState {
    // The image API calls this "usage". Some subscriptions omit it altogether.
    let Some(usage) = ["usage", "v5UsageBattery", "usageBattery", "v5Usage"]
        .iter()
        .find_map(|key| {
            body.get(key)
                .filter(|v| !v.is_null())
                .or_else(|| body["perks"].get(key).filter(|v| !v.is_null()))
        })
    else {
        return UsageBatteryState::default();
    };
    let remaining = usage["remaining"].as_f64();
    let capacity = usage["capacity"].as_f64().or_else(|| usage["max"].as_f64());
    let percent = usage["percent"]
        .as_f64()
        .or_else(|| usage["percentage"].as_f64())
        .or_else(|| usage.as_f64())
        .or_else(|| {
            let total = capacity.filter(|n| *n > 0.0)?;
            let ratio = remaining? / total * 100.0;
            ratio.is_finite().then_some(ratio)
        });
    // isNegative is authoritative even when a fractional charge rounds down to 0%.
    let available = usage["isNegative"]
        .as_bool()
        .map(|negative| !negative)
        .or_else(|| usage["available"].as_bool())
        .or_else(|| usage["depleted"].as_bool().map(|depleted| !depleted))
        .or_else(|| usage.as_bool())
        .or_else(|| remaining.or(percent).map(|n| n > 0.0));
    UsageBatteryState {
        available,
        percent,
        purchased_percent: usage["purchasedPercent"].as_f64(),
        time_until_next_percent: usage["timeUntilNextPercent"].as_u64(),
        remaining,
        capacity,
    }
}

/// Both the live gateway and the fixture adapter go through this decoder.
pub fn parse_subscription(body: &Value) -> StudioResult<AccountState> {
    let wire: Subscription =
        serde_json::from_value(body.clone()).map_err(|_| StudioError::InvalidSubscription)?;
    let expires_at = wire.expires_at.as_ref().map(expiry_seconds).transpose()?;
    let fixed = wire.training_steps_left.fixed_training_steps_left;
    let purchased = wire.training_steps_left.purchased_training_steps;
    // Preserve numeric provider codes without guessing entitlements. Only known
    // role names can grant privileges or pass through this otherwise free-form field.
    let account_type = match wire.account_type {
        Some(AccountType::Named(name)) => match name.to_ascii_lowercase().as_str() {
            "business" | "service" | "support" | "admin" => Some(AccountType::Named(name)),
            _ => None,
        },
        code => code,
    };
    let privileged = matches!(account_type, Some(AccountType::Named(_)));
    // Cancellation disables renewal but leaves paid-through benefits intact.
    let unexpired = expires_at.map_or(wire.active, |end| end > Utc::now().timestamp());
    Ok(AccountState {
        stale: false,
        tier: wire.tier,
        active: wire.active,
        expires_at,
        account_type,
        perks: wire.perks.unwrap_or_default(),
        is_opus: privileged || (wire.tier >= 3 && unexpired),
        fixed_training_steps_left: fixed,
        purchased_training_steps: purchased,
        anlas_balance: fixed
            .checked_add(purchased)
            .ok_or(StudioError::InvalidSubscription)?,
        usage_battery: usage_battery(body),
    })
}
