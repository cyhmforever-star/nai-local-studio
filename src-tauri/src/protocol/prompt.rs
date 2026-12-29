//! Resolve inline choices only after the library has expanded local Wildcards.
use super::presets::{quality_tags, uc_preset_text, GenerationPlan};
use crate::{
    domain::{CharacterPosition, CharacterPrompt, GenerationRecipe, ModelId, ResolvedPrompt},
    library::append_prompt,
    StudioError, StudioResult,
};
use rand::Rng;
use regex::Regex;
use std::{ops::Range, sync::LazyLock};

pub fn expand_inline_choices(mut input: &str, rng: &mut impl Rng) -> String {
    let mut out = String::with_capacity(input.len());
    while let Some((before, rest)) = input.split_once("||") {
        let Some((group, after)) = rest.split_once("||") else {
            break;
        };
        out.push_str(before);
        let options: Vec<_> = group.split('|').collect();
        out.push_str(options[rng.gen_range(0..options.len())]);
        input = after;
    }
    out.push_str(input);
    out
}

// Order from the official editor, including the tie breaks between equal distances.
const DEFAULT_SLOTS: [(f64, f64); 25] = [
    (0.5, 0.5),
    (0.3, 0.5),
    (0.7, 0.5),
    (0.1, 0.5),
    (0.9, 0.5),
    (0.5, 0.7),
    (0.5, 0.3),
    (0.7, 0.7),
    (0.3, 0.7),
    (0.7, 0.3),
    (0.3, 0.3),
    (0.5, 0.1),
    (0.5, 0.9),
    (0.1, 0.7),
    (0.9, 0.7),
    (0.1, 0.3),
    (0.9, 0.3),
    (0.3, 0.1),
    (0.3, 0.9),
    (0.7, 0.1),
    (0.7, 0.9),
    (0.1, 0.1),
    (0.1, 0.9),
    (0.9, 0.1),
    (0.9, 0.9),
];

pub(super) fn snap(value: f64) -> f64 {
    [0.1, 0.3, 0.5, 0.7, 0.9][(5.0 * value).floor().clamp(0.0, 4.0) as usize]
}

fn default_center(taken: &[CharacterPosition], freeform: bool) -> CharacterPosition {
    let (x, y) = DEFAULT_SLOTS
        .into_iter()
        .find(|&(x, y)| {
            !taken.iter().any(|p| {
                if freeform {
                    (p.x - x).hypot(p.y - y) < 0.1
                } else {
                    (snap(p.x), snap(p.y)) == (x, y)
                }
            })
        })
        .unwrap_or((0.5, 0.5));
    CharacterPosition { x, y }
}

/// Wire captions and portable XY metadata share the same join rules. Leave
/// editable snapshots in the recipe and keep all library names out of both copies.
pub(crate) fn flatten_outfit(c: &CharacterPrompt) -> CharacterPrompt {
    let mut prompt = c.prompt.clone();
    let mut uc = c.uc.clone();
    if let Some(outfit) = &c.outfit {
        append_prompt(&mut prompt, &outfit.prompt);
        append_prompt(&mut uc, &outfit.negative_prompt);
    }
    CharacterPrompt {
        prompt,
        uc,
        source_card: None,
        outfit: None,
        ..*c
    }
}

fn resolve_characters(
    recipe: &GenerationRecipe,
    model: ModelId,
    rng: &mut impl Rng,
    warnings: &mut Vec<String>,
    already_resolved: bool,
) -> StudioResult<Vec<CharacterPrompt>> {
    let mut taken = Vec::new();
    let mut chars = Vec::new();
    for (i, c) in recipe
        .characters
        .iter()
        .enumerate()
        .filter(|(_, c)| c.enabled)
    {
        let pos = c
            .position
            .unwrap_or_else(|| default_center(&taken, model.is_v5()));
        if !(0.0..=1.0).contains(&pos.x) || !(0.0..=1.0).contains(&pos.y) {
            return Err(StudioError::Validation(format!(
                "Character {} needs coordinates in [0, 1]",
                i + 1
            )));
        }
        taken.push(pos);
        // A retouch of an indexed result keeps the literal chosen character
        // text. The one-time 1girl / 1boy replacement is not idempotent.
        let mut character = if already_resolved {
            CharacterPrompt {
                source_card: None,
                outfit: None,
                ..c.clone()
            }
        } else {
            let mut authored = flatten_outfit(c);
            authored.prompt = expand_inline_choices(&authored.prompt, rng)
                .replacen("1girl", "girl", 1)
                .replacen("1boy", "boy", 1);
            authored
        };
        if character.prompt.is_empty() {
            warnings.push(format!(
                "Character {} has an empty prompt and was omitted",
                i + 1
            ));
            continue;
        }
        if model == ModelId::V5FullMedium {
            character.uc.clear();
        } else if !already_resolved {
            character.uc = expand_inline_choices(&character.uc, rng);
        }
        character.position = Some(pos);
        chars.push(character);
    }
    Ok(chars)
}

fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn markers(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    static TEXT: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)text:").unwrap());
    TEXT.find_iter(text).filter_map(|m| {
        if text[m.end()..].starts_with(':') {
            return None;
        }
        let start = match text[..m.start()].char_indices().next_back() {
            None => 0,
            Some((i, c)) if js_space(c) || ",.:[]{}、。".contains(c) => i,
            _ => return None,
        };
        Some(start..m.end())
    })
}

fn first_segment(text: &str) -> (&str, &str) {
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut escaped = false;
    while i < bytes.len() {
        if bytes[i] == b'|' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                escaped = !escaped;
                i += 2;
                continue;
            }
            if !escaped {
                return text.split_at(i);
            }
        }
        i += 1;
    }
    (text, "")
}

pub(crate) fn append_suffix(input: &str, suffix: &str) -> String {
    if suffix.is_empty() {
        return input.to_owned();
    }
    let (first, tail) = first_segment(input);
    let mut positions = markers(first);
    let marker = positions.next();
    let mut out = first[..marker.as_ref().map_or(first.len(), |m| m.start)].to_owned();
    if !out.is_empty() {
        out.push_str(", ");
    }
    out.push_str(suffix);
    if let Some(m) = marker {
        let spelling = &first[m.clone()];
        let mut end = m.end;
        out.push_str(spelling);
        for next in positions {
            // A colon consumed by a previous marker can't be used twice.
            if next.start < end {
                continue;
            }
            out.push_str(&first[end..next.start]);
            out.push_str(spelling);
            end = next.end;
        }
        out.push_str(&first[end..]);
    }
    out.push_str(tail);
    out
}

fn quoted(text: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut cursor = 0;
    for (i, c) in text.char_indices() {
        if i < cursor {
            continue;
        }
        let closing = match c {
            '"' => '"',
            '“' => '”',
            '「' => '」',
            '‘' => '’',
            '\'' if text[..i]
                .chars()
                .next_back()
                .is_none_or(|c| js_space(c) || ",.".contains(c)) =>
            {
                '\''
            }
            _ => continue,
        };
        let start = i + c.len_utf8();
        let Some((offset, _)) = text[start..].match_indices(closing).find(|(offset, _)| {
            if !matches!(closing, '\'' | '’') {
                return true;
            }
            let after = start + offset + closing.len_utf8();
            !text[after..]
                .chars()
                .next()
                .is_some_and(|next| next.len_utf16() == 1 && next.is_alphanumeric())
        }) else {
            continue;
        };
        cursor = start + offset + closing.len_utf8();
        let value = text[start..start + offset].trim_matches(js_space);
        if !value.is_empty() {
            parts.push(value)
        }
    }
    parts
}

fn order_rows(chars: &mut [&CharacterPrompt]) {
    if chars.len() <= 1 {
        return;
    }
    let y = |i: usize| chars[i].position.unwrap().y;
    let (mut largest, mut split) = (-1.0, 1);
    for i in 1..chars.len() {
        let gap = y(i) - y(i - 1);
        if gap > largest {
            (largest, split) = (gap, i);
        }
    }
    if y(chars.len() - 1) - y(0) <= 0.15 && largest <= 0.1 {
        chars.sort_by(|a, b| a.position.unwrap().x.total_cmp(&b.position.unwrap().x));
    } else {
        let (above, below) = chars.split_at_mut(split);
        order_rows(above);
        order_rows(below);
    }
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3000..=0x30ff | 0xff00..=0xff9f | 0x4e00..=0x9faf | 0x3400..=0x4dbf)
}

fn apply_auto_text(prompt: String, chars: &[CharacterPrompt], use_coords: bool) -> String {
    if markers(&prompt).next().is_some()
        || chars.iter().any(|c| markers(&c.prompt).next().is_some())
    {
        return prompt;
    }
    let (first, tail) = first_segment(&prompt);
    let mut ordered: Vec<_> = chars.iter().collect();
    if use_coords {
        ordered.sort_by(|a, b| a.position.unwrap().y.total_cmp(&b.position.unwrap().y));
        order_rows(&mut ordered);
    }
    let mut groups = vec![quoted(first)];
    groups.extend(ordered.iter().map(|c| quoted(&c.prompt)));
    let text = groups.iter().flatten().flat_map(|s| s.chars());
    let (mut cjk, mut length) = (0usize, 0usize);
    for c in text {
        cjk += usize::from(is_cjk(c));
        length += c.len_utf16();
    }
    if length == 0 {
        return prompt;
    }
    if cjk * 10 > length * 3 {
        for group in &mut groups {
            group.reverse();
        }
    }
    let extracted = groups
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n\n");
    let base = first.trim_end_matches(|c| js_space(c) || c == ',');
    let sep = if base.is_empty() { "" } else { ", " };
    format!("{base}{sep}teXt: {extracted}{tail}")
}

fn negative_prompt(
    negative: String,
    positive: &str,
    preset: &GenerationPlan<'_>,
    verbatim: bool,
) -> String {
    if verbatim {
        return negative;
    }
    let uc = uc_preset_text(preset.model, preset.uc);
    if uc.is_empty() {
        return negative;
    }
    let lower = positive.to_ascii_lowercase();
    let prefix = if preset.model.is_curated() || lower.contains("nsfw") || lower.contains("rating:")
    {
        ""
    } else {
        "nsfw, "
    };
    let sep = if first_segment(&negative).0.is_empty() {
        ""
    } else {
        ", "
    };
    format!("{prefix}{uc}{sep}{negative}")
}

pub(super) fn resolve(
    recipe: &GenerationRecipe,
    plan: &GenerationPlan<'_>,
    rng: &mut impl Rng,
    warnings: &mut Vec<String>,
    resolved_characters: bool,
) -> StudioResult<ResolvedPrompt> {
    let base = expand_inline_choices(&recipe.prompt, rng);
    let negative = if plan.model == ModelId::V5FullMedium {
        if !recipe.negative_prompt.is_empty()
            || recipe.characters.iter().filter(|c| c.enabled).any(|c| {
                !c.uc.is_empty()
                    || c.outfit
                        .as_ref()
                        .is_some_and(|o| !o.negative_prompt.is_empty())
            })
        {
            warnings.push("V5 Full Medium ignores custom negative prompts".into());
        }
        String::new()
    } else {
        expand_inline_choices(&recipe.negative_prompt, rng)
    };
    let characters = resolve_characters(recipe, plan.model, rng, warnings, resolved_characters)?;
    let quality = quality_tags(plan.model, plan.quality);
    let suffix = if plan.model.is_v5() && recipe.transparent {
        ["transparent background", quality]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        quality.to_owned()
    };
    let mut prompt = append_suffix(&base, &suffix);
    if recipe.furry_mode
        && !prompt.starts_with("fur dataset")
        && !prompt.starts_with("background dataset")
    {
        prompt.insert_str(0, "fur dataset, ");
    }
    let negative_prompt = negative_prompt(negative, &prompt, plan, recipe.negative_verbatim);
    if plan.model.is_v5() && recipe.auto_text && markers(&base).next().is_none() {
        prompt = apply_auto_text(prompt, &characters, recipe.use_coords);
    }
    let seed = recipe
        .seed
        .unwrap_or_else(|| u64::from(rng.gen_range(0..u32::MAX)));
    Ok(ResolvedPrompt {
        prompt,
        negative_prompt,
        seed,
        characters,
    })
}
