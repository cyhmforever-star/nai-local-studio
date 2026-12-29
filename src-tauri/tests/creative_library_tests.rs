use nai_studio::{
    db::StudioDb,
    domain::{
        CharacterCard, CharacterPosition, CharacterPrompt, EffortMode, GenerationRecipe,
        LibrarySource, ModelId, Outfit, PreciseRefType, PreciseReference, QualityTags, Snippet,
        TextPreset, TextPresetKind, Wildcard,
    },
    gateway::FakeNovelAiGateway,
    library::{
        apply_character_card, apply_snippets_and_wildcards, upsert_snippet, upsert_wildcard,
    },
    metadata::{embed_png_text_chunks, reverse_import_from_bytes},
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

fn sample_png() -> Vec<u8> {
    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbaImage::new(64, 64)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    png.into_inner()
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
            5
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
        assert_eq!(cards[0].character.source_card, None);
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
        .execute_batch("PRAGMA user_version = 6;")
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
fn mounted_snippets_keep_recipe_order_through_request_assembly() {
    let db = StudioDb::in_memory().unwrap();
    for id in ["A", "B"] {
        upsert_snippet(
            &db,
            &Snippet {
                id: id.into(),
                name: id.into(),
                text: format!("text {id}"),
            },
        )
        .unwrap();
    }
    let recipe = GenerationRecipe {
        prompt: "base".into(),
        snippet_ids: vec!["B".into(), "A".into()],
        quality_tags: QualityTags::None,
        ..Default::default()
    };
    let expanded =
        apply_snippets_and_wildcards(&db, &recipe, &mut StdRng::seed_from_u64(1)).unwrap();
    assert_eq!(expanded.prompt, "base, text B, text A");
    assert!(expanded.snippet_ids.is_empty());
    let compiled = compile_generation_request(&expanded).unwrap();
    assert_eq!(compiled.request["input"], "base, text B, text A");
}

#[test]
fn character_source_is_local_to_each_recipe_copy_and_survives_card_deletion() {
    let core = studio(StudioDb::in_memory().unwrap(), &Arc::default());
    let card = core
        .upsert_character_card(CharacterCard {
            id: String::new(),
            name: "旅人".into(),
            character: serde_json::from_value(serde_json::json!({
                "prompt": "green eyes", "uc": "", "position": null, "enabled": true
            }))
            .unwrap(),
            precise_references: vec![],
            vibes: vec![],
        })
        .unwrap();
    let mut recipe = GenerationRecipe::default();
    apply_character_card(&mut recipe, &card);
    apply_character_card(&mut recipe, &card);
    recipe.characters[0].prompt = "blue eyes".into();
    core.delete_character_card(&card.id).unwrap();
    let json = serde_json::to_value(&recipe).unwrap();
    let expected = serde_json::json!({ "id": card.id, "name": card.name });
    assert_eq!(json["characters"][0]["sourceCard"], expected);
    assert_eq!(json["characters"][1]["sourceCard"], expected);
    assert_eq!(json["characters"][1]["prompt"], "green eyes");
    assert_eq!(
        serde_json::from_value::<GenerationRecipe>(json).unwrap(),
        recipe
    );
    let copy = core
        .upsert_character_card(CharacterCard {
            id: String::new(),
            name: "旅人副本".into(),
            character: recipe.characters[0].clone(),
            ..card
        })
        .unwrap();
    assert!(copy.character.source_card.is_none());
    assert_eq!(core.list_character_cards().unwrap(), vec![copy]);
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
        source_card: Some(LibrarySource {
            id: "private-card-id".into(),
            name: "private-card-name".into(),
        }),
        outfit: Some(Outfit {
            name: "未发往服务的搭配名".into(),
            prompt: "__coat__, ||socks|boots||".into(),
            negative_prompt: "red scarf".into(),
        }),
    };
    let second = CharacterPrompt {
        prompt: "green eyes".into(),
        source_card: None,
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
            prompt_group: Some(LibrarySource {
                id: "private-group-id".into(),
                name: "private-group-name".into(),
            }),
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
        assert!(chars[0].source_card.is_none());
        assert!(chars[0].outfit.is_none());
        assert_eq!(chars[1].prompt, "green eyes");
        let wire = compiled.request.to_string();
        assert!(wire.contains("blue coat"));
        assert!(!wire.contains("private-card-"));
        assert!(!wire.contains("private-group-"));
        assert!(!wire.contains("promptGroup"));
        assert!(!wire.contains("sourceCard"));
        assert!(!wire.contains("未发往服务的搭配名"));
        assert!(!wire.contains("__coat__"));
        let png = embed_png_text_chunks(
            &sample_png(),
            &[
                ("Source", compiled.effective_model.as_str()),
                ("Comment", &compiled.request["parameters"].to_string()),
            ],
        )
        .unwrap();
        let restored = reverse_import_from_bytes(&png, false).unwrap().recipe;
        assert_eq!(restored.characters, *chars);
        assert_eq!(
            compile_generation_request(&restored)
                .unwrap()
                .resolved
                .characters,
            *chars
        );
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

fn medium_with_outfit(negative: &str) -> GenerationRecipe {
    GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::Medium,
        characters: vec![CharacterPrompt {
            prompt: "silver hair".into(),
            uc: String::new(),
            position: None,
            enabled: true,
            source_card: None,
            outfit: Some(Outfit {
                name: "local wardrobe name".into(),
                prompt: "coat".into(),
                negative_prompt: negative.into(),
            }),
        }],
        ..Default::default()
    }
}

#[test]
fn medium_skips_oversized_inactive_negative_wildcards_but_high_keeps_the_limit() {
    let db = StudioDb::in_memory().unwrap();
    // Short authored text, over 1 MiB after nested expansion.
    for (name, value) in [
        ("large", "__leaf__".repeat(256)),
        ("leaf", "x".repeat(4096)),
    ] {
        upsert_wildcard(
            &db,
            &Wildcard {
                id: name.into(),
                name: name.into(),
                entries: vec![value],
            },
        )
        .unwrap();
    }
    let mut rng = StdRng::seed_from_u64(1);
    let mut recipe = medium_with_outfit("__large__");
    for (model, effort) in [
        (ModelId::V5Full, EffortMode::Medium),
        (ModelId::V5FullMedium, EffortMode::High),
    ] {
        recipe.model = model;
        recipe.effort = effort;
        let expanded = apply_snippets_and_wildcards(&db, &recipe, &mut rng).unwrap();
        assert_eq!(expanded, recipe);
        let compiled = compile_generation_request(&expanded).unwrap();
        assert_eq!(compiled.effective_model, ModelId::V5FullMedium);
        assert_eq!(compiled.resolved.characters[0].prompt, "silver hair, coat");
        assert!(!compiled.request.to_string().contains("__large__"));
    }
    recipe.negative_prompt = "__large__".into();
    recipe.characters[0].uc = "__large__".into();
    assert_eq!(
        apply_snippets_and_wildcards(&db, &recipe, &mut rng).unwrap(),
        recipe
    );
    recipe.negative_prompt.clear();
    recipe.characters[0].uc.clear();
    recipe.model = ModelId::V5Full;
    recipe.effort = EffortMode::High;
    assert!(matches!(
        apply_snippets_and_wildcards(&db, &recipe, &mut rng),
        Err(StudioError::Validation(message)) if message.contains("Wildcard expansion too large")
    ));
}

#[test]
fn medium_warns_for_enabled_outfit_only_uc_and_restores_it_on_reference_promotion() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let db = StudioDb::in_memory().unwrap();
    upsert_wildcard(
        &db,
        &Wildcard {
            id: "excluded".into(),
            name: "excluded".into(),
            entries: vec!["red scarf".into()],
        },
    )
    .unwrap();
    let mut recipe = medium_with_outfit("__excluded__");
    recipe.precise_references.push(PreciseReference {
        image_base64: STANDARD.encode(sample_png()),
        kind: PreciseRefType::Character,
        strength: 1.0,
        fidelity: 1.0,
        prefer_same_outfit: false,
        enabled: false,
    });
    let compile = |recipe: &GenerationRecipe| {
        let expanded =
            apply_snippets_and_wildcards(&db, recipe, &mut StdRng::seed_from_u64(1)).unwrap();
        compile_generation_request(&expanded).unwrap()
    };
    let ignored = |warnings: &[String]| {
        warnings
            .iter()
            .any(|w| w.contains("ignores custom negative"))
    };
    let medium = compile(&recipe);
    assert!(ignored(&medium.warnings));
    assert_eq!(
        medium.request["parameters"]["characterPrompts"][0]["uc"],
        ""
    );
    recipe.characters[0].enabled = false;
    assert!(!ignored(&compile(&recipe).warnings));
    recipe.characters[0].enabled = true;
    recipe.precise_references[0].enabled = true;
    let high = compile(&recipe);
    assert_eq!(high.effective_model, ModelId::V5Full);
    assert!(!ignored(&high.warnings));
    assert_eq!(
        high.request["parameters"]["characterPrompts"][0]["uc"],
        "red scarf"
    );
    assert!(!high.request.to_string().contains("local wardrobe name"));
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
                source_card: None,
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
