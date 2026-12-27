import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Command, Sparkles } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import {
  adjustTagWeightPure,
  applyAutocompleteSuggestion,
  detectPromptSyntaxTokens,
  extractAutocompleteToken,
  formatPostCount,
  type AutocompleteTokenSpan,
} from '../lib/recipe'
import type { ModelId, TagSuggestion } from '../types/domain'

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
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null)
  const weightSeqRef = useRef(0)
  const latestValueRef = useRef(value)
  latestValueRef.current = value
  const unregisterInserterRef = useRef<(() => void) | void>(undefined)

  const [suggestions, setSuggestions] = useState<TagSuggestion[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [open, setOpen] = useState(false)
  const [tokenSpan, setTokenSpan] = useState<AutocompleteTokenSpan | null>(null)

  function readSelection() {
    const el = textareaRef.current
    return el ? el.value.slice(el.selectionStart, el.selectionEnd) : ''
  }

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current
    const el = textareaRef.current
    if (pending && el) {
      pendingSelectionRef.current = null
      el.setSelectionRange(pending.start, pending.end)
    }
  }, [value])

  function insertTokenAtCursor(token: string) {
    const el = textareaRef.current
    if (!el || el.disabled) return
    const current = latestValueRef.current
    const start = el.selectionStart
    const end = el.selectionEnd
    const before = current.slice(0, start)
    const after = current.slice(end)
    const needsLeadSep = before.trim().length > 0 && !/,\s*$/.test(before)
    const needsTrailSep = after.trim().length === 0 || !/^\s*,/.test(after)
    const prefix = needsLeadSep ? ', ' : ''
    const suffix = needsTrailSep ? ', ' : ''
    const cleanBefore = needsLeadSep ? before.replace(/\s+$/, '') : before
    const nextText = `${cleanBefore}${prefix}${token}${suffix}${after}`
    const nextCaret = cleanBefore.length + prefix.length + token.length + suffix.length
    pendingSelectionRef.current = { start: nextCaret, end: nextCaret }
    onChange(nextText)
    el.focus()
  }

  const insertImplRef = useRef(insertTokenAtCursor)
  insertImplRef.current = insertTokenAtCursor

  const stableInserter = useCallback((token: string) => {
    insertImplRef.current(token)
  }, [])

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
    if (!tokenSpan || disabled) {
      setSuggestions([])
      setOpen(false)
      return
    }
    let cancelled = false
    const delay = client.preview ? 10 : 80
    const timer = window.setTimeout(() => {
      void client
        .suggestTags(tokenSpan.query, model, furryMode, !client.preview)
        .then((items) => {
          if (cancelled) return
          setSuggestions(items.slice(0, 10))
          setActiveIndex(0)
          setOpen(items.length > 0)
        })
        .catch(() => {
          if (!cancelled) {
            setSuggestions([])
            setOpen(false)
          }
        })
    }, delay)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [tokenSpan, model, furryMode, client, disabled])

  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const next = e.target.value
    const caret = e.target.selectionStart ?? next.length
    onChange(next)
    setTokenSpan(extractAutocompleteToken(next, caret))
  }

  function pickSuggestion(item: TagSuggestion) {
    if (!tokenSpan) return
    const applied = applyAutocompleteSuggestion(value, tokenSpan, item.tag)
    if (applied.text !== value) {
      pendingSelectionRef.current = { start: applied.caret, end: applied.caret }
    }
    setOpen(false)
    setTokenSpan(null)
    onChange(applied.text)
    textareaRef.current?.focus()
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    const el = textareaRef.current
    if (!el || el.disabled || document.querySelector('dialog[open]')) return

    if ((e.metaKey || e.ctrlKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      setOpen(false)
      const step = e.shiftKey ? 0.05 : 0.1
      const delta = e.key === 'ArrowUp' ? step : -step
      const selStart = el.selectionStart ?? value.length
      const selEnd = el.selectionEnd ?? selStart

      // Immediate 1:1 Rust-mirrored local adjustment; only arm pendingSelectionRef if text actually changed
      const localAdjusted = adjustTagWeightPure(value, selStart, selEnd, delta)
      if (localAdjusted.prompt !== value) {
        pendingSelectionRef.current = {
          start: localAdjusted.selectionStart,
          end: localAdjusted.selectionEnd,
        }
        onChange(localAdjusted.prompt)
      }

      // Also notify/reconcile through StudioCore IPC contract
      const seq = ++weightSeqRef.current
      void client
        .adjustTagWeight(value, selStart, selEnd, delta)
        .then((remote) => {
          if (seq === weightSeqRef.current && textareaRef.current?.id === id
            && latestValueRef.current === localAdjusted.prompt
            && remote.prompt !== localAdjusted.prompt) {
            pendingSelectionRef.current = {
              start: remote.selectionStart,
              end: remote.selectionEnd,
            }
            onChange(remote.prompt)
          }
        })
        .catch(() => {})
      return
    }

    if (open && suggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveIndex((prev) => (prev + 1) % suggestions.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickSuggestion(suggestions[activeIndex] ?? suggestions[0])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
      }
    }
  }

  const syntax = detectPromptSyntaxTokens(value)
  const overBudget = tokenBudget !== undefined && syntax.approxTokens > tokenBudget

  return (
    <div className={`prompt-editor ${disabled ? 'is-disabled' : ''}`}>
      <div className="prompt-editor-header">
        <label htmlFor={id} title={label}>{shortLabel ?? label}</label>
        <div className="prompt-editor-badges">
          {tokenBudget !== undefined && (
            <span
              className={`mono-readout token-meter ${overBudget ? 'over' : ''}`}
              title={`预估 Token 用量 / 模型上限 ${tokenBudget}`}
            >
              ~{syntax.approxTokens}/{tokenBudget} tok
            </span>
          )}
          <span className="shortcut-hint" title="选中或光标置于标签内，按 Cmd/Ctrl + ↑/↓ 调整权重">
            <Command /> ↑↓ 权重
          </span>
        </div>
      </div>

      <div className="prompt-input-wrap">
        <textarea
          ref={textareaRef}
          id={id}
          aria-label={label}
          rows={rows}
          disabled={disabled}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          onFocus={handleFocus}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onSelect={(event) => {
            if (event.currentTarget.selectionStart !== event.currentTarget.selectionEnd) setTokenSpan(null)
          }}
          onBlur={() => setTokenSpan(null)}
        />
        {actions?.(readSelection)}

        {open && suggestions.length > 0 && !disabled && (
          <ul
            className="tag-autocomplete-popup"
            role="listbox"
            aria-label={`${label} 双语标签建议`}
          >
            {suggestions.map((item, idx) => {
              const selected = idx === activeIndex
              return (
                <li
                  key={item.tag}
                  role="option"
                  aria-selected={selected}
                  className={`tag-suggestion-item ${selected ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    pickSuggestion(item)
                  }}
                >
                  <div className="tag-suggestion-main">
                    <span className="tag-canonical mono-token">{item.tag}</span>
                    {item.aliases.length > 0 && (
                      <span className="tag-aliases">{item.aliases.slice(0, 3).join(' · ')}</span>
                    )}
                  </div>
                  <span className="tag-post-count mono-readout">
                    {formatPostCount(item.count)}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {disabled && disabledNote ? (
        <p className="subtle-note">{disabledNote}</p>
      ) : (syntax.wildcards.length > 0 || syntax.randomizers > 0) ? (
        <div className="syntax-pills-row">
          {syntax.wildcards.map((w) => (
            <span key={w} className="syntax-pill">
              <Sparkles /> 通配符 __{w}__
            </span>
          ))}
          {syntax.randomizers > 0 && (
            <span className="syntax-pill">
              随机分支 ×{syntax.randomizers} (||a|b||)
            </span>
          )}
        </div>
      ) : null}
    </div>
  )
}
