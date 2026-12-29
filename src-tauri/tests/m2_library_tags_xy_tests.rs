use image::{ImageFormat, Rgba, RgbaImage};
use nai_studio::{
    data::offline_lexicon,
    db::StudioDb,
    domain::{
        CharacterCard, CharacterPosition, CharacterPrompt, EffortMode, EncodedVibePayload,
        GenerationRecipe, ModelId, PreciseRefType, PreciseReference, Snippet, TagSuggestion,
        VibeItem, Wildcard, XyAxis, XyParameter, XySweepSpec,
    },
    library::{
        apply_character_card, apply_snippets_and_wildcards, delete_character_card, delete_snippet,
        delete_wildcard, list_character_cards, list_snippets, list_wildcards,
        upsert_character_card, upsert_snippet, upsert_wildcard,
    },
    tags::{
        adjust_tag_weight, adjust_tag_weight_at_cursor, build_suggest_tags_query,
        build_suggest_tags_url, is_cjk_tag_query, merge_tag_suggestions,
        parse_suggest_tags_response, search_offline_tags, send_suggest_tags_http_with_endpoint,
    },
    xy::{compose_xy_grid_png, expand_xy_sweep, expand_xy_sweep_with_library, MAX_CELLS},
    StudioError,
};
use rand::{rngs::StdRng, SeedableRng};
use serde_json::json;
use std::{collections::HashSet, io::Cursor};
use tempfile::tempdir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn sample_reference(image_base64: &str, kind: PreciseRefType, strength: f64) -> PreciseReference {
    PreciseReference {
        image_base64: image_base64.into(),
        kind,
        strength,
        fidelity: 1.0,
        prefer_same_outfit: true,
        enabled: true,
    }
}

fn sample_vibe(id: &str, strength: f64) -> VibeItem {
    VibeItem {
        id: id.into(),
        name: format!("Vibe {id}"),
        image_base64: None,
        thumbnail: Some("data:image/jpeg;base64,/9j/4AAQ".into()),
        information_extracted: 0.7,
        strength,
        mask: None,
        encodings: vec![EncodedVibePayload {
            model: ModelId::V45Full,
            params_sha256: "a".repeat(64),
            encoding: "ZW5jb2Rpbmc=".into(),
        }],
        enabled: true,
    }
}

fn encode_solid_png(width: u32, height: u32, color: Rgba<u8>) -> Vec<u8> {
    let img = RgbaImage::from_pixel(width, height, color);
    let mut cursor = Cursor::new(Vec::new());
    img.write_to(&mut cursor, ImageFormat::Png).unwrap();
    cursor.into_inner()
}

#[test]
fn sqlite_crud_persists_snippets_character_cards_and_normalized_wildcards() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("library.sqlite");

    {
        let db = StudioDb::open(&db_path).unwrap();

        // Snippets: insert, update by id, reject blank/comma-only or duplicate name.
        let s1 = Snippet {
            id: "snip-1".into(),
            name: "Cinematic Backlight".into(),
            text: "backlighting, dramatic shadow, depth of field".into(),
        };
        let s2 = Snippet {
            id: "snip-2".into(),
            name: "Artist Watercolor".into(),
            text: "watercolor_(medium), pastel_colors".into(),
        };
        upsert_snippet(&db, &s1).unwrap();
        upsert_snippet(&db, &s2).unwrap();

        assert!(matches!(
            upsert_snippet(
                &db,
                &Snippet {
                    id: "snip-dup".into(),
                    name: "Cinematic Backlight".into(),
                    text: "sunlight".into(),
                }
            ),
            Err(StudioError::Validation(_))
        ));
        assert!(matches!(
            upsert_snippet(
                &db,
                &Snippet {
                    id: "snip-empty".into(),
                    name: "Empty".into(),
                    text: " ,  , ".into(),
                }
            ),
            Err(StudioError::Validation(_))
        ));

        // Update existing snippet in-place via same ID.
        upsert_snippet(
            &db,
            &Snippet {
                id: "snip-1".into(),
                name: "Cinematic Rim Light".into(),
                text: "backlighting, lens_flare, bokeh".into(),
            },
        )
        .unwrap();

        // Character Cards: persist CharacterPrompt, coordinates, PreciseReferences & Vibes.
        let card = CharacterCard {
            id: "card-alice".into(),
            name: "Alice Winter".into(),
            character: CharacterPrompt {
                prompt: "1girl, white_hair, blue_eyes, red_scarf".into(),
                source_card: Some(nai_studio::domain::LibrarySource {
                    id: "old-card".into(),
                    name: "Old name".into(),
                }),
                outfit: None,
                uc: "hat, glasses".into(),
                position: Some(CharacterPosition { x: 0.3, y: 0.5 }),
                enabled: true,
            },
            precise_references: vec![sample_reference(
                "iVBORw0KGgo=",
                PreciseRefType::CharacterAndStyle,
                0.85,
            )],
            vibes: vec![sample_vibe(&"f".repeat(64), 0.6)],
        };
        upsert_character_card(&db, &card).unwrap();

        let mut nan_card = card.clone();
        nan_card.id = "card-nan".into();
        nan_card.name = "Invalid Float".into();
        nan_card.precise_references[0].strength = f64::NAN;
        assert!(matches!(
            upsert_character_card(&db, &nan_card),
            Err(StudioError::Validation(_))
        ));

        // Wildcards: strip surrounding `__`, trim entries, drop empty lines, reject bad names.
        upsert_wildcard(
            &db,
            &Wildcard {
                id: "wc-hair".into(),
                name: "  __hair_color__  ".into(),
                entries: vec![
                    "  white_hair  ".into(),
                    "".into(),
                    "   ".into(),
                    "blue_hair".into(),
                    "pink_hair".into(),
                ],
            },
        )
        .unwrap();

        for bad_name in ["__", "____", "a__b", "bad,name", "bad|name", "bad\nname"] {
            assert!(matches!(
                upsert_wildcard(
                    &db,
                    &Wildcard {
                        id: "wc-bad".into(),
                        name: bad_name.into(),
                        entries: vec!["solo".into()],
                    }
                ),
                Err(StudioError::Validation(_))
            ));
        }
        assert!(matches!(
            upsert_wildcard(
                &db,
                &Wildcard {
                    id: "wc-empty".into(),
                    name: "empty_entries".into(),
                    entries: vec!["  ".into(), "".into()],
                }
            ),
            Err(StudioError::Validation(_))
        ));
    }

    // Reopen SQLite from disk to prove durability across restarts.
    let db = StudioDb::open(&db_path).unwrap();
    let snippets = list_snippets(&db).unwrap();
    assert_eq!(snippets.len(), 2);
    assert_eq!(snippets[0].name, "Artist Watercolor");
    assert_eq!(snippets[1].name, "Cinematic Rim Light");
    assert_eq!(snippets[1].text, "backlighting, lens_flare, bokeh");

    let cards = list_character_cards(&db).unwrap();
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].name, "Alice Winter");
    assert!(cards[0].character.source_card.is_none());
    assert_eq!(
        cards[0].character.position,
        Some(CharacterPosition { x: 0.3, y: 0.5 })
    );
    assert_eq!(cards[0].precise_references.len(), 1);
    assert_eq!(cards[0].vibes.len(), 1);

    let wildcards = list_wildcards(&db).unwrap();
    assert_eq!(wildcards.len(), 1);
    assert_eq!(wildcards[0].name, "hair_color");
    assert_eq!(
        wildcards[0].entries,
        vec!["white_hair", "blue_hair", "pink_hair"]
    );

    delete_snippet(&db, "snip-2").unwrap();
    assert_eq!(
        delete_snippet(&db, "snip-2"),
        Err(StudioError::NotFound("Library item".into()))
    );
    assert_eq!(list_snippets(&db).unwrap().len(), 1);

    delete_character_card(&db, "card-alice").unwrap();
    assert_eq!(
        delete_character_card(&db, "card-alice"),
        Err(StudioError::NotFound("Library item".into()))
    );
    assert!(list_character_cards(&db).unwrap().is_empty());

    delete_wildcard(&db, "wc-hair").unwrap();
    assert_eq!(
        delete_wildcard(&db, "wc-hair"),
        Err(StudioError::NotFound("Library item".into()))
    );
    assert!(list_wildcards(&db).unwrap().is_empty());
}

#[test]
fn character_cards_snippets_and_wildcards_expand_cleanly_with_nesting_cycles_and_fresh_draws() {
    let db = StudioDb::in_memory().unwrap();

    upsert_snippet(
        &db,
        &Snippet {
            id: "s-light".into(),
            name: "Lighting".into(),
            text: " , __lighting__, bokeh , ".into(),
        },
    )
    .unwrap();
    upsert_wildcard(
        &db,
        &Wildcard {
            id: "w-light".into(),
            name: "__lighting__".into(),
            entries: vec!["backlighting".into(), "moonlight".into(), "sunlight".into()],
        },
    )
    .unwrap();
    upsert_wildcard(
        &db,
        &Wildcard {
            id: "w-hair".into(),
            name: "hair".into(),
            entries: vec![
                "white_hair".into(),
                "blonde_hair".into(),
                "blue_hair".into(),
                "pink_hair".into(),
            ],
        },
    )
    .unwrap();
    upsert_wildcard(
        &db,
        &Wildcard {
            id: "w-uc".into(),
            name: "extra_uc".into(),
            entries: vec!["watermark".into()],
        },
    )
    .unwrap();

    // Depth-4 chain: lvl1 -> lvl2 -> lvl3 -> lvl4 -> "serafuku" (4 expansions),
    // plus deep1 -> deep2 -> deep3 -> deep4 -> "__deep5__" (5th level stops at depth 4).
    for (id, name, entry) in [
        ("n1", "lvl1", "__lvl2__"),
        ("n2", "lvl2", "__lvl3__"),
        ("n3", "lvl3", "__lvl4__"),
        ("n4", "lvl4", "serafuku"),
        ("d1", "deep1", "__deep2__"),
        ("d2", "deep2", "__deep3__"),
        ("d3", "deep3", "__deep4__"),
        ("d4", "deep4", "__deep5__"),
        ("d5", "deep5", "unreachable_leaf"),
        ("c1", "cycle_a", "prefix, __cycle_b__"),
        ("c2", "cycle_b", "__cycle_a__"),
    ] {
        upsert_wildcard(
            &db,
            &Wildcard {
                id: id.into(),
                name: name.into(),
                entries: vec![entry.into()],
            },
        )
        .unwrap();
    }

    let card = CharacterCard {
        id: "card-1".into(),
        name: "Heroine".into(),
        character: CharacterPrompt {
            prompt: "1girl, __hair__, __lvl1__, ||smile|grin||".into(),
            source_card: None,
            outfit: None,
            uc: "hat, __extra_uc__".into(),
            position: Some(CharacterPosition { x: 0.25, y: 0.5 }),
            enabled: true,
        },
        precise_references: vec![sample_reference("REF_PNG", PreciseRefType::Character, 0.9)],
        vibes: vec![sample_vibe(&"1".repeat(64), 0.5)],
    };

    let mut recipe = GenerationRecipe {
        prompt: "masterpiece, __hair__, __unknown_token__, ||day|night||, ".into(),
        negative_prompt: "lowres, __extra_uc__".into(),
        snippet_ids: vec!["s-light".into()],
        characters: vec![CharacterPrompt {
            prompt: "1boy, __hair__".into(),
            source_card: None,
            outfit: None,
            uc: "__extra_uc__".into(),
            position: None,
            enabled: false,
        }],
        ..GenerationRecipe::default()
    };
    assert!(!recipe.use_coords);

    // Inserting the same Character Card twice instantiates two CharacterPrompts
    // without duplicating shared PreciseReference or Vibe bindings.
    apply_character_card(&mut recipe, &card);
    apply_character_card(&mut recipe, &card);
    assert!(recipe.use_coords);
    assert_eq!(recipe.characters.len(), 3);
    assert_eq!(recipe.precise_references.len(), 1);
    assert_eq!(recipe.vibes.len(), 1);

    let mut rng = StdRng::seed_from_u64(20261225);
    let mut drawn_prompts = HashSet::new();
    for _ in 0..16 {
        let expanded = apply_snippets_and_wildcards(&db, &recipe, &mut rng).unwrap();
        // Snippet IDs are consumed on the resolved copy while source recipe retains them.
        assert!(expanded.snippet_ids.is_empty());
        assert_eq!(recipe.snippet_ids, vec!["s-light"]);

        // No duplicate empty commas, unknown wildcard left intact, inline ||a|b|| untouched.
        assert!(!expanded.prompt.contains(",,"));
        assert!(expanded.prompt.contains("__unknown_token__"));
        assert!(expanded.prompt.contains("||day|night||"));
        assert!(expanded.prompt.ends_with(", bokeh"));
        assert_eq!(expanded.negative_prompt, "lowres, watermark");

        // Disabled character prompt is untouched; enabled character prompts expand depth-4 & uc.
        assert_eq!(expanded.characters[0].prompt, "1boy, __hair__");
        assert_eq!(expanded.characters[0].uc, "__extra_uc__");
        assert!(expanded.characters[1].prompt.contains("serafuku"));
        assert!(expanded.characters[1].prompt.contains("||smile|grin||"));
        assert!(!expanded.characters[1].prompt.contains("__hair__"));
        assert_eq!(expanded.characters[1].uc, "hat, watermark");

        drawn_prompts.insert(expanded.prompt);
    }
    // Multiple queued items get distinct draws across runs.
    assert!(drawn_prompts.len() >= 4);

    // Verify depth > 4 stops cleanly and mutual cycles terminate safely.
    let edge_recipe = GenerationRecipe {
        prompt: "__deep1__, __cycle_a__".into(),
        ..GenerationRecipe::default()
    };
    let expanded_edge = apply_snippets_and_wildcards(&db, &edge_recipe, &mut rng).unwrap();
    assert_eq!(expanded_edge.prompt, "__deep5__, prefix, __cycle_a__");
}

#[test]
fn offline_bilingual_lexicon_ranks_chinese_and_english_danbooru_tags() {
    assert!(offline_lexicon().len() >= 350);

    // Chinese exact and alias lookups
    for (cn_query, expected_tag) in [
        ("白发", "white_hair"),
        ("银白发", "white_hair"),
        ("景深", "depth_of_field"),
        ("背景虚化", "depth_of_field"),
        ("逆光", "backlighting"),
        ("背光", "backlighting"),
        ("全身", "full_body"),
        ("全身像", "full_body"),
    ] {
        let hits = search_offline_tags(cn_query, 5);
        assert!(!hits.is_empty(), "expected match for {cn_query}");
        assert_eq!(hits[0].tag, expected_tag, "top match for {cn_query}");
        assert!((hits[0].confidence - 1.0).abs() < 1e-9);
        assert!(hits[0].aliases.iter().any(|a| a == cn_query));
    }

    // English exact (underscore & space-normalized) and prefix/word-boundary/substring ranking
    let exact_underscore = search_offline_tags("white_hair", 5);
    let exact_space = search_offline_tags("  WHITE   hair ", 5);
    assert_eq!(exact_underscore[0].tag, "white_hair");
    assert_eq!(exact_space[0].tag, "white_hair");
    assert!((exact_space[0].confidence - 1.0).abs() < 1e-9);

    let depth = search_offline_tags("depth", 5);
    assert_eq!(depth[0].tag, "depth_of_field");
    assert!((depth[0].confidence - 0.9).abs() < 1e-9);

    // For "hair": prefix ("hair_ornament" 0.9) > word-boundary ("long_hair" 0.75) > substring ("chair" 0.5)
    let hair_hits = search_offline_tags("hair", 100);
    let prefix_pos = hair_hits
        .iter()
        .position(|t| t.tag == "hair_ornament")
        .unwrap();
    let boundary_pos = hair_hits.iter().position(|t| t.tag == "long_hair").unwrap();
    let substring_pos = hair_hits.iter().position(|t| t.tag == "chair").unwrap();
    assert!(prefix_pos < boundary_pos);
    assert!(boundary_pos < substring_pos);

    assert!(search_offline_tags("   ", 10).is_empty());
    assert!(search_offline_tags("白发", 0).is_empty());
}

#[tokio::test]
async fn suggest_tags_routing_cjk_utf16_threshold_http_and_merging_match_official_parity() {
    // Empty after brace/pair stripping returns None.
    for empty in ["", "   ", "{{}}", "[]", "/]", "{]", "}]", " { } "] {
        assert_eq!(
            build_suggest_tags_query(ModelId::V5Full, false, empty),
            None
        );
        assert_eq!(build_suggest_tags_url(ModelId::V5Full, false, empty), None);
    }

    // V5 animev5 vs furryv5 routing + `{}` stripping
    assert_eq!(
        build_suggest_tags_query(ModelId::V5Full, false, "  {{white hair}} "),
        Some((
            "nai-diffusion-5-full".into(),
            "white hair".into(),
            Some("animev5")
        ))
    );
    assert_eq!(
        build_suggest_tags_query(ModelId::V5FullMedium, true, "{wolf_ears}"),
        Some((
            "nai-diffusion-5-full-medium".into(),
            "wolf_ears".into(),
            Some("furryv5")
        ))
    );
    assert_eq!(
        build_suggest_tags_query(ModelId::V5Curated, false, "depth_of_field"),
        Some((
            "nai-diffusion-5-curated".into(),
            "depth_of_field".into(),
            Some("animev5")
        ))
    );

    // V4.5 standard vs furry ("nai-diffusion-furry-3", type = None)
    assert_eq!(
        build_suggest_tags_query(ModelId::V45Full, false, "white_hair"),
        Some(("nai-diffusion-4-5-full".into(), "white_hair".into(), None))
    );
    assert_eq!(
        build_suggest_tags_query(ModelId::V45Curated, true, "fox_tail"),
        Some(("nai-diffusion-furry-3".into(), "fox_tail".into(), None))
    );

    // UTF-16 CJK > 30% auto-detection & encodeURIComponent URL formatting
    assert!(is_cjk_tag_query("白发"));
    assert!(is_cjk_tag_query("しろかみ")); // Hiragana
    assert!(is_cjk_tag_query("シロカミ")); // Katakana
    assert!(!is_cjk_tag_query("abcdefg白发裏")); // 3 / 10 = 30.0% (not strictly > 30%)
    assert!(is_cjk_tag_query("abcd白发")); // 2 / 6 = 33.3% (> 30%)
                                           // Surrogate-pair proof: 2 astral emojis (4 UTF-16 code units) + 1 CJK (1 unit) = 1/5 = 20% in UTF-16!
    assert!(!is_cjk_tag_query("😀😀白"));
    assert!(is_cjk_tag_query("😀白发")); // 2 / 4 = 50% in UTF-16

    let v5_cjk_url = build_suggest_tags_url(ModelId::V5Full, false, "{白发}").unwrap();
    assert_eq!(
        v5_cjk_url,
        "https://image.novelai.net/ai/generate-image/suggest-tags?model=nai-diffusion-5-full&prompt=%E7%99%BD%E5%8F%91&type=animev5&lang=jp"
    );
    let v45_furry_url = build_suggest_tags_url(ModelId::V45Full, true, "white fur").unwrap();
    assert_eq!(
        v45_furry_url,
        "https://image.novelai.net/ai/generate-image/suggest-tags?model=nai-diffusion-furry-3&prompt=white%20fur"
    );

    // Parse both English { "tags": [...] } and Japanese bare array [{ "en_tag", "jp_tag", "power" }]
    let en_parsed = parse_suggest_tags_response(&json!({
        "tags": [
            {"tag": "white hair", "count": 1_200_000, "confidence": 0.96},
            {"tag": "white dress", "count": 485_587}
        ]
    }))
    .unwrap();
    assert_eq!(en_parsed.len(), 2);
    assert_eq!(en_parsed[0].tag, "white hair");
    assert_eq!(en_parsed[0].count, 1_200_000);
    assert!((en_parsed[0].confidence - 0.96).abs() < 1e-9);
    assert!((en_parsed[1].confidence - 0.5).abs() < 1e-9);

    let jp_parsed = parse_suggest_tags_response(&json!([
        {"en_tag": "white hair", "jp_tag": "白髪", "power": 1_250_000.0},
        {"en_tag": "silver hair", "jp_tag": "銀髪", "power": 820_000}
    ]))
    .unwrap();
    assert_eq!(jp_parsed.len(), 2);
    assert_eq!(jp_parsed[0].aliases, vec!["白髪"]);
    assert_eq!(jp_parsed[0].count, 1_250_000);

    // Merge offline Chinese aliases with online Japanese aliases without duplicate canonical tags
    let offline = search_offline_tags("白发", 5);
    let merged = merge_tag_suggestions(offline, jp_parsed, 5);
    let white_hair: &TagSuggestion = merged.iter().find(|t| t.tag == "white_hair").unwrap();
    assert_eq!(white_hair.count, 1_250_000);
    assert!(white_hair.aliases.iter().any(|a| a == "白发"));
    assert!(white_hair.aliases.iter().any(|a| a == "白髪"));
    assert_eq!(merged.iter().filter(|t| t.tag == "white_hair").count(), 1);

    // Exercise send_suggest_tags_http_with_endpoint against an ephemeral local TCP mock server
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0_u8; 2048];
        let n = socket.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
        let body = r#"[{"en_tag":"depth of field","jp_tag":"被写界深度","power":199000}]"#;
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        socket.write_all(reply.as_bytes()).await.unwrap();
        req
    });

    let client = reqwest::Client::new();
    let endpoint = format!("http://{addr}/ai/generate-image/suggest-tags");
    let token = "pst-test-token-for-tags";
    let online = send_suggest_tags_http_with_endpoint(
        &client,
        &endpoint,
        token,
        ModelId::V5Full,
        false,
        "{景深}",
    )
    .await
    .unwrap();
    let captured_req = server.await.unwrap();
    assert!(captured_req.starts_with(
        "GET /ai/generate-image/suggest-tags?model=nai-diffusion-5-full&prompt=%E6%99%AF%E6%B7%B1&type=animev5&lang=jp HTTP/1.1"
    ));
    assert!(captured_req
        .to_ascii_lowercase()
        .contains("authorization: bearer pst-test-token-for-tags"));
    assert_eq!(online.len(), 1);
    assert_eq!(online[0].tag, "depth of field");
    assert_eq!(online[0].aliases, vec!["被写界深度"]);
}

#[test]
fn keyboard_tag_weight_adjusts_increments_decrements_and_unwraps_at_one() {
    // Repeated Cmd/Ctrl + Up/Down presses preserving selection and unwrapping cleanly at 1.0
    let initial = "1girl, white hair, 0.85::depth of field::, -1::hat::, rating:general";
    let cursor = initial.find("white").unwrap();

    let (p1, s1, e1) = adjust_tag_weight(initial, cursor, cursor, 0.1);
    assert_eq!(
        p1,
        "1girl, 1.1::white hair::, 0.85::depth of field::, -1::hat::, rating:general"
    );
    assert_eq!(&p1[s1..e1], "1.1::white hair::");

    let (p2, s2, e2) = adjust_tag_weight_at_cursor(&p1, s1, e1, 0.05);
    assert_eq!(
        p2,
        "1girl, 1.15::white hair::, 0.85::depth of field::, -1::hat::, rating:general"
    );
    assert_eq!(&p2[s2..e2], "1.15::white hair::");

    // Step back down to 1.0 -> unwraps cleanly to plain "white hair"
    let (p3, s3, e3) = adjust_tag_weight(&p2, s2, e2, -0.15);
    assert_eq!(p3, initial);
    assert_eq!(&p3[s3..e3], "white hair");

    // Step below 1.0 -> 0.9::white hair::
    let (p4, s4, e4) = adjust_tag_weight(&p3, s3, e3, -0.1);
    assert_eq!(&p4[s4..e4], "0.9::white hair::");

    // Existing 0.85::depth of field:: + 0.15 -> unwraps to "depth of field"
    let dof_pos = initial.find("depth").unwrap();
    let (p_dof, sd, ed) = adjust_tag_weight(initial, dof_pos, dof_pos, 0.15);
    assert_eq!(&p_dof[sd..ed], "depth of field");

    // Negative weight -1::hat:: + 0.1 -> -0.9::hat::
    let hat_pos = initial.find("hat").unwrap();
    let (p_hat, sh, eh) = adjust_tag_weight(initial, hat_pos, hat_pos, 0.1);
    assert_eq!(&p_hat[sh..eh], "-0.9::hat::");

    // Single-colon tag rating:general + 0.1 -> 1.1::rating:general:: -> -0.1 -> rating:general
    let rating_pos = initial.find("rating").unwrap();
    let (p_rat, sr, er) = adjust_tag_weight(initial, rating_pos, rating_pos, 0.1);
    assert_eq!(&p_rat[sr..er], "1.1::rating:general::");
    let (p_rat_back, _, _) = adjust_tag_weight(&p_rat, sr, er, -0.1);
    assert_eq!(p_rat_back, initial);

    // CJK UTF-16 selection offset safety: "白发少女, " is 6 UTF-16 code units
    let cjk_prompt = "白发少女, blue eyes";
    let (cjk_weighted, cs, ce) = adjust_tag_weight(cjk_prompt, 8, 8, 0.1);
    assert_eq!(cjk_weighted, "白发少女, 1.1::blue eyes::");
    assert_eq!(cs, 6);
    assert_eq!(ce, 6 + "1.1::blue eyes::".len());
}

#[test]
fn xy_sweep_validates_bounds_locks_shared_seed_supports_all_parameters_and_truncates_labels() {
    let db = StudioDb::in_memory().unwrap();
    let long_name = format!("{}EXTRA", "A".repeat(39)); // 44 chars -> 39 'A's + '…'
    upsert_snippet(
        &db,
        &Snippet {
            id: "snip-long".into(),
            name: long_name,
            text: "backlighting, bokeh".into(),
        },
    )
    .unwrap();

    // Reject empty axes, > 40 cells, and duplicate X/Y parameter.
    let base = GenerationRecipe {
        prompt: "1girl, solo".into(),
        n_samples: 4,
        seed: None,
        ..GenerationRecipe::default()
    };

    assert!(matches!(
        expand_xy_sweep(&XySweepSpec {
            recipe: base.clone(),
            x: XyAxis {
                parameter: XyParameter::Steps,
                values: vec![],
            },
            y: None,
        }),
        Err(StudioError::Validation(_))
    ));

    assert!(matches!(
        expand_xy_sweep(&XySweepSpec {
            recipe: base.clone(),
            x: XyAxis {
                parameter: XyParameter::Steps,
                values: (1..=41).map(|n| n.to_string()).collect(),
            },
            y: None,
        }),
        Err(StudioError::Validation(_))
    ));

    assert!(matches!(
        expand_xy_sweep(&XySweepSpec {
            recipe: base.clone(),
            x: XyAxis {
                parameter: XyParameter::Steps,
                values: (1..=7).map(|n| n.to_string()).collect(),
            },
            y: Some(XyAxis {
                parameter: XyParameter::Scale,
                values: (1..=6).map(|n| n.to_string()).collect(),
            }),
        }),
        Err(StudioError::Validation(_))
    ));

    assert!(matches!(
        expand_xy_sweep(&XySweepSpec {
            recipe: base.clone(),
            x: XyAxis {
                parameter: XyParameter::Scale,
                values: vec!["4".into(), "7".into()],
            },
            y: Some(XyAxis {
                parameter: XyParameter::Scale,
                values: vec!["5".into(), "6".into()],
            }),
        }),
        Err(StudioError::Validation(_))
    ));

    // Exactly 40 cells (8 x 5) succeeds, locks one shared <=10-digit seed, and forces n_samples = 1.
    let forty = expand_xy_sweep(&XySweepSpec {
        recipe: base.clone(),
        x: XyAxis {
            parameter: XyParameter::Steps,
            values: (1..=8).map(|n| (n * 5).to_string()).collect(),
        },
        y: Some(XyAxis {
            parameter: XyParameter::Scale,
            values: vec!["3".into(), "4".into(), "5".into(), "6".into(), "7".into()],
        }),
    })
    .unwrap();
    assert_eq!(forty.len(), MAX_CELLS);
    let locked_seed = forty[0].cell_recipe.seed.unwrap();
    assert!(locked_seed <= 9_999_999_999);
    for (idx, cell) in forty.iter().enumerate() {
        assert_eq!(cell.row, idx / 8);
        assert_eq!(cell.col, idx % 8);
        assert_eq!(cell.cell_recipe.seed, Some(locked_seed));
        assert_eq!(cell.cell_recipe.n_samples, 1);
    }

    // Snippet (saved ID + literal text) x Effort (high -> V5Full, medium -> V5FullMedium) + 39-char + '…' truncation
    let exact_40 = "B".repeat(40);
    let snippet_effort = expand_xy_sweep_with_library(
        &db,
        &XySweepSpec {
            recipe: GenerationRecipe {
                seed: Some(777_777),
                ..base.clone()
            },
            x: XyAxis {
                parameter: XyParameter::Snippet,
                values: vec!["snip-long".into(), format!("text:{exact_40}")],
            },
            y: Some(XyAxis {
                parameter: XyParameter::Effort,
                values: vec!["high".into(), "medium".into()],
            }),
        },
    )
    .unwrap();
    assert_eq!(snippet_effort.len(), 4);
    assert_eq!(snippet_effort[0].x_label, format!("{}…", "A".repeat(39)));
    assert_eq!(snippet_effort[0].x_label.chars().count(), 40);
    assert_eq!(snippet_effort[1].x_label, exact_40);
    assert_eq!(
        snippet_effort[0].cell_recipe.snippet_ids,
        vec!["snip-long".to_string()]
    );
    assert_eq!(snippet_effort[0].cell_recipe.effort, EffortMode::High);
    assert_eq!(snippet_effort[0].cell_recipe.model, ModelId::V5Full);
    assert_eq!(snippet_effort[2].cell_recipe.effort, EffortMode::Medium);
    assert_eq!(snippet_effort[2].cell_recipe.model, ModelId::V5FullMedium);
    assert_eq!(
        snippet_effort[1].cell_recipe.prompt,
        format!("1girl, solo, {exact_40}")
    );

    // Sampler + ReferenceStrength on V5 recipe with enabled PreciseReference
    let mut ref_recipe = base.clone();
    ref_recipe.precise_references.push(sample_reference(
        "REF_DATA",
        PreciseRefType::Character,
        0.5,
    ));
    let sampler_ref = expand_xy_sweep(&XySweepSpec {
        recipe: ref_recipe,
        x: XyAxis {
            parameter: XyParameter::Sampler,
            values: vec!["euler ancestral".into(), "dpm++ 2m sde".into()],
        },
        y: Some(XyAxis {
            parameter: XyParameter::ReferenceStrength,
            values: vec!["0.4".into(), "0.9".into()],
        }),
    })
    .unwrap();
    assert_eq!(sampler_ref[0].cell_recipe.sampler, "k_euler_ancestral");
    assert_eq!(sampler_ref[1].cell_recipe.sampler, "k_dpmpp_2m_sde");
    assert!((sampler_ref[0].cell_recipe.precise_references[0].strength - 0.4).abs() < 1e-9);
    assert!((sampler_ref[2].cell_recipe.precise_references[0].strength - 0.9).abs() < 1e-9);

    // VibeStrength on V4.5 recipe with enabled VibeItem
    let mut vibe_recipe = base;
    vibe_recipe.model = ModelId::V45Full;
    vibe_recipe.vibes.push(sample_vibe(&"2".repeat(64), 0.6));
    let vibe_cells = expand_xy_sweep(&XySweepSpec {
        recipe: vibe_recipe,
        x: XyAxis {
            parameter: XyParameter::VibeStrength,
            values: vec!["0.25".into(), "0.75".into()],
        },
        y: None,
    })
    .unwrap();
    assert_eq!(vibe_cells.len(), 2);
    assert!(vibe_cells[0].y_label.is_empty());
    assert!((vibe_cells[0].cell_recipe.vibes[0].strength - 0.25).abs() < 1e-9);
    assert!((vibe_cells[1].cell_recipe.vibes[0].strength - 0.75).abs() < 1e-9);
}

#[test]
fn compose_xy_grid_png_renders_dark_canvas_crisp_headers_borders_and_cell_images() {
    let colors = [
        Rgba([220, 60, 60, 255]),
        Rgba([60, 200, 90, 255]),
        Rgba([70, 120, 240, 255]),
        Rgba([230, 190, 50, 255]),
        Rgba([180, 70, 220, 255]),
        Rgba([50, 210, 210, 255]),
    ];
    // Include one smaller cell (48x48 vs 64x64) to exercise uniform cell sizing as well.
    let cell_pngs: Vec<Vec<u8>> = colors
        .iter()
        .enumerate()
        .map(|(i, &c)| {
            if i == 5 {
                encode_solid_png(48, 48, c)
            } else {
                encode_solid_png(64, 64, c)
            }
        })
        .collect();

    let x_labels = vec![
        "k_euler".into(),
        format!("{}…", "long_snippet_label_".repeat(3)),
        "水彩".into(),
    ];
    let y_labels = vec!["steps=20".into(), "steps=28".into()];

    let bytes = compose_xy_grid_png(
        3,
        2,
        "Sampler / Snippet",
        Some("Steps"),
        &x_labels,
        &y_labels,
        &cell_pngs,
    )
    .unwrap();

    let decoded = image::load_from_memory_with_format(&bytes, ImageFormat::Png)
        .unwrap()
        .into_rgba8();
    assert!(decoded.width() > 3 * 64);
    assert!(decoded.height() > 2 * 64 + 68);

    let bg = Rgba([0x13, 0x15, 0x1c, 255]);
    let border = Rgba([0x2a, 0x2f, 0x3d, 255]);
    let ink = Rgba([0xe6, 0xe9, 0xf2, 255]);

    assert_eq!(*decoded.get_pixel(0, 0), bg);

    // Top header band (y in 0..68) must contain crisp #e6e9f2 bitmap glyph pixels.
    let top_ink_pixels = (0..68)
        .flat_map(|y| (0..decoded.width()).map(move |x| (x, y)))
        .filter(|&(x, y)| *decoded.get_pixel(x, y) == ink)
        .count();
    assert!(top_ink_pixels > 100, "expected crisp top header text");

    // Left margin band (x in 0..160, y >= 68) must contain row label ink pixels.
    let left_ink_pixels = (68..decoded.height())
        .flat_map(|y| (0..160.min(decoded.width())).map(move |x| (x, y)))
        .filter(|&(x, y)| *decoded.get_pixel(x, y) == ink)
        .count();
    assert!(left_ink_pixels > 80, "expected crisp left row header text");

    // Cell border (#2a2f3d) and all 6 cell fill colors must appear in the composite PNG.
    let has_border = decoded.pixels().any(|&p| p == border);
    assert!(has_border, "expected #2a2f3d cell frame borders");
    for color in colors {
        assert!(
            decoded.pixels().any(|&p| p == color),
            "expected cell color {color:?} in composite grid"
        );
    }

    // 1D sweep (rows = 1, y_title = None, empty y_labels) also renders cleanly.
    let one_dim = compose_xy_grid_png(
        2,
        1,
        "Scale",
        None,
        &["5.0".into(), "7.0".into()],
        &[],
        &cell_pngs[..2],
    )
    .unwrap();
    let one_dim_img = image::load_from_memory_with_format(&one_dim, ImageFormat::Png).unwrap();
    assert!(one_dim_img.width() > 2 * 64);
    assert!(one_dim_img.height() > 64);
}
