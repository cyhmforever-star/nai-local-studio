//! Data shared by the retouch worker, durable history and desktop IPC.
//! Source pixels and generation settings are resolved from the indexed archive,
//! never accepted as arbitrary paths or recipes from the WebView.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RetouchTool {
    Inpaint,
    Focus,
    Emotion,
    Cleanup,
    Enhance,
    Variation,
    Upscale,
    Background,
    LineArt,
    Colorize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Selection {
    pub width: u32,
    pub height: u32,
    /// Sorted non-overlapping runs of [row-major offset, pixel count].
    pub paint: Vec<[u32; 2]>,
    pub protect: Vec<[u32; 2]>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetouchDraft {
    pub request_id: String,
    pub source_id: String,
    pub tool: RetouchTool,
    pub prompt: String,
    pub negative_prompt: String,
    pub strength: f64,
    pub count: u32,
    pub emotion: String,
    pub defry: u32,
    pub scale: u32,
    pub sketch: bool,
    pub selection: Option<Selection>,
    pub blend: bool,
    pub seed: Option<u64>,
}
