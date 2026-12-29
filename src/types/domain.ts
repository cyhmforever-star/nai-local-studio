// Serde IPC contracts from src-tauri/src/domain.rs. Option<T> is explicitly nullable.
export type ModelId =
  | 'nai-diffusion-5-full'
  | 'nai-diffusion-5-full-medium'
  | 'nai-diffusion-5-curated'
  | 'nai-diffusion-4-5-full'
  | 'nai-diffusion-4-5-curated'

export type EffortMode = 'high' | 'medium'
export type QualityTags = 'none' | 'standard' | 'light'
export type UcPreset = 'none' | 'heavy' | 'light' | 'human' | 'furry'

export interface GenerationRecipe {
  model: ModelId
  effort: EffortMode
  prompt: string
  negativePrompt: string
  /** Local attribution for an applied, unmodified pair of base fields. */
  promptGroup?: LibrarySource | null
  width: number
  height: number
  steps: number
  scale: number
  cfgRescale: number
  sampler: string
  noiseSchedule: string
  seed: number | null
  nSamples: number
  qualityTags: QualityTags
  ucPreset: UcPreset
  negativeVerbatim: boolean
  furryMode: boolean
  transparent: boolean
  straightAlpha: boolean
  autoText: boolean
  varietyPlus: boolean
  img2img: Img2Img | null
  useCoords: boolean
  characters: CharacterPrompt[]
  preciseReferences: PreciseReference[]
  vibes: VibeItem[]
  normalizeReferenceStrengthMultiple: boolean
  snippetIds: string[]
}

export interface Img2Img {
  imageBase64: string
  strength: number
  noise: number
}

export interface ResolvedPrompt {
  prompt: string
  negativePrompt: string
  seed: number
  characters: CharacterPrompt[]
}

/** Snapshot of a local library entry when it was applied. */
export interface LibrarySource {
  id: string
  name: string
}

export interface CharacterPrompt {
  prompt: string
  uc: string
  /** Local snapshot of the card at load time. Absent on older recipes and imported PNGs. */
  sourceCard?: LibrarySource | null
  outfit?: Outfit | null
  position: CharacterPosition | null
  enabled: boolean
}

export interface CharacterPosition {
  x: number
  y: number
}

export type PreciseRefType = 'character' | 'style' | 'character&style' | 'outfit'

export interface PreciseReference {
  imageBase64: string
  kind: PreciseRefType
  strength: number
  fidelity: number
  preferSameOutfit: boolean
  enabled: boolean
}

export interface VibeItem {
  id: string
  name: string
  imageBase64: string | null
  thumbnail: string | null
  informationExtracted: number
  strength: number
  mask: string | null
  encodings: EncodedVibePayload[]
  enabled: boolean
}

export interface EncodedVibePayload {
  model: ModelId
  paramsSha256: string
  encoding: string
}

export interface DenoisingFrame {
  step: number
  totalSteps: number
  imageBase64: string
}

export interface GeneratedArtifact {
  images: number[][]
}

export type AccountType = string | number

export interface AccountState {
  stale?: boolean
  tier: number
  active: boolean
  expiresAt: number | null
  accountType: AccountType | null
  perks: SubscriptionPerks
  isOpus: boolean
  fixedTrainingStepsLeft: number
  purchasedTrainingSteps: number
  anlasBalance: number
  usageBattery: UsageBatteryState
}

export interface SubscriptionPerks {
  maxPriorityActions: number | null
  startPriority: number | null
  contextTokens: number | null
  unlimitedMaxPriority: boolean | null
  moduleTrainingSteps: number | null
}

export interface UsageBatteryState {
  available: boolean | null
  percent: number | null
  purchasedPercent: number | null
  timeUntilNextPercent: number | null
  remaining: number | null
  capacity: number | null
}

export interface CostEstimate {
  totalAnlas: number
  lineItems: CostLineItem[]
  allowPaidSpendToken: string | null
}

export interface CostLineItem {
  label: string
  quantity: number
  unitAnlas: number
  totalAnlas: number
}

export interface Snippet {
  id: string
  name: string
  text: string
}

export interface Outfit {
  name: string
  prompt: string
  negativePrompt: string
}

export interface TextPreset {
  id: string
  kind: 'artist' | 'prompt' | 'outfit'
  name: string
  prompt: string
  negativePrompt: string
}

export interface CharacterCard {
  id: string
  name: string
  character: CharacterPrompt
  preciseReferences: PreciseReference[]
  vibes: VibeItem[]
}

export interface Wildcard {
  id: string
  name: string
  entries: string[]
}

export interface TagSuggestion {
  tag: string
  aliases: string[]
  count: number
  confidence: number
}

export interface TagWeightAdjustment {
  prompt: string
  selectionStart: number
  selectionEnd: number
}

export type QueueStatus =
  | 'Pending'
  | 'Running'
  | 'Paused'
  | 'Completed'
  | 'Failed'
  | 'Cancelled'
  | 'MaybeProcessed'

export interface QueueItem {
  id: string
  recipe: GenerationRecipe
  resolved: ResolvedPrompt | null
  status: QueueStatus
  estimatedAnlas: number
  error: string | null
  sweepId: string | null
  archivedImageIds: string[]
  createdAt: number
}

// Browser fixtures may carry recipes; native list and event payloads never do.
export type QueueRow = QueueItem | (Omit<QueueItem, 'recipe' | 'resolved'> & {
  model: ModelId
  prompt: string
  localRetryOnly?: boolean
})

export type XyParameter =
  | 'snippet'
  | 'sampler'
  | 'scale'
  | 'steps'
  | 'effort'
  | 'referenceStrength'
  | 'vibeStrength'

export interface XyAxis {
  parameter: XyParameter
  values: string[]
}

export interface XySweepSpec {
  recipe: GenerationRecipe
  x: XyAxis
  y: XyAxis | null
}

export interface ArchivedImage {
  isRetouch?: boolean
  id: string
  path: string
  model: ModelId
  modelHash: string | null
  seed: number
  width: number
  height: number
  tags: string[]
  starred: boolean
  recipe: GenerationRecipe
  resolved: ResolvedPrompt
  createdAt: number
}

export type ArchiveEntry = Omit<ArchivedImage, 'recipe'> & { recipe?: GenerationRecipe }

export interface ArchiveDetails {
  steps: number
  sampler: string
  scale: number
  prompt: string
  negativePrompt: string
  characters: CharacterPrompt[]
  canExportVibe: boolean
}

export interface ReverseImportResult {
  recipe: GenerationRecipe
  source: string
  warnings: string[]
}

export interface StudioSettings {
  archiveDir: string
  anlasGuardrailEnabled: boolean
  defaultModel: ModelId
  streamPreviews: boolean
  requestIntervalMs: number
}

export interface TokenStatus {
  hasToken: boolean
  maskedToken: string | null
}

export interface BootstrapState {
  settings: StudioSettings
  token: TokenStatus
  account: AccountState | null
}

export interface AppUpdate {
  version: string
  notes: string
}

export interface UpdateProgress {
  stage: 'downloading' | 'installing' | 'restarting'
  downloaded: number
  total: number | null
}

export type UpdateError = 'unavailable' | 'invalid' | 'busy' | 'queueActive' | 'stale' | 'installFailed'

export type StudioError =
  | { code: 'GuardrailConfirmationRequired'; data: CostEstimate }
  | { code: 'HttpStatus'; data: number }
  | {
      code:
        | 'Validation'
        | 'Protocol'
        | 'NoMetadata'
        | 'NotFound'
        | 'Io'
        | 'MaybeProcessed'
        | 'MissingFixture'
        | 'NotImplemented'
      data: string
    }
  | {
      code:
        | 'MissingToken'
        | 'InvalidToken'
        | 'VaultUnavailable'
        | 'AccountChanged'
        | 'Database'
        | 'DatabaseInUse'
        | 'InvalidArchiveDirectory'
        | 'Unauthorized'
        | 'Network'
        | 'InvalidSubscription'
        | 'RateLimited'
        | 'InsufficientAnlas'
        | 'PreviewOnly'
    }

export interface StudioEvents {
  AccountUpdated: AccountState | null
  DenoisingFrame: DenoisingFrame
  QueueUpdated: QueueRow[]
  GuardrailConfirmationRequired: CostEstimate
  ArchiveIndexed: string
}
