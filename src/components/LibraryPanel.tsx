import { useState, type FormEvent } from 'react'
import {
  Bookmark,
  Check,
  Edit3,
  Layers,
  Plus,
  Shuffle,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react'
import type {
  CharacterCard,
  GenerationRecipe,
  Snippet,
  Wildcard,
} from '../types/domain'
import { nextDefaultCharacterPosition, isV5Model } from '../lib/recipe'

type LibraryTab = 'snippets' | 'cards' | 'wildcards'

interface LibraryPanelProps {
  recipe: GenerationRecipe
  snippets: Snippet[]
  characterCards: CharacterCard[]
  wildcards: Wildcard[]
  onToggleSnippetId: (id: string) => void
  onInsertPromptToken: (token: string) => void
  onUpsertSnippet: (snippet: Snippet) => Promise<boolean>
  onDeleteSnippet: (id: string) => Promise<boolean>
  onApplyCharacterCard: (card: CharacterCard) => void
  onUpsertCharacterCard: (card: CharacterCard) => Promise<boolean>
  onDeleteCharacterCard: (id: string) => Promise<boolean>
  onUpsertWildcard: (wildcard: Wildcard) => Promise<boolean>
  onDeleteWildcard: (id: string) => Promise<boolean>
}

export function LibraryPanel({
  recipe,
  snippets,
  characterCards,
  wildcards,
  onToggleSnippetId,
  onInsertPromptToken,
  onUpsertSnippet,
  onDeleteSnippet,
  onApplyCharacterCard,
  onUpsertCharacterCard,
  onDeleteCharacterCard,
  onUpsertWildcard,
  onDeleteWildcard,
}: LibraryPanelProps) {
  const [tab, setTab] = useState<LibraryTab>('snippets')

  // Snippet editor state
  const [snipId, setSnipId] = useState('')
  const [snipName, setSnipName] = useState('')
  const [snipText, setSnipText] = useState('')

  // Character Card editor state
  const [cardId, setCardId] = useState('')
  const [cardName, setCardName] = useState('')
  const [cardPrompt, setCardPrompt] = useState('')
  const [cardUc, setCardUc] = useState('')
  const [bindActiveRefs, setBindActiveRefs] = useState(true)

  // Wildcard editor state
  const [wildId, setWildId] = useState('')
  const [wildName, setWildName] = useState('')
  const [wildEntriesText, setWildEntriesText] = useState('')

  async function submitSnippet(e: FormEvent) {
    e.preventDefault()
    if (!snipName.trim() || !snipText.trim()) return
    const ok = await onUpsertSnippet({
      id: snipId,
      name: snipName.trim(),
      text: snipText.trim(),
    })
    if (ok) {
      setSnipId('')
      setSnipName('')
      setSnipText('')
    }
  }

  async function submitCard(e: FormEvent) {
    e.preventDefault()
    if (!cardName.trim() || !cardPrompt.trim()) return
    const pos = nextDefaultCharacterPosition(recipe.characters, isV5Model(recipe.model))
    const ok = await onUpsertCharacterCard({
      id: cardId,
      name: cardName.trim(),
      character: {
        prompt: cardPrompt.trim(),
        uc: cardUc.trim(),
        position: pos,
        enabled: true,
      },
      preciseReferences: bindActiveRefs
        ? structuredClone(recipe.preciseReferences.filter((r) => r.enabled))
        : [],
      vibes: bindActiveRefs
        ? structuredClone(recipe.vibes.filter((v) => v.enabled))
        : [],
    })
    if (ok) {
      setCardId('')
      setCardName('')
      setCardPrompt('')
      setCardUc('')
    }
  }

  async function submitWildcard(e: FormEvent) {
    e.preventDefault()
    const rawName = wildName.trim()
    const entries = wildEntriesText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (!rawName || entries.length === 0) return
    const ok = await onUpsertWildcard({
      id: wildId,
      name: rawName,
      entries,
    })
    if (ok) {
      setWildId('')
      setWildName('')
      setWildEntriesText('')
    }
  }

  return (
    <section className="panel-section library-panel" aria-label="模块化预设库">
      <div className="section-header">
        <h3><Layers /> 模块化资产库</h3>
        <span className="meta-pill">
          {snippets.length + characterCards.length + wildcards.length} 项
        </span>
      </div>

      <div className="sub-tabs" role="tablist" aria-label="资产库分类">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'snippets'}
          className={tab === 'snippets' ? 'active' : ''}
          onClick={() => setTab('snippets')}
        >
          <Bookmark /> 词条库 ({snippets.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'cards'}
          className={tab === 'cards' ? 'active' : ''}
          onClick={() => setTab('cards')}
        >
          <Users /> 角色卡 ({characterCards.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'wildcards'}
          className={tab === 'wildcards' ? 'active' : ''}
          onClick={() => setTab('wildcards')}
        >
          <Shuffle /> 通配符 ({wildcards.length})
        </button>
      </div>

      {tab === 'snippets' && (
        <div className="library-tab-body">
          <form className="compact-form" onSubmit={(e) => void submitSnippet(e)}>
            <input
              aria-label="词条名称"
              placeholder="词条名称（如：冷调胶片光影）"
              value={snipName}
              onChange={(e) => setSnipName(e.target.value)}
            />
            <textarea
              aria-label="词条内容"
              rows={2}
              placeholder="cinematic lighting, tyndall effect, depth_of_field"
              value={snipText}
              onChange={(e) => setSnipText(e.target.value)}
            />
            <div className="form-actions">
              {snipId && (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => { setSnipId(''); setSnipName(''); setSnipText('') }}
                >
                  取消编辑
                </button>
              )}
              <button type="submit" className="outline sm">
                <Plus /> {snipId ? '保存词条修改' : '新建词条'}
              </button>
            </div>
          </form>

          {snippets.length === 0 ? (
            <p className="empty-hint">暂无本地词条。保存常用画师串或构图词条以便一键挂载与 XY 测试。</p>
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
                      <button
                        type="button"
                        className="icon-btn-sm"
                        aria-label={`编辑词条 ${s.name}`}
                        onClick={() => {
                          setSnipId(s.id)
                          setSnipName(s.name)
                          setSnipText(s.text)
                        }}
                      >
                        <Edit3 />
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm danger-icon"
                        aria-label={`删除词条 ${s.name}`}
                        onClick={() => void onDeleteSnippet(s.id)}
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
      )}

      {tab === 'cards' && (
        <div className="library-tab-body">
          <form className="compact-form" onSubmit={(e) => void submitCard(e)}>
            <input
              aria-label="角色卡名称"
              placeholder="角色卡名称（如：银发骑士）"
              value={cardName}
              onChange={(e) => setCardName(e.target.value)}
            />
            <textarea
              aria-label="角色卡正向词"
              rows={2}
              placeholder="1girl, silver_hair, blue_eyes, armor"
              value={cardPrompt}
              onChange={(e) => setCardPrompt(e.target.value)}
            />
            <input
              aria-label="角色卡反向词"
              placeholder="角色专属反向词 (可选)"
              value={cardUc}
              onChange={(e) => setCardUc(e.target.value)}
            />
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={bindActiveRefs}
                onChange={(e) => setBindActiveRefs(e.target.checked)}
              />
              <span>同时绑定当前已启用的精准参考 / Vibe ({recipe.preciseReferences.filter((r) => r.enabled).length + recipe.vibes.filter((v) => v.enabled).length})</span>
            </label>
            <div className="form-actions">
              {cardId && (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => { setCardId(''); setCardName(''); setCardPrompt(''); setCardUc('') }}
                >
                  取消编辑
                </button>
              )}
              <button type="submit" className="outline sm">
                <Plus /> {cardId ? '更新角色卡' : '保存角色卡'}
              </button>
            </div>
          </form>

          {characterCards.length === 0 ? (
            <p className="empty-hint">暂无角色卡。也可在右侧多角色舞台中将任意角色一键存为角色卡。</p>
          ) : (
            <ul className="library-list">
              {characterCards.map((card) => (
                <li key={card.id} className="library-card">
                  <div className="library-card-main">
                    <div className="library-card-title">
                      <strong>{card.name}</strong>
                      {card.preciseReferences.length > 0 && (
                        <span className="meta-pill">参考 ×{card.preciseReferences.length}</span>
                      )}
                      {card.vibes.length > 0 && (
                        <span className="meta-pill">Vibe ×{card.vibes.length}</span>
                      )}
                    </div>
                    <code className="mono-excerpt">{card.character.prompt}</code>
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
                      onClick={() => {
                        setCardId(card.id)
                        setCardName(card.name)
                        setCardPrompt(card.character.prompt)
                        setCardUc(card.character.uc)
                      }}
                    >
                      <Edit3 />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`删除角色卡 ${card.name}`}
                      onClick={() => void onDeleteCharacterCard(card.id)}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'wildcards' && (
        <div className="library-tab-body">
          <form className="compact-form" onSubmit={(e) => void submitWildcard(e)}>
            <input
              aria-label="通配符名称"
              placeholder="通配符标识（如：weather，无需输入双下划线）"
              value={wildName}
              onChange={(e) => setWildName(e.target.value)}
            />
            <textarea
              aria-label="通配符候选项"
              rows={3}
              placeholder={'每行一个候选词条：\nsunny_day, blue_sky\nrain, umbrella\nstarry_sky, moonlight'}
              value={wildEntriesText}
              onChange={(e) => setWildEntriesText(e.target.value)}
            />
            <div className="form-actions">
              {wildId && (
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => { setWildId(''); setWildName(''); setWildEntriesText('') }}
                >
                  取消编辑
                </button>
              )}
              <button type="submit" className="outline sm">
                <Plus /> {wildId ? '更新通配符' : '新建通配符'}
              </button>
            </div>
          </form>

          {wildcards.length === 0 ? (
            <p className="empty-hint">暂无通配符。创建后点击即可在当前提示词框插入 __name__ 动态抽样标记。</p>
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
                      onClick={() => {
                        setWildId(w.id)
                        setWildName(w.name)
                        setWildEntriesText(w.entries.join('\n'))
                      }}
                    >
                      <Edit3 />
                    </button>
                    <button
                      type="button"
                      className="icon-btn-sm danger-icon"
                      aria-label={`删除通配符 ${w.name}`}
                      onClick={() => void onDeleteWildcard(w.id)}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
