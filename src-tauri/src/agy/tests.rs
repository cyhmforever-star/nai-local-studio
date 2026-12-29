use super::*;
use crate::{
    archive::{archive_generated_png, archive_png_as},
    db::StudioDb,
    domain::{
        ArchivedImage, CharacterPosition, CharacterPrompt, EncodedVibePayload, GenerationRecipe,
        Img2Img, ModelId, Outfit, PreciseRefType, PreciseReference, ResolvedPrompt, VibeItem,
    },
    gateway::FakeNovelAiGateway,
    metadata::{
        embed_png_text_chunks, embed_stealth_pngcomp, embed_stealth_pnginfo, extract_raw_metadata,
    },
    vault::MemoryCredentialVault,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, Rgba, RgbaImage};
use std::{fs, io::Cursor};
use tempfile::TempDir;

#[cfg(unix)]
mod process;

struct Fixture {
    core: StudioCore,
    gateway: Arc<FakeNovelAiGateway>,
    dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let gateway = Arc::new(FakeNovelAiGateway::default());
        let core = StudioCore::new(
            StudioDb::in_memory().unwrap(),
            Arc::new(MemoryCredentialVault::default()),
            gateway.clone(),
        )
        .unwrap()
        .with_default_archive_dir(dir.path());
        Self { core, gateway, dir }
    }

    fn save(&self, png: &[u8]) -> ArchivedImage {
        archive_generated_png(
            self.core.db(),
            self.dir.path(),
            png,
            &GenerationRecipe::default(),
            &ResolvedPrompt {
                prompt: "star hairclip".into(),
                seed: 42,
                ..Default::default()
            },
            None,
        )
        .unwrap()
    }
}

fn pixels() -> RgbaImage {
    RgbaImage::from_fn(64, 64, |x, _| {
        Rgba([
            20,
            40,
            80,
            match x % 3 {
                0 => 0,
                1 => 128,
                _ => 255,
            },
        ])
    })
}

fn png() -> Vec<u8> {
    let mut buf = Cursor::new(vec![]);
    pixels().write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
}

fn request(id: &str, source: &str) -> AssistantRequest {
    serde_json::from_value(json!({
        "sourceId":source,"requestId":id,"sessionId":null,"mode":"analyze",
        "region":null,"points":[],"message":"","consent":true
    }))
    .unwrap()
}

#[test]
fn picture_is_a_new_opaque_copy_with_no_text_or_alpha_payload_even_at_half_opacity() {
    let f = Fixture::new();
    let original = pixels();
    let reference = Source::read(&f.core, &f.save(&png()).id).unwrap().image;
    for payload in [
        embed_stealth_pngcomp(&original, r#"{"Comment":"hidden source"}"#).unwrap(),
        embed_stealth_pnginfo(&original, r#"{"Comment":"another hidden source"}"#).unwrap(),
    ] {
        let png = embed_png_text_chunks(
            &payload,
            &[
                ("Comment", "private outer"),
                ("naidata", "private vector"),
                ("Software", "private"),
            ],
        )
        .unwrap();
        let saved = f.save(&png);
        let copy = Source::read(&f.core, &saved.id).unwrap().image;
        assert_eq!(copy, reference);
        let bytes = STANDARD.decode(copy).unwrap();
        assert!(extract_raw_metadata(&bytes).is_err());
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert!(!decoded.color().has_alpha());
        let rgb = decoded.into_rgb8();
        assert_eq!(rgb.get_pixel(0, 0).0, [255, 255, 255]);
        assert_eq!(rgb.get_pixel(1, 0).0, [136, 146, 166]);
        assert_eq!(rgb.get_pixel(2, 0).0, [20, 40, 80]);
        assert_eq!(fs::read(saved.path).unwrap(), png);
    }
}

fn character(prompt: &str) -> CharacterPrompt {
    CharacterPrompt {
        prompt: prompt.into(),
        uc: "extra hands".into(),
        enabled: true,
        position: Some(CharacterPosition { x: 0.12, y: 0.91 }),
        source_card: None,
        outfit: None,
    }
}

#[test]
fn actual_model_random_choices_multiple_characters_and_settings_survive_without_sources() {
    let f = Fixture::new();
    let authored = GenerationRecipe {
        model: ModelId::V5FullMedium,
        steps: 14,
        prompt: "||day|night||".into(),
        prompt_group: Some(crate::domain::LibrarySource {
            id: "private-group-id".into(),
            name: "private-group-name".into(),
        }),
        negative_prompt: "flat color".into(),
        characters: vec![
            CharacterPrompt {
                source_card: Some(crate::domain::LibrarySource {
                    id: "private-card-id".into(),
                    name: "private-card-name".into(),
                }),
                outfit: Some(Outfit {
                    name: "private-outfit".into(),
                    prompt: "blue shirt".into(),
                    negative_prompt: "tie".into(),
                }),
                ..character("1girl")
            },
            character("1boy"),
        ],
        snippet_ids: vec!["private-snippet".into()],
        img2img: Some(Img2Img {
            image_base64: "private-base".into(),
            strength: 0.45,
            noise: 0.1,
        }),
        precise_references: vec![PreciseReference {
            image_base64: "private-reference".into(),
            kind: PreciseRefType::Character,
            strength: 0.55,
            fidelity: 0.7,
            prefer_same_outfit: true,
            enabled: true,
        }],
        vibes: vec![VibeItem {
            id: "private-id".into(),
            name: "private-name".into(),
            image_base64: Some("private-vibe".into()),
            thumbnail: Some("private-thumbnail".into()),
            information_extracted: 0.1,
            strength: 0.5,
            mask: Some("private-mask".into()),
            encodings: vec![EncodedVibePayload {
                model: ModelId::V45Full,
                params_sha256: "private-sha".into(),
                encoding: "private-encoding".into(),
            }],
            enabled: true,
        }],
        ..Default::default()
    };
    let resolved = ResolvedPrompt {
        prompt: "night, autumn".into(),
        negative_prompt: "lowres, flat color".into(),
        seed: 123,
        characters: vec![character("girl, blue shirt"), character("boy")],
    };
    let dir = f.dir.path().canonicalize().unwrap();
    let saved = archive_png_as(
        f.core.db(),
        dir.as_path(),
        &png(),
        &authored,
        &resolved,
        ModelId::V5Full,
        Some("private-hash"),
    )
    .unwrap();
    let src = Source::read(&f.core, &saved.id).unwrap();
    let actual = &src.parameters["effective"];
    assert_eq!(actual["prompt"], "night, autumn");
    assert_eq!(actual["negativePrompt"], "lowres, flat color");
    assert_eq!(actual["characters"][0]["prompt"], "girl, blue shirt");
    assert_eq!(
        actual["characters"][1]["position"],
        json!({"x":0.12,"y":0.91})
    );
    assert_eq!(actual["model"], "nai-diffusion-5-full");
    assert_eq!(actual["steps"], 28);
    assert_eq!(actual["seed"], 123);
    assert_eq!(actual["img2img"], json!({"strength":0.45,"noise":0.1}));
    assert_eq!(actual["preciseReferences"][0]["fidelity"], 1.0);
    assert_eq!(actual["vibes"][0]["active"], false);
    assert_eq!(src.parameters["authored"]["prompt"], "||day|night||");
    assert_eq!(src.parameters["authored"]["steps"], 14);
    let req = request("private-request", &saved.id);
    let prompt = req.prompt(Some(src));
    assert_eq!(prompt.len(), 2);
    let outbound = serde_json::to_string(&prompt).unwrap();
    for forbidden in [
        "private-",
        &saved.id,
        &saved.path,
        "imageBase64",
        "thumbnail",
        "encoding",
        "snippetIds",
        "promptGroup",
        "sourceCard",
        "sourceId",
        "requestId",
    ] {
        assert!(!outbound.contains(forbidden), "unexpected {forbidden}");
    }
    assert!(f.gateway.calls().is_empty());
}

#[test]
fn reverse_import_and_legacy_rows_never_invent_missing_generation_settings() {
    let f = Fixture::new();
    let bytes = embed_png_text_chunks(&png(), &[("Comment", r#"{"prompt":"red fox","steps":19}"#)])
        .unwrap();
    fs::write(f.dir.path().join("legacy.png"), bytes).unwrap();
    assert_eq!(f.core.reindex_archive().unwrap(), 1);
    let id = &f
        .core
        .archive_summaries(None, None, None, false, 1, 0)
        .unwrap()[0]
        .id;
    for old_row in [false, true] {
        if old_row {
            f.core
                .db()
                .connection()
                .execute(
                    "UPDATE archived_images SET reindexed=NULL WHERE id=?1",
                    [id],
                )
                .unwrap();
        }
        let source = Source::read(&f.core, id).unwrap();
        let params = &source.parameters["effective"];
        assert_eq!(params["prompt"], "red fox");
        assert_eq!(params["steps"], 19);
        for key in [
            "model",
            "seed",
            "scale",
            "sampler",
            "noiseSchedule",
            "ucPreset",
            "characters",
            "negativePrompt",
        ] {
            assert!(params[key].is_null(), "unexpected value for {key}");
        }
        assert_eq!(source.parameters["width"], 64);
    }
    let saved = f.save(&png());
    f.core
        .db()
        .connection()
        .execute(
            "UPDATE archived_images SET recipe_json='{}' WHERE id=?1",
            [&saved.id],
        )
        .unwrap();
    let source = Source::read(&f.core, &saved.id).unwrap();
    assert!(source.parameters["effective"]["steps"].is_null());
    assert!(source.parameters["authored"]["model"].is_null());
    assert_eq!(source.parameters["effective"]["prompt"], "star hairclip");
    assert_eq!(source.parameters["effective"]["seed"], 42);
}

#[test]
fn private_history_uses_only_the_current_tools_controls_and_no_masks_or_identifiers() {
    use crate::{
        retouch::{RetouchDraft, Selection},
        retouch_history::{archive_version, history_dir, target_path, VersionInput},
    };
    let f = Fixture::new();
    let base = f.save(&png());
    let history = history_dir(&f.dir.path().canonicalize().unwrap()).unwrap();
    for (tool, expected) in [
        (
            RetouchTool::Inpaint,
            json!({"tool":"inpaint","strength":0.35,"blend":false,"hasSelection":true}),
        ),
        (
            RetouchTool::Emotion,
            json!({"tool":"emotion","prompt":"smile","emotion":"happy","defry":1}),
        ),
        (
            RetouchTool::Upscale,
            json!({"tool":"upscale","model":"nai-diffusion-5-curated","declaredBlurSigma":0}),
        ),
        (
            RetouchTool::LineArt,
            json!({"tool":"lineArt","sketch":true}),
        ),
    ] {
        let id = Uuid::new_v4().simple().to_string();
        let draft = RetouchDraft {
            request_id: "private-request".into(),
            source_id: base.id.clone(),
            tool,
            prompt: "smile".into(),
            negative_prompt: "private-inactive".into(),
            strength: 0.35,
            count: 1,
            emotion: "happy".into(),
            defry: 1,
            scale: 4,
            sketch: true,
            selection: (tool == RetouchTool::Inpaint).then(|| Selection {
                width: 64,
                height: 64,
                paint: vec![[0, 300]],
                protect: vec![[15, 5]],
            }),
            blend: false,
            seed: Some(23),
        };
        archive_version(
            f.core.db(),
            VersionInput {
                id: &id,
                path: &target_path(&history, &id).unwrap(),
                png: &png(),
                recipe: &base.recipe,
                resolved: &base.resolved,
                model: base.model,
                draft: &draft,
                root_id: &base.id,
                group_id: &Uuid::new_v4().to_string(),
                ordinal: 0,
                role: "private-role",
            },
        )
        .unwrap();
        let parameters = Source::read(&f.core, &id).unwrap().parameters;
        assert_eq!(parameters["retouch"], expected);
        assert_eq!(
            parameters["effective"].is_object(),
            tool == RetouchTool::Inpaint
        );
        for omitted in ["private-", &id, &base.id, "paint\":", "protect\":"] {
            assert!(!parameters.to_string().contains(omitted));
        }
    }
}

#[test]
fn sensitive_text_and_invalid_request_fields_are_refused() {
    for text in [
        "/Users/private/secret.png",
        r#"C:\folder\source.png"#,
        "data:image/png;base64,SECRET",
        "pst-fake-credential",
        "https://example.invalid/img",
        "bearer private",
        "api_key=private",
        "请查看/Users/name/private.png",
        "folder/private.webp",
        "token：private",
        &"a".repeat(200),
    ] {
        let mut req = request("r", "s");
        req.message = text.into();
        assert!(req.validate().is_err(), "sensitive text was accepted");
    }
    let mut req = request("r", "s");
    req.message = "保留脸型与发色，只改发夹。".into();
    assert!(req.validate().is_ok());
    req.source_id = "../not-an-id".into();
    assert!(req.validate().is_err());
    assert!(serde_json::from_value::<AssistantRequest>(json!({
        "sourceId":"a","requestId":"b","sessionId":null,"mode":"analyze",
        "region":null,"points":[],"message":"","consent":true,"file":"/private"
    }))
    .is_err());
}

#[test]
fn archived_free_text_cannot_smuggle_links_credentials_or_paths_into_prompts() {
    let f = Fixture::new();
    let archived = archive_generated_png(
        f.core.db(),
        f.dir.path(),
        &png(),
        &GenerationRecipe {
            prompt: "red fox, /Users/name/private.png".into(),
            negative_prompt: "pst-private-token".into(),
            characters: vec![character("https://private.invalid")],
            ..Default::default()
        },
        &ResolvedPrompt {
            prompt: "data:image/png;base64,private".into(),
            negative_prompt: "bearer private".into(),
            characters: vec![character("C:\\private\\original.png")],
            ..Default::default()
        },
        None,
    )
    .unwrap();
    let parameters = Source::read(&f.core, &archived.id).unwrap().parameters;
    assert!(!parameters.to_string().contains("private"));
    assert!(parameters["effective"]["prompt"]
        .as_str()
        .unwrap()
        .contains("隐去"));
}

#[test]
fn exact_pixel_edges_use_the_editors_half_open_scan_conversion() {
    let mut req = request("r", "s");
    req.points = vec![
        LocatePoint {
            x: 0.25,
            y: 0.25,
            exclude: false,
        },
        LocatePoint {
            x: 0.75,
            y: 0.25,
            exclude: true,
        },
        LocatePoint {
            x: 0.25,
            y: 0.75,
            exclude: true,
        },
    ];
    let check = |region: Value| {
        Answer::parse(
            &json!({"message":"请核对范围","region":region}).to_string(),
            &req,
            [2, 2],
        )
    };
    assert!(check(json!({"box":[0.25,0.25,0.75,0.75]})).is_ok());
    assert!(check(json!({"box":[0.25,0.25,0.75,0.75],
        "polygon":[[0.25,0.25],[0.75,0.25],[0.75,0.75],[0.25,0.75]]}))
    .is_ok());
    assert!(check(json!({"box":[0.25,0.25,0.751,0.75]})).is_err());
}

#[test]
fn click_and_exclusion_validation_uses_the_actual_contour_not_its_bounding_box() {
    let mut req = request("r", "s");
    req.mode = Mode::Locate;
    req.session_id = Some("test".into());
    req.points = vec![
        LocatePoint {
            x: 0.2,
            y: 0.16,
            exclude: false,
        },
        LocatePoint {
            x: 0.78,
            y: 0.7,
            exclude: true,
        },
    ];
    req.validate().unwrap();
    let region =
        json!({"box":[0.05,0.05,0.9,0.9],"polygon":[[0.1,0.1],[0.8,0.1],[0.1,0.8],[0.1,0.1]]});
    let parse = |r: Value| {
        Answer::parse(
            &json!({"message":"已定位发夹","region":r}).to_string(),
            &req,
            [832, 1216],
        )
    };
    let shape = parse(region).unwrap().region.unwrap();
    assert_eq!(shape.bounds, [0.1, 0.1, 0.8, 0.8]);
    assert_eq!(shape.polygon.unwrap().len(), 3);
    assert!(parse(json!({"box":[0.15,0.1,0.4,0.3]})).is_ok());
    for bad in [
        json!({"box":[0.1,0.1,0.8,0.9]}), // covers excluded eye
        json!({"box":[0.5,0.1,0.6,0.2]}), // wrong target
        json!({"box":[0.1,-0.1,0.8,0.4]}),
        json!({"box":[0.1,0.1,0.1,0.3]}),
        json!({"box":[0.1,0.1,0.8,0.4],"polygon":[[0.1,0.1],[0.8,0.4],[0.8,0.1],[0.1,0.4]]}),
        json!({"box":[0.1,0.1,0.8,0.4],"polygon":[[0.1,0.1],[0.8,0.4],[1.1,0.1]]}),
    ] {
        assert!(parse(bad).is_err());
    }
    assert!(parse(Value::Null).unwrap().region.is_none());
    req.points[0].x = f64::NAN;
    assert!(req.validate().is_err());
}

#[test]
fn only_reviewable_typed_plans_are_accepted_and_point_gestures_never_change_tools() {
    let mut req = request("r", "s");
    let plan = json!({
        "title":"浅笑","description":"只改嘴角","tool":"inpaint",
        "prompt":"light smile","negativePrompt":"grin","strength":0.4,
        "recommended":true,"region":{"box":[0.4,0.5,0.6,0.6]}
    });
    let mut alternative = plan.clone();
    alternative["recommended"] = false.into();
    alternative["region"]["box"] = json!([0.1, 0.2, 0.6, 0.7]);
    let reply = json!({"message":"请核对选区。","plans":[plan,alternative]});
    let answer = Answer::parse(&reply.to_string(), &req, [100, 100]).unwrap();
    assert_eq!(answer.plans.len(), 2);
    assert_ne!(
        answer.plans[0].region.as_ref().unwrap().bounds,
        answer.plans[1].region.as_ref().unwrap().bounds
    );
    for (key, value) in [
        ("tool", json!("execute")),
        ("strength", json!(1.5)),
        ("prompt", json!("pst-fixture")),
        ("enqueue", json!(true)),
    ] {
        let mut bad = reply.clone();
        bad["plans"][0][key] = value;
        assert!(Answer::parse(&bad.to_string(), &req, [100, 100]).is_err());
    }
    req.mode = Mode::Locate;
    assert!(Answer::parse(&reply.to_string(), &req, [100, 100])
        .unwrap()
        .plans
        .is_empty());
}

#[tokio::test]
async fn no_account_or_program_access_before_consent_or_for_a_stale_or_replaced_source() {
    let f = Fixture::new();
    let source = f.save(&png());
    let assistant = Assistant::default();
    let mut req = request("initial", &source.id);
    req.consent = false;
    assert!(assistant
        .ask(f.core.clone(), req)
        .await
        .unwrap_err()
        .to_string()
        .contains("Google"));
    assistant.cancel(None, "pre-cancel").await;
    assert_eq!(
        assistant
            .ask(f.core.clone(), request("pre-cancel", &source.id))
            .await
            .unwrap_err(),
        cancelled()
    );
    let mut follow = request("follow", &source.id);
    follow.mode = Mode::Discuss;
    follow.message = "把发夹换成星星".into();
    follow.session_id = Some("expired".into());
    assert_eq!(
        assistant.ask(f.core.clone(), follow).await.unwrap_err(),
        expired()
    );
    fs::write(
        &source.path,
        embed_png_text_chunks(&png(), &[("Comment", "changed")]).unwrap(),
    )
    .unwrap();
    let err = assistant
        .ask(f.core.clone(), request("changed", &source.id))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("索引"));
    assert!(assistant.sessions.lock().active.is_none());
    assert!(f.gateway.calls().is_empty());
}

#[test]
fn optional_controls_must_be_typed_in_range_and_belong_to_the_tool() {
    let req = request("r", "s");
    let parse = |tool: &str, options: Value| {
        let mut plan = json!({
            "title":"自然微笑","description":"调整表情","tool":tool,
            "prompt":"light smile","negativePrompt":"grin","strength":0.4,
            "recommended":true,"region":null
        });
        plan.as_object_mut()
            .unwrap()
            .extend(options.as_object().unwrap().clone());
        Answer::parse(
            &json!({"message":"请确认","plans":[plan]}).to_string(),
            &req,
            [64, 64],
        )
    };
    for (tool, options) in [
        ("emotion", json!({"emotion":EMOTIONS[0],"defry":5})),
        ("colorize", json!({"defry":0})),
        ("lineArt", json!({"sketch":false})),
        ("variation", json!({"count":4})),
        ("variation", json!({"count":1})),
        ("inpaint", json!({})),
    ] {
        let answer = parse(tool, options.clone()).unwrap();
        let plan = serde_json::to_value(&answer.plans[0]).unwrap();
        for key in ["emotion", "defry", "sketch", "count"] {
            assert_eq!(plan.get(key), options.get(key));
        }
    }
    for (tool, options) in [
        ("emotion", json!({"emotion":"unsupported"})),
        ("emotion", json!({"defry":6})),
        ("emotion", json!({"defry":-1})),
        ("emotion", json!({"defry":1.1})),
        ("colorize", json!({"emotion":EMOTIONS[0]})),
        ("lineArt", json!({"sketch":1})),
        ("variation", json!({"count":5})),
        ("variation", json!({"count":0})),
        ("variation", json!({"count":"2"})),
        ("variation", json!({"defry":0})),
        ("upscale", json!({"scale":4})),
        ("inpaint", json!({"count":null})),
        ("background", json!({"sketch":false})),
        ("cleanup", json!({"defry":0})),
        ("focus", json!({"count":1})),
        ("enhance", json!({"count":2})),
    ] {
        assert!(
            parse(tool, options).is_err(),
            "accepted invalid {tool} controls"
        );
    }
}
