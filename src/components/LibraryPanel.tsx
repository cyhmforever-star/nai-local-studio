import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  Check,
  Edit3,
  Layers,
  Palette,
  Plus,
  Trash2,
  UserPlus,
} from 'lucide-react'
import type {
  CharacterCard,
  GenerationRecipe,
  TextPreset,
} from '../types/domain'
import { nextDefaultCharacterPosition, isV5Model } from '../lib/recipe'
import { makeCharacterCard, newPreset, presetLabels, type ReferenceBinding } from '../lib/library'
import { libraryTabs as tabs, type InlineEditor, type Library, type LibraryTab } from '../lib/useLibrary'
import { LibraryDialog } from './LibraryDialog'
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
  const nameInput = useRef<HTMLInputElement>(null)
  const collection = tab === 'snippets' || tab === 'cards' || tab === 'wildcards' ? library[tab] : library.presets
  const search = query.trim().toLowerCase()
  const matches = (...values: (string | undefined)[]) => !search || values.some((v) => v?.toLowerCase().includes(search))
  const snippets = library.snippets.items.filter((s) => matches(s.name, s.text))
  const characterCards = library.cards.items.filter(({ name, character: c }) =>
    matches(name, c.prompt, c.uc, c.outfit?.name, c.outfit?.prompt, c.outfit?.negativePrompt))
  const wildcards = library.wildcards.items.filter((w) => matches(`__${w.name}__`) || w.entries.some((s) => matches(s)))
  const presets = library.presets.items.filter((p) => p.kind === tab && matches(p.name, p.prompt, p.negativePrompt))
  const count = tab === 'snippets' ? snippets.length : tab === 'cards' ? characterCards.length
    : tab === 'wildcards' ? wildcards.length : presets.length
  const ready = collection.status === 'ready'

  function selectTab(next: LibraryTab) {
    if (next === tab) return
    setTab(next)
    setQuery('')
  }

  function focusEditor() {
    nameInput.current?.focus({ preventScroll: true })
    nameInput.current?.scrollIntoView?.({ block: 'center' })
  }

  function requestEdit<T extends Record<string, string>>(editor: InlineEditor<T>, next: T) {
    if (editor.draft.id === next.id) {
      focusEditor()
      return
    }
    const open = () => {
      collection.clearError()
      editor.reset(next)
    }
    if (editor.dirty) {
      setSwitching({ name: next.name, open })
    } else {
      open()
      focusEditor()
    }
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
  const savingCard = library.cards.busy
  const original = library.cards.items.find((c) => c.id === cardId)
  const activeCount = recipe.preciseReferences.filter((r) => r.enabled).length
    + recipe.vibes.filter((v) => v.enabled).length

  async function submitSnippet(e: FormEvent) {
    e.preventDefault()
    if (!validSnippet) return
    const ok = await library.snippets.save({
      id: snipId,
      name: snipName.trim(),
      text: snipText,
    })
    if (ok) snippetEditor.reset()
  }

  async function submitCard(e: FormEvent) {
    e.preventDefault()
    if (savingCard || !cardName.trim() || !cardPrompt.trim() || (cardId && !original)) return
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

  async function submitWildcard(e: FormEvent) {
    e.preventDefault()
    const rawName = wildName.trim()
    const entries = wildEntriesText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (!rawName || entries.length === 0) return
    const ok = await library.wildcards.save({
      id: wildId,
      name: rawName,
      entries,
    })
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
        <div className="library-tab-body">
          <form className="compact-form" onSubmit={(e) => void submitSnippet(e)}>
            <input
              ref={nameInput}
              aria-label="词条名称"
              disabled={collection.busy}
              placeholder="词条名称（如：冷调胶片光影）"
              value={snipName}
              onChange={(e) => snippetEditor.patch({ name: e.target.value })}
            />
            <textarea
              aria-label="词条内容"
              disabled={collection.busy}
              rows={2}
              placeholder="cinematic lighting, tyndall effect, depth_of_field"
              value={snipText}
              onChange={(e) => snippetEditor.patch({ text: e.target.value })}
            />
            <div className="form-actions">
              {snipId && (
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={collection.busy}
                  onClick={() => { snippetEditor.reset(); collection.clearError() }}
                >
                  取消编辑
                </button>
              )}
              <button type="submit" className="outline sm" disabled={collection.busy || !validSnippet}>
                <Plus /> {snipId ? '保存词条修改' : '新建词条'}
              </button>
            </div>
          </form>

          {snippets.length === 0 ? (
            ready && !search && <p className="empty-hint">保存常用片段，以便插入、挂载或用于 XY 对比。</p>
          ) : (
            <ul className="library-list">
              {snippets.map((s) => {
                const active = recipe.snippetIds.includes(s.id)
                return (
                  <li key={s.id} className={`library-card ${active ? 'selected' : ''}`}>
                    <div className="library-card-main">
                      <div className="library-card-title">
                        <strong>{s.name}</strong>
                        {active && <span className="status-tag mint">已挂载</span>}
                      </div>
                      <code className="mono-excerpt">{s.text}</code>
                    </div>
                    <div className="library-card-actions">
                      <button
                        type="button"
                        className={active ? 'chip-btn active' : 'chip-btn'}
                        aria-pressed={active}
                        onClick={() => onToggleSnippetId(s.id)}
                      >
                        {active ? <><Check /> 取消挂载</> : '挂载至配方'}
                      </button>
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={() => onInsertPromptToken(s.text)}
                      >
                        插入提示词
                      </button>
                      <button type="button" className="chip-btn" aria-label={`另存为画师串 ${s.name}`}
                        onClick={() => library.editPreset({ ...newPreset('artist', s.text), name: s.name })}>
                        <Palette /> 另存为画师串
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        aria-label={`编辑词条 ${s.name}`}
                        disabled={collection.busy}
                        onClick={() => requestEdit(snippetEditor, s)}
                      >
                        <Edit3 />
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm danger-icon"
                        aria-label={`删除词条 ${s.name}`}
                        disabled={collection.busy}
                        onClick={() => requestDelete(s)}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )
    }

    if (tab === 'cards') {
      return (
        <div className="library-tab-body">
          <form className="compact-form" onSubmit={(e) => void submitCard(e)}>
            <input
              ref={nameInput}
              aria-label="角色卡名称"
              disabled={savingCard}
              placeholder="角色卡名称（如：银发骑士）"
              value={cardName}
              onChange={(e) => cardEditor.patch({ name: e.target.value })}
            />
            <textarea
              aria-label="角色卡正向词"
              disabled={savingCard}
              rows={2}
              placeholder="1girl, silver_hair, blue_eyes, armor"
              value={cardPrompt}
              onChange={(e) => cardEditor.patch({ prompt: e.target.value })}
            />
            <textarea
              aria-label="角色卡反向词"
              rows={2}
              disabled={savingCard}
              placeholder="角色专属反向词 (可选)"
              value={cardUc}
              onChange={(e) => cardEditor.patch({ uc: e.target.value })}
            />
            <select aria-label="角色卡参考绑定" value={binding} disabled={savingCard}
              onChange={(e) => cardEditor.patch({ binding: e.target.value as ReferenceBinding })}>
              {original && (
                <option value="keep">保留原参考图和 Vibe（{original.preciseReferences.length + original.vibes.length}）</option>
              )}
              <option value="current">绑定当前参考图和 Vibe（{activeCount}）</option>
              <option value="none">不绑定参考图或 Vibe</option>
            </select>
            {original?.character.outfit && <p className="subtle-note">保留穿搭：{original.character.outfit.name}</p>}
            <div className="form-actions">
              {cardId && (
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={savingCard}
                  onClick={() => { cardEditor.reset(); collection.clearError() }}
                >
                  取消编辑
                </button>
              )}
              <button type="submit" className="outline sm" disabled={savingCard || !cardName.trim() || !cardPrompt.trim()}>
                <Plus /> {cardId ? '更新角色卡' : '保存角色卡'}
              </button>
            </div>
          </form>

          {characterCards.length === 0 ? (
            ready && !search && <p className="empty-hint">也可以在右侧角色舞台保存角色、位置和穿搭。</p>
          ) : (
            <ul className="library-list">
              {characterCards.map((card) => (
                <li key={card.id} className="library-card">
                  <div className="library-card-main">
                    <div className="library-card-title">
                      <strong>{card.name}</strong>
                      {!card.character.enabled && <span className="meta-pill">已停用</span>}
                      {card.preciseReferences.length > 0 && (
                        <span className="meta-pill">参考 ×{card.preciseReferences.length}</span>
                      )}
                      {card.vibes.length > 0 && (
                        <span className="meta-pill">Vibe ×{card.vibes.length}</span>
                      )}
                    </div>
                    <code className="mono-excerpt">{card.character.prompt}</code>
                    {card.character.uc && <p className="mono-excerpt">反向：{card.character.uc}</p>}
                    {card.character.outfit && <p className="mono-excerpt">穿搭：{card.character.outfit.name}</p>}
                  </div>
                  <div className="library-card-actions">
                    <button
                      type="button"
                      className="chip-btn active"
                      onClick={() => onApplyCharacterCard(card)}
                    >
                      <UserPlus /> 载入角色
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      aria-label={`编辑角色卡 ${card.name}`}
                      disabled={savingCard}
                      onClick={() => requestEdit(cardEditor, {
                        id: card.id, name: card.name, prompt: card.character.prompt, uc: card.character.uc, binding: 'keep',
                      })}
                    >
                      <Edit3 />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`删除角色卡 ${card.name}`}
                      disabled={savingCard}
                      onClick={() => requestDelete(card)}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )
    }

    if (tab === 'wildcards') {
      return (
        <div className="library-tab-body">
          <form className="compact-form" onSubmit={(e) => void submitWildcard(e)}>
            <input
              ref={nameInput}
              aria-label="通配符名称"
              disabled={collection.busy}
              placeholder="通配符标识（如：weather，无需输入双下划线）"
              value={wildName}
              onChange={(e) => wildcardEditor.patch({ name: e.target.value })}
            />
            <textarea
              aria-label="通配符候选项"
              disabled={collection.busy}
              rows={3}
              placeholder={'每行一个候选词条：\nsunny_day, blue_sky\nrain, umbrella\nstarry_sky, moonlight'}
              value={wildEntriesText}
              onChange={(e) => wildcardEditor.patch({ entriesText: e.target.value })}
            />
            <div className="form-actions">
              {wildId && (
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={collection.busy}
                  onClick={() => { wildcardEditor.reset(); collection.clearError() }}
                >
                  取消编辑
                </button>
              )}
              <button type="submit" className="outline sm" disabled={collection.busy || !wildName.trim() || !wildEntriesText.trim()}>
                <Plus /> {wildId ? '更新通配符' : '新建通配符'}
              </button>
            </div>
          </form>

          {wildcards.length === 0 ? (
            ready && !search && <p className="empty-hint">每行一个候选项。用 __name__ 标记在生成时随机抽取。</p>
          ) : (
            <ul className="library-list">
              {wildcards.map((w) => (
                <li key={w.id} className="library-card">
                  <div className="library-card-main">
                    <div className="library-card-title">
                      <strong className="mono-token">__{w.name}__</strong>
                      <span className="meta-pill">{w.entries.length} 项候选</span>
                    </div>
                    <code className="mono-excerpt">{w.entries.slice(0, 3).join(' | ')}</code>
                  </div>
                  <div className="library-card-actions">
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => onInsertPromptToken(`__${w.name}__`)}
                    >
                      插入 __{w.name}__
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm"
                      aria-label={`编辑通配符 ${w.name}`}
                      disabled={collection.busy}
                      onClick={() => requestEdit(wildcardEditor, {
                        id: w.id, name: w.name, entriesText: w.entries.join('\n'),
                      })}
                    >
                      <Edit3 />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`删除通配符 ${w.name}`}
                      disabled={collection.busy}
                      onClick={() => requestDelete(w)}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )
    }

    return (
      <PresetList key={tab} kind={tab} library={library} recipe={recipe} items={presets}
        onApply={onApplyPreset} onDelete={requestDelete} />
    )
  }

  return (
    <section className="panel-section library-panel" id="studio-library" tabIndex={-1} aria-label="素材库">
      <div className="section-header">
        <h3><Layers /> 素材库</h3>
        <span className="meta-pill">{labels[tab]} · {count} 项</span>
      </div>

      <div className="sub-tabs" role="tablist" aria-label="素材库分类">
        {tabs.map((key) => (
          <button key={key} id={`library-${key}`} type="button" role="tab" aria-selected={tab === key}
            aria-controls="library-content" tabIndex={tab === key ? 0 : -1} className={tab === key ? 'active' : ''}
            onClick={() => selectTab(key)} onKeyDown={navigateTabs}>
            {key === 'outfit' ? '衣橱' : key === 'snippets' ? '词条库' : labels[key]}
          </button>
        ))}
      </div>

      <div id="library-content" className="library-tab-body" role="tabpanel" aria-labelledby={`library-${tab}`}>
        <input type="search" aria-label="搜索素材" placeholder="在本分类搜索名称或内容" value={query}
          onChange={(e) => setQuery(e.target.value)} />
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
            requestAnimationFrame(focusEditor)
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
