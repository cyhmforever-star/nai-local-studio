use nai_studio::{
    db::StudioDb,
    domain::{
        CharacterCard, CharacterPosition, CharacterPrompt, EffortMode, GenerationRecipe, ModelId,
        Outfit, Snippet, TextPreset, TextPresetKind, Wildcard,
    },
    gateway::FakeNovelAiGateway,
    library::{apply_snippets_and_wildcards, upsert_snippet, upsert_wildcard},
    protocol::compile_generation_request,
    vault::MemoryCredentialVault,
    StudioCore, StudioError,
};
use rand::{rngs::StdRng, SeedableRng};
use rusqlite::Connection;
use std::sync::Arc;
use tempfile::tempdir;

fn studio(db: StudioDb, gateway: &Arc<FakeNovelAiGateway>) -> StudioCore {
    StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap()
}

fn preset(kind: TextPresetKind) -> TextPreset {
    TextPreset {
        id: String::new(),
        kind,
        name: "  Pastel · 纸片  ".into(),
        prompt: "  1.25::artist:example::, \"sign, two\",\n__sky__, ||night|day||,  ".into(),
        negative_prompt: if kind == TextPresetKind::Artist {
            String::new()
        } else {
            "blur,\nnoise".into()
        },
    }
}

#[test]
fn studio_persists_typed_presets_verbatim_without_token_or_network() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = studio(StudioDb::open(&path).unwrap(), &gateway);
    let mut saved = Vec::new();
    for kind in [
        TextPresetKind::Artist,
        TextPresetKind::Outfit,
        TextPresetKind::Prompt,
    ] {
        let entry = core.upsert_text_preset(preset(kind)).unwrap();
        assert!(!entry.id.is_empty());
        assert_eq!(entry.name, "Pastel · 纸片");
        assert_eq!(entry.prompt, preset(kind).prompt);
        assert_eq!(entry.negative_prompt, preset(kind).negative_prompt);
        saved.push(entry);
    }
    drop(core);
    let core = studio(StudioDb::open(&path).unwrap(), &gateway);
    assert_eq!(core.list_text_presets().unwrap(), saved);
    let mut renamed = saved[0].clone();
    renamed.name = "水彩".into();
    renamed.prompt = "1.2::artist:alpha::, 0.5::artist:beta::".into();
    assert_eq!(core.upsert_text_preset(renamed.clone()).unwrap(), renamed);
    assert_eq!(core.list_text_presets().unwrap().len(), 3);
    core.delete_text_preset(&renamed.id).unwrap();
    assert!(matches!(
        core.upsert_text_preset(renamed),
        Err(StudioError::NotFound(_))
    ));
    assert_eq!(core.list_text_presets().unwrap(), saved[1..]);
    assert!(gateway.calls().is_empty());
}

#[test]
fn invalid_and_conflicting_presets_do_not_change_existing_values() {
    let core = studio(StudioDb::in_memory().unwrap(), &Arc::default());
    let old = core
        .upsert_text_preset(preset(TextPresetKind::Prompt))
        .unwrap();
    for (name, positive, negative) in [
        ("  ", "a", "b"),
        ("空", " , \n", "\t,"),
        ("pastel · 纸片", "changed", ""),
    ] {
        let result = core.upsert_text_preset(TextPreset {
            name: name.into(),
            prompt: positive.into(),
            negative_prompt: negative.into(),
            ..preset(TextPresetKind::Prompt)
        });
        assert!(matches!(result, Err(StudioError::Validation(_))));
    }
    for kind in [TextPresetKind::Artist, TextPresetKind::Outfit] {
        assert!(core
            .upsert_text_preset(TextPreset {
                prompt: String::new(),
                ..preset(kind)
            })
            .is_err());
    }
    assert!(core
        .upsert_text_preset(TextPreset {
            negative_prompt: "uc".into(),
            ..preset(TextPresetKind::Artist)
        })
        .is_err());
    assert!(core
        .upsert_text_preset(TextPreset {
            kind: TextPresetKind::Outfit,
            ..old.clone()
        })
        .is_err());
    assert_eq!(core.list_text_presets().unwrap(), vec![old]);
    assert!(core
        .upsert_text_preset(TextPreset {
            prompt: String::new(),
            name: "仅排除词".into(),
            ..preset(TextPresetKind::Prompt)
        })
        .is_ok());
}

#[test]
fn upgrade_from_v3_preserves_snippet_ids_old_cards_wildcards_and_reservations() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("studio.sqlite");
    let db = StudioDb::open(&path).unwrap();
    let snippet = Snippet {
        id: "old-xy".into(),
        name: "Artist".into(),
        text: "{soft light}".into(),
    };
    upsert_snippet(&db, &snippet).unwrap();
    upsert_wildcard(
        &db,
        &Wildcard {
            id: "old".into(),
            name: "sky".into(),
            entries: vec!["night".into()],
        },
    )
    .unwrap();
    db.connection().execute_batch(r#"
        DROP TABLE text_presets;
        INSERT INTO character_cards VALUES ('a', '旧角色', '{"id":"a","name":"旧角色","character":{"prompt":"blue eyes","uc":"","enabled":true,"position":null},"preciseReferences":[],"vibes":[]}');
        INSERT INTO vibe_encode_reservations VALUES ('test', 'model', 'hash');
        PRAGMA user_version = 3;
    "#).unwrap();
    drop(db);
    for _ in 0..2 {
        let db = StudioDb::open(&path).unwrap();
        assert_eq!(
            db.connection()
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            4
        );
        assert_eq!(
            db.connection()
                .query_row("SELECT count(*) FROM vibe_encode_reservations", [], |row| {
                    row.get::<_, i64>(0)
                })
                .unwrap(),
            1
        );
        let recipe = GenerationRecipe {
            prompt: "__sky__".into(),
            snippet_ids: vec![snippet.id.clone()],
            ..Default::default()
        };
        let expanded =
            apply_snippets_and_wildcards(&db, &recipe, &mut StdRng::seed_from_u64(1)).unwrap();
        assert_eq!(expanded.prompt, "night, {soft light}");
        let core = studio(db, &Arc::default());
        assert!(core.list_text_presets().unwrap().is_empty());
        assert_eq!(
            core.list_snippets().unwrap(),
            std::slice::from_ref(&snippet)
        );
        let cards = core.list_character_cards().unwrap();
        assert_eq!(cards[0].character.outfit, None);
        assert_eq!(cards[0].character.position, None);
        assert_eq!(cards[0].character.prompt, "blue eyes");
    }
}

#[test]
fn future_schema_is_rejected_before_touching_any_tables() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("future.sqlite");
    Connection::open(&path)
        .unwrap()
        .execute_batch("PRAGMA user_version = 5;")
        .unwrap();
    assert!(matches!(StudioDb::open(&path), Err(StudioError::Database)));
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM sqlite_master", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        0
    );
}

#[test]
fn wardrobe_is_a_per_character_snapshot_and_composes_once_before_wire_encoding() {
    let db = StudioDb::in_memory().unwrap();
    upsert_wildcard(
        &db,
        &Wildcard {
            id: "1".into(),
            name: "coat".into(),
            entries: vec!["blue coat".into()],
        },
    )
    .unwrap();
    let mut first = CharacterPrompt {
        prompt: "silver hair, ".into(),
        uc: "helmet".into(),
        position: Some(CharacterPosition { x: 0.3, y: 0.5 }),
        enabled: true,
        outfit: Some(Outfit {
            name: "未发往服务的搭配名".into(),
            prompt: "__coat__, ||socks|boots||".into(),
            negative_prompt: "red scarf".into(),
        }),
    };
    let second = CharacterPrompt {
        prompt: "green eyes".into(),
        outfit: None,
        uc: "mask".into(),
        position: None,
        enabled: true,
    };
    for (model, effort) in [
        (ModelId::V45Full, EffortMode::High),
        (ModelId::V5Full, EffortMode::High),
        (ModelId::V5Full, EffortMode::Medium),
    ] {
        let recipe = GenerationRecipe {
            model,
            effort,
            characters: vec![first.clone(), second.clone()],
            ..Default::default()
        };
        let expanded =
            apply_snippets_and_wildcards(&db, &recipe, &mut StdRng::seed_from_u64(1)).unwrap();
        let compiled = compile_generation_request(&expanded).unwrap();
        let chars = &compiled.resolved.characters;
        assert!(matches!(
            chars[0].prompt.as_str(),
            "silver hair, blue coat, socks" | "silver hair, blue coat, boots"
        ));
        assert_eq!(
            chars[0].uc,
            if effort == EffortMode::Medium {
                ""
            } else {
                "helmet, red scarf"
            }
        );
        assert_eq!(chars[0].position, first.position);
        assert!(chars[0].outfit.is_none());
        assert_eq!(chars[1].prompt, "green eyes");
        let wire = compiled.request.to_string();
        assert!(wire.contains("blue coat"));
        assert!(!wire.contains("未发往服务的搭配名"));
        assert!(!wire.contains("__coat__"));
        assert_eq!(recipe.characters[0], first);
        assert_eq!(recipe.characters[1], second);
    }
    first.enabled = false;
    let recipe = GenerationRecipe {
        characters: vec![first, second],
        ..Default::default()
    };
    let compiled = compile_generation_request(&recipe).unwrap();
    assert_eq!(compiled.resolved.characters.len(), 1);
    assert!(!compiled.request.to_string().contains("__coat__"));
}

#[test]
fn cards_remain_dressed_after_a_wardrobe_edit_or_delete() {
    let core = studio(StudioDb::in_memory().unwrap(), &Arc::default());
    let saved = core
        .upsert_text_preset(preset(TextPresetKind::Outfit))
        .unwrap();
    let outfit = Outfit {
        name: saved.name.clone(),
        prompt: saved.prompt.clone(),
        negative_prompt: saved.negative_prompt.clone(),
    };
    let card = core
        .upsert_character_card(CharacterCard {
            id: String::new(),
            name: "旅人".into(),
            precise_references: vec![],
            vibes: vec![],
            character: CharacterPrompt {
                prompt: "silver hair".into(),
                uc: String::new(),
                position: None,
                enabled: true,
                outfit: Some(outfit.clone()),
            },
        })
        .unwrap();
    core.upsert_text_preset(TextPreset {
        prompt: "changed".into(),
        ..saved.clone()
    })
    .unwrap();
    core.delete_text_preset(&saved.id).unwrap();
    assert_eq!(core.list_character_cards().unwrap(), vec![card]);
    assert_eq!(
        core.list_character_cards().unwrap()[0]
            .character
            .outfit
            .as_ref(),
        Some(&outfit)
    );
}
