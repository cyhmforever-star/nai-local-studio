import { useEffect, useRef, useState } from 'react'
import type { StudioError, TextPreset } from '../types/domain'
import { errorMessage, type StudioIpc } from './ipc'
import { presetLabels, withSavedItem, type ReferenceBinding } from './library'

export const libraryTabs = ['artist', 'prompt', 'cards', 'outfit', 'snippets', 'wildcards'] as const
export type LibraryTab = typeof libraryTabs[number]

// The gallery unmounts the inspector. Keep its unsaved text in this session,
// separate from persisted rows and the live recipe's reference data.
function useInlineEditor<T extends Record<string, string>>(empty: T, clearError: () => void) {
  const [initial, setInitial] = useState(empty)
  const [draft, setDraft] = useState(empty)
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const dirty = Object.keys(draft).some((key) => draft[key] !== initial[key])
  function reset(next = empty) {
    setInitial(next)
    setDraft(next)
    setExpanded(next.id ? true : null)
  }
  function patch(changes: Partial<T>) {
    clearError()
    setDraft((current) => ({ ...current, ...changes }))
    setExpanded(true)
  }
  return { draft, dirty, reset, patch, expanded, setExpanded }
}

export type InlineEditor<T extends Record<string, string>> = ReturnType<typeof useInlineEditor<T>>

function libraryError(reason: unknown) {
  const error = reason as StudioError | null
  if (error?.code === 'Validation') {
    switch (error.data) {
      case 'Library name is already in use':
      case '此分类下已有同名素材，请换个名称':
        return '此分类下已有同名素材，请换个名称。'
      case 'Invalid wildcard name':
        return '通配符名称不能含有英文逗号、竖线或内部双下划线。'
      case 'Wildcard needs at least one entry':
        return '请至少填写一个通配符候选项。'
    }
  }
  return errorMessage(reason)
}

/** Each collection hydrates and retries independently of account/network state. */
function useCollection<T extends { id: string; name: string }>(
  list: () => Promise<T[]>,
  upsert: (item: T) => Promise<T>,
  erase: (id: string) => Promise<void>,
  onSaved: (item: T) => void,
  onRemoved?: (id: string) => void,
) {
  const [items, setItems] = useState<T[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const writing = useRef(false)
  const pendingRead = useRef<Set<string> | null>(null)

  useEffect(() => {
    const changed = new Set<string>()
    pendingRead.current = changed
    setStatus('loading')
    void list().then((rows) => {
      if (pendingRead.current !== changed) return
      pendingRead.current = null
      // Keep local commits (including deletions) made after this read started.
      setItems((current) => [
        ...rows.filter((row) => !changed.has(row.id)),
        ...current.filter((row) => changed.has(row.id)),
      ])
      setStatus('ready')
    }).catch(() => {
      if (pendingRead.current !== changed) return
      pendingRead.current = null
      setStatus('failed')
    })
    return () => { pendingRead.current = null }
  }, [list, attempt])

  async function write(operation: () => Promise<void>) {
    if (writing.current) return false
    writing.current = true
    setBusy(true)
    setError('')
    try {
      await operation()
      return true
    } catch (reason) {
      setError(libraryError(reason))
      return false
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  function save(item: T, afterSave?: (saved: T) => void) {
    return write(async () => {
      const saved = await upsert(item)
      pendingRead.current?.add(saved.id)
      setItems((current) => withSavedItem(current, saved))
      onSaved(saved)
      afterSave?.(saved)
    })
  }

  function remove(id: string) {
    return write(async () => {
      await erase(id)
      pendingRead.current?.add(id)
      setItems((current) => current.filter((row) => row.id !== id))
      onRemoved?.(id)
    })
  }

  return {
    items, status, busy, error, save, remove,
    retry: () => setAttempt((value) => value + 1),
    clearError: () => setError(''),
  }
}

export function useLibrary(client: StudioIpc, onSnippetRemoved: (id: string) => void) {
  const [view, setView] = useState<{ tab: LibraryTab; query: string; saved?: { id: string } }>({
    tab: 'snippets', query: '',
  })
  const { tab, query, saved } = view
  const setTab = (tab: LibraryTab) => setView({ tab, query: '' })
  const setQuery = (query: string) => setView(prev => ({ tab: prev.tab, query }))
  function revealSaved({ id }: { id: string }) {
    // A late write must not take over a different tab or search.
    setView(current => current === view ? { ...view, saved: { id } } : current)
  }
  const [snippetRequest, requestSnippet] = useState<string | null>(null)
  const [cardCapture, setCardCapture] = useState<{ index: number; name: string; bindRefs: boolean } | null>(null)
  const [draft, setDraft] = useState<TextPreset | null>(null)
  const [fromList, setFromList] = useState(false)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  const snippets = useCollection(client.listSnippets, client.upsertSnippet, client.deleteSnippet,
    (s) => setNotice(`已保存词条：${s.name}`), onSnippetRemoved)
  const cards = useCollection(client.listCharacterCards, client.upsertCharacterCard, client.deleteCharacterCard,
    (c) => setNotice(`已保存角色卡：${c.name}`))
  const wildcards = useCollection(client.listWildcards, client.upsertWildcard, client.deleteWildcard,
    (w) => setNotice(`已保存通配符：${w.name}`))
  const presets = useCollection(client.listTextPresets, client.upsertTextPreset, client.deleteTextPreset,
    (p) => setNotice(`已保存${presetLabels[p.kind]}：${p.name}`))

  const snippetEditor = useInlineEditor({ id: '', name: '', text: '' }, snippets.clearError)
  const cardEditor = useInlineEditor({
    id: '', name: '', prompt: '', uc: '', binding: 'current' as ReferenceBinding,
  }, cards.clearError)
  const wildcardEditor = useInlineEditor({ id: '', name: '', entriesText: '' }, wildcards.clearError)

  function editPreset(preset: TextPreset | null, inList = false) {
    presets.clearError()
    setFromList(inList)
    setDraft(preset)
  }

  return {
    snippets, cards, wildcards, presets, draft, editPreset, notice, notify: setNotice,
    tab, setTab, query, setQuery, saved, revealSaved, fromList, snippetRequest, requestSnippet,
    snippetEditor, cardEditor, wildcardEditor, cardCapture, setCardCapture,
  }
}

export type Library = ReturnType<typeof useLibrary>
