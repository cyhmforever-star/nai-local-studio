//! NovelAI's file IDs hash the stored base64 *text*. This is deliberately
//! distinct from the digest of the raw source bytes used for paid caching.
use super::{
    check_settings, decode_base64, default_information_extracted, image_sha256, invalid,
    matching_encoding, params_key, params_sha256,
};
use crate::{
    db::StudioDb,
    domain::{EncodedVibePayload, ModelId, VibeItem},
    metadata::{embed_png_text_chunks, first_naidata},
    StudioResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use image::{codecs::jpeg::JpegEncoder, imageops, ImageReader, Rgb, RgbImage};
use indexmap::{IndexMap, IndexSet};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Cursor;

const SINGLE: &str = "novelai-vibe-transfer";
const BUNDLE: &str = "novelai-vibe-transfer-bundle";

/// Make existing paid encodings portable without a remote request or caching
/// any user-imported vector as though it were a trusted encode-vibe response.
pub(crate) fn attach_cached_vibe_encodings(db: &StudioDb, vibe: &mut VibeItem) -> StudioResult<()> {
    let Some(bytes) = vibe
        .image_base64
        .as_deref()
        .and_then(|image| decode_base64(image).ok())
        .filter(|bytes| !bytes.is_empty())
    else {
        return Ok(());
    };
    let image = image_sha256(&bytes);
    let local = params_sha256(vibe.information_extracted, vibe.mask.as_deref());
    let portable = params_key(vibe.information_extracted, vibe.mask.as_deref());
    let conn = db.connection();
    let mut stmt = conn.prepare_cached(
        "SELECT model, encoding FROM vibe_cache WHERE image_sha256=?1 AND params_sha256 IN (?2, ?3)
         ORDER BY params_sha256=?2 DESC",
    )?;
    let legacy = super::cache::legacy_params(vibe.information_extracted, vibe.mask.as_deref());
    let mut rows = stmt.query(params![image, local, legacy])?;
    while let Some(row) = rows.next()? {
        let Ok(Some(model)) = model_id(&row.get::<_, String>(0)?) else {
            continue;
        };
        let encoding: String = row.get(1)?;
        if check_encoding(&encoding).is_ok() && matching_encoding(vibe, model, &portable).is_none()
        {
            vibe.encodings.push(EncodedVibePayload {
                model,
                params_sha256: local.clone(),
                encoding,
            });
        }
    }
    Ok(())
}

fn model_key(model: ModelId) -> StudioResult<&'static str> {
    match model {
        ModelId::V45Full => Ok("v4-5full"),
        ModelId::V45Curated => Ok("v4-5curated"),
        _ => Err(invalid("Unsupported Vibe model")),
    }
}

fn model_id(name: &str) -> StudioResult<Option<ModelId>> {
    match name {
        "v4-5full" | "nai-diffusion-4-5-full" => Ok(Some(ModelId::V45Full)),
        "v4-5curated" | "nai-diffusion-4-5-curated" => Ok(Some(ModelId::V45Curated)),
        "v4full" | "nai-diffusion-4-full" | "v4curated" | "nai-diffusion-4-curated-preview" => {
            Ok(None)
        }
        _ => Err(invalid("Unsupported Vibe model key")),
    }
}

const fn default_version() -> u32 {
    1
}

fn valid_sha(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn check_thumbnail(value: &str) -> StudioResult<()> {
    let Some((mime, data)) = value
        .strip_prefix("data:image/")
        .and_then(|s| s.split_once(";base64,"))
    else {
        return Err(invalid(
            "Expected a base64 image data URL for the Vibe thumbnail",
        ));
    };
    if mime.is_empty()
        || !mime
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
        || data.trim().is_empty()
        || decode_base64(data).is_err()
    {
        return Err(invalid("Invalid Vibe thumbnail"));
    }
    Ok(())
}

fn check_mask(mask: Option<&str>) -> StudioResult<()> {
    if let Some(mask) = mask {
        if mask.starts_with("data:") {
            return Err(invalid("Vibe mask must be base64"));
        }
        decode_base64(mask)?;
    }
    Ok(())
}

fn check_encoding(encoding: &str) -> StudioResult<()> {
    if encoding.is_empty() || encoding.contains('\0') {
        return Err(invalid("Invalid Vibe encoding"));
    }
    Ok(())
}

#[derive(Default, Deserialize, Serialize)]
struct EncodingParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    mask: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    information_extracted: Option<f64>,
}

#[derive(Deserialize, Serialize)]
struct Variant {
    encoding: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<EncodingParams>,
}

#[derive(Default, Deserialize, Serialize)]
struct ImportInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    information_extracted: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    strength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mask: Option<String>,
}

type Encodings = IndexMap<String, IndexMap<String, Variant>>;

// Declaration order is also the official export order. Keep per-variant
// metadata here because the IPC VibeItem only contains the active settings.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    identifier: String,
    #[serde(default = "default_version")]
    version: u32,
    #[serde(rename = "type")]
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    id: String,
    #[serde(default, deserialize_with = "nullable_encodings")]
    encodings: Encodings,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thumbnail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    import_info: Option<ImportInfo>,
    #[serde(default, rename = "mask", skip_serializing)]
    legacy_mask: Option<String>,
}

fn nullable_encodings<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Encodings, D::Error> {
    Ok(Option::<Encodings>::deserialize(d)?.unwrap_or_default())
}

#[derive(Deserialize, Serialize)]
struct Bundle {
    identifier: String,
    #[serde(default = "default_version")]
    version: u32,
    vibes: Vec<Entry>,
}

impl Entry {
    fn first_encoding(&self) -> StudioResult<&str> {
        self.encodings
            .values()
            .flat_map(IndexMap::values)
            .next()
            .map(|variant| variant.encoding.as_str())
            .ok_or_else(|| invalid("Missing Vibe encoding"))
    }

    fn validate(&self) -> StudioResult<()> {
        if self.identifier != SINGLE || self.version != 1 || !valid_sha(&self.id) {
            return Err(invalid("Invalid Vibe identifier, version or SHA-256 ID"));
        }
        if let Some(thumbnail) = &self.thumbnail {
            check_thumbnail(thumbnail)?;
        }
        let source = match (self.kind.as_str(), self.image.as_deref()) {
            ("image", Some(image)) if !image.is_empty() => {
                let bytes = decode_base64(image)?;
                ImageReader::new(Cursor::new(bytes))
                    .with_guessed_format()?
                    .into_dimensions()
                    .map_err(|_| invalid("Invalid Vibe image"))?;
                image
            }
            ("encoding", None | Some("")) => self.first_encoding()?,
            _ => return Err(invalid("Invalid Vibe type or source")),
        };
        if self.id != image_sha256(source.as_bytes()) {
            return Err(invalid("Vibe ID does not match source"));
        }
        for (model, variants) in &self.encodings {
            model_id(model)?;
            for (key, variant) in variants {
                if key.is_empty() {
                    return Err(invalid("Invalid Vibe encoding key"));
                }
                check_encoding(&variant.encoding)?;
                if let Some(settings) = &variant.params {
                    check_mask(settings.mask.as_deref())?;
                }
            }
        }
        if let Some(info) = &self.import_info {
            check_mask(info.mask.as_deref())?;
        }
        check_mask(self.legacy_mask.as_deref())?;
        Ok(())
    }

    fn into_item(self, fallback: ModelId) -> StudioResult<VibeItem> {
        self.validate()?;
        let info = self.import_info.unwrap_or_default();
        let model = info
            .model
            .as_deref()
            .map(model_id)
            .transpose()?
            .flatten()
            .or_else(|| {
                self.encodings
                    .keys()
                    .find_map(|k| model_id(k).ok().flatten())
            })
            .unwrap_or(fallback);
        let information_extracted = info
            .information_extracted
            .unwrap_or_else(|| default_information_extracted(model));
        let strength = info.strength.unwrap_or(0.6);
        check_settings(model, information_extracted, strength)?;
        let mut encodings = Vec::new();
        for (key, variants) in self.encodings {
            let Some(model) = model_id(&key)? else {
                continue;
            };
            for (params_sha256, variant) in variants {
                encodings.push(EncodedVibePayload {
                    model,
                    params_sha256,
                    encoding: variant.encoding,
                });
            }
        }
        let image_base64 = self.image.filter(|s| !s.is_empty());
        if image_base64.is_none() && encodings.is_empty() {
            return Err(invalid("Vibe holds no V4.5 encoding"));
        }
        Ok(VibeItem {
            name: self.name.unwrap_or_else(|| short_name(&self.id)),
            id: self.id,
            image_base64,
            thumbnail: self.thumbnail,
            information_extracted,
            strength,
            mask: info.mask.or(self.legacy_mask),
            encodings,
            enabled: true,
        })
    }

    fn from_item(item: &VibeItem, model: ModelId) -> StudioResult<Self> {
        check_settings(model, item.information_extracted, item.strength)?;
        let mut encodings = Encodings::new();
        let info = item.information_extracted;
        let mask = item.mask.as_deref();
        let local = params_sha256(info, mask);
        let portable = params_key(info, mask);
        let legacy = super::cache::legacy_params(info, mask);
        for payload in &item.encodings {
            let matches = payload.params_sha256 == local
                || payload.params_sha256 == portable
                || legacy.as_ref() == Some(&payload.params_sha256);
            let key = if matches {
                &portable
            } else {
                &payload.params_sha256
            };
            let variant = Variant {
                encoding: payload.encoding.clone(),
                params: matches.then(|| EncodingParams {
                    mask: item.mask.clone(),
                    information_extracted: Some(info),
                }),
            };
            encodings
                .entry(model_key(payload.model)?.to_owned())
                .or_default()
                .insert(key.clone(), variant);
        }
        let mut entry = Entry {
            identifier: SINGLE.into(),
            version: 1,
            kind: if item.image_base64.is_some() {
                "image"
            } else {
                "encoding"
            }
            .into(),
            image: item.image_base64.clone(),
            id: item.id.clone(),
            encodings,
            name: Some(item.name.clone()),
            thumbnail: item.thumbnail.clone(),
            created_at: item
                .image_base64
                .as_ref()
                .map(|_| Utc::now().timestamp_millis()),
            import_info: Some(ImportInfo {
                model: Some(model.as_str().into()),
                information_extracted: Some(info),
                strength: Some(item.strength),
                mask: item.mask.clone(),
            }),
            legacy_mask: None,
        };
        if entry.kind == "encoding" {
            // The first wire vector can change after import filters out V4,
            // or when aliases are collapsed into one model group on export.
            entry.id = image_sha256(entry.first_encoding()?.as_bytes());
        }
        entry.validate()?;
        Ok(entry)
    }

    fn is_vector_only(&self) -> bool {
        self.kind == "encoding"
            && self.image.as_deref().is_none_or(str::is_empty)
            && self.thumbnail.is_none()
            && self.legacy_mask.is_none()
            && self
                .import_info
                .as_ref()
                .is_none_or(|info| info.mask.is_none())
            && self
                .encodings
                .values()
                .flat_map(IndexMap::values)
                .all(|v| v.params.as_ref().is_none_or(|params| params.mask.is_none()))
            && self.validate().is_ok()
    }
}

fn short_name(id: &str) -> String {
    format!("{}…{}", &id[..6], &id[id.len() - 6..])
}

pub fn encoding_vibe(
    name: String,
    model: ModelId,
    encoding: &str,
    information_extracted: f64,
    strength: f64,
) -> StudioResult<VibeItem> {
    check_settings(model, information_extracted, strength)?;
    check_encoding(encoding)?;
    Ok(VibeItem {
        id: image_sha256(encoding.as_bytes()),
        name,
        image_base64: None,
        thumbnail: None,
        information_extracted,
        strength,
        mask: None,
        encodings: vec![EncodedVibePayload {
            model,
            params_sha256: "unknown".into(),
            encoding: encoding.into(),
        }],
        enabled: true,
    })
}

/// Keep only vectors usable at the current information/mask settings. A
/// detached vector uses `unknown`: it was not necessarily encoded unmasked.
pub(crate) fn portable_vibe(vibe: &VibeItem) -> StudioResult<VibeItem> {
    let key = params_key(vibe.information_extracted, vibe.mask.as_deref());
    let encodings: Vec<_> = vibe
        .encodings
        .iter()
        .map(|entry| entry.model)
        .filter(|model| !model.is_v5())
        .collect::<IndexSet<_>>()
        .into_iter()
        .filter_map(|model| matching_encoding(vibe, model, &key))
        .map(|entry| EncodedVibePayload {
            params_sha256: "unknown".into(),
            ..entry.clone()
        })
        .collect();
    let first = encodings.first().ok_or_else(|| {
        invalid("至少一个 Vibe 缺少当前设置可用的向量。请先获取对应编码，或明确选择包含原图、遮罩和缩略图的素材导出模式。")
    })?;
    check_settings(first.model, vibe.information_extracted, vibe.strength)?;
    Ok(VibeItem {
        id: image_sha256(first.encoding.as_bytes()),
        name: vibe.name.clone(),
        image_base64: None,
        thumbnail: None,
        information_extracted: vibe.information_extracted,
        strength: vibe.strength,
        mask: None,
        encodings,
        enabled: vibe.enabled,
    })
}

/// Preserve PNGs as supplied. Other supported image formats are converted to
/// the PNG part that encode-vibe expects before their cache identity is set.
pub fn image_vibe(name: String, model: ModelId, bytes: &[u8]) -> StudioResult<VibeItem> {
    model_key(model)?;
    let image = image::load_from_memory(bytes).map_err(|_| invalid("Invalid Vibe image"))?;
    let image_base64 = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        STANDARD.encode(bytes)
    } else {
        let mut png = Cursor::new(Vec::new());
        image
            .write_to(&mut png, image::ImageFormat::Png)
            .map_err(|_| invalid("Cannot convert Vibe to PNG"))?;
        STANDARD.encode(png.into_inner())
    };
    let side = u64::from(image.width().max(image.height()));
    let scaled = |v: u32| (u64::from(v) * 256 / side).max(1) as u32;
    let preview = image
        .resize_exact(
            scaled(image.width()),
            scaled(image.height()),
            imageops::FilterType::Lanczos3,
        )
        .into_rgba8();
    let rgb = RgbImage::from_fn(preview.width(), preview.height(), |x, y| {
        let [r, g, b, alpha] = preview.get_pixel(x, y).0;
        Rgb([r, g, b].map(|v| ((u16::from(v) * u16::from(alpha) + 127) / 255) as u8))
    });
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 80)
        .encode_image(&rgb)
        .map_err(|_| invalid("Cannot encode Vibe thumbnail"))?;
    Ok(VibeItem {
        id: image_sha256(image_base64.as_bytes()),
        name,
        image_base64: Some(image_base64),
        thumbnail: Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg))),
        information_extracted: default_information_extracted(model),
        strength: 0.6,
        mask: None,
        encodings: vec![],
        enabled: true,
    })
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Document {
    Single(Box<Entry>),
    Bundle(Bundle),
}

fn parse(bytes: &[u8]) -> StudioResult<Document> {
    let doc = serde_json::from_slice(bytes).map_err(|_| invalid("Malformed Vibe file"))?;
    if let Document::Bundle(bundle) = &doc {
        if bundle.identifier != BUNDLE || bundle.version != 1 || bundle.vibes.is_empty() {
            return Err(invalid("Invalid or empty Vibe bundle"));
        }
    }
    Ok(doc)
}

fn items(doc: Document, model: ModelId) -> StudioResult<Vec<VibeItem>> {
    let fallback = if model.is_v5() {
        ModelId::V45Full
    } else {
        model
    };
    match doc {
        Document::Single(entry) => Ok(vec![entry.into_item(fallback)?]),
        Document::Bundle(bundle) => bundle
            .vibes
            .into_iter()
            .map(|e| e.into_item(fallback))
            .collect(),
    }
}

pub fn import_naiv4vibe(bytes: &[u8]) -> StudioResult<VibeItem> {
    match parse(bytes)? {
        Document::Single(entry) => entry.into_item(ModelId::V45Full),
        _ => Err(invalid("Expected a single Vibe")),
    }
}

pub fn import_naiv4vibebundle(bytes: &[u8]) -> StudioResult<Vec<VibeItem>> {
    match parse(bytes)? {
        doc @ Document::Bundle(_) => items(doc, ModelId::V45Full),
        _ => Err(invalid("Expected a Vibe bundle")),
    }
}

/// Auto-detect JSON, PNG naidata, or an ordinary source image.
pub fn import_vibes(bytes: &[u8], model: ModelId) -> StudioResult<Vec<VibeItem>> {
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
        return items(parse(bytes)?, model);
    }
    if let Some(data) = first_naidata(bytes) {
        return decode_naidata(&data, model);
    }
    Ok(vec![image_vibe("Vibe".into(), model, bytes)?])
}

fn js_integers(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(js_integers),
        Value::Object(map) => map.values_mut().for_each(js_integers),
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n
                .as_f64()
                .filter(|v| v.fract() == 0.0 && v.abs() < i64::MAX as f64)
            {
                *value = Value::from(f as i64);
            }
        }
        _ => {}
    }
}

fn dump(doc: Document) -> StudioResult<Vec<u8>> {
    let mut value = serde_json::to_value(doc).map_err(|_| invalid("Cannot export Vibe"))?;
    js_integers(&mut value);
    serde_json::to_vec_pretty(&value).map_err(|_| invalid("Cannot export Vibe"))
}

pub fn export_naiv4vibe(item: &VibeItem, model: ModelId) -> StudioResult<Vec<u8>> {
    dump(Document::Single(Box::new(Entry::from_item(item, model)?)))
}

pub fn export_naiv4vibebundle(vibes: &[VibeItem], model: ModelId) -> StudioResult<Vec<u8>> {
    if vibes.is_empty() {
        return Err(invalid("Cannot export an empty bundle"));
    }
    let entries = vibes
        .iter()
        .map(|item| Entry::from_item(item, model))
        .collect::<StudioResult<_>>()?;
    dump(Document::Bundle(Bundle {
        identifier: BUNDLE.into(),
        version: 1,
        vibes: entries,
    }))
}

pub(crate) fn decode_naidata(data: &str, model: ModelId) -> StudioResult<Vec<VibeItem>> {
    items(parse(&decode_base64(data)?)?, model)
}

/// Check retained metadata before decoding it to VibeItem, which drops the
/// per-variant masks. An unrecognized or invalid payload is not safe to copy.
pub(crate) fn is_vector_only_naidata(data: &str) -> bool {
    match decode_base64(data).and_then(|bytes| parse(&bytes)) {
        Ok(Document::Single(entry)) => entry.is_vector_only(),
        Ok(Document::Bundle(bundle)) => bundle.vibes.iter().all(Entry::is_vector_only),
        Err(_) => false,
    }
}

pub fn extract_naidata(png: &[u8]) -> StudioResult<Vec<VibeItem>> {
    let data = first_naidata(png).ok_or_else(|| invalid("Missing PNG naidata"))?;
    decode_naidata(&data, ModelId::V45Full)
}

pub fn embed_naidata(png: &[u8], vibes: &[VibeItem], model: ModelId) -> StudioResult<Vec<u8>> {
    let bytes = match vibes {
        [item] => export_naiv4vibe(item, model)?,
        _ => export_naiv4vibebundle(vibes, model)?,
    };
    embed_png_text_chunks(png, &[("naidata", &STANDARD.encode(bytes))])
}
