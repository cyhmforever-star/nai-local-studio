//! Gallery projections: never deserialize an editable recipe for a list row,
//! nor send its private conditioning images while the user browses.
use super::{
    export_items, indexed_image, json_field, missing, read_indexed_png, summary_page, ArchiveQuery,
    IndexedPng,
};
use crate::{
    db::StudioDb,
    domain::{ArchivedImage, CharacterPrompt, GenerationRecipe, ModelId, ResolvedPrompt},
    protocol::presets::GenerationPlan,
    StudioCore, StudioResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use rusqlite::{OptionalExtension, Row};
use serde::Serialize;
use std::{io::Cursor, path::Path};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSummary {
    pub id: String,
    pub path: String,
    pub model: ModelId,
    pub model_hash: Option<String>,
    pub seed: u64,
    pub width: u32,
    pub height: u32,
    pub tags: Vec<String>,
    pub starred: bool,
    pub resolved: ResolvedPrompt,
    pub created_at: i64,
    pub is_retouch: bool,
}

impl ArchiveSummary {
    pub(crate) fn from_row(row: &Row<'_>, is_retouch: bool) -> rusqlite::Result<Self> {
        let model = row.get::<_, String>("model")?;
        let model = serde_json::from_value(model.into()).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e))
        })?;
        Ok(Self {
            id: row.get("id")?,
            path: row.get("path")?,
            model,
            model_hash: row.get("model_hash")?,
            seed: row.get("seed")?,
            width: row.get("width")?,
            height: row.get("height")?,
            starred: row.get("starred")?,
            tags: json_field(row, "tags_json")?,
            resolved: json_field(row, "resolved_json")?,
            created_at: row.get("created_at")?,
            is_retouch,
        })
    }

    pub(super) fn with_recipe(self, recipe: GenerationRecipe) -> ArchivedImage {
        ArchivedImage {
            id: self.id,
            path: self.path,
            model: self.model,
            model_hash: self.model_hash,
            seed: self.seed,
            width: self.width,
            height: self.height,
            tags: self.tags,
            starred: self.starred,
            resolved: self.resolved,
            created_at: self.created_at,
            recipe,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveDetails {
    pub steps: u32,
    pub sampler: String,
    pub scale: f64,
    pub prompt: String,
    pub negative_prompt: String,
    pub characters: Vec<CharacterPrompt>,
    pub can_export_vibe: bool,
}

pub(super) fn indexed_recipe(db: &StudioDb, id: &str) -> StudioResult<GenerationRecipe> {
    db.connection()
        .prepare_cached("SELECT recipe_json FROM archived_images WHERE id=?1")?
        .query_row([id], |row| json_field(row, "recipe_json"))
        .optional()?
        .ok_or_else(missing)
}

impl StudioCore {
    pub(crate) fn require_current_archive(&self, id: &str) -> StudioResult<()> {
        let record = IndexedPng::get(self.db(), id)?;
        let dir = self.effective_archive_dir()?;
        if !crate::retouch_history::in_scope(&dir, Path::new(&record.path), id, record.is_retouch) {
            return Err(missing());
        }
        Ok(())
    }

    pub fn archive_summaries(
        &self,
        search_query: Option<&str>,
        tag: Option<&str>,
        model: Option<ModelId>,
        starred_only: bool,
        limit: usize,
        offset: usize,
    ) -> StudioResult<Vec<ArchiveSummary>> {
        let dir = self.effective_archive_dir()?;
        summary_page(
            self.db(),
            Some(&dir),
            ArchiveQuery {
                search_query,
                tag,
                model,
                starred_only,
                limit: limit.min(100),
                offset,
            },
        )
    }

    pub fn star_archive_summary(&self, id: &str, starred: bool) -> StudioResult<ArchiveSummary> {
        self.require_current_archive(id)?;
        self.db().connection().query_row(
            "UPDATE archived_images SET starred=?1 WHERE id=?2
             RETURNING id, path, model, model_hash, seed, width, height, starred, tags_json,
                resolved_json, created_at, EXISTS(SELECT 1 FROM retouch_history WHERE archive_id=?2) AS is_retouch",
            rusqlite::params![starred, id], |row| ArchiveSummary::from_row(row, row.get("is_retouch")?),
        ).optional()?.ok_or_else(missing)
    }

    pub fn archived_recipe(&self, id: &str) -> StudioResult<GenerationRecipe> {
        self.require_current_archive(id)?;
        indexed_recipe(self.db(), id)
    }

    pub fn archive_details(&self, id: &str) -> StudioResult<ArchiveDetails> {
        self.require_current_archive(id)?;
        let image = indexed_image(self.db(), id)?;
        let recipe = &image.recipe;
        let plan = GenerationPlan::new(recipe).ok();
        Ok(ArchiveDetails {
            steps: plan.as_ref().map_or(recipe.steps, |p| p.steps),
            sampler: plan
                .as_ref()
                .map_or(recipe.sampler.as_str(), |p| p.sampler)
                .to_owned(),
            scale: recipe.scale,
            prompt: recipe.prompt.clone(),
            negative_prompt: recipe.negative_prompt.clone(),
            characters: recipe.characters.clone(),
            can_export_vibe: export_items(self.db(), image)?.is_some(),
        })
    }

    pub fn archive_thumbnail(&self, id: &str) -> StudioResult<String> {
        self.require_current_archive(id)?;
        let bytes = read_indexed_png(self.db(), id)?;
        let mut out = Cursor::new(Vec::new());
        thumbnail(&bytes)?
            .write_to(&mut out, ImageFormat::Png)
            .map_err(|_| super::changed_file())?;
        Ok(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(out.into_inner())
        ))
    }
}

// Sequential scanlines keep even large XY sheets bounded to a small sample
// canvas. Discard text and color-profile payloads, including embedded Vibes.
fn thumbnail(bytes: &[u8]) -> StudioResult<DynamicImage> {
    const EDGE: u32 = 320;
    let invalid = |_| super::changed_file();
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(invalid)?;
    let (w, h) = reader.info().size();
    let pixels = u64::from(w) * u64::from(h);
    if w.max(h) > 196_608 || pixels > 160 * 1024 * 1024 || pixels == 0 {
        return Err(super::changed_file());
    }
    if reader.info().interlaced {
        if pixels > 16 * 1024 * 1024 {
            return Err(super::changed_file());
        }
        let decoded = image::load_from_memory_with_format(bytes, ImageFormat::Png)
            .map_err(|_| super::changed_file())?;
        return Ok(decoded.thumbnail(EDGE.min(w), EDGE.min(h)));
    }
    let stride = w.max(h).div_ceil(EDGE * 3);
    let mut sample = RgbaImage::new(w.div_ceil(stride), h.div_ceil(stride));
    let channels = reader.output_color_type().0.samples();
    for y in 0..h {
        let row = reader
            .next_row()
            .map_err(invalid)?
            .ok_or_else(super::changed_file)?;
        if y % stride != 0 {
            continue;
        }
        if row.data().len() != w as usize * channels {
            return Err(super::changed_file());
        }
        for (x, pixel) in row
            .data()
            .chunks_exact(channels)
            .step_by(stride as usize)
            .enumerate()
        {
            let rgba = match pixel {
                [v] => [*v, *v, *v, 255],
                [v, a] => [*v, *v, *v, *a],
                [r, g, b] => [*r, *g, *b, 255],
                [r, g, b, a] => [*r, *g, *b, *a],
                _ => return Err(super::changed_file()),
            };
            sample.put_pixel(x as u32, y / stride, Rgba(rgba));
        }
    }
    Ok(DynamicImage::ImageRgba8(sample).thumbnail(EDGE.min(w), EDGE.min(h)))
}
