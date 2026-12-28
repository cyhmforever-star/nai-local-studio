import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { AlertTriangle, ArrowRightLeft, BookmarkPlus } from 'lucide-react'
import { presetLabels, validPreset } from '../lib/library'
import type { Library } from '../lib/useLibrary'
import type { TextPreset } from '../types/domain'

interface LibraryDialogProps {
  title: string
  confirm: string
  children: ReactNode
  busy?: boolean
  valid?: boolean
  error?: string
  destructive?: boolean
  editor?: boolean
  onCancel: () => void
  onConfirm: () => void
}

// Deliberately scoped to editable controls. Never use it to confirm a removal.
export function saveOnShortcut(event: KeyboardEvent<HTMLFormElement>) {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
  if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) return
  event.stopPropagation()
  if (event.nativeEvent.isComposing) return
  event.preventDefault()
  if (!event.repeat) event.currentTarget.requestSubmit()
}

export function LibraryDialog({
  title, confirm, children, busy, valid = true, error, destructive, editor, onCancel, onConfirm,
}: LibraryDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const Icon = destructive ? AlertTriangle : editor ? BookmarkPlus : ArrowRightLeft
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    el.querySelector<HTMLElement>('input, button')?.focus()
    return () => el.close()
  }, [])

  return (
    <dialog
      ref={ref}
      className={`library-dialog${destructive ? ' destructive' : ''}`}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (!busy) onCancel()
      }}
    >
      <form className="modal-body" onKeyDown={editor ? saveOnShortcut : undefined} onSubmit={(event) => {
        event.preventDefault()
        if (!busy && valid) onConfirm()
      }}>
        <h2 id={titleId}><Icon />{title}</h2>
        <div className="library-dialog-fields">{children}</div>
        {error && <p className="message" role="alert">{error}</p>}
        <footer>
          {editor && <span className="library-shortcut">Ctrl / ⌘ + Enter 保存</span>}
          <button type="button" className="outline" disabled={busy} onClick={onCancel}>取消</button>
          <button type="submit" className={destructive ? 'outline destructive' : 'primary'} disabled={busy || !valid}
            aria-keyshortcuts={editor ? 'Control+Enter Meta+Enter' : undefined}>
            {confirm}
          </button>
        </footer>
      </form>
    </dialog>
  )
}

const hints = {
  artist: '应用时追加到正向提示词，保留权重和分隔符，反向词保持不变。',
  prompt: '至少填写一栏。应用时会替换两栏原文，留空的栏会清空。挂载词条和生成设置保持不变。',
  outfit: '只填写穿搭。换装时保留角色手写词，请留意是否已有相同服饰。',
}

export function PresetEditor({ initial, library }: { initial: TextPreset; library: Library }) {
  const [draft, setDraft] = useState(initial)
  const { presets, editPreset } = library
  const label = presetLabels[draft.kind]
  const artist = draft.kind === 'artist'
  const changed = !draft.id || draft.name.trim() !== initial.name
    || draft.prompt !== initial.prompt || draft.negativePrompt !== initial.negativePrompt
  function update(changes: Partial<TextPreset>) {
    if (presets.error) presets.clearError()
    setDraft((current) => ({ ...current, ...changes }))
  }

  return (
    <LibraryDialog
      editor
      title={`${draft.id ? '编辑' : '新建'}${label}`}
      confirm={`${draft.id ? '更新' : '保存'}${label}`}
      busy={presets.busy}
      valid={changed && validPreset(draft)}
      error={presets.error}
      onCancel={() => editPreset(null)}
      onConfirm={async () => {
        if (await presets.save(draft)) editPreset(null)
      }}
    >
      <p className="subtle-note">{hints[draft.kind]}</p>
      <label>
        名称
        <input aria-label={`${label}名称`} value={draft.name} disabled={presets.busy}
          placeholder="同一分类内名称不能重复" onChange={(e) => update({ name: e.target.value })} />
      </label>
      <label>
        {artist ? '画师串内容' : '正向词'}
        <textarea aria-label={artist ? '画师串内容' : `${label}正向词`} rows={artist ? 5 : 3}
          value={draft.prompt} disabled={presets.busy} spellCheck={false}
          onChange={(e) => update({ prompt: e.target.value })} />
      </label>
      {!artist && (
        <label>
          反向词
          <textarea aria-label={`${label}反向词`} rows={2} value={draft.negativePrompt} disabled={presets.busy}
            spellCheck={false} onChange={(e) => update({ negativePrompt: e.target.value })} />
        </label>
      )}
    </LibraryDialog>
  )
}
