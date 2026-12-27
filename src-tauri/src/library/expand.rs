use super::{append_prompt, list_wildcards};
use crate::{
    db::StudioDb,
    domain::{GenerationRecipe, ModelId},
    error::{StudioError, StudioResult},
    protocol::presets::effective_effort,
};
use rand::{seq::SliceRandom, Rng};
use regex::Regex;
use rusqlite::OptionalExtension;
use std::{collections::HashMap, sync::LazyLock};

static TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"__([^,|\r\n]+?)__").expect("valid wildcard expression"));
const MAX_DEPTH: usize = 4;
// A depth bound alone doesn't stop a list which fans out into thousands of tokens per entry.
const MAX_EXPANSION_BYTES: usize = 1024 * 1024;

type Entries = HashMap<String, Vec<String>>;

/// Prepare a fresh run. The source recipe remains editable and the copy consumes
/// snippet IDs exactly once. Inline ||a|b|| choices are left for protocol resolution.
pub fn apply_snippets_and_wildcards(
    db: &StudioDb,
    recipe: &GenerationRecipe,
    rng: &mut impl Rng,
) -> StudioResult<GenerationRecipe> {
    let mut result = recipe.clone();
    if !result.snippet_ids.is_empty() {
        let conn = db.connection();
        let mut statement = conn.prepare_cached("SELECT text FROM snippets WHERE id=?1")?;
        for id in result.snippet_ids.drain(..) {
            let text: String = statement
                .query_row([id], |row| row.get(0))
                .optional()?
                .ok_or_else(|| StudioError::NotFound("Snippet".into()))?;
            append_prompt(&mut result.prompt, &text);
        }
    }

    let mut entries = None;
    let mut expand = |field: &mut String| -> StudioResult<()> {
        if !field.contains("__") {
            return Ok(());
        }
        if entries.is_none() {
            entries = Some(
                list_wildcards(db)?
                    .into_iter()
                    .map(|w| (w.name, w.entries))
                    .collect(),
            );
        }
        let mut output = String::new();
        let mut budget = MAX_EXPANSION_BYTES;
        expand_into(
            field,
            entries.as_ref().unwrap(),
            rng,
            &mut Vec::new(),
            &mut budget,
            &mut output,
        )?;
        *field = output;
        Ok(())
    };
    // Suspended negative fields must not consume a draw or the expansion
    // budget. Keep their text intact for the protocol's ignored-UC warning.
    let use_uc = effective_effort(recipe).model != ModelId::V5FullMedium;
    expand(&mut result.prompt)?;
    if use_uc {
        expand(&mut result.negative_prompt)?;
    }
    for character in result.characters.iter_mut().filter(|c| c.enabled) {
        expand(&mut character.prompt)?;
        if use_uc {
            expand(&mut character.uc)?;
        }
        if let Some(outfit) = &mut character.outfit {
            expand(&mut outfit.prompt)?;
            if use_uc {
                expand(&mut outfit.negative_prompt)?;
            }
        }
    }
    Ok(result)
}

fn expand_into<'a>(
    text: &'a str,
    entries: &'a Entries,
    rng: &mut impl Rng,
    stack: &mut Vec<&'a str>,
    budget: &mut usize,
    output: &mut String,
) -> StudioResult<()> {
    *budget = budget
        .checked_sub(text.len())
        .ok_or_else(|| StudioError::Validation("Wildcard expansion too large".into()))?;
    if stack.len() == MAX_DEPTH {
        output.push_str(text);
        return Ok(());
    }
    let mut offset = 0;
    for captures in TOKEN.captures_iter(text) {
        let token = captures.get(0).unwrap();
        let name = captures.get(1).unwrap().as_str().trim();
        output.push_str(&text[offset..token.start()]);
        if let Some(options) = entries.get(name).filter(|_| !stack.contains(&name)) {
            let entry = options.choose(rng).ok_or(StudioError::Database)?;
            stack.push(name);
            expand_into(entry, entries, rng, stack, budget, output)?;
            stack.pop();
        } else {
            output.push_str(token.as_str());
        }
        offset = token.end();
    }
    output.push_str(&text[offset..]);
    Ok(())
}
