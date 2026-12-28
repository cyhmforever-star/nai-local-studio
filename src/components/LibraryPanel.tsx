import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, Layers, Palette, Search, UserPlus, X } from 'lucide-react'
import type { CharacterCard, GenerationRecipe, TextPreset } from '../types/domain'
import { nextDefaultCharacterPosition, isV5Model } from '../lib/recipe'
import { makeCharacterCard, newPreset, presetLabels, type ReferenceBinding } from '../lib/library'
import { libraryTabs as tabs, type InlineEditor, type Library, type LibraryTab } from '../lib/useLibrary'
import { LibraryDialog } from './LibraryDialog'
import { LibraryEditor } from './LibraryEditor'
import { LibraryItem } from './LibraryItem'
import { PresetList } from './PresetList'

const labels = { ...presetLabels, cards: '角色卡', snippets: '词条', wildcards: '通配符' }
const deleteNotes = {
  artist: '已追加的画师串不受影响。', prompt: '已载入的提示词不受影响。',
  outfit: '已穿上的角色和保存过的角色卡会保留原穿搭。', cards: '已载入的角色不受影响。',
  snippets: '当前配方会取消挂载。仍挂载它的待执行或已暂停任务会失败，旧配方需手动卸载缺失词条。',
  wildcards: '待执行或已暂停任务中的占位符将按原文使用。请在生成前手动替换。',
}

interface LibraryPanelProps {
  recipe: GenerationRecipe
  library: Library
  onToggleSnippetId: (id: string) => void
  onInsertPromptToken: (token: string) => void
  onApplyPreset: (preset: TextPreset, target?: number) => void
  onApplyCharacterCard: (card: CharacterCard) => void
}

// Search only the selected collection. Never normalize the saved prompt itself.
function useMatches({ tab, query, snippets, cards, wildcards, presets }: Library) {
  const allSnippets = snippets.items
  const allCards = cards.items
  const allWildcards = wildcards.items
  const allPresets = presets.items
  return useMemo(() => {
    const normalize = (text: string) => text.normalize('NFKC').toLowerCase()
    const terms = normalize(query).split(/\s+/).filter(Boolean)
    function filter<T>(items: T[], fields: (item: T) => (string | undefined)[]) {
      if (!terms.length) return items
      return items.filter((item) => {
        const text = normalize(fields(item).join('\n'))
        return terms.every((term) => text.includes(term))
      })
    }
    const currentPresets = tab === 'snippets' || tab === 'cards' || tab === 'wildcards'
      ? [] : allPresets.filter((p) => p.kind === tab)
    const total = tab === 'snippets' ? allSnippets.length : tab === 'cards' ? allCards.length
      : tab === 'wildcards' ? allWildcards.length : currentPresets.length
    const groups = {
      snippets: tab === 'snippets' ? filter(allSnippets, (s) => [s.name, s.text]) : [],
      cards: tab === 'cards' ? filter(allCards, ({ name, character: c }) => [
        name, c.prompt, c.uc, c.outfit?.name, c.outfit?.prompt, c.outfit?.negativePrompt,
      ]) : [],
      wildcards: tab === 'wildcards' ? filter(allWildcards, (w) => [`__${w.name}__`, ...w.entries]) : [],
      presets: filter(currentPresets, (p) => [p.name, p.prompt, p.negativePrompt]),
    }
    return { ...groups, total, count: Object.values(groups).reduce((sum, rows) => sum + rows.length, 0) }
  }, [tab, query, allSnippets, allCards, allWildcards, allPresets])
}

export function LibraryPanel({
  recipe,
  library,
  onToggleSnippetId,
  onInsertPromptToken,
  onApplyPreset,
  onApplyCharacterCard,
}: LibraryPanelProps) {
  const { tab, setTab, query, setQuery, snippetEditor, cardEditor, wildcardEditor } = library
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null)
  const [switching, setSwitching] = useState<{ name: string; open: () => void } | null>(null)
  const [focusRequest, setFocusRequest] = useState(0)
  const nameInput = useRef<HTMLInputElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLElement>(null)
  const collection = tab === 'snippets' || tab === 'cards' || tab === 'wildcards' ? library[tab] : library.presets
  const { snippets, cards, wildcards, presets, count, total } = useMatches(library)
  const search = query.trim()
  const ready = collection.status === 'ready'
  const dirtyTabs: Partial<Record<LibraryTab, boolean>> = {
    snippets: snippetEditor.dirty, cards: cardEditor.dirty, wildcards: wildcardEditor.dirty,
  }

  function selectTab(next: LibraryTab) {
    if (next === tab) return
    panel.current?.scrollIntoView?.({ block: 'start' })
    setTab(next)
    setQuery('')
  }

  useLayoutEffect(() => {
    if (!focusRequest) return
    nameInput.current?.focus({ preventScroll: true })
    nameInput.current?.closest('.library-panel')?.scrollIntoView?.({ block: 'start' })
  }, [focusRequest])

  function requestEdit<T extends Record<string, string>>(editor: InlineEditor<T>, next: T) {
    if (editor.draft.id === next.id) {
      editor.setExpanded(true)
      setFocusRequest((n) => n + 1)
      return
    }
    const open = () => {
      collection.clearError()
      editor.reset(next)
      setFocusRequest((n) => n + 1)
    }
    if (editor.dirty) setSwitching({ name: next.name, open })
    else open()
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>) {
    const index = tabs.indexOf(tab)
    const offsets: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 }
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1]
      : tabs[(index + offsets[event.key] + tabs.length) % tabs.length]
    if (!next) return
    event.preventDefault()
    selectTab(next)
    document.getElementById(`library-${next}`)?.focus()
  }

  const { id: snipId, name: snipName, text: snipText } = snippetEditor.draft
  const validSnippet = Boolean(snipName.trim()) && /[^,\s]/.test(snipText)
  const { id: cardId, name: cardName, prompt: cardPrompt, uc: cardUc, binding } = cardEditor.draft
  const { id: wildId, name: wildName, entriesText: wildEntriesText } = wildcardEditor.draft
  const wildcardName = wildName.trim().replace(/^(?:__)+|(?:__)+$/g, '').trim()
  const validName = Boolean(wildcardName) && !/[,\r\n|]|__/.test(wildcardName)
  const validWildcard = validName && Boolean(wildEntriesText.trim())
  const original = library.cards.items.find((c) => c.id === cardId)
  const validCard = Boolean(cardName.trim() && cardPrompt.trim() && (!cardId || original))
  const activeCount = recipe.preciseReferences.filter((r) => r.enabled).length
    + recipe.vibes.filter((v) => v.enabled).length
  const editorProps = { busy: collection.busy, startOpen: !total && !search, clearError: collection.clearError }

  async function submitSnippet() {
    const ok = await library.snippets.save({ id: snipId, name: snipName.trim(), text: snipText })
    if (ok) snippetEditor.reset()
  }

  async function submitCard() {
    const character = {
      ...(original?.character ?? {
        position: nextDefaultCharacterPosition(recipe.characters, isV5Model(recipe.model)),
        enabled: true,
      }),
      prompt: cardPrompt,
      uc: cardUc,
    }
    const ok = await library.cards.save(makeCharacterCard(recipe, cardName, character, binding, original))
    if (ok) cardEditor.reset()
  }

  async function submitWildcard() {
    const entries = wildEntriesText.split('\n').map((line) => line.trim()).filter(Boolean)
    const ok = await library.wildcards.save({ id: wildId, name: wildcardName, entries })
    if (ok) wildcardEditor.reset()
  }

  function requestDelete(item: { id: string; name: string } | null) {
    collection.clearError()
    setDeleting(item)
  }

  async function confirmDelete() {
    if (!deleting || !await collection.remove(deleting.id)) return
    if (tab === 'cards' && deleting.id === cardId) cardEditor.reset()
    if (tab === 'snippets' && deleting.id === snipId) snippetEditor.reset()
    if (tab === 'wildcards' && deleting.id === wildId) wildcardEditor.reset()
    library.notify(`已删除${labels[tab]}：${deleting.name}`)
    setDeleting(null)
  }

  function renderTab() {
    if (tab === 'snippets') {
      return (
        <>
          <LibraryEditor {...editorProps} editor={snippetEditor} label="词条" create="新建词条"
            update="保存词条修改" valid={validSnippet} onSubmit={submitSnippet}>
            <label>名称
              <input ref={nameInput} aria-label="词条名称" disabled={collection.busy} placeholder="冷调胶片光影"
                value={snipName} onChange={(e) => snippetEditor.patch({ name: e.target.value })} />
            </label>
            <label>内容
              <textarea aria-label="词条内容" spellCheck={false} disabled={collection.busy} rows={2}
                placeholder="cinematic lighting, depth of field" value={snipText}
                onChange={(e) => snippetEditor.patch({ text: e.target.value })} />
            </label>
          </LibraryEditor>
          {snippets.length === 0 ? (
            ready && !search && <p className="empty-hint">保存常用片段，以便插入、挂载或用于 XY 对比。</p>
          ) : (
            <>
              <p className="subtle-note">挂载会在任务执行时读取最新词条。插入只复制当前文字。</p>
              <ul className="library-list">
                {snippets.map((s) => {
                  const active = recipe.snippetIds.includes(s.id)
                  return (
                    <LibraryItem key={s.id} name={s.name} type="词条" selected={active} busy={collection.busy}
                      lines={[s.text]} badges={active && <span className="status-tag mint">已挂载</span>}
                      onEdit={() => requestEdit(snippetEditor, s)} onDelete={() => requestDelete(s)}>
                      <button type="button" className="chip-btn active" aria-pressed={active}
                        onClick={() => onToggleSnippetId(s.id)}>
                        {active ? <><Check /> 取消挂载</> : '挂载至配方'}
                      </button>
                      <button type="button" className="chip-btn" onClick={() => onInsertPromptToken(s.text)}>
                        插入提示词
                      </button>
                      <button type="button" className="chip-btn" aria-label={`另存为画师串 ${s.name}`}
                        onClick={() => library.editPreset({ ...newPreset('artist', s.text), name: s.name })}>
                        <Palette /> 另存为画师串
                      </button>
                    </LibraryItem>
                  )
                })}
              </ul>
            </>
          )}
        </>
      )
    }

    if (tab === 'cards') {
      return (
        <>
          <LibraryEditor {...editorProps} editor={cardEditor} label="角色卡" create="保存角色卡"
            update="更新角色卡" valid={validCard} onSubmit={submitCard}>
            <label>名称
              <input ref={nameInput} aria-label="角色卡名称" disabled={collection.busy} placeholder="银发骑士"
                value={cardName} onChange={(e) => cardEditor.patch({ name: e.target.value })} />
            </label>
            <label>正向词
              <textarea aria-label="角色卡正向词" spellCheck={false} disabled={collection.busy} rows={2}
                placeholder="silver hair, blue eyes, armor" value={cardPrompt}
                onChange={(e) => cardEditor.patch({ prompt: e.target.value })} />
            </label>
            <label>反向词（可选）
              <textarea aria-label="角色卡反向词" spellCheck={false} rows={2} disabled={collection.busy}
                value={cardUc} onChange={(e) => cardEditor.patch({ uc: e.target.value })} />
            </label>
            <label>参考图与 Vibe
              <select aria-label="角色卡参考绑定" value={binding} disabled={collection.busy}
                onChange={(e) => cardEditor.patch({ binding: e.target.value as ReferenceBinding })}>
                {original && (
                  <option value="keep">保留原绑定（{original.preciseReferences.length + original.vibes.length}）</option>
                )}
                <option value="current">绑定当前启用项（{activeCount}）</option>
                <option value="none">不绑定</option>
              </select>
            </label>
            {original?.character.outfit && <p className="subtle-note">保留穿搭 · {original.character.outfit.name}</p>}
          </LibraryEditor>
          {cards.length === 0 ? (
            ready && !search && <p className="empty-hint">也可以在右侧角色舞台保存角色、位置和穿搭。</p>
          ) : (
            <ul className="library-list">
              {cards.map((card) => (
                <LibraryItem key={card.id} name={card.name} type="角色卡" busy={collection.busy}
                  lines={[
                    card.character.prompt, card.character.uc && `反向 · ${card.character.uc}`,
                    ...(card.character.outfit ? [
                      `穿搭 · ${card.character.outfit.name}`, card.character.outfit.prompt,
                      card.character.outfit.negativePrompt && `穿搭反向 · ${card.character.outfit.negativePrompt}`,
                    ] : []),
                  ].filter(Boolean)}
                  badges={(
                    <>
                      {!card.character.enabled && <span className="meta-pill">已停用</span>}
                      {card.preciseReferences.length > 0 && <span className="meta-pill">参考 ×{card.preciseReferences.length}</span>}
                      {card.vibes.length > 0 && <span className="meta-pill">Vibe ×{card.vibes.length}</span>}
                      {card.preciseReferences.some((ref) => ref.enabled) && (
                        <span className="library-reference-fee">每个启用的精准参考 +5 Anlas / 张</span>
                      )}
                    </>
                  )}
                  onEdit={() => requestEdit(cardEditor, {
                    id: card.id, name: card.name, prompt: card.character.prompt, uc: card.character.uc, binding: 'keep',
                  })} onDelete={() => requestDelete(card)}>
                  <button type="button" className="chip-btn active" onClick={() => onApplyCharacterCard(card)}>
                    <UserPlus /> 载入角色
                  </button>
                </LibraryItem>
              ))}
            </ul>
          )}
        </>
      )
    }

    if (tab === 'wildcards') {
      return (
        <>
          <LibraryEditor {...editorProps} editor={wildcardEditor} label="通配符" create="新建通配符"
            update="更新通配符" valid={validWildcard} onSubmit={submitWildcard}>
            <label>名称
              <input ref={nameInput} aria-label="通配符名称" disabled={collection.busy} placeholder="weather"
                aria-invalid={Boolean(wildName) && !validName}
                aria-describedby={wildName && !validName ? 'wildcard-name-error' : undefined}
                value={wildName} onChange={(e) => wildcardEditor.patch({ name: e.target.value })} />
            </label>
            {wildName && !validName && (
              <p id="wildcard-name-error" className="library-validation" role="alert">
                请填写有效名称，不含英文逗号、竖线或内部双下划线。
              </p>
            )}
            <label>候选项 · 每行一项
              <textarea aria-label="通配符候选项" disabled={collection.busy} rows={3} spellCheck={false}
                placeholder={'sunny day, blue sky\nrain, umbrella\nstarry sky, moonlight'} value={wildEntriesText}
                onChange={(e) => wildcardEditor.patch({ entriesText: e.target.value })} />
            </label>
          </LibraryEditor>
          {wildcards.length === 0 ? (
            ready && !search && <p className="empty-hint">生成时，__name__ 会替换为随机抽取的一个候选项。</p>
          ) : (
            <ul className="library-list">
              {wildcards.map((w) => (
                <LibraryItem key={w.id} name={w.name} type="通配符" title={`__${w.name}__`} lines={w.entries}
                  badges={<span className="meta-pill">{w.entries.length} 项候选</span>}
                  busy={collection.busy} onDelete={() => requestDelete(w)}
                  onEdit={() => requestEdit(wildcardEditor, { id: w.id, name: w.name, entriesText: w.entries.join('\n') })}>
                  <button type="button" className="chip-btn active" aria-label={`插入通配符 __${w.name}__`}
                    onClick={() => onInsertPromptToken(`__${w.name}__`)}>
                    插入通配符
                  </button>
                </LibraryItem>
              ))}
            </ul>
          )}
        </>
      )
    }

    return <PresetList key={tab} kind={tab} library={library} recipe={recipe} items={presets}
      onApply={onApplyPreset} onDelete={requestDelete} />
  }

  return (
    <section ref={panel} className="panel-section library-panel" id="studio-library" tabIndex={-1} aria-label="素材库">
      <div className="section-header">
        <h3><Layers /> 素材库</h3>
        <span className="library-count" aria-live="polite">
          {ready ? search ? `匹配 ${count} / ${total} 项` : `${labels[tab]} · ${total} 项` : '—'}
        </span>
      </div>

      <div className="sub-tabs" role="tablist" aria-label="素材库分类">
        {tabs.map((key) => (
          <button key={key} id={`library-${key}`} type="button" role="tab" aria-selected={tab === key}
            aria-controls="library-content" tabIndex={tab === key ? 0 : -1} className={tab === key ? 'active' : ''}
            title={dirtyTabs[key] ? '有未保存的草稿' : undefined}
            onClick={() => selectTab(key)} onKeyDown={navigateTabs}>
            {key === 'outfit' ? '衣橱' : key === 'snippets' ? '词条库' : labels[key]}
            {dirtyTabs[key] && <span className="library-draft-dot" aria-hidden="true" />}
          </button>
        ))}
      </div>

      <div id="library-content" className="library-tab-body" role="tabpanel" aria-labelledby={`library-${tab}`}>
        <div className="library-search">
          <Search />
          <input type="search" ref={searchInput} aria-label="搜索素材" placeholder="搜名称或内容，空格分词"
            value={query} onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || e.nativeEvent.isComposing || !query) return
              e.preventDefault()
              e.stopPropagation()
              setQuery('')
            }} />
          {query && (
            <button type="button" className="icon-btn-sm" aria-label="清空素材搜索"
              onClick={() => { setQuery(''); searchInput.current?.focus() }}>
              <X />
            </button>
          )}
        </div>
        {collection.status === 'loading' && <p role="status" className="subtle-note">正在读取本地素材…</p>}
        {collection.status === 'failed' && (
          <div className="library-read-error">
            <p className="message" role="alert">素材读取失败，列表可能不完整。</p>
            <button type="button" className="outline sm" onClick={collection.retry}>重试读取素材</button>
          </div>
        )}
        {collection.error && !deleting && !library.draft && <p className="message" role="alert">{collection.error}</p>}
        {ready && search && count === 0 && <p className="empty-hint">本分类没有匹配的素材。</p>}
        {renderTab()}
      </div>
      {switching && (
        <LibraryDialog title={`放弃当前${labels[tab]}草稿？`} confirm="放弃草稿并编辑" destructive
          onCancel={() => setSwitching(null)} onConfirm={() => {
            switching.open()
            setSwitching(null)
          }}>
          <p>切换到「{switching.name}」后，当前表单里未保存的修改将丢失。</p>
        </LibraryDialog>
      )}
      {deleting && (
        <LibraryDialog title={`删除${labels[tab]}？`} confirm="确认删除" destructive
          busy={collection.busy} error={collection.error} onCancel={() => requestDelete(null)} onConfirm={confirmDelete}>
          <p>将永久删除「{deleting.name}」。{deleteNotes[tab]}</p>
        </LibraryDialog>
      )}
    </section>
  )
}
