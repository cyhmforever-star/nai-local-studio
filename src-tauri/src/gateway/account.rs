use crate::{
    domain::{AccountState, AccountType, SubscriptionPerks, UsageBatteryState},
    error::{StudioError, StudioResult},
};
use chrono::DateTime;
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
        // A millisecond timestamp before September 2001 has only 12 digits.
        // Use the upper bound of four-digit RFC 3339 years, not digit count.
        const LAST_SECOND: i64 = 253_402_300_799;
        let seconds = if time > LAST_SECOND {
            time / 1000
        } else {
            time
        };
        return (seconds <= LAST_SECOND)
            .then_some(seconds)
            .ok_or(StudioError::InvalidSubscription);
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
    // A rounded 0% can still be available. A positive gauge or another
    // positive flag must never override an explicit denial or empty balance.
    let flags = [
        usage["isNegative"].as_bool().map(|v| !v),
        usage["available"].as_bool(),
        usage["depleted"].as_bool().map(|v| !v),
        usage.as_bool(),
    ];
    let available = if flags.contains(&Some(false))
        || remaining.is_some_and(|n| n <= 0.0)
        || percent.is_some_and(|n| n < 0.0)
    {
        Some(false)
    } else if ["isNegative", "available", "depleted"]
        .iter()
        .any(|key| !usage[key].is_null() && !usage[key].is_boolean())
    {
        None
    } else if flags.contains(&Some(true)) {
        Some(true)
    } else {
        remaining.or(percent).map(|n| n > 0.0)
    };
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
    let account_type = wire
        .account_type
        .filter(|kind| matches!(kind, AccountType::Code(_)) || kind.grants_opus());
    let mut account = AccountState {
        stale: false,
        tier: wire.tier,
        active: wire.active,
        expires_at,
        account_type,
        perks: wire.perks.unwrap_or_default(),
        is_opus: false,
        fixed_training_steps_left: fixed,
        purchased_training_steps: purchased,
        anlas_balance: fixed
            .checked_add(purchased)
            .ok_or(StudioError::InvalidSubscription)?,
        usage_battery: usage_battery(body),
    };
    account.is_opus = account.qualifies_for_opus();
    Ok(account)
}
