/// DOM selection offsets count UTF-16 code units. Snap a split surrogate to
/// the beginning of its scalar and clamp stale offsets to the end.
fn byte_offset(text: &str, mut units: usize) -> usize {
    for (i, ch) in text.char_indices() {
        if units < ch.len_utf16() {
            return i;
        }
        units -= ch.len_utf16();
    }
    text.len()
}

/// Select the whole adjusted span so subsequent presses replace its weight.
/// Keep whitespace and separators outside the span byte-for-byte unchanged.
pub fn adjust_tag_weight(
    prompt: &str,
    selection_start: usize,
    selection_end: usize,
    delta: f64,
) -> (String, usize, usize) {
    let a = byte_offset(prompt, selection_start.min(selection_end));
    let b = byte_offset(prompt, selection_end.max(selection_start));
    let unchanged = || {
        (
            prompt.to_owned(),
            prompt[..a].encode_utf16().count(),
            prompt[..b].encode_utf16().count(),
        )
    };
    let left = prompt[..a].rfind(',').map_or(0, |i| i + 1);
    let right = prompt[b..].find(',').map_or(prompt.len(), |i| b + i);
    let raw = &prompt[left..right];
    let tag = raw.trim();
    if tag.is_empty() || !delta.is_finite() {
        return unchanged();
    }
    let (weight, inner) = if let Some((prefix, body)) = tag.split_once("::") {
        let (Ok(weight), Some(inner)) = (prefix.parse::<f64>(), body.strip_suffix("::")) else {
            return unchanged();
        };
        if inner.trim().is_empty() || inner.contains("::") {
            return unchanged();
        }
        (weight, inner)
    } else {
        (1.0, tag)
    };
    let next = ((weight + delta) * 100.0).round() / 100.0;
    if !next.is_finite() {
        return unchanged();
    }
    let replacement = if (next - 1.0).abs() < 1e-6 {
        inner.to_owned()
    } else {
        let number = format!("{:.2}", if next == 0.0 { 0.0 } else { next });
        let number = number.trim_end_matches('0').trim_end_matches('.');
        format!("{number}::{inner}::")
    };
    let start = left + raw.len() - raw.trim_start().len();
    let mut result = prompt.to_owned();
    result.replace_range(start..start + tag.len(), &replacement);
    let start = prompt[..start].encode_utf16().count();
    let end = start + replacement.encode_utf16().count();
    (result, start, end)
}
