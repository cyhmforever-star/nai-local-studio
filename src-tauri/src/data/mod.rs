//! Bundled tag and model data.
mod tags;
pub(crate) use tags::TAGS;

pub fn offline_lexicon() -> &'static [(&'static str, u64, &'static [&'static str])] {
    TAGS
}
