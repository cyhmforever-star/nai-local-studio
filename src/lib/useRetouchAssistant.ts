import { useLayoutEffect, useRef, useState } from 'react'
import type { AssistantPlan, AssistantReply, AssistantRequest, LocatePoint, Region, RetouchIpc, Selection } from '../types/retouch'
import { errorMessage } from './ipc'
import { selectionToRegion } from './retouchMask'

// Consent lasts for this running client only. Neither conversations nor Google
// credentials belong in the archive, a generation recipe or browser storage.
const consented = new WeakSet<RetouchIpc>()
const instructions = {
  direct: '直接准备一套具体改法和参数。',
  options: '请提供两到三个不同的改法，说明影响范围并推荐一个。',
  discuss: '继续讨论，保留已有要求。目标不清楚时先向我提问。',
}

type Mode = AssistantRequest['mode']
type Turn = { message: string, reply: AssistantReply }
type Context = { sessionId: string | null, requestId: string }
type Intent = { mode: Mode, text: string, points?: LocatePoint[] }

export function useRetouchAssistant(ipc: RetouchIpc, sourceId: string, selection: Selection | null) {
  const [enabled, setEnabled] = useState(() => consented.has(ipc))
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState<Mode | null>(null)
  const [choice, setChoice] = useState<keyof typeof instructions>('direct')
  const [idea, setIdea] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [suggestion, setSuggestion] = useState<Region | null>(null)
  const context = useRef<Context | null>(null)
  const running = useRef<Mode | null>(null)
  const queuedPoints = useRef<LocatePoint[] | null>(null)
  const selectionRevision = useRef(0)
  const manualShape = useRef(false)
  const basis = useRef('')
  const currentSelection = useRef(selection)
  useLayoutEffect(() => { currentSelection.current = selection }, [selection])

  function closeSession() {
    const current = context.current
    context.current = null
    running.current = null
    queuedPoints.current = null
    basis.current = ''
    if (current) void ipc.cancel(current.sessionId, current.requestId).catch(() => {})
  }

  function cancel(disable = false) {
    closeSession()
    setReady(false)
    setBusy(null)
    setNotice('已结束本图会话。继续讨论前请重新分析。')
    setError('')
    if (disable) {
      consented.delete(ipc)
      setEnabled(false)
    }
  }

  function useRegion(region: Region, pointed = false) {
    selectionRevision.current++
    queuedPoints.current = null
    // User-directed locations, like manually placed boxes, take precedence
    // over the region attached to a subsequently selected text proposal.
    manualShape.current = pointed
    setSuggestion({ ...region })
    setNotice('已标出建议范围，请检查边缘并修正误选。')
  }

  function selectPlan(plan: AssistantPlan, region: Region | null) {
    // Reference a proposal by position in this session. Never echo arbitrary
    // model text, unsent composer text or an earlier session into a location request.
    const session = turns.filter(({ reply }) => reply.sessionId === context.current?.sessionId)
    const index = session.findIndex(({ reply }) => reply.plans.includes(plan))
    basis.current = index < 0 ? '' : '我选择了本次会话第 ' + (index + 1) + ' 轮建议中的第 '
      + (session[index].reply.plans.indexOf(plan) + 1) + ' 个方案。'
    if (plan.tool !== 'focus' && plan.tool !== 'inpaint') return
    if (!region) setNotice('此方案没有明确的范围，已保留当前选区。')
    else if (manualShape.current) setNotice('已保留手动选区。可在方案中主动套用建议范围。')
    else useRegion(region)
  }

  function onShapeEdit() {
    selectionRevision.current++
    manualShape.current = true
    queuedPoints.current = null
    setSuggestion(null)
    setNotice('')
  }

  async function send({ mode, text, points = [] }: Intent) {
    if (!consented.has(ipc) || running.current || (mode !== 'analyze' && !context.current?.sessionId)) return
    const current: Context = {
      sessionId: mode === 'analyze' ? null : context.current!.sessionId,
      requestId: crypto.randomUUID(),
    }
    const revision = selectionRevision.current
    const request: AssistantRequest = {
      ...current, sourceId, mode, points, consent: true,
      region: selectionToRegion(currentSelection.current),
      message: mode === 'discuss' ? instructions[choice] + basis.current + '\n' + text : basis.current,
    }
    context.current = current
    running.current = mode
    setBusy(mode)
    setNotice('')
    setError('')
    try {
      const reply = await ipc.ask(request)
      if (context.current !== current) return
      if (reply.sourceId !== sourceId || reply.requestId !== current.requestId || !reply.sessionId
        || (current.sessionId && reply.sessionId !== current.sessionId)) {
        throw { code: 'Protocol', data: '回复与当前作品或请求不一致，已忽略。' }
      }
      current.sessionId = reply.sessionId
      setReady(true)
      if (mode === 'discuss') setIdea((value) => value.trim() === text ? '' : value)
      if (mode === 'locate' && revision !== selectionRevision.current) return
      const plan = reply.plans.find((item) => item.recommended) ?? reply.plans[0]
      const region = mode === 'locate' ? reply.region : plan?.region ?? reply.region
      if (region && revision === selectionRevision.current && (mode === 'locate' || !manualShape.current)) {
        useRegion(region, mode === 'locate')
      } else if (mode === 'locate') {
        setNotice(reply.message || '未找到明确范围，已保留选区。可补充说明或手动修正。')
      } else if (region) {
        setNotice('已保留手动选区。可在方案中主动套用建议范围。')
      }
      if (mode !== 'locate') {
        setTurns((old) => [...old, { message: mode === 'analyze' ? '' : text, reply }])
      }
    } catch (err) {
      if (context.current !== current) return
      closeSession()
      setBusy(null)
      setReady(false)
      setError(errorMessage(err))
    } finally {
      if (context.current === current) {
        running.current = null
        setBusy(null)
        // A second gesture can arrive while ACP is replying. Only the latest
        // complete point set is relevant. Never replay a failed request.
        const pending = queuedPoints.current
        queuedPoints.current = null
        if (pending) void send({ mode: 'locate', text: '', points: pending })
      }
    }
  }

  // The parent keys this editor by the explicitly opened source. A deferred
  // start also avoids a second external request during StrictMode's probe.
  useLayoutEffect(() => {
    const timer = consented.has(ipc) ? window.setTimeout(() => {
      if (consented.has(ipc) && !context.current) void send({ mode: 'analyze', text: '' })
    }, 0) : undefined
    return () => { window.clearTimeout(timer); closeSession() }
  }, [ipc, sourceId])

  function analyze() {
    if (running.current) return
    consented.add(ipc)
    setEnabled(true)
    closeSession()
    void send({ mode: 'analyze', text: '' })
  }

  function discuss() {
    if (idea.trim()) void send({ mode: 'discuss', text: idea.trim() })
  }

  function locate(points: LocatePoint[]) {
    if (!points.length) {
      if (running.current === 'locate' || queuedPoints.current) selectionRevision.current++
      queuedPoints.current = null
      return
    }
    if (!context.current?.sessionId) return
    selectionRevision.current++
    if (running.current) queuedPoints.current = points
    else void send({ mode: 'locate', text: '', points })
  }

  return {
    enabled, ready, busy, error, notice, choice, setChoice, turns, idea, setIdea,
    suggestion, useRegion, selectPlan, onShapeEdit, locate, discuss, analyze, cancel,
  }
}

export type RetouchAssistant = ReturnType<typeof useRetouchAssistant>
