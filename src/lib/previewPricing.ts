import { sha256 as digest } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { CostLineItem, EncodedVibePayload, GenerationRecipe, ModelId, StudioError, VibeItem } from '../types/domain'

// These helpers are synchronous. Desktop prices and approvals stay in StudioCore.
function sha256(text: string) {
  return bytesToHex(digest(new TextEncoder().encode(text)))
}

export function usableEncoding(entry: EncodedVibePayload, model: ModelId): boolean {
  return entry.model === model && entry.encoding.length > 0 && !entry.encoding.includes('\0')
}

function base64Payload(value: string): string {
  const split = value.startsWith('data:') ? value.indexOf(';base64,') : -1
  return (split < 0 ? value : value.slice(split + 8)).replace(/[ \t\n\r\f]/g, '')
}

// Match vibe/cache.rs. Portable files preserve masks verbatim. SQLite keys
// hash the canonical payload, with a legacy variant for wrapped masks.
function parameterKeys(info: number, mask: string | null): string[] {
  const prefix = 'information_extracted:' + info
  if (mask == null) return [sha256(prefix)]
  const key = (value: string) => sha256(prefix + ',mask:' + value)
  const canonical = base64Payload(mask)
  const keys = [key(mask), key(sha256(canonical))]
  if (canonical !== mask) keys.push(key(sha256(mask)))
  return keys
}

function validateSource(payload: string) {
  try {
    if (payload && btoa(atob(payload)) === payload) return
  } catch {
    // Match the strict, padded STANDARD decoder used by native preflight.
  }
  throw { code: 'Validation', data: 'Vibe 原图为空或 Base64 数据无效' } satisfies StudioError
}

// Only the first occurrence of an uncached (source, model, parameters) costs
// Anlas. No simulated cache survives this quote or pretends a paid encode ran.
export function createVibeCounter() {
  const seen = new Map<string, Set<string>>()
  const masks = new Map<string | null, number>()
  const keys = new Map<string, string[]>()
  // Normalize a large image or mask only once per quote, even in a sweep.
  const payloads = new Map<string, string>()
  function canonical(value: string) {
    let payload = payloads.get(value)
    if (payload === undefined) {
      payload = base64Payload(value)
      payloads.set(value, payload)
    }
    return payload
  }
  function maskId(mask: string | null) {
    if (!masks.has(mask)) masks.set(mask, masks.size)
    return masks.get(mask)
  }
  return (vibe: VibeItem, model: ModelId): number => {
    const variants = vibe.encodings.filter((e) => usableEncoding(e, model))
    const source = vibe.imageBase64
    if (!source) {
      if (variants.length) return 0
      throw { code: 'Validation', data: 'Vibe 缺少当前模型的编码和可用原图' } satisfies StudioError
    }
    const mask = vibe.mask ?? null
    if (variants.length) {
      // Portable vectors are verified using the original spelling of the mask.
      const params = `${vibe.informationExtracted}:${maskId(mask)}`
      let accepted = keys.get(params)
      if (!accepted) {
        accepted = parameterKeys(vibe.informationExtracted, vibe.mask)
        keys.set(params, accepted)
      }
      if (variants.some((entry) => accepted.includes(entry.paramsSha256))) return 0
    }
    const payload = canonical(source)
    let missing = seen.get(payload)
    if (!missing) {
      validateSource(payload)
      missing = new Set()
      seen.set(payload, missing)
    }
    const key = `${model}:${vibe.informationExtracted}:${maskId(mask === null ? null : canonical(mask))}`
    if (missing.has(key)) return 0
    missing.add(key)
    return 1
  }
}

export function previewSpendToken(recipes: GenerationRecipe[], items: CostLineItem[]): string {
  // Bind ordered inputs and line items. Avoid serializing a large image up to
  // 100 times in a batch, and never put private text or images into the token.
  const large = new Map<string, string>()
  const text = JSON.stringify([recipes, items], (_, value) => {
    if (typeof value !== 'string' || value.length < 1024) return value
    let digest = large.get(value)
    if (!digest) {
      digest = sha256(value)
      large.set(value, digest)
    }
    return { digest }
  })
  return 'preview-confirm-' + sha256(text)
}

export function bindPreviewToken(scope: string, token: string): string {
  return 'preview-confirm-' + sha256(scope + token)
}
