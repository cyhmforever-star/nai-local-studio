import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { ChevronDown, PenLine, Plus, Save } from 'lucide-react'
import type { InlineEditor } from '../lib/useLibrary'
import { saveOnShortcut } from './LibraryDialog'

interface LibraryEditorProps<T extends Record<string, string>> {
  editor: InlineEditor<T>
  label: string
  create: string
  update: string
  busy: boolean
  valid: boolean
  startOpen: boolean
  onSubmit: () => Promise<void>
  clearError: () => void
  error: string
  children: ReactNode
}

export function LibraryEditor<T extends Record<string, string>>({
  editor, label, create, update, busy, valid, startOpen, onSubmit, clearError, error, children,
}: LibraryEditorProps<T>) {
  const formId = useId()
  const editing = Boolean(editor.draft.id)
  const open = editor.expanded ?? startOpen
  const canSave = valid && !busy && (!editing || editor.dirty)
  const issue = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (error && !document.querySelector('dialog[open]')) issue.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  return (
    <div className="library-editor">
      <button type="button" className="library-editor-toggle" aria-expanded={open} aria-controls={formId}
        onClick={() => editor.setExpanded(!open)}>
        {editing ? <PenLine /> : <Plus />}
        {editing ? `编辑${label}` : open ? `${label}录入` : `添加${label}`}
        {editor.dirty && <span className="library-draft">未保存</span>}
        <ChevronDown />
      </button>
      <form id={formId} className="compact-form" hidden={!open}
        onFocus={() => editor.setExpanded(true)}
        onSubmit={(e) => { e.preventDefault(); if (canSave) void onSubmit() }}
        onKeyDown={saveOnShortcut}>
        {children}
        {error && <p className="message" role="alert" ref={issue}>{error}</p>}
        <div className="form-actions">
          {editing && (
            <button type="button" className="ghost-btn" disabled={busy}
              onClick={() => { editor.reset(); clearError() }}>
              取消编辑
            </button>
          )}
          <button type="submit" className="outline sm" disabled={!canSave}
            aria-keyshortcuts="Control+Enter Meta+Enter" title="Ctrl / ⌘ + Enter 保存">
            <Save /> {editing ? update : create}
          </button>
        </div>
      </form>
    </div>
  )
}
