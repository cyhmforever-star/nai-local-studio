use async_trait::async_trait;
use nai_studio::{
    db::StudioDb,
    domain::{
        AccountState, CostEstimate, CostLineItem, DenoisingFrame, GeneratedArtifact,
        GenerationRecipe, ModelId, StudioSettings, UsageBatteryState,
    },
    gateway::{FakeNovelAiGateway, GatewayCall, NovelAiGateway},
    vault::{CredentialVault, MemoryCredentialVault},
    StudioCore, StudioError, StudioResult,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{fs, sync::Arc};
use tempfile::tempdir;
use tokio::sync::Notify;

fn setup(
    db: StudioDb,
) -> (
    StudioCore,
    Arc<MemoryCredentialVault>,
    Arc<FakeNovelAiGateway>,
) {
    let vault = Arc::new(MemoryCredentialVault::default());
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = StudioCore::new(db, vault.clone(), gateway.clone()).unwrap();
    (core, vault, gateway)
}

fn subscription(tier: u32) -> Value {
    json!({
        "tier": tier, "active": true, "expiresAt": 4102444800_i64, "accountType": 0,
        "perks": {"unlimitedMaxPriority": true, "contextTokens": 28672},
        "trainingStepsLeft": {"fixedTrainingStepsLeft": 591, "purchasedTrainingSteps": 29},
        "usage": {"percent": 68, "purchasedPercent": 10, "isNegative": false, "timeUntilNextPercent": 180},
        "paymentProcessorData": {"privateField": "not-for-ipc"}
    })
}

#[tokio::test]
async fn secrets_only_reach_the_vault_and_never_sqlite_or_ipc() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let (core, vault, gateway) = setup(StudioDb::open(&path).unwrap());
    let secret = format!("pst-{}", uuid::Uuid::new_v4());
    assert_eq!(
        core.refresh_account_state().await,
        Err(StudioError::MissingToken)
    );
    assert!(gateway.calls().is_empty());

    let status = core.save_api_token(&secret).unwrap();
    assert_eq!(vault.get_token().unwrap().as_deref(), Some(secret.as_str()));
    assert_eq!(
        serde_json::to_value(status).unwrap(),
        json!({"hasToken": true, "maskedToken": "pst-••••"})
    );
    // Even if a server reflects a secret in an unexpected field, don't echo it via IPC.
    let mut response = subscription(3);
    response["accountType"] = json!(secret);
    response["perks"]["debug"] = json!(secret);
    gateway.set_subscription(Ok(response));
    core.refresh_account_state().await.unwrap();
    let mut settings = core.settings();
    settings.archive_dir = dir.path().to_str().unwrap().into();
    core.update_settings(settings).unwrap();
    let bootstrap = serde_json::to_string(&core.get_bootstrap_state().unwrap()).unwrap();
    assert!(!bootstrap.contains(&secret));
    assert!(!bootstrap.contains("not-for-ipc"));
    assert_eq!(gateway.calls(), [GatewayCall::FetchAccountState]);

    let conn = Connection::open(&path).unwrap();
    let dump: String = conn
        .query_row(
            "SELECT archive_dir || default_model || anlas_guardrail_enabled || stream_previews
            || request_interval_ms FROM settings",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!dump.contains(&secret));
    let columns = conn
        .prepare("PRAGMA table_info(settings)")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(1))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        columns,
        [
            "id",
            "archive_dir",
            "anlas_guardrail_enabled",
            "default_model",
            "stream_previews",
            "request_interval_ms"
        ]
    );
    drop(conn);
    drop(core);
    assert!(path.metadata().unwrap().len() > 0);
    for file in fs::read_dir(dir.path()).unwrap() {
        let bytes = fs::read(file.unwrap().path()).unwrap();
        assert!(!bytes.windows(secret.len()).any(|w| w == secret.as_bytes()));
    }

    let restarted =
        StudioCore::new(StudioDb::open(&path).unwrap(), vault.clone(), gateway).unwrap();
    let state = restarted.get_bootstrap_state().unwrap();
    assert!(state.token.has_token);
    assert!(state.account.is_none());
    assert!(!restarted.clear_api_token().unwrap().has_token);
    restarted.clear_api_token().unwrap();
    assert!(vault.get_token().unwrap().is_none());
}

#[tokio::test]
async fn external_vault_removal_drops_cached_account_and_disables_refresh() {
    let (core, vault, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("pst-example").unwrap();
    gateway.set_subscription(Ok(subscription(3)));
    core.refresh_account_state().await.unwrap();
    vault.clear_token().unwrap();
    let state = core.get_bootstrap_state().unwrap();
    assert!(!state.token.has_token);
    assert!(state.account.is_none());
    assert!(core.account_state().is_none());
    assert_eq!(
        core.refresh_account_state().await,
        Err(StudioError::MissingToken)
    );
    assert_eq!(gateway.calls(), [GatewayCall::FetchAccountState]);
}

#[tokio::test]
async fn invalid_tokens_and_settings_do_not_replace_known_good_values() {
    let (core, vault, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("  pst-example  ").unwrap();
    gateway.set_subscription(Ok(subscription(3)));
    core.refresh_account_state().await.unwrap();
    for invalid in [
        "",
        "pst-",
        "other-prefix",
        "pst-••••",
        "pst-a\r\nX: b",
        "pst-b ad",
    ] {
        assert_eq!(core.save_api_token(invalid), Err(StudioError::InvalidToken));
    }
    assert_eq!(vault.get_token().unwrap().as_deref(), Some("pst-example"));
    assert!(core.account_state().is_some());
    core.save_api_token("pst-new-example").unwrap();
    assert!(core.account_state().is_none());
    let mut settings = core.settings();
    settings.archive_dir = "pst-example".into();
    assert_eq!(
        core.update_settings(settings),
        Err(StudioError::InvalidArchiveDirectory)
    );
    assert_eq!(core.settings(), StudioSettings::default());
    let mut injected = serde_json::to_value(core.settings()).unwrap();
    injected["token"] = json!("pst-example");
    assert!(serde_json::from_value::<StudioSettings>(injected).is_err());
}

#[tokio::test]
async fn balances_tiers_and_usage_follow_the_subscription_response() {
    let (core, _, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("pst-example").unwrap();
    gateway.set_subscription(Ok(subscription(3)));
    let account = core.refresh_account_state().await.unwrap();
    assert!(account.is_opus && account.active);
    assert_eq!(account.anlas_balance, 620);
    assert_eq!(account.fixed_training_steps_left, 591);
    assert_eq!(account.purchased_training_steps, 29);
    assert_eq!(account.perks.context_tokens, Some(28672));
    assert_eq!(account.usage_battery.available, Some(true));
    assert_eq!(account.usage_battery.percent, Some(68.0));
    assert_eq!(account.usage_battery.purchased_percent, Some(10.0));
    assert_eq!(account.usage_battery.time_until_next_percent, Some(180));
    assert_eq!(core.account_state(), Some(account));

    let mut body = subscription(2);
    body["usage"] = Value::Null;
    gateway.set_subscription(Ok(body));
    let lower = core.refresh_account_state().await.unwrap();
    assert!(!lower.is_opus);
    assert_eq!(lower.usage_battery, UsageBatteryState::default());

    let mut body = subscription(4);
    body["usage"]["isNegative"] = json!(true);
    body["active"] = json!(false);
    body["expiresAt"] = json!(4102444800000_i64);
    gateway.set_subscription(Ok(body.clone()));
    let cancelled = core.refresh_account_state().await.unwrap();
    assert!(cancelled.is_opus);
    assert_eq!(cancelled.expires_at, Some(4102444800));
    assert_eq!(cancelled.usage_battery.available, Some(false));

    body["active"] = json!(true);
    body["expiresAt"] = json!("2000-01-01T00:00:00Z");
    body["usage"] = Value::Null;
    body["perks"]["v5UsageBattery"] = json!({"remaining": 3, "capacity": 12});
    gateway.set_subscription(Ok(body.clone()));
    let expired = core.refresh_account_state().await.unwrap();
    assert!(!expired.is_opus);
    assert_eq!(expired.usage_battery.percent, Some(25.0));
    body["accountType"] = json!("support");
    gateway.set_subscription(Ok(body));
    assert!(core.refresh_account_state().await.unwrap().is_opus);
}

#[tokio::test]
async fn renewal_alone_cannot_prove_paid_through_opus() {
    let (core, _, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("pst-example").unwrap();
    let mut body = subscription(3);
    // 2000-01-01 in milliseconds is still a past date, even below 10^12.
    for expiry in [
        None,
        Some(Value::Null),
        Some(json!(946_684_800_000_i64)),
        Some(json!(chrono::Utc::now().timestamp())),
    ] {
        body.as_object_mut().unwrap().remove("expiresAt");
        if let Some(expiry) = expiry {
            body["expiresAt"] = expiry;
        }
        gateway.set_subscription(Ok(body.clone()));
        let account = core.refresh_account_state().await.unwrap();
        assert!(
            !account.is_opus,
            "unexpected expiry grant: {:?}",
            account.expires_at
        );
        assert!(
            core.estimate_cost(&GenerationRecipe::default())
                .unwrap()
                .total_anlas
                > 0
        );
    }
    for invalid in [json!("not-a-date"), json!(i64::MAX)] {
        body["expiresAt"] = invalid;
        gateway.set_subscription(Ok(body.clone()));
        assert_eq!(
            core.refresh_account_state().await,
            Err(StudioError::InvalidSubscription)
        );
        assert!(core.account_state().is_none());
    }
}

#[tokio::test]
async fn only_verified_v5_usage_can_discount_a_generation() {
    let (core, _, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("pst-example").unwrap();
    let v45 = GenerationRecipe {
        model: ModelId::V45Full,
        ..Default::default()
    };
    for (usage, expected) in [
        (Value::Null, None),
        (json!({"purchasedPercent": 55}), None),
        (json!({"percent": 50, "available": false}), Some(false)),
        (
            json!({"percent": 50, "available": true, "isNegative": true}),
            Some(false),
        ),
        (
            json!({"percent": 50, "isNegative": false, "available": false}),
            Some(false),
        ),
        (json!({"available": true, "depleted": true}), Some(false)),
        (
            json!({"percent": 80, "available": true, "remaining": 0}),
            Some(false),
        ),
        (json!({"percent": -1, "available": true}), Some(false)),
        (json!({"percent": 50, "isNegative": "true"}), None),
        (json!({"percent": 0}), Some(false)),
        // The provider can round a fractional charge down to zero.
        (json!({"percent": 0, "isNegative": false}), Some(true)),
        (json!({"percent": 0, "available": true}), Some(true)),
        (
            json!({"percent": 0, "remaining": 0.2, "capacity": 100}),
            Some(true),
        ),
        (json!({"percentage": 12}), Some(true)),
        (json!({"available": true}), Some(true)),
    ] {
        let mut body = subscription(3);
        body["usage"] = usage.clone();
        gateway.set_subscription(Ok(body));
        let account = core.refresh_account_state().await.unwrap();
        assert_eq!(account.usage_battery.available, expected, "{usage}");
        if let Some(percent) = usage["percent"].as_f64() {
            assert_eq!(account.usage_battery.percent, Some(percent));
        }
        let quote = core.estimate_cost(&GenerationRecipe::default()).unwrap();
        assert_eq!(quote.total_anlas == 0, expected == Some(true), "{usage}");
        assert_eq!(
            quote.allow_paid_spend_token.is_some(),
            expected != Some(true)
        );
        assert_eq!(core.estimate_cost(&v45).unwrap().total_anlas, 0);
    }
}

#[tokio::test]
async fn a_transient_refresh_failure_keeps_a_display_only_snapshot_until_unauthorized() {
    let (core, _, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("pst-example").unwrap();
    gateway.set_subscription(Ok(subscription(3)));
    let before = core.refresh_account_state().await.unwrap();
    assert_eq!(
        core.estimate_cost(&Default::default()).unwrap().total_anlas,
        0
    );
    gateway.set_subscription(Err(StudioError::Network));
    assert_eq!(
        core.refresh_account_state().await,
        Err(StudioError::Network)
    );
    let cached = core.get_bootstrap_state().unwrap().account.unwrap();
    assert_eq!(cached.anlas_balance, before.anlas_balance);
    assert_eq!(serde_json::to_value(cached).unwrap()["stale"], true);
    assert!(core.estimate_cost(&Default::default()).unwrap().total_anlas > 0);
    gateway.set_subscription(Ok(subscription(3)));
    assert_eq!(core.refresh_account_state().await.unwrap(), before);
    gateway.set_subscription(Err(StudioError::Unauthorized));
    assert_eq!(
        core.refresh_account_state().await,
        Err(StudioError::Unauthorized)
    );
    assert!(core.account_state().is_none());
}

#[tokio::test]
async fn failed_refresh_drops_stale_balance_and_never_assumes_free_usage() {
    let (core, _, gateway) = setup(StudioDb::in_memory().unwrap());
    core.save_api_token("pst-example").unwrap();
    let mut body = subscription(3);
    body["usage"] = json!({"percent": 0});
    gateway.set_subscription(Ok(body.clone()));
    assert_eq!(
        core.refresh_account_state()
            .await
            .unwrap()
            .usage_battery
            .available,
        Some(false)
    );
    body["usage"] = json!({"unknown": 1});
    gateway.set_subscription(Ok(body.clone()));
    assert_eq!(
        core.refresh_account_state()
            .await
            .unwrap()
            .usage_battery
            .available,
        None
    );
    body["trainingStepsLeft"]["purchasedTrainingSteps"] = json!(u64::MAX);
    gateway.set_subscription(Ok(body));
    assert_eq!(
        core.refresh_account_state().await,
        Err(StudioError::InvalidSubscription)
    );
    assert!(core.account_state().is_none());
    gateway.set_subscription(Err(StudioError::Unauthorized));
    assert_eq!(
        core.refresh_account_state().await,
        Err(StudioError::Unauthorized)
    );
    assert!(core.account_state().is_none());
}

#[test]
fn exact_schema_tables_and_non_secret_settings_survive_restarts() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let archive = dir.path().join("图库 PNG");
    fs::create_dir(&archive).unwrap();
    let db = StudioDb::open(&path).unwrap();
    let tables = db
        .connection()
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        tables,
        [
            "archived_images",
            "character_cards",
            "queue_archive_jobs",
            "queue_archive_samples",
            "queue_items",
            "queue_retouch",
            "retouch_history",
            "retouch_receipts",
            "settings",
            "snippets",
            "text_presets",
            "vibe_cache",
            "vibe_encode_reservations",
            "wildcards",
            "xy_sweeps"
        ]
    );
    let (core, _, _) = setup(db);
    assert!(core.settings().anlas_guardrail_enabled);
    let settings = StudioSettings {
        archive_dir: archive.to_str().unwrap().into(),
        anlas_guardrail_enabled: false,
        default_model: ModelId::V45Curated,
        stream_previews: false,
        request_interval_ms: 2400,
    };
    core.update_settings(settings.clone()).unwrap();
    drop(core);
    for _ in 0..2 {
        let (core, _, _) = setup(StudioDb::open(&path).unwrap());
        assert_eq!(core.settings(), settings);
    }
    fs::remove_dir(archive).unwrap();
    let (core, _, _) = setup(StudioDb::open(path).unwrap());
    core.update_settings(StudioSettings {
        anlas_guardrail_enabled: true,
        ..settings
    })
    .unwrap();
    assert!(core.settings().anlas_guardrail_enabled);
}

struct DelayedGateway {
    started: Notify,
    finish: Notify,
}

#[async_trait]
impl NovelAiGateway for DelayedGateway {
    async fn fetch_account_state(&self, _: &str) -> StudioResult<AccountState> {
        self.started.notify_one();
        self.finish.notified().await;
        Ok(AccountState::default())
    }
}

#[tokio::test]
async fn clearing_a_token_invalidates_an_in_flight_response() {
    let gateway = Arc::new(DelayedGateway {
        started: Notify::new(),
        finish: Notify::new(),
    });
    let core = Arc::new(
        StudioCore::new(
            StudioDb::in_memory().unwrap(),
            Arc::new(MemoryCredentialVault::default()),
            gateway.clone(),
        )
        .unwrap(),
    );
    core.save_api_token("pst-example").unwrap();
    gateway.finish.notify_one();
    let initial = core.refresh_account_state().await.unwrap();
    gateway.started.notified().await;
    let pending = tokio::spawn({
        let core = core.clone();
        async move { core.refresh_account_state().await }
    });
    gateway.started.notified().await;
    assert_eq!(core.account_state(), Some(initial));
    core.clear_api_token().unwrap();
    gateway.finish.notify_one();
    assert_eq!(pending.await.unwrap(), Err(StudioError::AccountChanged));
    assert!(core.get_bootstrap_state().unwrap().account.is_none());
}

#[test]
fn guardrail_errors_carry_the_full_structured_estimate() {
    let estimate = CostEstimate {
        total_anlas: 5,
        line_items: vec![CostLineItem {
            label: "Precise Reference".into(),
            quantity: 1,
            unit_anlas: 5,
            total_anlas: 5,
        }],
        allow_paid_spend_token: Some("confirmation-id".into()),
    };
    let err = StudioError::GuardrailConfirmationRequired(estimate);
    let value = serde_json::to_value(err).unwrap();
    assert_eq!(value["code"], "GuardrailConfirmationRequired");
    assert_eq!(value["data"]["lineItems"][0]["totalAnlas"], 5);
    assert_eq!(value["data"]["allowPaidSpendToken"], "confirmation-id");
}

#[tokio::test]
async fn fake_gateway_only_replays_configured_fixtures_and_records_no_credentials() {
    let gateway = FakeNovelAiGateway::default();
    let token = "pst-test-only";
    assert!(matches!(
        gateway
            .suggest_tags(token, ModelId::V5Full, false, "sky")
            .await,
        Err(StudioError::MissingFixture("suggest_tags"))
    ));
    let artifact = GeneratedArtifact {
        images: vec![vec![1, 2, 3]],
    };
    gateway.set_generation(Ok((
        vec![DenoisingFrame {
            step: 2,
            total_steps: 3,
            image_base64: "AQID".into(),
        }],
        artifact.clone(),
    )));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let request = json!({"input": "sky", "parameters": {"seed": 42}});
    let actual = gateway
        .generate_image(
            token,
            request.clone(),
            true,
            Arc::new(move |frame| tx.send(frame).unwrap()),
        )
        .await
        .unwrap();
    assert_eq!(actual, artifact);
    assert_eq!(rx.try_recv().unwrap().step, 2);
    assert_eq!(
        gateway.calls()[1],
        GatewayCall::GenerateImage {
            request,
            stream_previews: true
        }
    );
    assert!(!format!("{:?}", gateway.calls()).contains(token));
}
