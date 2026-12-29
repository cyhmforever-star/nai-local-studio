/** UTF-16 offsets into the authored text. Never rebuild a prompt by joining its tags. */
export interface PromptTag {
  start: number
  end: number
  text: string
}

// DOM selections count a CRLF as one character. Keep the authored bytes in
// untouched text when a tag is selected, weighted or replaced by an insertion.
export function textareaValue(text: string) {
  // Comparing a raw CRLF prop to the browser's LF value resets the caret on re-render.
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

export function textareaOffset(text: string, authored: number) {
  if (!text.includes('\r\n')) return authored
  return textareaValue(text.slice(0, authored)).length
}

export function authoredOffset(text: string, dom: number) {
  let offset = dom
  for (let i = text.indexOf('\r\n'); i >= 0 && i < offset; i = text.indexOf('\r\n', i + 2)) offset++
  return offset
}

const closing: Record<string, string> = { '{': '}', '[': ']', '(': ')', '（': '）', '【': '】' }
const quotes: Record<string, string> = { '"': '"', '“': '”', '「': '」', '『': '』', '‘': '’' }

/** A view of the authored text, independent of wildcard expansion and billing.
 * Keep an unfinished group together as the user types. A wildcard candidate
 * occupies one line, even when that line contains multiple tags. */
export function promptTags(value: string, linesOnly = false): PromptTag[] {
  const result: PromptTag[] = []
  const stack: string[] = []
  // Match only at the current cursor, with the same name boundaries as library/expand.rs.
  const wildcard = /__[^,|\r\n]+?__/y
  const weightBoundary = /[^\S\r\n]*(?:[,，|)}\]）】\r\n]|::|text:(?!:)|$)/iy
  let quote = ''
  let lettering = false
  let start = 0

  function flush(end: number, next = end + 1) {
    const raw = value.slice(start, end)
    const text = raw.trim()
    if (text) {
      const offset = start + raw.length - raw.trimStart().length
      result.push({ start: offset, end: offset + text.length, text })
    }
    start = next
  }

  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (linesOnly) {
      if (ch === '\n' || ch === '\r') flush(i)
      continue
    }
    if (ch === '\\') {
      i += value.startsWith('\r\n', i + 1) ? 2 : 1
      continue
    }
    if (quote) {
      // Apostrophes inside quoted words (e.g. "it's") do not end the quotation.
      if (value.startsWith(quote, i) && !((quote === "'" || quote === '’')
        && /[\p{L}\p{N}]/u.test(value[i + 1] ?? ''))) {
        i += quote.length - 1
        quote = ''
      }
      continue
    }
    if (value.startsWith('__', i)) {
      wildcard.lastIndex = i
      if (wildcard.test(value)) {
        i = wildcard.lastIndex - 1
        continue
      }
    }
    if (quotes[ch]) {
      quote = quotes[ch]
    } else if (ch === "'" && (i === start || /[\s,.，]/.test(value[i - 1]))) {
      quote = "'"
    } else if (value.startsWith('||', i)) {
      quote = '||'
      i++
    } else if (closing[ch]) {
      stack.push(closing[ch])
    } else if (value.startsWith('::', i)) {
      // Treat "1.2::A320::, sky" as two editable tags. At a separator,
      // the trailing number belongs to the authored label, not a nested weight.
      const numeric = /[\d.-]/.test(value[i - 1])
      weightBoundary.lastIndex = i + 2
      if (stack.at(-1) === '::' && (!numeric || weightBoundary.test(value))) stack.pop()
      else if (numeric) stack.push('::')
      i++
    } else if (stack.length) {
      if (ch === stack.at(-1)) stack.pop()
    } else if (ch === '|') {
      flush(i)
      lettering = false
    } else if (!lettering && (ch === ',' || ch === '，' || ch === '\n' || ch === '\r')) {
      flush(i)
    } else if ((ch === 't' || ch === 'T') && (i === start || /[\s,.:\[\]{}、。]/.test(value[i - 1]))
      && /^text:(?!:)/i.test(value.slice(i, i + 6))) {
      // A V5 lettering block may span commas and lines up to the next marker or mix segment.
      flush(i, i)
      lettering = true
      i += 4
    }
  }
  flush(value.length)
  return result
}

/** Delete one occurrence and the closest ordinary separator. Prefer preserving
 * mix boundaries, line breaks and the indentation of unaffected lines. */
export function removePromptTag(value: string, tags: PromptTag[], index: number): string {
  const tag = tags[index]
  const before = tags[index - 1]
  const after = tags[index + 1]
  if (!tag || [before, tag, after].some(span => span && value.slice(span.start, span.end) !== span.text)) return value

  const left = value.slice(before?.end ?? 0, tag.start)
  const right = value.slice(tag.end, after?.start ?? value.length)
  if (/[^\s,，|]/.test(left) || /[^\s,，|]/.test(right)) return value
  if (!before && !after) return ''

  const lineStart = Math.max(left.lastIndexOf('\r'), left.lastIndexOf('\n')) + 1
  const lineEnd = /\r\n?|\n/.exec(right)
  if (lineEnd && (lineStart || !before) && !left.includes('|') && !right.includes('|')) {
    return value.slice(0, tag.start - left.length + lineStart)
      + value.slice(tag.end + lineEnd.index + lineEnd[0].length)
  }

  if (before && (!after || (!left.includes('|') && (right.includes('|') || lineEnd)))) {
    return value.slice(0, before.end) + value.slice(tag.end)
  }
  return value.slice(0, tag.start) + value.slice(after.start)
}
