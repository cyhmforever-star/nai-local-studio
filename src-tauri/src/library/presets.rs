use super::{delete, list, prompt_fragment};
use crate::{
    db::StudioDb,
    domain::{TextPreset, TextPresetKind},
    StudioError, StudioResult,
};
use rusqlite::{params, ErrorCode};
use uuid::Uuid;

pub(crate) fn list_text_presets(db: &StudioDb) -> StudioResult<Vec<TextPreset>> {
    list(
        db,
        "SELECT id, kind, name, prompt, negative_prompt FROM text_presets ORDER BY kind, name, id",
        |row| {
            let kind = match row.get::<_, String>(1)?.as_str() {
                "artist" => TextPresetKind::Artist,
                "prompt" => TextPresetKind::Prompt,
                "outfit" => TextPresetKind::Outfit,
                _ => return Err(StudioError::Database),
            };
            Ok(TextPreset {
                id: row.get(0)?,
                kind,
                name: row.get(2)?,
                prompt: row.get(3)?,
                negative_prompt: row.get(4)?,
            })
        },
    )
}

pub(crate) fn upsert_text_preset(
    db: &StudioDb,
    mut preset: TextPreset,
) -> StudioResult<TextPreset> {
    preset.name = preset.name.trim().to_owned();
    let has_positive = !prompt_fragment(&preset.prompt).is_empty();
    let valid = match preset.kind {
        TextPresetKind::Artist => has_positive && preset.negative_prompt.is_empty(),
        TextPresetKind::Prompt => {
            has_positive || !prompt_fragment(&preset.negative_prompt).is_empty()
        }
        TextPresetKind::Outfit => has_positive,
    };
    if preset.name.is_empty() || !valid {
        return Err(StudioError::Validation(
            "请填写素材名称和有效的提示词".into(),
        ));
    }
    let kind = match preset.kind {
        TextPresetKind::Artist => "artist",
        TextPresetKind::Prompt => "prompt",
        TextPresetKind::Outfit => "outfit",
    };
    // A stale editor cannot resurrect deleted items, move categories or overwrite by name.
    let sql = if preset.id.is_empty() {
        preset.id = Uuid::new_v4().simple().to_string();
        "INSERT INTO text_presets(id, kind, name, prompt, negative_prompt) VALUES (?1, ?2, ?3, ?4, ?5)"
    } else {
        "UPDATE text_presets SET name=?3, prompt=?4, negative_prompt=?5 WHERE id=?1 AND kind=?2"
    };
    match db.connection().execute(
        sql,
        params![
            preset.id,
            kind,
            preset.name,
            preset.prompt,
            preset.negative_prompt
        ],
    ) {
        Ok(0) => Err(StudioError::NotFound("Library item".into())),
        Ok(_) => Ok(preset),
        Err(err) if err.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) => Err(
            StudioError::Validation("此分类下已有同名素材，请换个名称".into()),
        ),
        Err(err) => Err(err.into()),
    }
}

pub(crate) fn delete_text_preset(db: &StudioDb, id: &str) -> StudioResult<()> {
    delete(db, "DELETE FROM text_presets WHERE id=?1", id)
}
