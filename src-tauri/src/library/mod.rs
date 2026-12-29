//! Local library storage and per-run composition, before the protocol's inline choices.
mod expand;
mod presets;
pub use expand::apply_snippets_and_wildcards;
pub(crate) use presets::{delete_text_preset, list_text_presets, upsert_text_preset};

use crate::{
    db::StudioDb,
    domain::{CharacterCard, GenerationRecipe, LibrarySource, Snippet, Wildcard},
    error::{StudioError, StudioResult},
};
use rusqlite::{params, ErrorCode, Row};

fn upsert(db: &StudioDb, id: &str, name: &str, sql: &str, payload: &str) -> StudioResult<()> {
    if id.trim().is_empty() || name.trim().is_empty() {
        return Err(StudioError::Validation(
            "Library ID and name are required".into(),
        ));
    }
    match db.connection().execute(sql, params![id, name, payload]) {
        Ok(_) => Ok(()),
        Err(err) if err.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) => Err(
            StudioError::Validation("Library name is already in use".into()),
        ),
        Err(err) => Err(err.into()),
    }
}

fn list<T>(
    db: &StudioDb,
    sql: &str,
    read: impl Fn(&Row<'_>) -> StudioResult<T>,
) -> StudioResult<Vec<T>> {
    let conn = db.connection();
    let mut statement = conn.prepare(sql)?;
    let mut rows = statement.query([])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        result.push(read(row)?);
    }
    Ok(result)
}

fn delete(db: &StudioDb, sql: &str, id: &str) -> StudioResult<()> {
    if db.connection().execute(sql, [id])? == 0 {
        return Err(StudioError::NotFound("Library item".into()));
    }
    Ok(())
}

pub fn upsert_snippet(db: &StudioDb, snippet: &Snippet) -> StudioResult<()> {
    if prompt_fragment(&snippet.text).is_empty() {
        return Err(StudioError::Validation("Snippet text is required".into()));
    }
    upsert(
        db,
        &snippet.id,
        &snippet.name,
        "INSERT INTO snippets(id, name, text) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, text=excluded.text",
        &snippet.text,
    )
}

pub fn list_snippets(db: &StudioDb) -> StudioResult<Vec<Snippet>> {
    list(
        db,
        "SELECT id, name, text FROM snippets ORDER BY name COLLATE NOCASE, id",
        |row| {
            Ok(Snippet {
                id: row.get(0)?,
                name: row.get(1)?,
                text: row.get(2)?,
            })
        },
    )
}

pub fn delete_snippet(db: &StudioDb, id: &str) -> StudioResult<()> {
    delete(db, "DELETE FROM snippets WHERE id=?1", id)
}

pub fn upsert_character_card(db: &StudioDb, card: &CharacterCard) -> StudioResult<()> {
    // serde_json otherwise writes non-finite floats as null, leaving an unreadable card.
    if card
        .character
        .position
        .is_some_and(|p| !p.x.is_finite() || !p.y.is_finite())
        || card
            .precise_references
            .iter()
            .any(|r| !r.strength.is_finite() || !r.fidelity.is_finite())
        || card
            .vibes
            .iter()
            .any(|v| !v.strength.is_finite() || !v.information_extracted.is_finite())
    {
        return Err(StudioError::Validation(
            "Non-finite character card value".into(),
        ));
    }
    // Lower-level callers may pass a character copied directly from a recipe.
    // Avoid duplicating its bound image payloads on the normal IPC path.
    let mut card = std::borrow::Cow::Borrowed(card);
    if card.character.source_card.is_some() {
        card.to_mut().character.source_card = None;
    }
    let json = serde_json::to_string(&card).map_err(|_| StudioError::Database)?;
    upsert(
        db,
        &card.id,
        &card.name,
        "INSERT INTO character_cards(id, name, card_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, card_json=excluded.card_json",
        &json,
    )
}

pub fn list_character_cards(db: &StudioDb) -> StudioResult<Vec<CharacterCard>> {
    list(
        db,
        "SELECT card_json FROM character_cards ORDER BY name COLLATE NOCASE, id",
        |row| serde_json::from_str(&row.get::<_, String>(0)?).map_err(|_| StudioError::Database),
    )
}

pub fn delete_character_card(db: &StudioDb, id: &str) -> StudioResult<()> {
    delete(db, "DELETE FROM character_cards WHERE id=?1", id)
}

pub fn upsert_wildcard(db: &StudioDb, wildcard: &Wildcard) -> StudioResult<()> {
    let name = wildcard
        .name
        .trim()
        .trim_start_matches("__")
        .trim_end_matches("__")
        .trim();
    if name.contains("__") || name.contains([',', '|', '\r', '\n']) {
        return Err(StudioError::Validation("Invalid wildcard name".into()));
    }
    let entries: Vec<_> = wildcard
        .entries
        .iter()
        .map(|entry| entry.trim())
        .filter(|entry| !entry.is_empty())
        .collect();
    if entries.is_empty() {
        return Err(StudioError::Validation(
            "Wildcard needs at least one entry".into(),
        ));
    }
    let json = serde_json::to_string(&entries).map_err(|_| StudioError::Database)?;
    upsert(
        db,
        &wildcard.id,
        name,
        "INSERT INTO wildcards(id, name, entries_json) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, entries_json=excluded.entries_json",
        &json,
    )
}

pub fn list_wildcards(db: &StudioDb) -> StudioResult<Vec<Wildcard>> {
    list(
        db,
        "SELECT id, name, entries_json FROM wildcards ORDER BY name COLLATE NOCASE, id",
        |row| {
            let entries: Vec<String> = serde_json::from_str(&row.get::<_, String>(2)?)
                .map_err(|_| StudioError::Database)?;
            if entries.is_empty() || entries.iter().any(|s| s.trim().is_empty()) {
                return Err(StudioError::Database);
            }
            Ok(Wildcard {
                id: row.get(0)?,
                name: row.get(1)?,
                entries,
            })
        },
    )
}

pub fn delete_wildcard(db: &StudioDb, id: &str) -> StudioResult<()> {
    delete(db, "DELETE FROM wildcards WHERE id=?1", id)
}

/// Instantiate each character independently. Keep existing settings on shared bindings
/// so inserting the same card twice does not add duplicate conditioning charges.
pub fn apply_character_card(recipe: &mut GenerationRecipe, card: &CharacterCard) {
    recipe.use_coords |= card.character.position.is_some() && card.character.enabled;
    let mut character = card.character.clone();
    character.source_card = Some(LibrarySource {
        id: card.id.clone(),
        name: card.name.clone(),
    });
    recipe.characters.push(character);
    for reference in &card.precise_references {
        if !recipe
            .precise_references
            .iter()
            .any(|r| r.kind == reference.kind && r.image_base64 == reference.image_base64)
        {
            recipe.precise_references.push(reference.clone());
        }
    }
    for vibe in &card.vibes {
        if !recipe
            .vibes
            .iter()
            .any(|v| v == vibe || (!vibe.id.is_empty() && v.id == vibe.id))
        {
            recipe.vibes.push(vibe.clone());
        }
    }
}

pub(crate) fn prompt_fragment(text: &str) -> &str {
    text.trim_matches(|c: char| c == ',' || c.is_whitespace())
}

/// Trim only the join edges. Interior commas may belong to quoted lettering.
pub(crate) fn append_prompt(prompt: &mut String, text: &str) {
    let text = prompt_fragment(text);
    if text.is_empty() {
        return;
    }
    prompt.truncate(
        prompt
            .trim_end_matches(|c: char| c == ',' || c.is_whitespace())
            .len(),
    );
    if !prompt.is_empty() {
        prompt.push_str(", ");
    }
    prompt.push_str(text);
}
