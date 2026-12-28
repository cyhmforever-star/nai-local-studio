import { useEffect, useMemo, useReducer, useState } from 'react'
import type { AccountState, CostEstimate, GenerationRecipe } from '../types/domain'
import { errorMessage, type StudioIpc } from './ipc'
import { hasOpus } from './recipe'
import { PRICE_DEBOUNCE_MS, useCostRecipe } from './useCostRecipe'

// A subscription can expire while the studio is idle. Invalidate display quotes
// locally at that boundary, without polling or initiating a generation.
export function useCurrentAccount(account: AccountState | null) {
  const [, tick] = useReducer((n) => n + 1, 0)
  const expiry = account?.expiresAt
  useEffect(() => {
    if (!expiry) return
    let timer: number
    function schedule() {
      const ms = expiry! * 1000 - Date.now()
      if (ms <= 0) tick()
      else timer = window.setTimeout(schedule, Math.min(ms, 2_147_483_647))
    }
    if (expiry * 1000 > Date.now()) schedule()
    return () => window.clearTimeout(timer)
  }, [expiry])
  const expired = account?.isOpus && !account.stale && !hasOpus(account)
  return useMemo(() => expired && account ? { ...account, isOpus: false } : account, [account, expired])
}

export function useGenerationQuote(
  client: StudioIpc,
  ready: boolean,
  recipe: GenerationRecipe,
  count: number,
  account: AccountState | null,
  archiveRevision: number,
) {
  const priced = useCostRecipe(recipe)
  const [attempt, retry] = useReducer((n) => n + 1, 0)
  const request = useMemo(() => ({ priced, count, account, archiveRevision, attempt, client, ready }),
    [priced, count, account, archiveRevision, attempt, client, ready])
  const [result, setResult] = useState<{
    request: typeof request
    estimate: CostEstimate | null
    error: string
  } | null>(null)

  useEffect(() => {
    if (!ready) return
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const { totalAnlas, lineItems } = await client.estimateCost(priced, count)
        if (!active) return
        // A quote is for display only. Paid approval always requires the token
        // returned during the user's explicit enqueue, never this preview.
        setResult({ request, estimate: { totalAnlas, lineItems, allowPaidSpendToken: null }, error: '' })
      } catch (err) {
        if (active) setResult({ request, estimate: null, error: errorMessage(err) })
      }
    }, PRICE_DEBOUNCE_MS)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [client, count, priced, ready, request])

  // Reject stale prices during render, including the frame before effects run.
  const current = ready && result?.request === request ? result : null
  return { estimate: current?.estimate ?? null, error: current?.error ?? '', retry }
}
