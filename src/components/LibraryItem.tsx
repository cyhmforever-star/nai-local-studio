import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, Edit3, Trash2 } from 'lucide-react'

interface LibraryItemProps {
  name: string
  type: string
  title?: string
  lines: string[]
  badges?: ReactNode
  selected?: boolean
  busy: boolean
  onEdit: () => void
  onDelete: () => void
  children: ReactNode
}

/** Keep primary actions below the text and editing controls beside the name. */
export function LibraryItem({
  type, name, title, lines, badges, selected, busy, onEdit, onDelete, children,
}: LibraryItemProps) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const expandLabel = expanded ? '收起' : '展开全文'
  // Truncate the preview only. A short multiline prompt should never have a
  // disclosure that does nothing, and a large wildcard need not render every row.
  const preview = lines.slice(0, 3).map((line) => {
    const head = line.slice(0, 72).split('\n', 3).join('\n').replace(/[\ud800-\udbff]$/, '')
    return head.length < line.length ? `${head}…` : line
  })
  const long = lines.length > 3 || preview.some((line, i) => line !== lines[i])
  return (
    <li className={`library-card${selected ? ' selected' : ''}`}>
      <div className="library-card-title">
        <strong>{title ?? name}</strong>
        <button type="button" className="icon-btn-sm" title={`编辑${type}`}
          aria-label={`编辑${type} ${name}`} disabled={busy} onClick={onEdit}>
          <Edit3 />
        </button>
        <button type="button" className="icon-btn-sm danger-icon" title={`删除${type}`}
          aria-label={`删除${type} ${name}`} disabled={busy} onClick={onDelete}>
          <Trash2 />
        </button>
      </div>
      {badges && <div className="library-card-badges">{badges}</div>}
      <div className="library-card-main" id={id}>
        {(expanded ? lines : preview).map((line, index) =>
          <p key={index} className="library-excerpt" data-clipped={line !== lines[index]}>{line}</p>,
        )}
      </div>
      {long && (
        <button type="button" className="library-expand" aria-expanded={expanded} aria-controls={id}
          aria-label={`${expandLabel} · ${type} ${name}`} onClick={() => setExpanded(!expanded)}>
          {expandLabel} <ChevronDown />
        </button>
      )}
      <div className="library-card-actions">{children}</div>
    </li>
  )
}
