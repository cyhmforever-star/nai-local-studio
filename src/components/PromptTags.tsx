import { useMemo, useRef, useState, type RefObject } from 'react'
import { ChevronUp, X } from 'lucide-react'
import { promptTags, removePromptTag, textareaOffset, textareaValue } from '../lib/promptTags'

interface PromptTagsProps {
  label: string
  value: string
  input: RefObject<HTMLTextAreaElement | null>
  disabled?: boolean
  linesOnly?: boolean
  onChange: (next: string) => void
}

// Chromium selects a range without scrolling the textarea's own viewport.
// Measure only on a tag click, using the same font and soft wrapping as the field.
function revealSelection(input: HTMLTextAreaElement) {
  if (input.scrollHeight <= input.clientHeight) return
  const css = getComputedStyle(input)
  const mirror = document.createElement('div')
  mirror.setAttribute('aria-hidden', 'true')
  Object.assign(mirror.style, {
    position: 'fixed', top: '0', left: '0', visibility: 'hidden', pointerEvents: 'none',
    boxSizing: 'border-box', width: input.clientWidth + 'px', padding: css.padding,
    fontFamily: css.fontFamily, fontWeight: css.fontWeight, fontSize: css.fontSize,
    letterSpacing: css.letterSpacing, lineHeight: css.lineHeight, tabSize: css.tabSize,
    wordBreak: css.wordBreak, whiteSpace: 'pre-wrap', overflowWrap: 'break-word',
  })
  const mark = document.createElement('span')
  const { value, selectionStart, selectionEnd } = input
  mark.textContent = value.slice(selectionStart, selectionEnd)
  mirror.append(value.slice(0, selectionStart), mark, value.slice(selectionEnd))
  document.body.appendChild(mirror)
  const top = mark.offsetTop - parseFloat(css.paddingTop)
  const height = Math.min(input.clientHeight, mark.offsetHeight + parseFloat(css.paddingTop) + parseFloat(css.paddingBottom))
  mirror.remove()
  if (top < input.scrollTop || top + height > input.scrollTop + input.clientHeight) {
    input.scrollTop = top - (input.clientHeight - height) / 2
  }
}

/** Select in the existing textarea so shortcuts, IME and raw text still share one editor. */
export function PromptTags({ label, value, input, disabled, linesOnly, onChange }: PromptTagsProps) {
  const tags = useMemo(() => promptTags(value, linesOnly), [value, linesOnly])
  const [limit, setLimit] = useState(3)
  if (!tags.length) return null
  const unit = linesOnly ? '候选项' : '标签'
  const field = linesOnly ? label.replace(/候选项$/, '') : label
  const more = tags.length - limit
  const expanded = limit > 3

  function select(start: number, end: number) {
    const field = input.current
    if (!field || field.disabled) return
    field.setSelectionRange(textareaOffset(value, start), textareaOffset(value, end))
    // Focusing after selection also reveals the range inside a long textarea on WebKit.
    field.focus()
    revealSelection(field)
    field.scrollIntoView?.({ block: 'nearest' })
  }

  return (
    <div className="prompt-tags" role="group" aria-label={field + (linesOnly ? '候选项标签' : unit)}>
      <div className="prompt-tag-list" data-expanded={expanded}>
        {tags.slice(0, limit).map(({ text, start, end }, index) => (
          <span className="prompt-tag" key={start}>
            <button type="button" disabled={disabled} className="tag-select"
              aria-label={`编辑${field}${unit} ${text}`} data-help={`在原文中选中「${text}」，直接输入即可替换`}
              onClick={() => select(start, end)}>
              <span>{text}</span>
            </button>
            <button type="button" disabled={disabled} className="tag-remove"
              aria-label={`移除${field}${unit} ${text}`} data-help={`只移除这一个${unit}，保留其他内容`}
              onClick={() => {
                const next = removePromptTag(value, tags, index)
                onChange(next)
                if (!next) input.current?.focus({ preventScroll: true })
              }}>
              <X />
            </button>
          </span>
        ))}
        {more > 0 && (
          <button type="button" className="tag-more" aria-label={`展开${field}其余 ${more} 个${unit}`}
            data-help={`查看更多${unit}`} onClick={() => setLimit(limit + 48)}>
            +{more}
          </button>
        )}
      </div>
      {expanded && tags.length > 3 && (
        <button type="button" className="tag-more" aria-label={`收起${field}${unit}`}
          data-help={`仅显示前三个${unit}`} onClick={() => setLimit(3)}>
          收起 <ChevronUp />
        </button>
      )}
    </div>
  )
}

interface LibraryPromptFieldProps extends Omit<PromptTagsProps, 'input'> {
  caption: string
  rows: number
  placeholder?: string
}

export function LibraryPromptField({ caption, rows, placeholder, ...props }: LibraryPromptFieldProps) {
  const input = useRef<HTMLTextAreaElement>(null)
  return (
    <div className="library-prompt-field">
      <label>{caption}
        <textarea ref={input} aria-label={props.label} disabled={props.disabled} spellCheck={false} rows={rows}
          placeholder={placeholder} value={textareaValue(props.value)} onChange={e => props.onChange(e.target.value)} />
      </label>
      <PromptTags {...props} input={input} />
    </div>
  )
}
