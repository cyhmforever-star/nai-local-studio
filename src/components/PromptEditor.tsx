import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Shuffle, Sparkles } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import { authoredOffset, textareaOffset, textareaValue } from '../lib/promptTags'
import {
  adjustTagWeightPure,
  applyAutocompleteSuggestion,
  detectPromptSyntaxTokens,
  extractAutocompleteToken,
  type AutocompleteTokenSpan,
} from '../lib/recipe'
import type { ModelId, TagSuggestion } from '../types/domain'
import { TagSuggestions } from './TagSuggestions'
import { PromptTags } from './PromptTags'

interface PromptEditorProps {
  id: string
  label: string
  shortLabel?: string
  value: string
  placeholder?: string
  rows?: number
  disabled?: boolean
  disabledNote?: string
  model: ModelId
  furryMode: boolean
  tokenBudget?: number
  client: StudioIpc
  actions?: (readSelection: () => string) => ReactNode
  onChange: (nextValue: string) => void
  onRegisterInserter?: (insertFn: (token: string) => void) => (() => void) | void
}

interface Lookup {
  text: string
  caret: number
  span: AutocompleteTokenSpan
  model: ModelId
  furryMode: boolean
}

export function PromptEditor({
  id,
  label,
  shortLabel,
  value,
  placeholder,
  rows = 4,
  disabled = false,
  disabledNote,
  model,
  furryMode,
  tokenBudget,
  client,
  actions,
  onChange,
  onRegisterInserter,
}: PromptEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const pendingSelectionRef = useRef<{ text: string; start: number; end: number } | null>(null)
  const weightSeqRef = useRef(0)
  const latestValueRef = useRef(value)
  const composing = useRef(false)
  const unregisterInserterRef = useRef<(() => void) | void>(undefined)
  const [lookup, setLookup] = useState<Lookup | null>(null)
  const [result, setResult] = useState<{ lookup: Lookup; items: TagSuggestion[] } | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  // An earlier set of suggestions must never be applied to a newer token,
  // even in the gap before its debounced lookup starts.
  const current = !disabled && lookup?.text === value && lookup.model === model
    && lookup.furryMode === furryMode ? lookup : null
  const suggestions = current && result?.lookup === current ? result.items : []
  const menuId = `${id}-suggestions`
  const open = suggestions.length > 0

  function readSelection() {
    const el = textareaRef.current
    return el ? el.value.slice(el.selectionStart, el.selectionEnd) : ''
  }

  useLayoutEffect(() => {
    latestValueRef.current = value
    const pending = pendingSelectionRef.current
    pendingSelectionRef.current = null
    if (pending?.text === value) textareaRef.current?.setSelectionRange(pending.start, pending.end)
  }, [value])

  function commit(text: string, start: number, end = start) {
    setLookup(null)
    start = textareaOffset(text, start)
    end = textareaOffset(text, end)
    if (text === latestValueRef.current) {
      textareaRef.current?.setSelectionRange(start, end)
      return
    }
    pendingSelectionRef.current = { text, start, end }
    onChange(text)
  }

  function insertTokenAtCursor(token: string) {
    const el = textareaRef.current
    if (!el || el.disabled) return
    weightSeqRef.current++
    const current = latestValueRef.current
    const before = current.slice(0, authoredOffset(current, el.selectionStart))
    const after = current.slice(authoredOffset(current, el.selectionEnd))
    const needsLeadSep = before.trim().length > 0 && !/,\s*$/.test(before)
    const prefix = needsLeadSep ? before.replace(/\s+$/, '') + ', ' : before
    const suffix = /^\s*,/.test(after) ? '' : ', '
    const insertion = `${prefix}${token}${suffix}`
    commit(insertion + after, insertion.length)
    el.focus()
  }

  const insertImplRef = useRef(insertTokenAtCursor)
  insertImplRef.current = insertTokenAtCursor
  const stableInserter = useCallback((token: string) => insertImplRef.current(token), [])

  function handleFocus() {
    if (disabled) return
    unregisterInserterRef.current?.()
    unregisterInserterRef.current = onRegisterInserter?.(stableInserter)
  }

  // A disabled UC field and a removed editor must both release the insertion
  // target and discard in-flight weight adjustments before the next edit.
  useLayoutEffect(() => {
    return () => {
      weightSeqRef.current++
      unregisterInserterRef.current?.()
      unregisterInserterRef.current = undefined
    }
  }, [disabled])

  useEffect(() => {
    if (!current) {
      setLookup(null)
      setResult(null)
      return
    }
    let cancelled = false
    const delay = client.preview ? 10 : 80
    const timer = window.setTimeout(() => {
      void client
        .suggestTags(current.span.query, current.model, current.furryMode, !client.preview)
        .then((items) => {
          if (!cancelled) setResult({ lookup: current, items: items.slice(0, 10) })
        })
        .catch(() => { if (!cancelled) setResult(null) })
    }, delay)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [current, client])

  function requestSuggestions(el: HTMLTextAreaElement) {
    const text = el.value
    const caret = el.selectionStart
    const span = caret === el.selectionEnd ? extractAutocompleteToken(text, caret) : null
    setActiveIndex(0)
    setLookup(span ? { text, caret, span, model, furryMode } : null)
  }

  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    weightSeqRef.current++
    onChange(e.currentTarget.value)
    if (!composing.current) requestSuggestions(e.currentTarget)
  }

  function caretMatches(el: HTMLTextAreaElement) {
    return current && el.selectionStart === current.caret && el.selectionEnd === current.caret
  }

  function pickSuggestion(item: TagSuggestion) {
    const el = textareaRef.current
    if (!el || !current || !caretMatches(el) || composing.current) return
    weightSeqRef.current++
    const applied = applyAutocompleteSuggestion(value, current.span, item.tag)
    commit(applied.text, applied.caret)
    el.focus()
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget
    if (el.disabled || document.querySelector('dialog[open]')) return
    // The IME owns Enter and arrow keys during composition. WebKit may end
    // the composition just before its final keydown with legacy key code 229.
    if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return

    if ((e.metaKey || e.ctrlKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      setLookup(null)
      const step = e.shiftKey ? 0.05 : 0.1
      const delta = e.key === 'ArrowUp' ? step : -step
      const selStart = authoredOffset(value, el.selectionStart)
      const selEnd = authoredOffset(value, el.selectionEnd)
      const local = adjustTagWeightPure(value, selStart, selEnd, delta)
      if (local.prompt !== value) commit(local.prompt, local.selectionStart, local.selectionEnd)

      const seq = ++weightSeqRef.current
      void client
        .adjustTagWeight(value, selStart, selEnd, delta)
        .then((remote) => {
          if (seq === weightSeqRef.current && textareaRef.current?.id === id
            && latestValueRef.current === local.prompt && remote.prompt !== local.prompt) {
            commit(remote.prompt, remote.selectionStart, remote.selectionEnd)
          }
        })
        .catch(() => {})
      return
    }

    if (current && e.key === 'Escape') {
      e.preventDefault()
      setLookup(null)
      return
    }
    if (!open || !caretMatches(el) || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const change = e.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((prev) => (prev + change + suggestions.length) % suggestions.length)
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      pickSuggestion(suggestions[activeIndex])
    }
  }

  const syntax = useMemo(() => detectPromptSyntaxTokens(value), [value])
  const overBudget = tokenBudget !== undefined && syntax.approxTokens > tokenBudget

  return (
    <div className={`prompt-editor ${disabled ? 'is-disabled' : ''}`}>
      <div className="prompt-editor-header">
        <label htmlFor={id} title={label}>{shortLabel ?? label}</label>
        {tokenBudget !== undefined && (
          <span className={`mono-readout token-meter ${overBudget ? 'over' : ''}`}
            title="根据当前正文粗略估算，不含挂载词条和模型预设">
            ≈{syntax.approxTokens} / {tokenBudget} Token
          </span>
        )}
        {disabled && <span className="prompt-paused">Medium 暂停</span>}
      </div>

      <div className="prompt-input-wrap">
        <textarea
          ref={textareaRef}
          id={id}
          aria-label={label}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-controls={open ? menuId : undefined}
          aria-activedescendant={open ? `${menuId}-${activeIndex}` : undefined}
          aria-describedby={disabled && disabledNote ? `${id}-note` : undefined}
          rows={rows}
          disabled={disabled}
          value={textareaValue(value)}
          placeholder={placeholder}
          spellCheck={false}
          onFocus={handleFocus}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composing.current = true
            setLookup(null)
          }}
          onCompositionEnd={(e) => {
            composing.current = false
            requestSuggestions(e.currentTarget)
          }}
          onSelect={(e) => { if (current && !caretMatches(e.currentTarget)) setLookup(null) }}
          onBlur={() => {
            composing.current = false
            setLookup(null)
          }}
        />
        {actions?.(readSelection)}
        {open && (
          <TagSuggestions id={menuId} label={label} items={suggestions}
            activeIndex={activeIndex} onPick={pickSuggestion} />
        )}
      </div>

      {!disabled && value && (
        <PromptTags label={shortLabel ?? label} value={value} input={textareaRef}
          onChange={(text) => {
            weightSeqRef.current++
            setLookup(null)
            onChange(text)
          }} />
      )}
      {disabled && disabledNote ? (
        <p className="subtle-note" id={`${id}-note`}>{disabledNote}</p>
      ) : (syntax.wildcards.length > 0 || syntax.randomizers > 0) ? (
        <div className="syntax-pills-row">
          {syntax.wildcards.map((w) => (
            <span key={w} className="syntax-pill">
              <Sparkles /> 通配符 __{w}__
            </span>
          ))}
          {syntax.randomizers > 0 && (
            <span className="syntax-pill"><Shuffle /> 随机分支 ×{syntax.randomizers}</span>
          )}
        </div>
      ) : null}
    </div>
  )
}
