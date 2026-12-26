//! Reverse only recognized transformations. Keep user whitespace and explicit
//! text markers intact, including when they follow the quality suffix.
use crate::domain::{CharacterPrompt, GenerationRecipe, ModelId, QualityTags, UcPreset};
use serde_json::Value;

fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn first_segment(text: &str) -> &str {
    let mut pipes = text.match_indices('|').peekable();
    let mut in_group = false;
    while let Some((i, _)) = pipes.next() {
        if pipes.next_if(|(next, _)| *next == i + 1).is_some() {
            in_group = !in_group;
        } else if !in_group {
            return &text[..i];
        }
    }
    text
}

/// Return the start (including the separator) and end of a text marker.
fn marker(text: &str, generated: bool) -> Option<(usize, usize)> {
    for (i, _) in text.match_indices(['t', 'T']) {
        let end = i + 5;
        let Some(word) = text.get(i..end) else {
            continue;
        };
        if !word.eq_ignore_ascii_case("text:")
            || (generated && word != "teXt:")
            || text[end..].starts_with(':')
        {
            continue;
        }
        match text[..i].char_indices().next_back() {
            None => return Some((0, end)),
            Some((start, c)) if js_space(c) || ",.:[]{}、。".contains(c) => {
                return Some((start, end))
            }
            _ => {}
        }
    }
    None
}

fn quotes(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut chars = text.char_indices();
    while let Some((i, open)) = chars.next() {
        let close = match open {
            '“' => '”',
            '「' => '」',
            '‘' => '’',
            '"' => '"',
            '\'' if text[..i]
                .chars()
                .next_back()
                .is_none_or(|c| js_space(c) || ",.".contains(c)) =>
            {
                '\''
            }
            _ => continue,
        };
        let mut rest = chars.clone();
        let end = rest.find(|&(j, c)| {
            if c != close {
                return false;
            }
            !matches!(c, '\'' | '’')
                || !text[j + c.len_utf8()..]
                    .chars()
                    .next()
                    .is_some_and(|next| next.len_utf16() == 1 && next.is_alphanumeric())
        });
        if let Some((j, _)) = end {
            let quoted = text[i + open.len_utf8()..j].trim_matches(js_space);
            if !quoted.is_empty() {
                found.push(quoted);
            }
            chars = rest;
        }
    }
    found
}

fn y(c: &CharacterPrompt) -> f64 {
    c.position.map_or(0.5, |p| p.y)
}

// The web reader splits at the largest vertical gap until each row is
// compact, then reads from left to right within each row.
fn order_rows(chars: &mut [&CharacterPrompt]) {
    if chars.len() < 2 {
        return;
    }
    let mut gap = -1.0;
    let mut split = 1;
    for i in 1..chars.len() {
        let d = y(chars[i]) - y(chars[i - 1]);
        if d > gap {
            (gap, split) = (d, i);
        }
    }
    if gap <= 0.1 && y(chars[chars.len() - 1]) - y(chars[0]) <= 0.15 {
        let x = |c: &CharacterPrompt| c.position.map_or(0.5, |p| p.x);
        chars.sort_by(|a, b| x(a).total_cmp(&x(b)));
    } else {
        order_rows(&mut chars[..split]);
        order_rows(&mut chars[split..]);
    }
}

fn expected_text(base: &str, chars: &[&CharacterPrompt]) -> String {
    let mut groups = vec![quotes(base)];
    groups.extend(chars.iter().map(|c| quotes(&c.prompt)));
    let mut cjk = 0usize;
    let mut total = 0;
    for c in groups.iter().flatten().flat_map(|s| s.chars()) {
        total += c.len_utf16();
        if matches!(c as u32, 0x3000..=0x30ff | 0xff00..=0xff9f | 0x4e00..=0x9faf | 0x3400..=0x4dbf)
        {
            cjk += 1;
        }
    }
    if cjk * 10 > total * 3 {
        groups.iter_mut().for_each(|group| group.reverse());
    }
    groups.concat().join("\n\n")
}

fn ordered_expected_text(prompt: &str, chars: &[CharacterPrompt], use_coords: bool) -> String {
    let mut enabled: Vec<_> = chars
        .iter()
        .filter(|c| c.enabled && !c.prompt.is_empty())
        .collect();
    if use_coords {
        enabled.sort_by(|a, b| y(a).total_cmp(&y(b)));
        order_rows(&mut enabled);
    }
    let head = first_segment(prompt);
    let base = marker(head, true).map_or(head, |(start, _)| &head[..start]);
    expected_text(base, &enabled)
}

fn strip_automatic_text(recipe: &mut GenerationRecipe, drawn_expected: Option<&str>) {
    let expected = ordered_expected_text(&recipe.prompt, &recipe.characters, recipe.use_coords);
    let head = first_segment(&recipe.prompt);
    if let Some((start, end)) = marker(head, true) {
        let base = &head[..start];
        let tail = head[end..].trim_matches(js_space);
        let matches = (!expected.is_empty() && tail == expected)
            || drawn_expected.is_some_and(|drawn| !drawn.is_empty() && tail == drawn);
        if matches {
            let keep = base.trim_end_matches(|c| js_space(c) || c == ',').len();
            recipe.prompt.replace_range(keep..head.len(), "");
        }
    } else if marker(&recipe.prompt, false).is_none()
        && !recipe
            .characters
            .iter()
            .filter(|c| c.enabled && !c.prompt.is_empty())
            .any(|c| marker(&c.prompt, false).is_some())
        && !expected.is_empty()
    {
        recipe.auto_text = false;
    }
}

const STANDARD: &str = "very aesthetic, masterpiece, no text";
const LIGHT: &str = "very aesthetic, amazing quality, no text";
const CURATED: &str = "very aesthetic, masterpiece, no text, -0.8::feet::, rating:general";
const TRANSPARENT: &str = "transparent background";

fn strip_quality(recipe: &mut GenerationRecipe, settings: &Value) {
    let transparent =
        recipe.model.is_v5() && matches_hint(&settings["tag_hint_transparent_background"]);
    let hint = match settings["tag_hint_qt"].as_u64() {
        Some(0) => Some(QualityTags::None),
        Some(1) => Some(QualityTags::Standard),
        Some(3) => Some(QualityTags::Light),
        _ => match settings["qualityPresetId"].as_str() {
            Some("none") => Some(QualityTags::None),
            Some("standard") => Some(QualityTags::Standard),
            Some("light") => Some(QualityTags::Light),
            _ => None,
        },
    };
    let mut tiers = vec![(
        QualityTags::Standard,
        if recipe.model == ModelId::V45Curated {
            CURATED
        } else {
            STANDARD
        },
    )];
    if recipe.model.is_v5() {
        tiers.push((QualityTags::Light, LIGHT));
    }
    tiers.sort_by_key(|(tier, _)| Some(*tier) != hint);
    if hint == Some(QualityTags::None) {
        tiers.clear();
    }
    if transparent && matches!(hint, None | Some(QualityTags::None)) {
        tiers.push((QualityTags::None, ""));
    }
    let mut suffixes = Vec::new();
    for (tier, tags) in tiers {
        if transparent {
            if tags.is_empty() {
                suffixes.push((tier, true, TRANSPARENT.to_owned()));
            } else {
                suffixes.push((tier, true, format!("{TRANSPARENT}, {tags}")));
                suffixes.push((tier, true, format!("{tags}, {TRANSPARENT}")));
            }
        }
        if !tags.is_empty() {
            suffixes.push((tier, false, tags.to_owned()));
        }
    }
    let head = first_segment(&recipe.prompt);
    // Leading manual text is joined directly to the whole injected suffix.
    let joined = |prefix: &str| {
        let tail = head.strip_prefix(prefix)?;
        suffixes
            .iter()
            .filter(|(tier, alpha, _)| {
                // `transparent backgroundtext: ...` alone is also valid
                // literal input. Do not infer where a separator used to be.
                *tier != QualityTags::None && (*alpha || prefix.is_empty())
            })
            .find_map(|(tier, alpha, suffix)| {
                let rest = tail.strip_prefix(suffix)?;
                (rest.get(..5)?.eq_ignore_ascii_case("text:") && !rest[5..].starts_with(':'))
                    .then_some((*tier, *alpha, 0, prefix.len() + suffix.len()))
            })
    };
    let ordinary = || {
        let end = marker(head, false).map_or(head.len(), |(i, _)| i);
        suffixes.iter().find_map(|(tier, alpha, suffix)| {
            let prefix = head[..end].strip_suffix(suffix)?;
            let user = prefix
                .strip_suffix(", ")
                .or_else(|| prefix.is_empty().then_some(""))?;
            Some((*tier, *alpha, user.len(), end))
        })
    };
    // Only recognize old Studio's extra `background, ` in an otherwise
    // unexplained joined prefix. A bare `background` can be user-authored.
    if let Some((tier, alpha, start, end)) = ordinary()
        .or_else(|| joined(""))
        .or_else(|| joined("background, "))
    {
        recipe.quality_tags = tier;
        recipe.transparent = alpha;
        recipe.prompt.replace_range(start..end, "");
    }
}

fn matches_hint(value: &Value) -> bool {
    value
        .as_bool()
        .unwrap_or_else(|| value.as_u64().is_some_and(|n| n != 0))
}

const HEAVY: &str = concat!(
    "lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, ",
    "very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, ",
    "too many watermarks, negative space, blank page"
);
const FURRY: &str = concat!(
    "{worst quality}, distracting watermark, unfinished, bad quality, {widescreen}, upscale, {sequence}, ",
    "{{grandfathered content}}, blurred foreground, chromatic aberration, sketch, everyone, ",
    "[sketch background], simple, [flat colors], ych (character), outline, multiple scenes, ",
    "[[horror (theme)]], comic"
);
const V5_LIGHT: &str = concat!(
    "lowres, bad hands, bad anatomy, artistic error, sepia, white haze, worst quality, ",
    "very displeasing, jpeg artifacts, 0::ai-generated::"
);
const V45_LIGHT: &str = concat!(
    "lowres, artistic error, scan artifacts, worst quality, bad quality, jpeg artifacts, ",
    "multiple views, very displeasing, too many watermarks, negative space, blank page"
);
const CURATED_UC: &[(UcPreset, &str)] = &[
    (UcPreset::Human, concat!(
        "blurry, lowres, upscaled, artistic error, film grain, scan artifacts, bad anatomy, bad hands, ",
        "worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, halftone, ",
        "multiple views, logo, too many watermarks, @_@, mismatched pupils, glowing eyes, ",
        "negative space, blank page"
    )),
    (UcPreset::Heavy, concat!(
        "blurry, lowres, upscaled, artistic error, film grain, scan artifacts, worst quality, ",
        "bad quality, jpeg artifacts, very displeasing, chromatic aberration, halftone, multiple views, ",
        "logo, too many watermarks, negative space, blank page"
    )),
    (UcPreset::Light, concat!(
        "blurry, lowres, upscaled, artistic error, scan artifacts, jpeg artifacts, logo, ",
        "too many watermarks, negative space, blank page"
    )),
];

fn strip_negative(recipe: &mut GenerationRecipe, settings: &Value) {
    let hint = match settings["tag_hint_uc_preset"].as_u64() {
        Some(0) => Some(UcPreset::None),
        Some(2) => Some(UcPreset::Heavy),
        Some(3) => Some(UcPreset::Light),
        Some(4) => Some(UcPreset::Human),
        Some(5) => Some(UcPreset::Furry),
        _ => match settings["ucPresetId"].as_str() {
            Some("none") => Some(UcPreset::None),
            Some("heavy") => Some(UcPreset::Heavy),
            Some("light") => Some(UcPreset::Light),
            Some("humanFocus" | "human") => Some(UcPreset::Human),
            Some("furryFocus" | "furry") => Some(UcPreset::Furry),
            _ => None,
        },
    };
    if hint == Some(UcPreset::None) {
        return;
    }
    let human = format!("{HEAVY}, @_@, mismatched pupils, glowing eyes, bad anatomy");
    let mut presets = if recipe.model == ModelId::V45Curated {
        CURATED_UC.to_vec()
    } else {
        vec![
            (UcPreset::Heavy, HEAVY),
            (UcPreset::Human, &human),
            (
                UcPreset::Light,
                if recipe.model.is_v5() {
                    V5_LIGHT
                } else {
                    V45_LIGHT
                },
            ),
            (UcPreset::Furry, FURRY),
        ]
    };
    presets.sort_by_key(|(preset, text)| (hint != Some(*preset), std::cmp::Reverse(text.len())));
    let mut body = recipe.negative_prompt.as_str();
    if !recipe.model.is_curated() && !recipe.prompt.to_ascii_lowercase().contains("nsfw") {
        body = body.strip_prefix("nsfw, ").unwrap_or(body);
    }
    for (preset, prefix) in presets {
        let Some(rest) = body.strip_prefix(prefix) else {
            continue;
        };
        let user = if rest.is_empty() || rest.starts_with('|') {
            rest
        } else if let Some(rest) = rest.strip_prefix(", ") {
            rest
        } else {
            continue;
        };
        recipe.uc_preset = preset;
        recipe.negative_prompt = user.to_owned();
        return;
    }
    recipe.negative_verbatim = !recipe.negative_prompt.is_empty();
}

pub(super) fn recover(
    recipe: &mut GenerationRecipe,
    settings: &Value,
    drawn: Option<(&str, &[CharacterPrompt])>,
) {
    if let Some(text) = recipe.prompt.strip_prefix("fur dataset, ") {
        recipe.furry_mode = true;
        recipe.prompt = text.to_owned();
    }
    if recipe.model.is_v5() {
        let drawn_expected = drawn.map(|(prompt, chars)| {
            let stripped = prompt.strip_prefix("fur dataset, ").unwrap_or(prompt);
            ordered_expected_text(stripped, chars, recipe.use_coords)
        });
        strip_automatic_text(recipe, drawn_expected.as_deref());
    }
    strip_quality(recipe, settings);
    strip_negative(recipe, settings);
}
