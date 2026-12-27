import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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
  onCancel: () => void
  onConfirm: () => void
}

export function LibraryDialog({
  title, confirm, children, busy, valid = true, error, destructive, onCancel, onConfirm,
}: LibraryDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    el.querySelector<HTMLElement>('input, button')?.focus()
    return () => el.close()
  }, [])

  return (
    <dialog
      ref={ref}
      className="library-dialog"
      aria-labelledby="library-dialog-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (!busy) onCancel()
      }}
    >
      <form className="modal-body" onSubmit={(event) => {
        event.preventDefault()
        if (!busy && valid) onConfirm()
      }}>
        <h2 id="library-dialog-title">{title}</h2>
        <div className="library-dialog-fields">{children}</div>
        {error && <p className="message" role="alert">{error}</p>}
        <footer>
          <button type="button" className="outline" disabled={busy} onClick={onCancel}>取消</button>
          <button type="submit" className={destructive ? 'outline destructive' : 'primary'} disabled={busy || !valid}>
            {confirm}
          </button>
        </footer>
      </form>
    </dialog>
  )
}

const hints = {
  artist: '应用时追加到正向提示词，不改反向词。保留原有权重和分隔符。',
  prompt: '至少填写一栏。应用时替换两栏原文，留空的栏会清空；不包含挂载词条或生成参数。',
  outfit: '只填写穿搭，不必复制角色外貌。保存不会删除原文；换装时请留意手写词中已有的服饰。',
}

export function PresetEditor({ initial, library }: { initial: TextPreset; library: Library }) {
  const [draft, setDraft] = useState(initial)
  const { presets, editPreset } = library
  const label = presetLabels[draft.kind]
  const artist = draft.kind === 'artist'
  return (
    <LibraryDialog
      title={`${draft.id ? '编辑' : '新建'}${label}`}
      confirm={`${draft.id ? '更新' : '保存'}${label}`}
      busy={presets.busy}
      valid={validPreset(draft)}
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
          placeholder="同一分类内名称不能重复" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
      </label>
      <label>
        {artist ? '画师串内容' : '正向词'}
        <textarea aria-label={artist ? '画师串内容' : `${label}正向词`} rows={artist ? 5 : 3}
          value={draft.prompt} disabled={presets.busy} spellCheck={false}
          onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
      </label>
      {!artist && (
        <label>
          反向词
          <textarea aria-label={`${label}反向词`} rows={2} value={draft.negativePrompt} disabled={presets.busy}
            spellCheck={false} onChange={(e) => setDraft({ ...draft, negativePrompt: e.target.value })} />
        </label>
      )}
    </LibraryDialog>
  )
}
