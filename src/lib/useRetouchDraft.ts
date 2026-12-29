import { useMemo, useState } from 'react'
import type { ArchiveEntry } from '../types/domain'
import type { AssistantPlan, RetouchDraft, RetouchTool, Selection } from '../types/retouch'
import { MAX_SEED } from './recipe'
import { hasSelection } from './retouchMask'

export function isLocal(tool: RetouchTool) {
  return tool === 'inpaint' || tool === 'focus'
}

export function usesGeneration(tool: RetouchTool) {
  return isLocal(tool) || tool === 'enhance' || tool === 'variation'
}

function strengthKey(tool: RetouchTool) {
  return tool === 'enhance' || tool === 'variation' ? tool : 'local'
}

function initialFields(image: ArchiveEntry) {
  return {
    tool: 'inpaint' as RetouchTool,
    prompt: image.resolved?.prompt ?? image.recipe?.prompt ?? '',
    negativePrompt: image.resolved?.negativePrompt ?? image.recipe?.negativePrompt ?? '',
    seed: '',
    strength: { local: 0.8, enhance: 0.4, variation: 0.8 },
    count: 3,
    emotion: 'happy',
    emotionPrompt: '',
    emotionLevel: 0,
    colorPrompt: '',
    colorLevel: 0,
    sketch: false,
    blend: false,
    selection: null as Selection | null,
  }
}

type Fields = ReturnType<typeof initialFields>

// Keep inactive tool settings in the editor. Only the selected tool's inputs
// travel over IPC, especially the region and the permission to blend outside it.
function buildDraft(source: ArchiveEntry, fields: Fields, requestId: string): RetouchDraft {
  const { tool } = fields
  const local = isLocal(tool)
  const generation = usesGeneration(tool)
  return {
    requestId, sourceId: source.id, tool,
    selection: local ? fields.selection : null,
    blend: local && fields.blend,
    prompt: generation ? fields.prompt : tool === 'emotion' ? fields.emotionPrompt
      : tool === 'colorize' ? fields.colorPrompt : '',
    negativePrompt: generation && source.model !== 'nai-diffusion-5-full-medium' ? fields.negativePrompt : '',
    strength: generation ? fields.strength[strengthKey(tool)] : 1,
    seed: generation && fields.seed !== '' ? Number(fields.seed) : null,
    count: tool === 'variation' ? fields.count : 1,
    emotion: tool === 'emotion' ? fields.emotion : '',
    defry: tool === 'emotion' ? fields.emotionLevel : tool === 'colorize' ? fields.colorLevel : 0,
    sketch: tool === 'lineArt' && fields.sketch,
    scale: 4,
  }
}

export function useRetouchDraft(source: ArchiveEntry) {
  const [fields, setFields] = useState(() => initialFields(source))
  const [billingMode, setBillingMode] = useState<'free' | 'paid'>('free')
  const [revision, setRevision] = useState(0)
  const draft = useMemo(() => buildDraft(source, fields, crypto.randomUUID()), [source, fields, revision])
  const hasArea = useMemo(() => hasSelection(fields.selection), [fields.selection])
  const seedInvalid = draft.seed != null && (!/^\d+$/.test(fields.seed) || draft.seed > MAX_SEED)
  const issue = isLocal(draft.tool) && !hasArea ? '请先在画面上圈出要改的部分。'
    : seedInvalid ? '种子应为 0 到 9999999999 的整数，留空可随机。' : ''

  function update(changes: Partial<Fields>) {
    setFields((old) => ({ ...old, ...changes }))
  }
  function strength(value: number) {
    setFields((old) => ({ ...old, strength: { ...old.strength, [strengthKey(old.tool)]: value } }))
  }
  function apply(plan: AssistantPlan) {
    const { tool, prompt, negativePrompt } = plan
    setFields((old) => {
      const changes: Partial<Fields> = { tool }
      if (usesGeneration(tool)) {
        const value = Math.max(0.01, Math.min(isLocal(tool) ? 1 : 0.99, plan.strength))
        changes.prompt = prompt
        changes.negativePrompt = negativePrompt
        changes.strength = { ...old.strength, [strengthKey(tool)]: value }
        if (tool === 'variation' && plan.count != null) changes.count = plan.count
      } else if (tool === 'emotion') {
        changes.emotionPrompt = prompt
        changes.emotion = plan.emotion ?? old.emotion
        changes.emotionLevel = plan.defry ?? old.emotionLevel
      } else if (tool === 'colorize') {
        changes.colorPrompt = prompt
        changes.colorLevel = plan.defry ?? old.colorLevel
      } else if (tool === 'lineArt') changes.sketch = plan.sketch ?? old.sketch
      return { ...old, ...changes }
    })
  }
  return {
    draft, fields, update, strength, apply, hasArea, issue, seedInvalid,
    billingMode, setBillingMode,
    renew: () => setRevision((n) => n + 1),
  }
}

export type RetouchEditor = ReturnType<typeof useRetouchDraft>
