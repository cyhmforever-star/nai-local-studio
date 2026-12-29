//! One local plan drives both the guarded quote and the single paid POST.
//! Only indexed source pixels enter a request. Previous conditioning images,
//! vectors and library links never travel along with a retouch.
mod plan;
mod request;

pub(crate) use plan::quote_with_recipe_account;
pub use plan::{estimate, estimate_with_account, estimate_with_resolved};
pub use request::{prepare, prepare_with_resolved};

use crate::{
    domain::{GeneratedArtifact, GenerationRecipe, ModelId, ResolvedPrompt},
    retouch::{RetouchDraft, RetouchTool},
};
use serde_json::Value;

pub(crate) const EMOTIONS: [&str; 10] = [
    "neutral",
    "happy",
    "sad",
    "angry",
    "scared",
    "surprised",
    "embarrassed",
    "excited",
    "smug",
    "confused",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetouchEndpoint {
    Generate,
    Augment,
    Upscale,
}

impl RetouchEndpoint {
    pub(crate) fn route(self) -> &'static str {
        match self {
            Self::Generate => "generate-image",
            Self::Augment => "augment-image",
            Self::Upscale => "upscale",
        }
    }
}

/// This transport type is deliberately not deserializable from IPC.
#[derive(Clone, Debug, PartialEq)]
pub struct RetouchRequest {
    pub endpoint: RetouchEndpoint,
    pub body: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RetouchResponse {
    pub artifact: GeneratedArtifact,
    /// Same order as the verified PNGs. Never persist arbitrary ZIP paths.
    pub roles: Vec<String>,
    pub interrupted: bool,
}

pub struct PreparedRetouch {
    pub request: RetouchRequest,
    pub resolved: ResolvedPrompt,
    pub effective_model: ModelId,
    /// A portable snapshot without the uploaded image or mask.
    pub recipe: GenerationRecipe,
}

pub fn is_local(tool: RetouchTool) -> bool {
    matches!(tool, RetouchTool::Inpaint | RetouchTool::Focus)
}

fn uses_generation(tool: RetouchTool) -> bool {
    is_local(tool) || matches!(tool, RetouchTool::Enhance | RetouchTool::Variation)
}

pub fn valid_count(draft: &RetouchDraft, count: usize) -> bool {
    match draft.tool {
        // Director Tool variants and their names are service-defined. A missing
        // variant is never a reason to submit a second background-removal job.
        RetouchTool::Background => count > 0,
        RetouchTool::Variation => count == draft.count as usize,
        _ => count == 1,
    }
}

#[cfg(test)]
mod tests;
