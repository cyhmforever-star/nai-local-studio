//! Offline completions, NovelAI tag lookup, and prompt-editor weight shortcuts.
mod online;
mod weight;

pub use online::{
    build_suggest_tags_query, build_suggest_tags_url, is_cjk_tag_query,
    parse_suggest_tags_response, send_suggest_tags_http, send_suggest_tags_http_with_endpoint,
};
pub use weight::{adjust_tag_weight, adjust_tag_weight as adjust_tag_weight_at_cursor};

use crate::{data::TAGS, domain::TagSuggestion};
use std::{cmp::Ordering, collections::HashMap};

fn canonical(text: &str) -> String {
    text.split(|c: char| c == '_' || c.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("_")
        .to_ascii_lowercase()
}

fn score(text: &str, query: &str, english: bool) -> f64 {
    if text == query {
        1.0
    } else if text.starts_with(query) {
        0.9
    } else if english
        && text
            .match_indices(query)
            .any(|(i, _)| text[..i].ends_with(['_', '-', '(']))
    {
        0.75
    } else if text.contains(query) {
        0.5
    } else {
        0.0
    }
}

fn rank(a: &TagSuggestion, b: &TagSuggestion) -> Ordering {
    b.confidence
        .total_cmp(&a.confidence)
        .then_with(|| b.count.cmp(&a.count))
        .then_with(|| a.tag.cmp(&b.tag))
}

pub fn search_offline_tags(query: &str, limit: usize) -> Vec<TagSuggestion> {
    let query = canonical(query);
    if query.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut results = Vec::new();
    for &(tag, count, aliases) in TAGS {
        let confidence = aliases
            .iter()
            .map(|a| score(a, &query, false))
            .fold(score(tag, &query, true), f64::max);
        if confidence > 0.0 {
            results.push(TagSuggestion {
                tag: tag.into(),
                count,
                confidence,
                aliases: aliases.iter().map(|s| s.to_string()).collect(),
            });
        }
    }
    results.sort_unstable_by(rank);
    results.truncate(limit);
    results
}

/// Merge before limiting so an online spelling of a local tag can contribute
/// translations even when its own score would put it outside the visible list.
pub fn merge_tag_suggestions(
    offline: Vec<TagSuggestion>,
    online: Vec<TagSuggestion>,
    limit: usize,
) -> Vec<TagSuggestion> {
    let mut merged = HashMap::new();
    for item in offline.into_iter().chain(online) {
        let tag = canonical(&item.tag);
        if tag.is_empty() {
            continue;
        }
        let row = merged.entry(tag.clone()).or_insert_with(|| TagSuggestion {
            tag,
            aliases: Vec::new(),
            count: 0,
            confidence: 0.0,
        });
        row.count = row.count.max(item.count);
        row.confidence = row.confidence.max(item.confidence);
        for alias in item.aliases {
            if !alias.trim().is_empty() && !row.aliases.contains(&alias) {
                row.aliases.push(alias);
            }
        }
    }
    let mut results: Vec<_> = merged.into_values().collect();
    results.sort_unstable_by(rank);
    results.truncate(limit);
    results
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lexicon_is_canonical_unique_and_bilingual() {
        let mut seen = std::collections::HashSet::new();
        assert!(TAGS.len() >= 350);
        for &(tag, count, aliases) in TAGS {
            assert_eq!(tag, canonical(tag));
            assert!(seen.insert(tag) && count > 0, "{tag}");
            assert!(
                !aliases.is_empty() && aliases.iter().all(|s| !s.is_ascii()),
                "{tag}"
            );
        }
    }
}
