import { memo, useId, useState, type ReactNode } from 'react'
import { ChevronDown, Edit3, Trash2 } from 'lucide-react'
import { promptTags } from '../lib/promptTags'

interface LibraryItemProps {
  rowId: string
  name: string
  type: string
  title?: string
  lines: string[]
  badges?: ReactNode
  selected?: boolean
  busy: boolean
  editor?: ReactNode
  onEdit: () => void
  onDelete: () => void
  children: ReactNode
}

// The workbench updates on every keystroke. Parse unchanged library rows only once.
const LibraryPreview = memo(function LibraryPreview({ lines, type, name }: Pick<LibraryItemProps, 'lines' | 'type' | 'name'>) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const tags = type === '通配符' ? lines : lines.flatMap(line => promptTags(line).map(t => t.text))
  const preview = tags.slice(0, 2)
  const rest = tags.length - preview.length
  const showFull = rest > 0 || lines.length > 1 || preview.some(t => t.length > 8 || t.includes('\n'))
  return (
    <div className="library-card-main">
      <div className="library-preview">
        {!expanded && preview.map((tag, i) => (
          <span key={i} className="library-tag" title={tag}>{tag}</span>
        ))}
        {showFull && (
          <button type="button" className="library-expand" aria-expanded={expanded} aria-controls={id}
            aria-label={`${expanded ? '收起' : '展开全文'} · ${type} ${name}`} onClick={() => setExpanded(!expanded)}
            data-help={expanded ? '收起原文，显示标签' : '查看完整原文和分隔符'}>
            {expanded ? '收起' : rest ? `+${rest}` : '全文'} <ChevronDown />
          </button>
        )}
      </div>
      <div id={id} hidden={!expanded}>
        {expanded && lines.map((line, i) => <p key={i} className="library-excerpt">{line}</p>)}
      </div>
    </div>
  )
}, (a, b) => a.type === b.type && a.name === b.name && a.lines.length === b.lines.length
  && a.lines.every((line, i) => line === b.lines[i]))

export function LibraryItem({
  rowId, type, name, title, lines, badges, selected, busy, onEdit, onDelete, editor, children,
}: LibraryItemProps) {
  return (
    <li className={`library-card${selected ? ' selected' : ''}${editor ? ' editing' : ''}`} data-row-id={rowId}>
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
      {editor || (
        <>
          <LibraryPreview name={name} type={type} lines={lines} />
          <div className="library-card-actions">{children}</div>
        </>
      )}
    </li>
  )
}
