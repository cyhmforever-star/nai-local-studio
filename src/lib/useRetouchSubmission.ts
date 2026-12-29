import { useEffect, useMemo, useRef, useState } from 'react'
import type { AccountState, CostEstimate, QueueRow, StudioError } from '../types/domain'
import type { RetouchDraft, RetouchIpc } from '../types/retouch'
import { errorMessage } from './ipc'

interface Submission {
  ipc: RetouchIpc
  draft: RetouchDraft
  account: AccountState | null
  guardrail: boolean
  ready: boolean
  usePaid?: boolean
  onAccepted: (row: QueueRow) => void
}

export function useRetouchSubmission({ ipc, draft, account, guardrail, ready, usePaid = false, onAccepted }: Submission) {
  const [revision, setRevision] = useState(0)
  const key = useMemo(() => ({ ipc, draft, account, guardrail, ready, usePaid, revision }),
    [ipc, draft, account, guardrail, ready, usePaid, revision])
  const [quote, setQuote] = useState<{ key: typeof key, estimate: CostEstimate | null, error: string }>()
  const [approval, setApproval] = useState<{ key: typeof key, estimate: CostEstimate }>()
  const [failure, setFailure] = useState<{ draft: RetouchDraft, message: string, uncertain: boolean }>()
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const accepted = useRef('')

  useEffect(() => {
    if (!ready) return
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const { totalAnlas, lineItems } = await (usePaid ? ipc.estimate(draft, true) : ipc.estimate(draft))
        // Never take an approval token from a passive estimate.
        if (active) setQuote({ key, estimate: { totalAnlas, lineItems, allowPaidSpendToken: null }, error: '' })
      } catch (err) {
        if (active) setQuote({ key, estimate: null, error: errorMessage(err) })
      }
    }, 180)
    return () => { active = false; window.clearTimeout(timer) }
  }, [ipc, key, draft, ready])

  const current = quote?.key === key ? quote : null
  const confirm = approval?.key === key ? approval.estimate : null
  const failed = failure?.draft === draft ? failure : null
  const disabled = busy || !current?.estimate || failed?.uncertain || accepted.current === draft.requestId

  async function submit(token: string | null = null) {
    if (disabled || lock.current || accepted.current === draft.requestId) return
    if (token !== null && (!token.trim() || token !== confirm?.allowPaidSpendToken)) return
    if (!token && confirm) return
    lock.current = true
    setBusy(true)
    setFailure(undefined)
    try {
      const row = await (usePaid ? ipc.enqueue(draft, token, true) : ipc.enqueue(draft, token))
      accepted.current = draft.requestId
      setApproval(undefined)
      onAccepted(row)
    } catch (err) {
      const reason = err as StudioError | null
      if (reason?.code === 'GuardrailConfirmationRequired') {
        setApproval({ key, estimate: reason.data })
      } else {
        setApproval(undefined)
        setFailure({ draft, message: errorMessage(err), uncertain: reason?.code === 'MaybeProcessed' })
      }
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return {
    busy, disabled, submit, confirm, cancel: () => setApproval(undefined),
    estimate: current?.estimate, quoteError: current?.error, retry: () => setRevision((value) => value + 1),
    error: failed?.message,
  }
}
