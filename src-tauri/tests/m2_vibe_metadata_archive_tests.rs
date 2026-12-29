use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::{write::ZlibEncoder, Compression, Crc};
use image::{ImageFormat, Rgba, RgbaImage};
use nai_studio::{
    archive::{
        archive_generated_png, delete_archived_image_record, query_archived_images,
        reindex_archive_directory, set_archived_image_starred,
    },
    db::StudioDb,
    domain::{
        AccountState, CharacterPosition, CharacterPrompt, EffortMode, EncodedVibePayload,
        GenerationRecipe, ModelId, PreciseRefType, PreciseReference, QualityTags, ResolvedPrompt,
        UcPreset,
    },
    gateway::{FakeNovelAiGateway, GatewayCall, NovelAiGateway},
    metadata::{
        embed_png_text_chunks, embed_stealth_pngcomp, embed_stealth_pnginfo, extract_raw_metadata,
        model_from_source, reverse_import_from_bytes, STEALTH_MAX_PIXELS,
    },
    protocol::compile_generation_request,
    vault::MemoryCredentialVault,
    vibe::{
        count_uncached_vibes, embed_naidata, encode_or_get_cached_vibe, encoding_vibe,
        export_naiv4vibe, export_naiv4vibebundle, extract_naidata, image_sha256, image_vibe,
        import_naiv4vibe, import_naiv4vibebundle, import_vibes, is_vibe_cached,
        normalize_vibe_strengths, params_key, params_sha256, send_encode_vibe_http, VibeCache,
    },
    StudioCore, StudioError, StudioResult,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Cursor, Write},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};
use tempfile::tempdir;
use tokio::sync::Barrier;

const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[test]
fn v5_transparent_wire_tags_and_reverse_import_roundtrip() {
    let png = sample_png_bytes(32, 32, 21);
    for (tier, hint, suffix) in [
        (QualityTags::None, 0, "transparent background"),
        (
            QualityTags::Standard,
            1,
            "transparent background, very aesthetic, masterpiece, no text",
        ),
        (
            QualityTags::Light,
            3,
            "transparent background, very aesthetic, amazing quality, no text",
        ),
    ] {
        for (base, wire) in [
            ("", suffix.to_owned()),
            ("city, background", format!("city, background, {suffix}")),
            (
                "transparent background",
                format!("transparent background, {suffix}"),
            ),
            ("text: HELLO", format!("{suffix}text: HELLO")),
            (
                "text: poster, transparent background",
                format!("{suffix}text: poster, transparent background"),
            ),
            (
                "old no texttext: literal",
                format!("old no texttext: literal, {suffix}"),
            ),
            (
                "background, transparent backgroundtext: literal",
                format!("background, transparent backgroundtext: literal, {suffix}"),
            ),
            (
                "transparent backgroundtext: literal",
                format!("transparent backgroundtext: literal, {suffix}"),
            ),
            (
                "city, text: HELLO|sea",
                format!("city,, {suffix} text: HELLO|sea"),
            ),
        ] {
            let recipe = GenerationRecipe {
                model: ModelId::V5Full,
                seed: Some(123),
                transparent: true,
                quality_tags: tier,
                prompt: base.into(),
                ..GenerationRecipe::default()
            };
            let wire_prompt = compile_generation_request(&recipe).unwrap().resolved.prompt;
            assert_eq!(wire_prompt, wire);
            let bytes = embed_png_text_chunks(
                &png,
                &[(
                    "Comment",
                    &json!({
                        "model": recipe.model,
                        "prompt": wire_prompt,
                        "tag_hint_qt": hint,
                        "tag_hint_transparent_background": true,
                        "seed": 123,
                    })
                    .to_string(),
                )],
            )
            .unwrap();
            let imported = reverse_import_from_bytes(&bytes, false).unwrap().recipe;
            let joined_only = tier == QualityTags::None && base == "text: HELLO";
            let expected = if joined_only {
                wire.as_str()
            } else if tier == QualityTags::None && base == "text: poster, transparent background" {
                "transparent backgroundtext: poster"
            } else {
                base
            };
            assert_eq!(imported.prompt, expected);
            assert_eq!(imported.quality_tags, tier);
            assert_eq!(imported.transparent, !joined_only);
        }
        for (wire, recovered) in [
            (format!("background, {suffix}"), "background"),
            (format!("city, background, {suffix}"), "city, background"),
            (format!("background, {suffix}text: HELLO"), "text: HELLO"),
        ] {
            let bytes = embed_png_text_chunks(
                &png,
                &[(
                    "Comment",
                    &json!({
                        "model": ModelId::V5Full,
                        "prompt": wire,
                        "tag_hint_qt": hint,
                        "tag_hint_transparent_background": 1,
                        "seed": 123,
                    })
                    .to_string(),
                )],
            )
            .unwrap();
            let imported = reverse_import_from_bytes(&bytes, false).unwrap().recipe;
            let joined_only = tier == QualityTags::None && recovered == "text: HELLO";
            assert_eq!(imported.prompt, if joined_only { &wire } else { recovered });
            assert_eq!(imported.quality_tags, tier);
            assert_eq!(imported.transparent, !joined_only);
        }
    }
    let transparent_user_tags = "background, transparent background";
    let bytes = embed_png_text_chunks(
        &png,
        &[(
            "Comment",
            &json!({
                "model": ModelId::V5Full,
                "prompt": transparent_user_tags,
                "tag_hint_qt": 0,
            })
            .to_string(),
        )],
    )
    .unwrap();
    let imported = reverse_import_from_bytes(&bytes, false).unwrap().recipe;
    assert_eq!(imported.prompt, transparent_user_tags);
    assert!(!imported.transparent);
}

#[tokio::test]
async fn paid_vibe_cache_follows_archive_and_explicit_bundle_export() {
    let dir = tempdir().unwrap();
    let archive_dir = dir.path().join("archive");
    let db_path = dir.path().join("archive.sqlite");
    let db = StudioDb::open(&db_path).unwrap();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let model = ModelId::V45Full;
    let mut vibe = image_vibe("Local style".into(), model, &sample_png_bytes(32, 32, 10)).unwrap();
    vibe.mask = Some(STANDARD.encode(b"private mask"));
    let encoding = STANDARD.encode(b"paid active vector");
    gateway.set_vibe(Ok(EncodedVibePayload {
        model,
        params_sha256: String::new(),
        encoding: encoding.clone(),
    }));
    let paid = encode_or_get_cached_vibe(&db, gateway.as_ref(), "pst-fake-token", &vibe, model)
        .await
        .unwrap();
    let png = embed_png_text_chunks(
        &sample_png_bytes(32, 32, 22),
        &[
            ("Source", "NovelAI Diffusion V4.5 F3D95188"),
            ("Comment", r#"{"prompt":"city","seed":32}"#),
        ],
    )
    .unwrap();
    let recipe = GenerationRecipe {
        model,
        vibes: vec![vibe.clone()],
        ..GenerationRecipe::default()
    };
    let resolved = ResolvedPrompt {
        prompt: "city".into(),
        negative_prompt: "".into(),
        seed: 32,
        characters: vec![],
    };
    let archived =
        archive_generated_png(&db, &archive_dir, &png, &recipe, &resolved, None).unwrap();
    assert_eq!(archived.recipe.vibes[0].encodings, vec![paid]);
    assert_eq!(archived.model_hash.as_deref(), Some("F3D95188"));
    assert_eq!(fs::read(&archived.path).unwrap(), png);
    assert_eq!(
        query_archived_images(&db, Some("f3d95188"), None, None, false, 10, 0).unwrap()[0].id,
        archived.id
    );
    let core = StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap();
    let file = core.export_vibe_bundle(vec![vibe], false).unwrap();
    let json: Value = serde_json::from_str(&file).unwrap();
    assert_eq!(json["type"], "encoding");
    for field in ["image", "thumbnail", "createdAt", "mask"] {
        assert!(json.get(field).is_none(), "leaked field: {field}");
    }
    assert!(json["importInfo"].get("mask").is_none());
    assert_eq!(
        json["encodings"]["v4-5full"],
        json!({"unknown": {"encoding": encoding}})
    );
    assert_eq!(json["id"], image_sha256(encoding.as_bytes()));
    let fresh = StudioDb::open(dir.path().join("fresh.sqlite")).unwrap();
    let imported = import_naiv4vibe(file.as_bytes()).unwrap();
    assert!(is_vibe_cached(&fresh, &imported, model).unwrap());
    let shared = core.export_archived_vibe_png(&archived.id).unwrap();
    let shared_vibes = core
        .reverse_import_image(STANDARD.encode(shared))
        .unwrap()
        .recipe
        .vibes;
    assert!(is_vibe_cached(&fresh, &shared_vibes[0], model).unwrap());
    assert_eq!(shared_vibes[0].encodings[0].encoding, encoding);
    let reused =
        encode_or_get_cached_vibe(&fresh, gateway.as_ref(), "pst-fake-token", &imported, model)
            .await
            .unwrap();
    assert_eq!(reused.encoding, encoding);
    assert_eq!(gateway.calls().len(), 1);
}

#[test]
fn archived_vibe_share_checks_retained_stealth_and_prefers_outer_naidata() {
    let dir = tempdir().unwrap();
    let db = StudioDb::in_memory().unwrap();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let model = ModelId::V45Full;
    let active = encoding_vibe("Safe copy".into(), model, "active-vector", 0.7, 0.6).unwrap();
    let old = encoding_vibe("Hidden vector".into(), model, "old-vector", 0.7, 0.6).unwrap();
    let mut private = image_vibe("Private".into(), model, &sample_png_bytes(8, 8, 4)).unwrap();
    private.thumbnail = Some(format!(
        "data:image/png;base64,{}",
        STANDARD.encode(sample_png_bytes(4, 4, 4))
    ));
    private.mask = Some(STANDARD.encode(b"private mask"));
    let private_data = STANDARD.encode(export_naiv4vibe(&private, model).unwrap());
    let clean_data = STANDARD.encode(export_naiv4vibe(&old, model).unwrap());
    let mut variant_mask: Value =
        serde_json::from_slice(&export_naiv4vibe(&old, model).unwrap()).unwrap();
    variant_mask["encodings"]["v4-5full"]["unknown"]["params"] =
        json!({"mask": private.mask, "information_extracted": 0.7});
    let variant_data = STANDARD.encode(variant_mask.to_string());
    let comment = json!({"model": model, "prompt": "city", "seed": 19}).to_string();
    let rgba = sample_rgba(256, 128, 22);
    let recipe = GenerationRecipe {
        model,
        vibes: vec![active.clone()],
        ..GenerationRecipe::default()
    };
    let resolved = ResolvedPrompt {
        prompt: "city".into(),
        negative_prompt: String::new(),
        seed: 19,
        characters: vec![],
    };
    let archive = |bytes: &[u8]| {
        archive_generated_png(&db, dir.path(), bytes, &recipe, &resolved, None).unwrap()
    };

    // Outer naidata wins on import but does not remove private alpha LSBs.
    let hidden_private = embed_stealth_pngcomp(
        &rgba,
        &json!({"Comment": comment, "naidata": private_data}).to_string(),
    )
    .unwrap();
    assert_eq!(
        reverse_import_from_bytes(&hidden_private, false)
            .unwrap()
            .recipe
            .vibes,
        vec![private]
    );
    let with_outer = embed_naidata(&hidden_private, std::slice::from_ref(&active), model).unwrap();
    assert_eq!(
        reverse_import_from_bytes(&with_outer, false)
            .unwrap()
            .recipe
            .vibes,
        vec![active.clone()]
    );
    let outer_comment = embed_png_text_chunks(&with_outer, &[("Comment", &comment)]).unwrap();
    let hidden_mask = embed_stealth_pnginfo(
        &rgba,
        &json!({"Comment": comment, "naidata": variant_data}).to_string(),
    )
    .unwrap();
    let unknown = embed_stealth_pnginfo(
        &rgba,
        &json!({"Comment": comment, "naidata": "unknown payload"}).to_string(),
    )
    .unwrap();
    let refused = [
        hidden_private,
        with_outer,
        outer_comment,
        hidden_mask,
        unknown,
    ]
    .map(|png| (archive(&png), png));
    let clean = embed_stealth_pnginfo(
        &rgba,
        &json!({"Comment": comment, "naidata": clean_data}).to_string(),
    )
    .unwrap();
    let index = archive(&clean);
    let core = StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap();
    for (index, png) in refused {
        assert!(matches!(
            core.export_archived_vibe_png(&index.id),
            Err(StudioError::Validation(err)) if err.contains("Stealth") && err.contains("拒绝")
        ));
        assert_eq!(fs::read(&index.path).unwrap(), png);
    }

    let copy = core.export_archived_vibe_png(&index.id).unwrap();
    assert_eq!(extract_naidata(&copy).unwrap(), vec![active.clone()]);
    let imported = reverse_import_from_bytes(&copy, false).unwrap().recipe;
    assert_eq!(imported.vibes, vec![active]);
    assert_eq!(imported.prompt, "city");
    assert_eq!(fs::read(&index.path).unwrap(), clean);
    assert_eq!(
        strip_ancillary_png_chunks(&copy),
        strip_ancillary_png_chunks(&clean)
    );
    assert!(gateway.calls().is_empty());
}

#[test]
fn archived_share_png_replaces_naidata_with_active_vectors_only() {
    let dir = tempdir().unwrap();
    let db = StudioDb::in_memory().unwrap();
    let archive_dir = dir.path().join("art");
    let model = ModelId::V45Curated;
    let other = ModelId::V45Full;
    let rgba = sample_rgba(96, 96, 77);
    let authored = json!({"model": model, "prompt": "city", "seed": 32,
        "reference_image_multiple": ["active-masked", "active-encoding-only"]})
    .to_string();
    let source = "NovelAI Diffusion V4.5 1234ABCD";
    let stealth_png = embed_stealth_pngcomp(
        &rgba,
        &json!({"Source": source, "Comment": authored}).to_string(),
    )
    .unwrap();
    let mut active = image_vibe("Masked ref".into(), model, &sample_png_bytes(32, 32, 17)).unwrap();
    active.mask = Some(STANDARD.encode(b"private mask"));
    active.information_extracted = 0.8;
    active.strength = 0.25;
    active.encodings = vec![
        EncodedVibePayload {
            model,
            params_sha256: params_sha256(0.8, active.mask.as_deref()),
            encoding: "active-masked".into(),
        },
        EncodedVibePayload {
            model: other,
            params_sha256: params_sha256(0.8, active.mask.as_deref()),
            encoding: "not-this-model".into(),
        },
        EncodedVibePayload {
            model,
            params_sha256: params_sha256(0.99, active.mask.as_deref()),
            encoding: "not-this-parameter".into(),
        },
    ];
    let existing = encoding_vibe(
        "Portable ref".into(),
        model,
        "active-encoding-only",
        0.7,
        0.55,
    )
    .unwrap();
    let mut disabled = encoding_vibe("Disabled".into(), model, "do-not-include", 0.8, 0.6).unwrap();
    disabled.enabled = false;
    let png = embed_png_text_chunks(
        &stealth_png,
        &[
            ("Source", source),
            ("Software", "NovelAI"),
            ("Comment", &authored),
        ],
    )
    .unwrap();
    let png = embed_naidata(&png, std::slice::from_ref(&active), model).unwrap();
    let recipe = GenerationRecipe {
        model,
        vibes: vec![active.clone(), disabled, existing],
        ..GenerationRecipe::default()
    };
    let resolved = ResolvedPrompt {
        prompt: "city".into(),
        negative_prompt: "".into(),
        seed: 32,
        characters: vec![],
    };
    let archived = archive_generated_png(
        &db,
        &archive_dir,
        &png,
        &recipe,
        &resolved,
        Some("DEADBEEF"),
    )
    .unwrap();
    assert_eq!(archived.model_hash.as_deref(), Some("1234ABCD"));
    let stealth =
        archive_generated_png(&db, &archive_dir, &stealth_png, &recipe, &resolved, None).unwrap();
    assert_eq!(stealth.model_hash.as_deref(), Some("1234ABCD"));
    let inactive = [
        GenerationRecipe {
            model: ModelId::V5Full,
            ..recipe.clone()
        },
        GenerationRecipe {
            precise_references: vec![PreciseReference {
                image_base64: active.image_base64.clone().unwrap(),
                kind: PreciseRefType::Style,
                enabled: true,
                strength: 0.7,
                fidelity: 0.5,
                prefer_same_outfit: false,
            }],
            ..recipe.clone()
        },
        GenerationRecipe {
            vibes: vec![
                image_vibe("Uncached".into(), model, &sample_png_bytes(32, 32, 9)).unwrap(),
            ],
            ..recipe
        },
    ];
    let ids = inactive
        .iter()
        .map(|recipe| {
            archive_generated_png(&db, &archive_dir, &png, recipe, &resolved, None)
                .unwrap()
                .id
        })
        .collect::<Vec<_>>();
    let gateway = Arc::new(FakeNovelAiGateway::default());
    let core = StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        gateway.clone(),
    )
    .unwrap();
    assert!(core.can_export_archived_vibe_png(&archived.id).unwrap());
    for id in ids {
        assert!(!core.can_export_archived_vibe_png(&id).unwrap());
        assert!(matches!(
            core.export_archived_vibe_png(&id),
            Err(StudioError::Validation(_))
        ));
    }
    assert!(matches!(
        core.export_archived_vibe_png("unknown"),
        Err(StudioError::NotFound(_))
    ));
    let share = core.export_archived_vibe_png(&archived.id).unwrap();
    assert_eq!(fs::read(&archived.path).unwrap(), png);
    assert_eq!(
        strip_ancillary_png_chunks(&share),
        strip_ancillary_png_chunks(&png)
    );
    assert_eq!(
        reverse_import_from_bytes(&strip_ancillary_png_chunks(&share), false)
            .unwrap()
            .source,
        source,
    );
    let mut fields = extract_raw_metadata(&share).unwrap();
    let data = STANDARD.decode(fields.remove("naidata").unwrap()).unwrap();
    let mut original = extract_raw_metadata(&png).unwrap();
    original.remove("naidata");
    assert_eq!(fields, original);
    let doc: Value = serde_json::from_slice(&data).unwrap();
    let entries = doc["vibes"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    for entry in entries {
        assert_eq!(entry["type"], "encoding");
        assert!(entry.get("image").is_none());
        assert!(entry.get("thumbnail").is_none());
        assert!(entry["importInfo"].get("mask").is_none());
        let encodings = entry["encodings"].as_object().unwrap();
        assert_eq!(encodings.len(), 1);
        let variant = &encodings["v4-5curated"]["unknown"];
        assert!(variant.get("params").is_none());
    }
    let restored = core.reverse_import_image(STANDARD.encode(&share)).unwrap();
    assert_eq!(restored.recipe.prompt, "city");
    let vibes = restored.recipe.vibes;
    assert_eq!(vibes.len(), 2);
    assert_eq!(vibes[0].strength, 0.25);
    assert_eq!(vibes[0].information_extracted, 0.8);
    assert_eq!(vibes[0].encodings[0].encoding, "active-masked");
    assert_eq!(vibes[1].encodings[0].encoding, "active-encoding-only");
    let fresh = StudioDb::in_memory().unwrap();
    assert_eq!(count_uncached_vibes(&fresh, &vibes, model).unwrap(), 0);
    let card = embed_naidata(&sample_png_bytes(96, 96, 87), &vibes, model).unwrap();
    let err = core
        .reverse_import_image(STANDARD.encode(&card))
        .unwrap_err();
    assert_eq!(serde_json::to_value(err).unwrap()["code"], "NoMetadata");
    assert_eq!(
        core.import_vibe_file(STANDARD.encode(&card), "vibe.png".into())
            .unwrap(),
        vibes
    );
    assert!(gateway.calls().is_empty());
    fs::write(&archived.path, sample_png_bytes(96, 96, 92)).unwrap();
    assert!(matches!(
        core.export_archived_vibe_png(&archived.id),
        Err(StudioError::Validation(_))
    ));
}

fn sample_rgba(width: u32, height: u32, seed_byte: u8) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, y| {
        Rgba([
            ((x * 17 + u32::from(seed_byte)) % 256) as u8,
            ((y * 31 + u32::from(seed_byte)) % 256) as u8,
            ((x + y + u32::from(seed_byte)) % 256) as u8,
            255,
        ])
    })
}

fn sample_png_bytes(width: u32, height: u32, seed_byte: u8) -> Vec<u8> {
    let img = sample_rgba(width, height, seed_byte);
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
}

fn make_png_chunk(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(12 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    let mut crc = Crc::new();
    crc.update(kind);
    crc.update(body);
    out.extend_from_slice(&crc.sum().to_be_bytes());
    out
}

/// Inject raw PNG chunks right after IHDR so tests can synthesize `tEXt`, `zTXt`,
/// compressed `iTXt`, and `eXIf` containers.
fn inject_png_chunks_after_ihdr(png: &[u8], raw_chunks: &[Vec<u8>]) -> Vec<u8> {
    assert!(png.starts_with(PNG_SIG));
    let ihdr_len = u32::from_be_bytes(png[8..12].try_into().unwrap()) as usize;
    let split_at = 8 + 12 + ihdr_len;
    let mut out = Vec::new();
    out.extend_from_slice(&png[..split_at]);
    for chunk in raw_chunks {
        out.extend_from_slice(chunk);
    }
    out.extend_from_slice(&png[split_at..]);
    out
}

/// Strip all text/EXIF chunks from a PNG, keeping only critical chunks so only pixel LSBs remain.
fn strip_ancillary_png_chunks(png: &[u8]) -> Vec<u8> {
    assert!(png.starts_with(PNG_SIG));
    let mut out = PNG_SIG.to_vec();
    let mut i = 8usize;
    while i + 8 <= png.len() {
        let len = u32::from_be_bytes(png[i..i + 4].try_into().unwrap()) as usize;
        let kind = &png[i + 4..i + 8];
        let end = i + 12 + len;
        if matches!(kind, b"IHDR" | b"PLTE" | b"IDAT" | b"IEND") {
            out.extend_from_slice(&png[i..end]);
        }
        if kind == b"IEND" {
            break;
        }
        i = end;
    }
    out
}

/// Build a minimal valid little-endian TIFF Exif payload containing IFD0 -> ExifIFD (0x8769)
/// -> UserComment (0x9286) with `user_comment` bytes.
fn build_tiff_exif_user_comment(user_comment: &[u8]) -> Vec<u8> {
    let mut tiff = Vec::new();
    // Little-endian TIFF header: "II", magic 42, IFD0 at offset 8
    tiff.extend_from_slice(b"II");
    tiff.extend_from_slice(&42u16.to_le_bytes());
    tiff.extend_from_slice(&8u32.to_le_bytes());

    // IFD0 at offset 8: 1 entry (0x8769 ExifIFDPointer, LONG=4, count=1, value=26), next IFD=0
    let exif_ifd_offset = 8u32 + 2 + 12 + 4; // 26
    tiff.extend_from_slice(&1u16.to_le_bytes());
    tiff.extend_from_slice(&0x8769u16.to_le_bytes());
    tiff.extend_from_slice(&4u16.to_le_bytes());
    tiff.extend_from_slice(&1u32.to_le_bytes());
    tiff.extend_from_slice(&exif_ifd_offset.to_le_bytes());
    tiff.extend_from_slice(&0u32.to_le_bytes());

    // Exif SubIFD at offset 26: 1 entry (0x9286 UserComment, UNDEFINED=7)
    let data_offset = exif_ifd_offset + 2 + 12 + 4; // 44
    assert!(user_comment.len() > 4);
    tiff.extend_from_slice(&1u16.to_le_bytes());
    tiff.extend_from_slice(&0x9286u16.to_le_bytes());
    tiff.extend_from_slice(&7u16.to_le_bytes());
    tiff.extend_from_slice(&(user_comment.len() as u32).to_le_bytes());
    tiff.extend_from_slice(&data_offset.to_le_bytes());
    tiff.extend_from_slice(&0u32.to_le_bytes());
    tiff.extend_from_slice(user_comment);
    tiff
}

#[tokio::test]
async fn vibe_sha256_cache_deduplicates_across_runs_restarts_and_parameter_changes() {
    let dir = tempdir().unwrap();
    let sqlite_path = dir.path().join("vibe_cache_test.sqlite");
    let db = StudioDb::open(&sqlite_path).unwrap();
    let gateway = FakeNovelAiGateway::default();
    let token = "pst-vibe-cache-test-token";

    let raw_png = sample_png_bytes(32, 32, 7);
    let mut vibe_a = image_vibe("Style Ref A".into(), ModelId::V45Full, &raw_png).unwrap();
    assert_eq!(vibe_a.information_extracted, 0.7);
    assert_eq!(vibe_a.strength, 0.6);

    // A duplicate Vibe with a different reference strength shares the exact encoding cache key!
    let mut vibe_a_stronger = vibe_a.clone();
    vibe_a_stronger.strength = 0.9;
    let mut disabled_vibe = image_vibe(
        "Disabled".into(),
        ModelId::V45Full,
        &sample_png_bytes(16, 16, 99),
    )
    .unwrap();
    disabled_vibe.enabled = false;

    assert!(!is_vibe_cached(&db, &vibe_a, ModelId::V45Full).unwrap());
    // V5 models suspend Vibes and never incur encoding charges.
    assert!(!is_vibe_cached(&db, &vibe_a, ModelId::V5Full).unwrap());
    assert_eq!(
        count_uncached_vibes(
            &db,
            &[vibe_a.clone(), vibe_a_stronger.clone(), disabled_vibe],
            ModelId::V5Full
        )
        .unwrap(),
        0
    );
    assert_eq!(
        count_uncached_vibes(
            &db,
            &[vibe_a.clone(), vibe_a_stronger.clone()],
            ModelId::V45Full
        )
        .unwrap(),
        1
    );

    // First encode: cache miss -> calls gateway.encode_vibe once and writes to SQLite.
    gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: params_sha256(0.7, None),
        encoding: STANDARD.encode(b"v45-full-vector-0.7"),
    }));
    let encoded_1 = encode_or_get_cached_vibe(&db, &gateway, token, &vibe_a, ModelId::V45Full)
        .await
        .unwrap();
    assert_eq!(encoded_1.encoding, STANDARD.encode(b"v45-full-vector-0.7"));
    assert_eq!(encoded_1.params_sha256, params_sha256(0.7, None));
    assert_eq!(gateway.calls().len(), 1);
    assert_eq!(
        gateway.calls()[0],
        GatewayCall::EncodeVibe {
            model: ModelId::V45Full,
            image_bytes: raw_png.clone(),
            information_extracted: 0.7,
            imported_mask: None,
        }
    );

    // Cache hit verification via preflight helpers.
    assert!(is_vibe_cached(&db, &vibe_a, ModelId::V45Full).unwrap());
    assert_eq!(
        count_uncached_vibes(&db, &[vibe_a.clone(), vibe_a_stronger], ModelId::V45Full).unwrap(),
        0
    );

    // Second encode with identical image + model + params: ZERO additional gateway calls,
    // even if the gateway would now fail!
    gateway.set_vibe(Err(StudioError::Network));
    let encoded_2 = encode_or_get_cached_vibe(&db, &gateway, token, &vibe_a, ModelId::V45Full)
        .await
        .unwrap();
    assert_eq!(encoded_2, encoded_1);
    assert_eq!(gateway.calls().len(), 1);

    // Direct VibeCache::encode_or_get_cached_vibe also hits the same SQLite row with zero calls.
    let direct_hit = VibeCache::new(&db, &gateway)
        .encode_or_get_cached_vibe(token, ModelId::V45Full, &raw_png, 0.7, None)
        .await
        .unwrap();
    assert_eq!(direct_hit, encoded_1);
    assert_eq!(gateway.calls().len(), 1);

    // Cold database reopen with an unconfigured gateway proves SQLite persistence.
    drop(db);
    let reopened_db = StudioDb::open(&sqlite_path).unwrap();
    let fresh_gateway = FakeNovelAiGateway::default();
    let persisted = encode_or_get_cached_vibe(
        &reopened_db,
        &fresh_gateway,
        token,
        &vibe_a,
        ModelId::V45Full,
    )
    .await
    .unwrap();
    assert_eq!(persisted, encoded_1);
    assert!(fresh_gateway.calls().is_empty());

    // Changing `information_extracted` causes a cache miss.
    vibe_a.information_extracted = 1.0;
    assert!(!is_vibe_cached(&reopened_db, &vibe_a, ModelId::V45Full).unwrap());
    fresh_gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: params_sha256(1.0, None),
        encoding: STANDARD.encode(b"v45-full-vector-1.0"),
    }));
    let encoded_ie1 = encode_or_get_cached_vibe(
        &reopened_db,
        &fresh_gateway,
        token,
        &vibe_a,
        ModelId::V45Full,
    )
    .await
    .unwrap();
    assert_eq!(
        encoded_ie1.encoding,
        STANDARD.encode(b"v45-full-vector-1.0")
    );
    assert_eq!(fresh_gateway.calls().len(), 1);

    // Changing `model` (V45Full -> V45Curated) causes a cache miss.
    assert!(!is_vibe_cached(&reopened_db, &vibe_a, ModelId::V45Curated).unwrap());
    fresh_gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Curated,
        params_sha256: params_sha256(1.0, None),
        encoding: STANDARD.encode(b"v45-curated-vector-1.0"),
    }));
    let encoded_curated = encode_or_get_cached_vibe(
        &reopened_db,
        &fresh_gateway,
        token,
        &vibe_a,
        ModelId::V45Curated,
    )
    .await
    .unwrap();
    assert_eq!(
        encoded_curated.encoding,
        STANDARD.encode(b"v45-curated-vector-1.0")
    );
    assert_eq!(fresh_gateway.calls().len(), 2);

    // Adding an imported `mask` causes a cache miss, then caches under mask SHA-256.
    let mask_b64 = STANDARD.encode(sample_png_bytes(8, 8, 3));
    vibe_a.mask = Some(mask_b64.clone());
    assert!(!is_vibe_cached(&reopened_db, &vibe_a, ModelId::V45Full).unwrap());
    fresh_gateway.set_vibe(Ok(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: params_sha256(1.0, Some(&mask_b64)),
        encoding: STANDARD.encode(b"v45-full-masked-vector"),
    }));
    let encoded_masked = encode_or_get_cached_vibe(
        &reopened_db,
        &fresh_gateway,
        token,
        &vibe_a,
        ModelId::V45Full,
    )
    .await
    .unwrap();
    assert_eq!(fresh_gateway.calls().len(), 3);
    let encoded_masked_hit = encode_or_get_cached_vibe(
        &reopened_db,
        &fresh_gateway,
        token,
        &vibe_a,
        ModelId::V45Full,
    )
    .await
    .unwrap();
    assert_eq!(encoded_masked_hit, encoded_masked);
    assert_eq!(fresh_gateway.calls().len(), 3);
}

struct BarrierVibeGateway {
    calls: AtomicUsize,
    barrier: Barrier,
}

#[async_trait]
impl NovelAiGateway for BarrierVibeGateway {
    async fn fetch_account_state(&self, _token: &str) -> StudioResult<AccountState> {
        Ok(AccountState::default())
    }

    async fn encode_vibe(
        &self,
        _token: &str,
        model: ModelId,
        _image_bytes: &[u8],
        information_extracted: f64,
        imported_mask: Option<&str>,
    ) -> StudioResult<EncodedVibePayload> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        Ok(EncodedVibePayload {
            model,
            params_sha256: params_sha256(information_extracted, imported_mask),
            encoding: STANDARD.encode(b"single-flight-vector"),
        })
    }
}

#[tokio::test]
async fn concurrent_vibe_encodings_coalesce_into_single_paid_gateway_request() {
    let db = Arc::new(StudioDb::in_memory().unwrap());
    let gateway = Arc::new(BarrierVibeGateway {
        calls: AtomicUsize::new(0),
        barrier: Barrier::new(4),
    });
    let png = Arc::new(sample_png_bytes(24, 24, 42));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let db = db.clone();
        let gateway = gateway.clone();
        let png = png.clone();
        handles.push(tokio::spawn(async move {
            gateway.barrier.wait().await;
            VibeCache::new(&db, gateway.as_ref())
                .encode_or_get_cached_vibe("pst-concurrent", ModelId::V45Full, &png, 0.7, None)
                .await
                .unwrap()
        }));
    }
    for handle in handles {
        let payload = handle.await.unwrap();
        assert_eq!(payload.encoding, STANDARD.encode(b"single-flight-vector"));
    }
    assert_eq!(gateway.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn send_encode_vibe_http_rejects_bad_tokens_v5_models_and_damaged_images_before_network() {
    let client = reqwest::Client::new();
    let valid_png = sample_png_bytes(16, 16, 1);

    assert_eq!(
        send_encode_vibe_http(
            &client,
            "bad-token",
            ModelId::V45Full,
            &valid_png,
            0.7,
            None
        )
        .await,
        Err(StudioError::InvalidToken)
    );
    assert!(matches!(
        send_encode_vibe_http(&client, "pst-valid", ModelId::V5Full, &valid_png, 0.7, None).await,
        Err(StudioError::Validation(_))
    ));
    assert!(matches!(
        send_encode_vibe_http(
            &client,
            "pst-valid",
            ModelId::V45Full,
            b"not-a-valid-png",
            0.7,
            None
        )
        .await,
        Err(StudioError::Validation(_))
    ));
}

#[test]
fn multi_vibe_strength_normalization_matches_official_rules() {
    // Fewer than 2 vibes: never normalized even when > 1.0.
    assert_eq!(normalize_vibe_strengths(&[1.8], true), vec![1.8]);
    assert_eq!(normalize_vibe_strengths(&[], true), Vec::<f64>::new());

    // Sum of absolute strengths <= 1.0: unchanged.
    assert_eq!(normalize_vibe_strengths(&[0.4, 0.6], true), vec![0.4, 0.6]);
    assert_eq!(
        normalize_vibe_strengths(&[0.5, -0.4], true),
        vec![0.5, -0.4]
    );

    // Sum of absolute strengths > 1.0 with normalize=true: scaled by abs sum, preserving signs!
    let scaled = normalize_vibe_strengths(&[0.6, -0.9, 0.5], true);
    assert!((scaled[0] - 0.3).abs() < 1e-12);
    assert!((scaled[1] - -0.45).abs() < 1e-12);
    assert!((scaled[2] - 0.25).abs() < 1e-12);
    assert!((scaled.iter().map(|v| v.abs()).sum::<f64>() - 1.0).abs() < 1e-12);

    // normalize=false: left untouched even when sum > 1.0.
    assert_eq!(
        normalize_vibe_strengths(&[0.6, 0.8, 0.6], false),
        vec![0.6, 0.8, 0.6]
    );
}

#[tokio::test]
async fn naiv4vibe_bundle_and_png_naidata_roundtrip_and_reject_unsafe_thumbnails_or_ids() {
    let raw_png_1 = sample_png_bytes(48, 32, 11);
    let mask_b64 = STANDARD.encode(sample_png_bytes(16, 16, 22));
    let mut item_1 = image_vibe("Sunset Palette".into(), ModelId::V45Full, &raw_png_1).unwrap();
    item_1.information_extracted = 1.0;
    item_1.strength = 0.75;
    item_1.mask = Some(mask_b64.clone());
    item_1.encodings.push(EncodedVibePayload {
        model: ModelId::V45Full,
        params_sha256: params_sha256(1.0, Some(&mask_b64)),
        encoding: STANDARD.encode(b"sunset-v45full-vector"),
    });

    // Export single .naiv4vibe and verify JSON structure, JS whole-number formatting, and mask preservation.
    let exported = export_naiv4vibe(&item_1, ModelId::V45Full).unwrap();
    let exported_text = String::from_utf8(exported.clone()).unwrap();
    assert!(exported_text.contains("\"information_extracted\": 1"));
    assert!(!exported_text.contains("\"information_extracted\": 1.0"));
    let exported_json: Value = serde_json::from_slice(&exported).unwrap();
    assert_eq!(exported_json["identifier"], "novelai-vibe-transfer");
    assert_eq!(exported_json["version"], 1);
    assert_eq!(exported_json["type"], "image");
    assert_eq!(exported_json["importInfo"]["mask"], mask_b64);
    let portable_key = params_key(1.0, Some(&mask_b64));
    assert_eq!(
        exported_json["encodings"]["v4-5full"][&portable_key]["encoding"],
        STANDARD.encode(b"sunset-v45full-vector")
    );
    assert!(exported_json["thumbnail"]
        .as_str()
        .unwrap()
        .starts_with("data:image/jpeg;base64,"));

    let reimported = import_naiv4vibe(&exported).unwrap();
    assert_eq!(reimported.id, item_1.id);
    assert_eq!(reimported.name, "Sunset Palette");
    assert_eq!(reimported.mask.as_deref(), Some(mask_b64.as_str()));
    assert_eq!(reimported.information_extracted, 1.0);
    assert_eq!(reimported.strength, 0.75);

    // Imported vector satisfies encode_or_get_cached_vibe without calling the gateway!
    let db = StudioDb::in_memory().unwrap();
    let untouched_gateway = FakeNovelAiGateway::default();
    let resolved_payload = encode_or_get_cached_vibe(
        &db,
        &untouched_gateway,
        "pst-unused",
        &reimported,
        ModelId::V45Full,
    )
    .await
    .unwrap();
    assert_eq!(
        resolved_payload.encoding,
        STANDARD.encode(b"sunset-v45full-vector")
    );
    assert!(untouched_gateway.calls().is_empty());

    // Encoding-only Vibe + image Vibe in a .naiv4vibebundle and PNG `naidata` uncompressed iTXt chunk.
    let item_2 = encoding_vibe(
        "Ink Sketch".into(),
        ModelId::V45Curated,
        &STANDARD.encode(b"curated-only-vector"),
        0.85,
        0.45,
    )
    .unwrap();
    let bundle_bytes =
        export_naiv4vibebundle(&[reimported.clone(), item_2.clone()], ModelId::V45Curated).unwrap();
    let unbundled = import_naiv4vibebundle(&bundle_bytes).unwrap();
    assert_eq!(unbundled.len(), 2);
    assert_eq!(unbundled[0].name, "Sunset Palette");
    assert_eq!(unbundled[1].name, "Ink Sketch");
    assert_eq!(unbundled[1].image_base64, None);

    let carrier_png = sample_png_bytes(20, 20, 55);
    let png_with_naidata = embed_naidata(
        &carrier_png,
        &[reimported.clone(), item_2.clone()],
        ModelId::V45Full,
    )
    .unwrap();
    // Replacing existing naidata drops the old chunk instead of duplicating it.
    let png_replaced = embed_naidata(
        &png_with_naidata,
        std::slice::from_ref(&item_2),
        ModelId::V45Curated,
    )
    .unwrap();
    let extracted_single = extract_naidata(&png_replaced).unwrap();
    assert_eq!(extracted_single.len(), 1);
    assert_eq!(extracted_single[0].id, item_2.id);

    let extracted_bundle = import_vibes(&png_with_naidata, ModelId::V45Full).unwrap();
    assert_eq!(extracted_bundle.len(), 2);
    assert_eq!(extracted_bundle[0].mask.as_deref(), Some(mask_b64.as_str()));

    // SSRF / tracking leak protection: strictly reject non-`data:image/...;base64,` thumbnails!
    for forbidden_thumb in [
        "http://127.0.0.1:8080/ssrf.png",
        "https://evil.example.com/track.jpg",
        "file:///etc/passwd",
        "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
        "data:image/png;base64,not_valid_base64!!!",
    ] {
        let mut bad = exported_json.clone();
        bad["thumbnail"] = json!(forbidden_thumb);
        assert!(
            matches!(
                import_naiv4vibe(&serde_json::to_vec(&bad).unwrap()),
                Err(StudioError::Validation(_))
            ),
            "thumbnail {forbidden_thumb} must be rejected"
        );
    }

    // Strict 64-char lowercase hex SHA-256 ID validation & source digest verification.
    for bad_id in [
        "not-a-hex-id",
        "deadbeef",
        &"A".repeat(64), // uppercase hex must be rejected
        &"0".repeat(64), // valid 64-hex format, but mismatches image SHA-256
    ] {
        let mut bad = exported_json.clone();
        bad["id"] = json!(bad_id);
        assert!(
            matches!(
                import_naiv4vibe(&serde_json::to_vec(&bad).unwrap()),
                Err(StudioError::Validation(_))
            ),
            "id {bad_id} must be rejected"
        );
    }
}

#[test]
fn reexport_vector_id_tracks_first_retained_encoding_after_filtering_v4() {
    let legacy = "v4-vector";
    let retained = "v45-vector";
    let old_id = image_sha256(legacy.as_bytes());
    let new_id = image_sha256(retained.as_bytes());
    let doc = json!({
        "identifier": "novelai-vibe-transfer",
        "version": 1,
        "type": "encoding",
        "id": old_id,
        "encodings": {
            "v4full": {"unknown": {"encoding": legacy}},
            "v4-5full": {"unknown": {"encoding": retained}}
        },
        "name": "Mixed model Vibe"
    });
    let vibe = import_naiv4vibe(doc.to_string().as_bytes()).unwrap();
    assert_eq!(vibe.id, old_id);
    assert_eq!(vibe.encodings.len(), 1);

    let single = export_naiv4vibe(&vibe, ModelId::V45Full).unwrap();
    let bundle = export_naiv4vibebundle(std::slice::from_ref(&vibe), ModelId::V45Full).unwrap();
    for reimported in [
        import_naiv4vibe(&single).unwrap(),
        import_naiv4vibebundle(&bundle).unwrap().remove(0),
    ] {
        assert_eq!(reimported.id, new_id);
        assert_eq!(reimported.encodings, vibe.encodings);
        assert_eq!(reimported.name, vibe.name);
    }
}

#[test]
fn metadata_extracts_across_png_text_ztxt_compressed_itxt_exif_and_column_major_stealth() {
    let base_png = sample_png_bytes(64, 48, 9);

    // 1. PNG `tEXt`, `zTXt`, and compressed `iTXt` in file order — last repeated keyword wins!
    let older_comment = make_png_chunk(
        b"tEXt",
        b"Comment\0{\"prompt\":\"old_ignored_prompt\",\"steps\":10}",
    );
    let mut zlib_enc = ZlibEncoder::new(Vec::new(), Compression::default());
    zlib_enc
        .write_all(b"NovelAI Diffusion V5 657484A5")
        .unwrap();
    let ztxt_source_body = [b"Source\0\0".as_slice(), &zlib_enc.finish().unwrap()].concat();
    let ztxt_source = make_png_chunk(b"zTXt", &ztxt_source_body);

    let final_comment_json = json!({
        "v4_prompt": {
            "caption": {
                "base_caption": "1girl, café, very aesthetic, masterpiece, no text",
                "char_captions": []
            },
            "use_coords": false
        },
        "v4_negative_prompt": {
            "caption": { "base_caption": "", "char_captions": [] }
        },
        "steps": 28,
        "scale": 4.5,
        "seed": 777123
    })
    .to_string();
    let mut itxt_zlib = ZlibEncoder::new(Vec::new(), Compression::default());
    itxt_zlib.write_all(final_comment_json.as_bytes()).unwrap();
    // iTXt: keyword\0 + flag(1) + method(0) + lang\0 + translated\0 + compressed UTF-8
    let mut compressed_itxt_body = b"Comment\0\x01\x00\0\0".to_vec();
    compressed_itxt_body.extend_from_slice(&itxt_zlib.finish().unwrap());
    let newer_comment = make_png_chunk(b"iTXt", &compressed_itxt_body);

    let multi_chunk_png =
        inject_png_chunks_after_ihdr(&base_png, &[older_comment, ztxt_source, newer_comment]);
    let raw = extract_raw_metadata(&multi_chunk_png).unwrap();
    assert_eq!(raw["Source"], "NovelAI Diffusion V5 657484A5");
    let imported_chunks = reverse_import_from_bytes(&multi_chunk_png, false).unwrap();
    assert_eq!(imported_chunks.recipe.model, ModelId::V5Full);
    assert_eq!(imported_chunks.recipe.prompt, "1girl, café");
    assert_eq!(imported_chunks.recipe.quality_tags, QualityTags::Standard);
    assert_eq!(imported_chunks.recipe.steps, 28);
    assert_eq!(imported_chunks.recipe.seed, Some(777123));

    // 2. EXIF `UserComment` (0x9286 in Exif SubIFD 0x8769): test big-endian UNICODE\0 (no BOM),
    //    UTF-16LE BOM UNICODE\0, and ASCII\0\0\0 with trailing NULs.
    let exif_payload_json = json!({
        "Source": "NovelAI Diffusion V4.5 C02D4F98",
        "Comment": json!({
            "v4_prompt": {
                "caption": {
                    "base_caption": "scenery, starry sky, very aesthetic, masterpiece, no text, -0.8::feet::, rating:general",
                    "char_captions": []
                }
            },
            "v4_negative_prompt": {
                "caption": {
                    "base_caption": "blurry, lowres, upscaled, artistic error, scan artifacts, jpeg artifacts, logo, too many watermarks, negative space, blank page, watermark",
                    "char_captions": []
                }
            },
            "tag_hint_qt": 1,
            "tag_hint_uc_preset": 3,
            "steps": 25,
            "scale": 5.5,
            "seed": 314159
        }).to_string()
    })
    .to_string();

    // 2a: UNICODE\0 big-endian without BOM + trailing NULs
    let mut unicode_be = b"UNICODE\0".to_vec();
    for unit in exif_payload_json.encode_utf16() {
        unicode_be.extend_from_slice(&unit.to_be_bytes());
    }
    unicode_be.extend_from_slice(&[0, 0]);
    let exif_chunk_be = make_png_chunk(b"eXIf", &build_tiff_exif_user_comment(&unicode_be));
    let exif_png_be = inject_png_chunks_after_ihdr(&base_png, &[exif_chunk_be]);
    let imported_exif_be = reverse_import_from_bytes(&exif_png_be, false).unwrap();
    assert_eq!(imported_exif_be.recipe.model, ModelId::V45Curated);
    assert_eq!(imported_exif_be.recipe.prompt, "scenery, starry sky");
    assert_eq!(imported_exif_be.recipe.quality_tags, QualityTags::Standard);
    assert_eq!(imported_exif_be.recipe.uc_preset, UcPreset::Light);
    assert_eq!(imported_exif_be.recipe.negative_prompt, "watermark");
    assert_eq!(imported_exif_be.recipe.seed, Some(314159));

    // 2b: UNICODE\0 with UTF-16LE BOM (\xff\xfe)
    let mut unicode_le = b"UNICODE\0\xff\xfe".to_vec();
    for unit in exif_payload_json.encode_utf16() {
        unicode_le.extend_from_slice(&unit.to_le_bytes());
    }
    let exif_chunk_le = make_png_chunk(b"eXIf", &build_tiff_exif_user_comment(&unicode_le));
    let exif_png_le = inject_png_chunks_after_ihdr(&base_png, &[exif_chunk_le]);
    assert_eq!(
        reverse_import_from_bytes(&exif_png_le, false)
            .unwrap()
            .recipe,
        imported_exif_be.recipe
    );

    // 2c: ASCII\0\0\0 header and WebP RIFF EXIF container with \0\0\0\0\0\0\0\0 header!
    let mut ascii_uc = b"ASCII\0\0\0".to_vec();
    ascii_uc.extend_from_slice(exif_payload_json.as_bytes());
    ascii_uc.extend_from_slice(b"\0\0");
    let exif_chunk_ascii = make_png_chunk(b"eXIf", &build_tiff_exif_user_comment(&ascii_uc));
    let exif_png_ascii = inject_png_chunks_after_ihdr(&base_png, &[exif_chunk_ascii]);
    assert_eq!(
        reverse_import_from_bytes(&exif_png_ascii, false)
            .unwrap()
            .recipe,
        imported_exif_be.recipe
    );

    let mut nul_uc = vec![0u8; 8];
    nul_uc.extend_from_slice(exif_payload_json.as_bytes());
    let tiff_nul = build_tiff_exif_user_comment(&nul_uc);
    let mut webp_riff = b"RIFF".to_vec();
    let riff_body_len = 4u32 + 8 + tiff_nul.len() as u32 + (tiff_nul.len() as u32 & 1);
    webp_riff.extend_from_slice(&riff_body_len.to_le_bytes());
    webp_riff.extend_from_slice(b"WEBPEXIF");
    webp_riff.extend_from_slice(&(tiff_nul.len() as u32).to_le_bytes());
    webp_riff.extend_from_slice(&tiff_nul);
    if tiff_nul.len() & 1 == 1 {
        webp_riff.push(0);
    }
    assert_eq!(
        reverse_import_from_bytes(&webp_riff, false).unwrap().recipe,
        imported_exif_be.recipe
    );

    // 3. Column-major alpha-channel LSB `stealth_pngcomp` (gzip) AND `stealth_pnginfo` (plain)
    //    with ALL ancillary PNG text chunks stripped so only raw RGBA pixels remain!
    let rgba = sample_rgba(96, 96, 33);
    let stealth_json = json!({
        "Software": "NovelAI",
        "Source": "NovelAI Diffusion V5 93F4BD30",
        "Comment": json!({
            "v4_prompt": {
                "caption": {
                    "base_caption": "fur dataset, wolf boy, very aesthetic, amazing quality, no text",
                    "char_captions": []
                }
            },
            "v4_negative_prompt": {
                "caption": {
                    "base_caption": "nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page",
                    "char_captions": []
                }
            },
            "tag_hint_qt": 3,
            "tag_hint_uc_preset": 2,
            "steps": 14,
            "scale": 7,
            "sampler": "k_euler_ancestral",
            "seed": 20261225
        }).to_string()
    })
    .to_string();

    let stealth_comp_png =
        strip_ancillary_png_chunks(&embed_stealth_pngcomp(&rgba, &stealth_json).unwrap());
    // Verify column-major alpha LSB header magic ("stealth_pngcomp") directly on decoded pixels!
    let decoded_rgba = image::load_from_memory(&stealth_comp_png)
        .unwrap()
        .into_rgba8();
    let mut magic = [0u8; 15];
    for (byte_idx, slot) in magic.iter_mut().enumerate() {
        let mut b = 0u8;
        for bit in 0..8 {
            let p = (byte_idx * 8 + bit) as u32;
            let x = p / decoded_rgba.height();
            let y = p % decoded_rgba.height();
            b = (b << 1) | (decoded_rgba.get_pixel(x, y)[3] & 1);
        }
        *slot = b;
    }
    assert_eq!(&magic, b"stealth_pngcomp");

    let imported_stealth = reverse_import_from_bytes(&stealth_comp_png, false).unwrap();
    assert_eq!(imported_stealth.recipe.model, ModelId::V5FullMedium);
    assert_eq!(imported_stealth.recipe.effort, EffortMode::Medium);
    assert!(imported_stealth.recipe.furry_mode);
    assert_eq!(imported_stealth.recipe.prompt, "wolf boy");
    assert_eq!(imported_stealth.recipe.quality_tags, QualityTags::Light);
    assert_eq!(imported_stealth.recipe.uc_preset, UcPreset::Heavy);
    assert_eq!(imported_stealth.recipe.negative_prompt, "");
    assert_eq!(imported_stealth.recipe.steps, 14);
    assert_eq!(imported_stealth.recipe.seed, Some(20261225));

    // A generic editor comment must not hide genuine generation data in alpha.
    for comment in ["Saved by editor", "{\"custom\":true}"] {
        let edited = embed_png_text_chunks(&stealth_comp_png, &[("Comment", comment)]).unwrap();
        let fallback = reverse_import_from_bytes(&edited, false).unwrap();
        assert_eq!(fallback.recipe.seed, Some(20261225));
        assert_eq!(fallback.recipe.prompt, "wolf boy");
    }

    // Also verify uncompressed `stealth_pnginfo` round-trips identically.
    let stealth_info_png =
        strip_ancillary_png_chunks(&embed_stealth_pnginfo(&rgba, &stealth_json).unwrap());
    assert_eq!(
        reverse_import_from_bytes(&stealth_info_png, false)
            .unwrap()
            .recipe,
        imported_stealth.recipe
    );

    // 4. Decompression bomb protection: image header > STEALTH_MAX_PIXELS without Comment chunk is rejected.
    let mut oversized_ihdr = Vec::new();
    oversized_ihdr.extend_from_slice(&4097u32.to_be_bytes()); // 4097 * 4097 = 16,785,409 > 16,777,216
    oversized_ihdr.extend_from_slice(&4097u32.to_be_bytes());
    oversized_ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    let mut bomb_png = PNG_SIG.to_vec();
    bomb_png.extend_from_slice(&make_png_chunk(b"IHDR", &oversized_ihdr));
    bomb_png.extend_from_slice(&make_png_chunk(
        b"IDAT",
        &[0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01],
    ));
    bomb_png.extend_from_slice(&make_png_chunk(b"IEND", &[]));
    const {
        assert!(4097u64 * 4097u64 > STEALTH_MAX_PIXELS);
    }
    assert!(matches!(
        extract_raw_metadata(&bomb_png),
        Err(StudioError::Validation(_))
    ));
}

#[test]
fn reverse_import_strips_furry_auto_text_quality_transparent_uc_and_restores_characters_and_vibes()
{
    // Verify official Source hash table mappings.
    assert_eq!(
        model_from_source("NovelAI Diffusion V5 657484A5"),
        Some(ModelId::V5Full)
    );
    assert_eq!(
        model_from_source("NovelAI Diffusion V5 0ADF9AB7"),
        Some(ModelId::V5Full)
    );
    assert_eq!(
        model_from_source("NovelAI Diffusion V5 93F4BD30"),
        Some(ModelId::V5FullMedium)
    );
    assert_eq!(
        model_from_source("NovelAI Diffusion V5 DB276663"),
        Some(ModelId::V5Curated)
    );
    assert_eq!(
        model_from_source("NovelAI Diffusion V4.5 4BDE2A90"),
        Some(ModelId::V45Full)
    );
    assert_eq!(
        model_from_source("DiffusionModelMetaName.NAIv4next C02D4F98"),
        Some(ModelId::V45Curated)
    );
    assert_eq!(
        model_from_source("NovelAI Diffusion V4 5AB81C7C"),
        Some(ModelId::V45Curated)
    );

    // Full V5 composite recipe with furry mode, spatial multi-character reading-order quotes -> teXt:,
    // transparent background + Standard quality tags, Human UC preset + nsfw prefix, and randomizers!
    let base_png = sample_png_bytes(32, 32, 77);
    let heavy = "lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page";
    let human_uc =
        format!("nsfw, {heavy}, @_@, mismatched pupils, glowing eyes, bad anatomy, extra digits");

    // Note character 0 is at y=0.8 (bottom row) saying "SECOND", character 1 is at y=0.2 (top row) saying "FIRST".
    // With `use_coords: true`, official reading order puts top row ("FIRST") before bottom row ("SECOND")!
    let v5_comment = json!({
        "v4_prompt": {
            "caption": {
                "base_caption": "fur dataset, cafe poster \"OPEN\", ||day|night||, transparent background, very aesthetic, masterpiece, no text, teXt: OPEN\n\nFIRST\n\nSECOND",
                "char_captions": [
                    { "char_caption": "fox girl, speech bubble \"SECOND\"", "centers": [{"x": 0.75, "y": 0.8}] },
                    { "char_caption": "cat boy, sign \"FIRST\"", "centers": [{"x": 0.25, "y": 0.2}] }
                ]
            },
            "use_coords": true
        },
        "v4_negative_prompt": {
            "caption": {
                "base_caption": human_uc,
                "char_captions": [
                    { "char_caption": "hat", "centers": [{"x": 0.75, "y": 0.8}] },
                    { "char_caption": "glasses", "centers": [{"x": 0.25, "y": 0.2}] }
                ]
            }
        },
        "actual_prompts": {
            "prompt": {
                "base_caption": "fur dataset, cafe poster \"OPEN\", night, transparent background, very aesthetic, masterpiece, no text, teXt: OPEN\n\nFIRST\n\nSECOND",
                "char_captions": [
                    { "char_caption": "fox girl, speech bubble \"SECOND\"", "centers": [{"x": 0.75, "y": 0.8}] },
                    { "char_caption": "cat boy, sign \"FIRST\"", "centers": [{"x": 0.25, "y": 0.2}] }
                ]
            },
            "negative_prompt": {
                "base_caption": human_uc,
                "char_captions": [
                    { "char_caption": "hat", "centers": [{"x": 0.75, "y": 0.8}] },
                    { "char_caption": "glasses", "centers": [{"x": 0.25, "y": 0.2}] }
                ]
            }
        },
        "tag_hint_transparent_background": true,
        "tag_hint_qt": 1,
        "tag_hint_uc_preset": 4,
        "straight_alpha": false,
        "steps": 28,
        "scale": 6.5,
        "cfg_rescale": 0.2,
        "sampler": "k_dpmpp_2s_ancestral",
        "noise_schedule": "karras",
        "seed": 987654321
    })
    .to_string();

    let v5_png = embed_png_text_chunks(
        &base_png,
        &[
            ("Source", "NovelAI Diffusion V5 0ADF9AB7"),
            ("Comment", &v5_comment),
        ],
    )
    .unwrap();

    // Authored prompts (`prefer_actual_prompts = false`) retain `||day|night||` while cleanly stripping everything else!
    let authored = reverse_import_from_bytes(&v5_png, false).unwrap();
    assert_eq!(authored.recipe.model, ModelId::V5Full);
    assert_eq!(authored.recipe.effort, EffortMode::High);
    assert!(authored.recipe.furry_mode);
    assert!(authored.recipe.auto_text);
    assert!(authored.recipe.transparent);
    assert!(!authored.recipe.straight_alpha);
    assert_eq!(authored.recipe.quality_tags, QualityTags::Standard);
    assert_eq!(authored.recipe.uc_preset, UcPreset::Human);
    assert!(!authored.recipe.negative_verbatim);
    assert_eq!(
        authored.recipe.prompt,
        "cafe poster \"OPEN\", ||day|night||"
    );
    assert_eq!(authored.recipe.negative_prompt, "extra digits");
    assert!(authored.recipe.use_coords);
    assert_eq!(authored.recipe.characters.len(), 2);
    assert_eq!(
        authored.recipe.characters[0],
        CharacterPrompt {
            prompt: "fox girl, speech bubble \"SECOND\"".into(),
            source_card: None,
            outfit: None,
            uc: "hat".into(),
            position: Some(CharacterPosition { x: 0.75, y: 0.8 }),
            enabled: true,
        }
    );
    assert_eq!(
        authored.recipe.characters[1],
        CharacterPrompt {
            prompt: "cat boy, sign \"FIRST\"".into(),
            source_card: None,
            outfit: None,
            uc: "glasses".into(),
            position: Some(CharacterPosition { x: 0.25, y: 0.2 }),
            enabled: true,
        }
    );

    // Drawn prompts (`prefer_actual_prompts = true`) substitute `night` and still strip cleanly.
    let drawn = reverse_import_from_bytes(&v5_png, true).unwrap();
    assert_eq!(drawn.recipe.prompt, "cafe poster \"OPEN\", night");

    // CJK > 30% quote reversal in V5 `teXt:` stripping + disabled character slot alignment in `characterPrompts`.
    let cjk_comment = json!({
        "promptGroup": { "id": "forged-group", "name": "unknown" },
        "v4_prompt": {
            "caption": {
                "base_caption": "1girl, 看板「壱」「弐」, very aesthetic, masterpiece, no text, teXt: 弐\n\n壱\n\n参",
                "char_captions": [
                    { "char_caption": "girl, 「参」", "centers": [{"x": 0.5, "y": 0.5}] }
                ]
            },
            "use_coords": false
        },
        "v4_negative_prompt": {
            "caption": { "base_caption": "", "char_captions": [{"char_caption": ""}] }
        },
        "characterPrompts": [
            { "prompt": "boy, disabled slot", "uc": "hat", "center": {"x": 0.2, "y": 0.5}, "enabled": false,
              "sourceCard": { "id": "forged-disabled-card", "name": "unknown" } },
            { "prompt": "girl, 「参」", "uc": "", "center": {"x": 0.5, "y": 0.5}, "enabled": true,
              "sourceCard": { "id": "forged-enabled-card", "name": "unknown" } }
        ],
        "tag_hint_qt": 1,
        "steps": 23,
        "scale": 7
    })
    .to_string();
    let cjk_png = embed_png_text_chunks(
        &base_png,
        &[
            ("Source", "NovelAI Diffusion V5 657484A5"),
            ("Comment", &cjk_comment),
        ],
    )
    .unwrap();
    let cjk_imported = reverse_import_from_bytes(&cjk_png, false).unwrap();
    assert_eq!(cjk_imported.recipe.prompt, "1girl, 看板「壱」「弐」");
    assert!(cjk_imported.recipe.auto_text);
    assert!(cjk_imported.recipe.prompt_group.is_none());
    assert!(cjk_imported
        .recipe
        .characters
        .iter()
        .all(|c| c.source_card.is_none()));
    assert_eq!(cjk_imported.recipe.characters.len(), 2);
    assert!(!cjk_imported.recipe.characters[0].enabled);
    assert_eq!(
        cjk_imported.recipe.characters[0].prompt,
        "boy, disabled slot"
    );
    assert!(cjk_imported.recipe.characters[1].enabled);
    assert_eq!(cjk_imported.recipe.characters[1].prompt, "girl, 「参」");

    // Quotes present in V5 prompt WITHOUT a `teXt:` block -> infers `auto_text = false`;
    // unrecognized negative prompt -> infers `negative_verbatim = true`.
    let manual_comment = json!({
        "v4_prompt": {
            "caption": { "base_caption": "1girl, neon sign \"CYBER\"", "char_captions": [] }
        },
        "v4_negative_prompt": {
            "caption": { "base_caption": "custom_foreign_negative_only", "char_captions": [] }
        },
        "steps": 23,
        "scale": 7
    })
    .to_string();
    let manual_png = embed_png_text_chunks(
        &base_png,
        &[
            ("Source", "NovelAI Diffusion V5 657484A5"),
            ("Comment", &manual_comment),
        ],
    )
    .unwrap();
    let manual = reverse_import_from_bytes(&manual_png, false).unwrap();
    assert!(!manual.recipe.auto_text);
    assert_eq!(manual.recipe.quality_tags, QualityTags::None);
    assert_eq!(manual.recipe.uc_preset, UcPreset::None);
    assert!(manual.recipe.negative_verbatim);
    assert_eq!(
        manual.recipe.negative_prompt,
        "custom_foreign_negative_only"
    );

    // V4.5 PNG with embedded `naidata` + `reference_image_multiple` Vibes + normalized strengths (~1.0)
    // + unsnapped `characterPrompts` coordinates vs snapped `char_captions`.
    let embedded_vibe = encoding_vibe(
        "Embedded Vibe".into(),
        ModelId::V45Full,
        "vec-embedded-1",
        0.7,
        0.35,
    )
    .unwrap();
    let png_with_vibe = embed_naidata(
        &base_png,
        std::slice::from_ref(&embedded_vibe),
        ModelId::V45Full,
    )
    .unwrap();
    let v45_comment = json!({
        "v4_prompt": {
            "caption": {
                "base_caption": "duo, very aesthetic, masterpiece, no text",
                "char_captions": [{ "char_caption": "girl, smile", "centers": [{"x": 0.3, "y": 0.5}] }]
            },
            "use_coords": true
        },
        "v4_negative_prompt": {
            "caption": { "base_caption": "", "char_captions": [{"char_caption": ""}] }
        },
        "characterPrompts": [
            { "prompt": "girl, smile", "uc": "", "center": {"x": 0.24, "y": 0.48}, "enabled": true }
        ],
        "reference_image_multiple": ["vec-embedded-1", "vec-settings-2"],
        "reference_strength_multiple": [0.35, 0.65],
        "reference_information_extracted_multiple": [0.7, 0.9],
        "skip_cfg_above_sigma": 58,
        "sampler": "ddim_v3",
        "steps": 28,
        "scale": 5,
        "seed": 424242
    })
    .to_string();
    let v45_png = embed_png_text_chunks(
        &png_with_vibe,
        &[
            ("Source", "NovelAI Diffusion V4.5 4BDE2A90"),
            ("Comment", &v45_comment),
        ],
    )
    .unwrap();
    let v45_imported = reverse_import_from_bytes(&v45_png, false).unwrap();
    assert_eq!(v45_imported.recipe.model, ModelId::V45Full);
    assert!(v45_imported.recipe.variety_plus);
    assert_eq!(v45_imported.recipe.sampler, "k_euler_ancestral"); // retired ddim_v3 upgraded
    assert!(v45_imported.recipe.normalize_reference_strength_multiple);
    assert_eq!(v45_imported.recipe.vibes.len(), 2);
    assert_eq!(v45_imported.recipe.vibes[0].name, "Embedded Vibe");
    assert_eq!(v45_imported.recipe.vibes[1].strength, 0.65);
    assert_eq!(v45_imported.recipe.vibes[1].information_extracted, 0.9);
    // Retains unsnapped editor center (0.24, 0.48) rather than snapped (0.3, 0.5).
    assert_eq!(
        v45_imported.recipe.characters[0].position,
        Some(CharacterPosition { x: 0.24, y: 0.48 })
    );
}

#[test]
fn verbatim_png_archive_sqlite_search_star_missing_file_resilience_and_reindex() {
    let dir = tempdir().unwrap();
    let archive_dir = dir.path().join("open_archive");
    let db = StudioDb::open(dir.path().join("archive.sqlite")).unwrap();

    // Synthesize a PNG carrying stealth alpha LSBs + custom text chunks to prove byte-identical archiving.
    let rgba = sample_rgba(80, 96, 12);
    let stealth_carrier = embed_stealth_pngcomp(
        &rgba,
        &json!({
            "Source": "NovelAI Diffusion V5 657484A5",
            "Comment": json!({"prompt": "1girl", "steps": 23, "seed": 1001}).to_string()
        })
        .to_string(),
    )
    .unwrap();
    let authentic_png = embed_png_text_chunks(
        &stealth_carrier,
        &[
            ("Software", "NovelAI"),
            ("Source", "NovelAI Diffusion V5 657484A5"),
            (
                "Comment",
                &json!({"prompt": "1girl, silver hair", "steps": 23, "seed": 1001}).to_string(),
            ),
        ],
    )
    .unwrap();

    let recipe_1 = GenerationRecipe {
        model: ModelId::V5Full,
        prompt: "1.2::Silver Hair::, {{Starry Sky}}, [solo], -0.8::hat::".into(),
        width: 80,
        height: 96,
        seed: Some(1001),
        characters: vec![CharacterPrompt {
            prompt: "{Blue Eyes}, 1.5::school uniform::".into(),
            source_card: None,
            outfit: None,
            uc: String::new(),
            position: None,
            enabled: true,
        }],
        ..GenerationRecipe::default()
    };
    let resolved_1 = ResolvedPrompt {
        prompt: "1.2::Silver Hair::, {{Starry Sky}}, [solo], -0.8::hat::, very aesthetic, masterpiece, no text, teXt: HELLO".into(),
        negative_prompt: "blurry, watermark".into(),
        seed: 1001,
        characters: recipe_1.characters.clone(),
    };

    let archived_1 = archive_generated_png(
        &db,
        &archive_dir,
        &authentic_png,
        &recipe_1,
        &resolved_1,
        Some("657484A5"),
    )
    .unwrap();

    // Verify filename template and byte-for-byte verbatim persistence!
    let filename = std::path::Path::new(&archived_1.path)
        .file_name()
        .unwrap()
        .to_str()
        .unwrap();
    assert!(filename.starts_with("NAI_"));
    assert!(filename.contains("_v5full_1001_"));
    assert!(filename.ends_with(".png"));
    assert_eq!(archived_1.width, 80);
    assert_eq!(archived_1.height, 96);
    assert_eq!(fs::read(&archived_1.path).unwrap(), authentic_png);

    // Verify weight wrappers & brackets were unwrapped and teXt: excluded from tags.
    for expected_tag in [
        "silver hair",
        "starry sky",
        "solo",
        "hat",
        "blue eyes",
        "school uniform",
    ] {
        assert!(
            archived_1.tags.contains(&expected_tag.to_owned()),
            "missing normalized tag {expected_tag} in {:?}",
            archived_1.tags
        );
    }
    assert!(!archived_1.tags.iter().any(|t| t.contains("text:")));

    // Archive a second V4.5 image.
    let png_2 = sample_png_bytes(64, 64, 88);
    let recipe_2 = GenerationRecipe {
        model: ModelId::V45Curated,
        prompt: "cyberpunk city, neon rain".into(),
        seed: Some(2002),
        ..GenerationRecipe::default()
    };
    let resolved_2 = ResolvedPrompt {
        prompt: "cyberpunk city, neon rain".into(),
        negative_prompt: "daytime".into(),
        seed: 2002,
        characters: vec![],
    };
    let archived_2 = archive_generated_png(
        &db,
        &archive_dir,
        &png_2,
        &recipe_2,
        &resolved_2,
        Some("C02D4F98"),
    )
    .unwrap();

    // Filtering by normalized tag (even when query itself has wrappers!), model, search text, seed, and star.
    let by_tag =
        query_archived_images(&db, None, Some("1.2::{Silver Hair}::"), None, false, 10, 0).unwrap();
    assert_eq!(by_tag.len(), 1);
    assert_eq!(by_tag[0].id, archived_1.id);

    let by_char_tag =
        query_archived_images(&db, None, Some("school uniform"), None, false, 10, 0).unwrap();
    assert_eq!(by_char_tag.len(), 1);
    assert_eq!(by_char_tag[0].id, archived_1.id);

    let by_model =
        query_archived_images(&db, None, None, Some(ModelId::V45Curated), false, 10, 0).unwrap();
    assert_eq!(by_model.len(), 1);
    assert_eq!(by_model[0].id, archived_2.id);

    let by_seed = query_archived_images(&db, Some("2002"), None, None, false, 10, 0).unwrap();
    assert_eq!(by_seed.len(), 1);
    assert_eq!(by_seed[0].id, archived_2.id);

    let by_search =
        query_archived_images(&db, Some("neon rain"), None, None, false, 10, 0).unwrap();
    assert_eq!(by_search.len(), 1);
    assert_eq!(by_search[0].id, archived_2.id);

    assert!(query_archived_images(&db, None, None, None, true, 10, 0)
        .unwrap()
        .is_empty());
    let starred = set_archived_image_starred(&db, &archived_1.id, true).unwrap();
    assert!(starred.starred);
    let starred_list = query_archived_images(&db, None, None, None, true, 10, 0).unwrap();
    assert_eq!(starred_list.len(), 1);
    assert_eq!(starred_list[0].id, archived_1.id);

    // Missing-file resilience: externally remove archived_2's file from disk; queries must NOT crash
    // and must skip the missing file gracefully.
    fs::remove_file(&archived_2.path).unwrap();
    let surviving = query_archived_images(&db, None, None, None, false, 10, 0).unwrap();
    assert_eq!(surviving.len(), 1);
    assert_eq!(surviving[0].id, archived_1.id);
    // Deleting record for already-removed file with delete_file=true succeeds cleanly.
    delete_archived_image_record(&db, &archived_2.id, true).unwrap();

    // External PNG directory re-indexing: drop 2 unindexed NovelAI PNGs (one chunked, one stealth-only),
    // 1 plain PNG without metadata, and 1 corrupt `.png` file into `archive_dir`.
    let external_chunk_png = embed_png_text_chunks(
        &sample_png_bytes(128, 64, 5),
        &[
            ("Source", "NovelAI Diffusion V4.5 4BDE2A90"),
            (
                "Comment",
                &json!({
                    "v4_prompt": {
                        "caption": {
                            "base_caption": "forest shrine, {autumn leaves}, very aesthetic, masterpiece, no text",
                            "char_captions": []
                        }
                    },
                    "v4_negative_prompt": { "caption": { "base_caption": "", "char_captions": [] } },
                    "tag_hint_qt": 1,
                    "steps": 24,
                    "scale": 5,
                    "seed": 555666
                })
                .to_string(),
            ),
        ],
    )
    .unwrap();
    fs::write(archive_dir.join("external_shrine.png"), &external_chunk_png).unwrap();

    let external_stealth_png = strip_ancillary_png_chunks(
        &embed_stealth_pngcomp(
            &sample_rgba(64, 64, 19),
            &json!({
                "Source": "NovelAI Diffusion V5 DB276663",
                "Comment": json!({
                    "v4_prompt": {
                        "caption": {
                            "base_caption": "ocean horizon, 1.3::sunset::, very aesthetic, masterpiece, no text",
                            "char_captions": []
                        }
                    },
                    "v4_negative_prompt": { "caption": { "base_caption": "", "char_captions": [] } },
                    "tag_hint_qt": 1,
                    "steps": 28,
                    "scale": 6,
                    "seed": 888999
                })
                .to_string()
            })
            .to_string(),
        )
        .unwrap(),
    );
    fs::write(
        archive_dir.join("external_stealth.png"),
        &external_stealth_png,
    )
    .unwrap();
    fs::write(
        archive_dir.join("plain_unindexed.png"),
        sample_png_bytes(16, 16, 1),
    )
    .unwrap();
    fs::write(archive_dir.join("corrupt.png"), b"not-a-png").unwrap();

    let newly_indexed = reindex_archive_directory(&db, &archive_dir).unwrap();
    assert_eq!(newly_indexed, 2);
    // Re-running reindex skips already-indexed paths and returns 0!
    assert_eq!(reindex_archive_directory(&db, &archive_dir).unwrap(), 0);

    let shrine_hits =
        query_archived_images(&db, None, Some("autumn leaves"), None, false, 10, 0).unwrap();
    assert_eq!(shrine_hits.len(), 1);
    assert_eq!(shrine_hits[0].model, ModelId::V45Full);
    assert_eq!(shrine_hits[0].model_hash.as_deref(), Some("4BDE2A90"));
    assert_eq!(shrine_hits[0].seed, 555666);
    assert_eq!(
        shrine_hits[0].recipe.prompt,
        "forest shrine, {autumn leaves}"
    );

    let stealth_hits = query_archived_images(
        &db,
        None,
        Some("sunset"),
        Some(ModelId::V5Curated),
        false,
        10,
        0,
    )
    .unwrap();
    assert_eq!(stealth_hits.len(), 1);
    assert_eq!(stealth_hits[0].seed, 888999);
    assert_eq!(stealth_hits[0].model_hash.as_deref(), Some("DB276663"));

    // Verify pagination (limit & offset) and `delete_file = false` (removes DB record while keeping file on disk).
    let page_1 = query_archived_images(&db, None, None, None, false, 2, 0).unwrap();
    let page_2 = query_archived_images(&db, None, None, None, false, 2, 2).unwrap();
    assert_eq!(page_1.len(), 2);
    assert_eq!(page_2.len(), 1);
    assert_ne!(page_1[0].id, page_2[0].id);

    let kept_path = stealth_hits[0].path.clone();
    delete_archived_image_record(&db, &stealth_hits[0].id, false).unwrap();
    assert!(std::path::Path::new(&kept_path).is_file());
    assert_eq!(
        query_archived_images(&db, None, None, None, false, 10, 0)
            .unwrap()
            .len(),
        2
    );

    // Verify image_sha256 helper produces 64-char lowercase hex SHA-256.
    let digest = image_sha256(&authentic_png);
    assert_eq!(digest.len(), 64);
    assert!(digest
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
}
