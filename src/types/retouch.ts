import type { ArchiveEntry, CostEstimate, QueueRow } from './domain'

export type RetouchTool =
  | 'inpaint' | 'focus' | 'emotion' | 'cleanup'
  | 'enhance' | 'variation' | 'upscale'
  | 'background' | 'lineArt' | 'colorize'

/** Sorted runs of [row-major offset, pixel count] at source resolution. */
export interface Selection {
  width: number
  height: number
  paint: [number, number][]
  protect: [number, number][]
}

export interface RetouchDraft {
  requestId: string
  sourceId: string
  tool: RetouchTool
  prompt: string
  negativePrompt: string
  strength: number
  count: number
  emotion: string
  defry: number
  scale: number
  sketch: boolean
  selection: Selection | null
  blend: boolean
  seed: number | null
}

export type RetouchBillingMode = 'free' | 'paid'

export interface RetouchVersion {
  image: ArchiveEntry
  rootId: string
  sourceId: string
  groupId: string
  ordinal: number
  role: string
  draft: RetouchDraft
  inGallery: boolean
}

/** Assistant coordinates are normalized to [0, 1], regardless of zoom. */
export interface Region {
  box: [number, number, number, number]
  polygon?: [number, number][] | null
}

export interface LocatePoint {
  x: number
  y: number
  exclude: boolean
}

export interface AssistantRequest {
  requestId: string
  sourceId: string
  sessionId: string | null
  mode: 'analyze' | 'discuss' | 'locate'
  message: string
  points: LocatePoint[]
  region: Region | null
  consent: boolean
}

export interface AssistantPlan {
  title: string
  description: string
  tool: RetouchTool
  prompt: string
  negativePrompt: string
  strength: number
  emotion?: string
  defry?: number
  sketch?: boolean
  count?: number
  region: Region | null
  recommended: boolean
}

export interface AssistantReply {
  requestId: string
  sourceId: string
  sessionId: string
  message: string
  plans: AssistantPlan[]
  region: Region | null
}

export interface RetouchIpc {
  ask(request: AssistantRequest): Promise<AssistantReply>
  cancel(sessionId: string | null, requestId: string): Promise<void>
  estimate(draft: RetouchDraft, usePaid?: boolean): Promise<CostEstimate>
  enqueue(draft: RetouchDraft, allowPaidSpendToken?: string | null, usePaid?: boolean): Promise<QueueRow>
  history(rootId?: string | null, limit?: number, offset?: number): Promise<RetouchVersion[]>
  version(id: string): Promise<RetouchVersion | null>
  source(id: string): Promise<ArchiveEntry>
  setGallery(ids: string[], inGallery: boolean): Promise<void>
  /** A warning means the deletion committed but temporary-file cleanup needs attention. */
  deleteVersions(ids: string[]): Promise<string | null>
}
