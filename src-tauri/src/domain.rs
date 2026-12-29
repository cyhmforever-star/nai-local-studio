//! Shared studio contracts. Keep the IPC representation in sync with src/types/domain.ts.
//! Recipes retain authored text and suspended controls. The protocol module owns wire JSON.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq, Serialize, Deserialize)]
pub enum ModelId {
    #[default]
    #[serde(rename = "nai-diffusion-5-full")]
    V5Full,
    #[serde(rename = "nai-diffusion-5-full-medium")]
    V5FullMedium,
    #[serde(rename = "nai-diffusion-5-curated")]
    V5Curated,
    #[serde(rename = "nai-diffusion-4-5-full")]
    V45Full,
    #[serde(rename = "nai-diffusion-4-5-curated")]
    V45Curated,
}

impl ModelId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::V5Full => "nai-diffusion-5-full",
            Self::V5FullMedium => "nai-diffusion-5-full-medium",
            Self::V5Curated => "nai-diffusion-5-curated",
            Self::V45Full => "nai-diffusion-4-5-full",
            Self::V45Curated => "nai-diffusion-4-5-curated",
        }
    }

    pub fn is_v5(self) -> bool {
        matches!(self, Self::V5Full | Self::V5FullMedium | Self::V5Curated)
    }

    pub fn is_curated(self) -> bool {
        matches!(self, Self::V5Curated | Self::V45Curated)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EffortMode {
    High,
    #[default]
    Medium,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QualityTags {
    None,
    Standard,
    Light,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UcPreset {
    None,
    Heavy,
    Light,
    Human,
    Furry,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GenerationRecipe {
    pub model: ModelId,
    pub effort: EffortMode,
    pub prompt: String,
    pub negative_prompt: String,
    /// Attribution for the authored base pair, kept in the local recipe only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_group: Option<LibrarySource>,
    pub width: u32,
    pub height: u32,
    pub steps: u32,
    pub scale: f64,
    pub cfg_rescale: f64,
    pub sampler: String,
    pub noise_schedule: String,
    pub seed: Option<u64>,
    pub n_samples: u32,
    pub quality_tags: QualityTags,
    pub uc_preset: UcPreset,
    pub negative_verbatim: bool,
    pub furry_mode: bool,
    pub transparent: bool,
    pub straight_alpha: bool,
    pub auto_text: bool,
    pub variety_plus: bool,
    pub img2img: Option<Img2Img>,
    pub use_coords: bool,
    pub characters: Vec<CharacterPrompt>,
    pub precise_references: Vec<PreciseReference>,
    pub vibes: Vec<VibeItem>,
    pub normalize_reference_strength_multiple: bool,
    pub snippet_ids: Vec<String>,
}

impl Default for GenerationRecipe {
    fn default() -> Self {
        Self {
            model: ModelId::V5Full,
            // Retain the editable High settings while Medium overrides them on the wire.
            effort: EffortMode::Medium,
            prompt: String::new(),
            negative_prompt: String::new(),
            prompt_group: None,
            width: 832,
            height: 1216,
            steps: 23,
            scale: 7.0,
            cfg_rescale: 0.0,
            sampler: "k_euler_ancestral".into(),
            noise_schedule: "karras".into(),
            seed: None,
            n_samples: 1,
            quality_tags: QualityTags::Standard,
            uc_preset: UcPreset::Heavy,
            negative_verbatim: false,
            furry_mode: false,
            transparent: false,
            straight_alpha: true,
            auto_text: true,
            variety_plus: false,
            img2img: None,
            use_coords: false,
            characters: vec![],
            precise_references: vec![],
            vibes: vec![],
            normalize_reference_strength_multiple: true,
            snippet_ids: vec![],
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Img2Img {
    pub image_base64: String,
    pub strength: f64,
    pub noise: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPrompt {
    pub prompt: String,
    pub negative_prompt: String,
    pub seed: u64,
    pub characters: Vec<CharacterPrompt>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterPrompt {
    pub prompt: String,
    pub uc: String,
    /// Local snapshot at load time. Never resolve a character from the library again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_card: Option<LibrarySource>,
    /// Authored snapshot, not a reference to a mutable wardrobe item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outfit: Option<Outfit>,
    /// None leaves placement to the model.
    pub position: Option<CharacterPosition>,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LibrarySource {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct CharacterPosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreciseRefType {
    Character,
    Style,
    #[serde(rename = "character&style")]
    CharacterAndStyle,
    Outfit,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreciseReference {
    pub image_base64: String,
    pub kind: PreciseRefType,
    pub strength: f64,
    pub fidelity: f64,
    pub prefer_same_outfit: bool,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VibeItem {
    pub id: String,
    pub name: String,
    pub image_base64: Option<String>,
    pub thumbnail: Option<String>,
    pub information_extracted: f64,
    pub strength: f64,
    pub mask: Option<String>,
    pub encodings: Vec<EncodedVibePayload>,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodedVibePayload {
    pub model: ModelId,
    pub params_sha256: String,
    pub encoding: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DenoisingFrame {
    pub step: u32,
    pub total_steps: u32,
    pub image_base64: String,
}

/// Binary data stays on the Rust side until archived.
#[derive(Clone, Debug, PartialEq)]
pub struct GeneratedArtifact {
    pub images: Vec<Vec<u8>>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountState {
    /// The last known balance may be shown, but cannot grant a discount.
    #[serde(default)]
    pub stale: bool,
    pub tier: u32,
    pub active: bool,
    /// Unix seconds, independent of renewal status.
    pub expires_at: Option<i64>,
    pub account_type: Option<AccountType>,
    pub perks: SubscriptionPerks,
    pub is_opus: bool,
    pub fixed_training_steps_left: u64,
    pub purchased_training_steps: u64,
    pub anlas_balance: u64,
    pub usage_battery: UsageBatteryState,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AccountType {
    Code(u32),
    Named(String),
}

impl AccountType {
    pub(crate) fn grants_opus(&self) -> bool {
        matches!(self, Self::Named(role) if ["business", "service", "support", "admin"]
            .iter().any(|allowed| role.eq_ignore_ascii_case(allowed)))
    }
}

impl AccountState {
    /// Renewal status is independent of the paid-through date. Recheck that
    /// date at use time because a subscription may expire while queued.
    pub(crate) fn qualifies_for_opus(&self) -> bool {
        self.account_type
            .as_ref()
            .is_some_and(AccountType::grants_opus)
            || (self.tier >= 3
                && self
                    .expires_at
                    .is_some_and(|end| end > chrono::Utc::now().timestamp()))
    }
}

// Only expose typed subscription benefits, never the provider's payment details.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubscriptionPerks {
    pub max_priority_actions: Option<u32>,
    pub start_priority: Option<u32>,
    pub context_tokens: Option<u32>,
    pub unlimited_max_priority: Option<bool>,
    pub module_training_steps: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBatteryState {
    /// None means unreported. Only Some(true) permits V5 free pricing.
    pub available: Option<bool>,
    pub percent: Option<f64>,
    pub purchased_percent: Option<f64>,
    pub time_until_next_percent: Option<u64>,
    pub remaining: Option<f64>,
    pub capacity: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostEstimate {
    pub total_anlas: u64,
    pub line_items: Vec<CostLineItem>,
    pub allow_paid_spend_token: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostLineItem {
    pub label: String,
    pub quantity: u32,
    pub unit_anlas: u64,
    pub total_anlas: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Snippet {
    pub id: String,
    pub name: String,
    pub text: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TextPresetKind {
    Artist,
    Prompt,
    Outfit,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreset {
    pub id: String,
    pub kind: TextPresetKind,
    pub name: String,
    pub prompt: String,
    pub negative_prompt: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outfit {
    pub name: String,
    pub prompt: String,
    pub negative_prompt: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterCard {
    pub id: String,
    pub name: String,
    pub character: CharacterPrompt,
    pub precise_references: Vec<PreciseReference>,
    pub vibes: Vec<VibeItem>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Wildcard {
    pub id: String,
    pub name: String,
    pub entries: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TagSuggestion {
    pub tag: String,
    pub aliases: Vec<String>,
    pub count: u64,
    pub confidence: f64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagWeightAdjustment {
    pub prompt: String,
    pub selection_start: usize,
    pub selection_end: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum QueueStatus {
    Pending,
    Running,
    Paused,
    Completed,
    Failed,
    Cancelled,
    MaybeProcessed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: String,
    pub recipe: GenerationRecipe,
    pub resolved: Option<ResolvedPrompt>,
    pub status: QueueStatus,
    pub estimated_anlas: u64,
    pub error: Option<String>,
    pub sweep_id: Option<String>,
    pub archived_image_ids: Vec<String>,
    pub created_at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum XyParameter {
    Snippet,
    Sampler,
    Scale,
    Steps,
    Effort,
    ReferenceStrength,
    VibeStrength,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct XyAxis {
    pub parameter: XyParameter,
    pub values: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct XySweepSpec {
    pub recipe: GenerationRecipe,
    pub x: XyAxis,
    pub y: Option<XyAxis>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedImage {
    pub id: String,
    pub path: String,
    pub model: ModelId,
    pub model_hash: Option<String>,
    pub seed: u64,
    pub width: u32,
    pub height: u32,
    pub tags: Vec<String>,
    pub starred: bool,
    pub recipe: GenerationRecipe,
    pub resolved: ResolvedPrompt,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReverseImportResult {
    pub recipe: GenerationRecipe,
    pub source: String,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StudioSettings {
    pub archive_dir: String,
    pub anlas_guardrail_enabled: bool,
    pub default_model: ModelId,
    pub stream_previews: bool,
    pub request_interval_ms: u32,
}

impl Default for StudioSettings {
    fn default() -> Self {
        Self {
            archive_dir: String::new(),
            anlas_guardrail_enabled: true,
            default_model: ModelId::V5Full,
            stream_previews: true,
            request_interval_ms: 1500,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenStatus {
    pub has_token: bool,
    pub masked_token: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
    pub settings: StudioSettings,
    pub token: TokenStatus,
    pub account: Option<AccountState>,
}
