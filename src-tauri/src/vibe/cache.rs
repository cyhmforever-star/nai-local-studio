use super::{check_settings, decode_base64, image_sha256, invalid};
use crate::{
    db::StudioDb,
    domain::{EncodedVibePayload, ModelId, VibeItem},
    gateway::NovelAiGateway,
    StudioError, StudioResult,
};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Weak},
};
use tokio::sync::OnceCell;

fn js_number(value: f64) -> String {
    if value == 0.0 {
        "0".into()
    } else if value.is_finite() && value.fract() == 0.0 && value.abs() <= i64::MAX as f64 {
        (value as i64).to_string()
    } else {
        value.to_string()
    }
}

/// Portable files hash the sorted, non-null parameters as stored, including
/// line breaks in the mask. An empty mask is distinct from an absent mask.
pub fn params_key(information_extracted: f64, mask: Option<&str>) -> String {
    let mut digest = Sha256::new();
    digest.update(format!(
        "information_extracted:{}",
        js_number(information_extracted)
    ));
    if let Some(mask) = mask {
        digest.update(b",mask:");
        digest.update(mask.as_bytes());
    }
    hex::encode(digest.finalize())
}

/// The local SQLite key substitutes the mask's SHA-256 for the mask text.
pub fn params_sha256(information_extracted: f64, mask: Option<&str>) -> String {
    let digest = mask.map(|s| image_sha256(s.as_bytes()));
    params_key(information_extracted, digest.as_deref())
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct CacheKey {
    image: String,
    model: ModelId,
    params: String,
}

impl CacheKey {
    fn new(bytes: &[u8], model: ModelId, info: f64, mask: Option<&str>) -> Self {
        Self {
            image: image_sha256(bytes),
            model,
            params: params_sha256(info, mask),
        }
    }

    fn lookup(&self, conn: &Connection) -> StudioResult<Option<EncodedVibePayload>> {
        let encoding: Option<String> = conn.query_row(
            "SELECT encoding FROM vibe_cache WHERE image_sha256=?1 AND model=?2 AND params_sha256=?3",
            params![self.image, self.model.as_str(), self.params],
            |row| row.get(0),
        ).optional()?;
        Ok(encoding.map(|encoding| self.payload(encoding)))
    }

    fn reserve(&self, db: &StudioDb) -> StudioResult<Option<EncodedVibePayload>> {
        let mut conn = db.connection();
        let tx = conn.transaction()?;
        let hit = self.lookup(&tx)?;
        if hit.is_none()
            && tx.execute(
                "INSERT INTO vibe_encode_reservations (image_sha256, model, params_sha256)
                 VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING",
                params![self.image, self.model.as_str(), self.params],
            )? == 0
        {
            return Err(encoding_blocked());
        }
        tx.commit()?;
        Ok(hit)
    }

    fn is_reserved(&self, conn: &Connection) -> StudioResult<bool> {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM vibe_encode_reservations
              WHERE image_sha256=?1 AND model=?2 AND params_sha256=?3)",
            params![self.image, self.model.as_str(), self.params],
            |row| row.get(0),
        )?)
    }

    fn release(&self, conn: &Connection) -> StudioResult<()> {
        conn.execute(
            "DELETE FROM vibe_encode_reservations WHERE image_sha256=?1 AND model=?2 AND params_sha256=?3",
            params![self.image, self.model.as_str(), self.params],
        )?;
        Ok(())
    }

    fn complete(&self, db: &StudioDb, encoding: &str) -> StudioResult<()> {
        let mut conn = db.connection();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO vibe_cache (image_sha256, model, params_sha256, encoding)
             VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING",
            params![self.image, self.model.as_str(), self.params, encoding],
        )?;
        self.release(&tx)?;
        tx.commit()?;
        Ok(())
    }

    fn payload(&self, encoding: String) -> EncodedVibePayload {
        EncodedVibePayload {
            model: self.model,
            params_sha256: self.params.clone(),
            encoding,
        }
    }
}

fn encoding_blocked() -> StudioError {
    StudioError::MaybeProcessed(
        "此 Vibe 的编码结果不明，可能已经扣费。同图、模型和编码参数不会重新发送；请核对 NovelAI 余额，导入对应的已编码 Vibe，或移除此 Vibe 后继续。".into(),
    )
}

/// A parameter-less encoding is reusable only when the source pixels are absent.
/// Pricing, the request compiler and the encoder must agree on this decision.
pub(crate) fn matching_encoding<'a>(
    vibe: &'a VibeItem,
    model: ModelId,
    portable: &str,
) -> Option<&'a EncodedVibePayload> {
    let local = params_sha256(vibe.information_extracted, vibe.mask.as_deref());
    let mut variants = vibe.encodings.iter().filter(|entry| {
        entry.model == model && !entry.encoding.is_empty() && !entry.encoding.contains('\0')
    });
    variants
        .clone()
        .find(|e| e.params_sha256 == local || e.params_sha256 == portable)
        .or_else(|| {
            if vibe.image_base64.as_deref().is_none_or(str::is_empty) {
                variants.next()
            } else {
                None
            }
        })
}

fn stored(vibe: &VibeItem, model: ModelId) -> StudioResult<Option<&EncodedVibePayload>> {
    check_settings(model, vibe.information_extracted, vibe.strength)?;
    let portable = params_key(vibe.information_extracted, vibe.mask.as_deref());
    let entry = matching_encoding(vibe, model, &portable);
    if entry.is_none() && vibe.image_base64.as_deref().is_none_or(str::is_empty) {
        return Err(invalid(
            "Vibe has no encoding for this model or source image",
        ));
    }
    Ok(entry)
}

fn source_bytes(vibe: &VibeItem) -> StudioResult<Vec<u8>> {
    let bytes = decode_base64(vibe.image_base64.as_deref().unwrap_or_default())?;
    if bytes.is_empty() {
        return Err(invalid("Empty Vibe source image"));
    }
    Ok(bytes)
}

fn pending(db: &StudioDb, vibe: &VibeItem, model: ModelId) -> StudioResult<Option<CacheKey>> {
    if stored(vibe, model)?.is_some() {
        return Ok(None);
    }
    let key = CacheKey::new(
        &source_bytes(vibe)?,
        model,
        vibe.information_extracted,
        vibe.mask.as_deref(),
    );
    let conn = db.connection();
    if key.lookup(&conn)?.is_some() {
        return Ok(None);
    }
    if key.is_reserved(&conn)? {
        return Err(encoding_blocked());
    }
    Ok(Some(key))
}

pub fn is_vibe_cached(db: &StudioDb, vibe: &VibeItem, model: ModelId) -> StudioResult<bool> {
    if model.is_v5() {
        return Ok(false);
    }
    Ok(pending(db, vibe, model)?.is_none())
}

/// A repeated active input incurs only one encoding charge, regardless of
/// reference strengths. Suspended V5 controls never cause an encoding charge.
pub fn count_uncached_vibes(
    db: &StudioDb,
    vibes: &[VibeItem],
    model: ModelId,
) -> StudioResult<usize> {
    if model.is_v5() {
        return Ok(0);
    }
    let mut unique = HashSet::new();
    for vibe in vibes.iter().filter(|v| v.enabled) {
        if let Some(key) = pending(db, vibe, model)? {
            unique.insert(key);
        }
    }
    Ok(unique.len())
}

// Share both success and failure with simultaneous waiters, including a
// possibly billed failure. Weak entries never retain vectors or credentials.
type Pending = OnceCell<StudioResult<EncodedVibePayload>>;
type InFlight = HashMap<(usize, CacheKey), Weak<Pending>>;

fn in_flight(db: &StudioDb, key: &CacheKey) -> Arc<Pending> {
    static REQUESTS: LazyLock<Mutex<InFlight>> = LazyLock::new(Mutex::default);
    let mut requests = REQUESTS.lock();
    requests.retain(|_, request| request.strong_count() > 0);
    let entry = requests
        .entry((std::ptr::from_ref(db) as usize, key.clone()))
        .or_default();
    if let Some(existing) = entry.upgrade() {
        return existing;
    }
    let request = Arc::new(Pending::new());
    *entry = Arc::downgrade(&request);
    request
}

pub struct VibeCache<'a> {
    db: &'a StudioDb,
    gateway: &'a dyn NovelAiGateway,
}

impl<'a> VibeCache<'a> {
    pub fn new(db: &'a StudioDb, gateway: &'a dyn NovelAiGateway) -> Self {
        Self { db, gateway }
    }

    pub async fn encode_or_get_cached_vibe(
        &self,
        token: &str,
        model: ModelId,
        image_bytes: &[u8],
        information_extracted: f64,
        imported_mask: Option<&str>,
    ) -> StudioResult<EncodedVibePayload> {
        check_settings(model, information_extracted, 0.0)?;
        if image_bytes.is_empty() {
            return Err(invalid("Empty Vibe source image"));
        }
        let key = CacheKey::new(image_bytes, model, information_extracted, imported_mask);
        let request = in_flight(self.db, &key);
        request
            .get_or_init(|| async {
                if let Some(hit) = key.reserve(self.db)? {
                    return Ok(hit);
                }
                let response = self
                    .gateway
                    .encode_vibe(
                        token,
                        model,
                        image_bytes,
                        information_extracted,
                        imported_mask,
                    )
                    .await;
                let response = match response {
                    Ok(payload)
                        if !payload.encoding.is_empty() && !payload.encoding.contains('\0') =>
                    {
                        payload
                    }
                    Err(StudioError::RateLimited | StudioError::HttpStatus(429)) => {
                        key.release(&self.db.connection())
                            .map_err(|_| encoding_blocked())?;
                        return Err(StudioError::RateLimited);
                    }
                    // These gateway errors are definitive rejections (or local validation).
                    Err(
                        err @ (StudioError::Unauthorized
                        | StudioError::InsufficientAnlas
                        | StudioError::InvalidToken
                        | StudioError::Validation(_)),
                    ) => {
                        key.release(&self.db.connection())
                            .map_err(|_| encoding_blocked())?;
                        return Err(err);
                    }
                    // A dropped future/crash also leaves the committed reservation intact.
                    Ok(_) | Err(_) => return Err(encoding_blocked()),
                };
                key.complete(self.db, &response.encoding)
                    .map_err(|_| encoding_blocked())?;
                Ok(key.payload(response.encoding))
            })
            .await
            .clone()
    }
}

/// Resolve an imported variant before consulting the local cache. Never
/// insert an untrusted imported vector into the database of paid encodings.
pub async fn encode_or_get_cached_vibe(
    db: &StudioDb,
    gateway: &dyn NovelAiGateway,
    token: &str,
    vibe: &VibeItem,
    model: ModelId,
) -> StudioResult<EncodedVibePayload> {
    if let Some(entry) = stored(vibe, model)? {
        return Ok(entry.clone());
    }
    VibeCache::new(db, gateway)
        .encode_or_get_cached_vibe(
            token,
            model,
            &source_bytes(vibe)?,
            vibe.information_extracted,
            vibe.mask.as_deref(),
        )
        .await
}
