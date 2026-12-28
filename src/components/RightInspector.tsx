import { useMemo, type KeyboardEvent } from 'react'
import { Bookmark, ChevronDown, Keyboard, ListOrdered, Palette, PenLine, Save, X } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import { newPreset } from '../lib/library'
import type { Library } from '../lib/useLibrary'
import { computeEffectiveState } from '../lib/recipe'
import type { GenerationRecipe } from '../types/domain'
import { CharacterStage } from './CharacterStage'
import { PromptEditor } from './PromptEditor'
import { QueuePanel, type QueueView } from './QueuePanel'

export type RightTab = 'prompts' | 'queue'

interface RightInspectorProps {
  tab: RightTab
  onTabChange: (tab: RightTab) => void
  recipe: GenerationRecipe
  library: Library
  queue: QueueView
  client: StudioIpc
  onChangeRecipe: (updater: (prev: GenerationRecipe) => GenerationRecipe) => void
  onRegisterInserter: (insertFn: (token: string) => void) => (() => void) | void
  onPauseQueue: () => void | Promise<void>
  onResumeQueue: () => void | Promise<void>
  onCancelQueueItem: (id: string) => void | Promise<void>
  onRetryQueueItem: (id: string) => void | Promise<void>
  onRemoveQueueItem: (id: string) => void | Promise<void>
  onClearFinishedQueue: () => void | Promise<void>
  onRefreshAccount: () => void | Promise<void>
}

export function RightInspector({
  tab,
  onTabChange,
  recipe,
  library,
  queue,
  client,
  onChangeRecipe,
  onRegisterInserter,
  onPauseQueue,
  onResumeQueue,
  onCancelQueueItem,
  onRetryQueueItem,
  onRemoveQueueItem,
  onClearFinishedQueue,
  onRefreshAccount,
}: RightInspectorProps) {
  const eff = computeEffectiveState(recipe)
  // The worker walks the recipe in order. XY can repeat an ID, and an old
  // archive can refer to deleted snippets that must still be detachable.
  const snippetsById = useMemo(() => new Map(library.snippets.items.map((s) => [s.id, s])), [library.snippets.items])
  const activeSnippets = recipe.snippetIds
    .map((id, index) => ({ id, index, snippet: snippetsById.get(id) }))
    .filter(({ snippet }) => snippet || library.snippets.status === 'ready')
  const queueCount = queue.activeCount === null ? (queue.status === 'failed' ? '读取失败' : '…')
    : queue.activeCount > 0 ? `${queue.activeCount}/${queue.rows.length}` : queue.rows.length

  function switchTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    let next: RightTab
    switch (event.key) {
      case 'Home': next = 'prompts'; break
      case 'End': next = 'queue'; break
      case 'ArrowLeft':
      case 'ArrowRight': next = tab === 'queue' ? 'prompts' : 'queue'; break
      default: return
    }
    event.preventDefault()
    onTabChange(next)
    event.currentTarget.querySelector<HTMLButtonElement>(`#studio-${next}-tab`)?.focus()
  }

  return (
    <aside className="right-inspector" aria-label="双语提示词、多角色舞台与队列">
      <div className="inspector-tabs" role="tablist" aria-label="右侧面板切换" onKeyDown={switchTab}>
        <button
          type="button"
          role="tab"
          id="studio-prompts-tab"
          aria-controls="studio-prompts-panel"
          tabIndex={tab === 'prompts' ? 0 : -1}
          aria-selected={tab === 'prompts'}
          className={tab === 'prompts' ? 'active' : ''}
          onClick={() => onTabChange('prompts')}
        >
          <PenLine /> 提示词与多角色
        </button>
        <button
          type="button"
          role="tab"
          id="studio-queue-tab"
          aria-controls="studio-queue-panel"
          tabIndex={tab === 'queue' ? 0 : -1}
          aria-selected={tab === 'queue'}
          className={tab === 'queue' ? 'active' : ''}
          onClick={() => onTabChange('queue')}
        >
          <ListOrdered /> 生成队列 <span className="inspector-queue-count"
            data-state={queue.status} title={queue.activeCount === null ? undefined : queue.activeCount ? '活跃任务数 / 总任务数' : '队列总任务数'}>
            ({queueCount})
          </span>
        </button>
      </div>

      <div className="right-tab-content" id="studio-prompts-panel" role="tabpanel"
        aria-labelledby="studio-prompts-tab" hidden={tab !== 'prompts'}>
        {tab === 'prompts' && <>
          <section className="panel-section base-prompts">
            {activeSnippets.length > 0 && (
              <div className="mounted-snippets-bar" role="group" aria-label="已挂载词条">
                <span className="mounted-label"><Bookmark /> 已挂载词条</span>
                {activeSnippets.map(({ id, index, snippet }) => (
                  <button
                    key={`${index}:${id}`}
                    type="button"
                    className={snippet ? 'chip-btn active' : 'chip-btn danger-chip'}
                    title={snippet ? `点击卸载：${snippet.text}` : '素材库中没有此词条，请卸载后再生成'}
                    onClick={() => onChangeRecipe((prev) => ({
                      ...prev,
                      snippetIds: prev.snippetIds.filter((_, i) => i !== index),
                    }))}
                  >
                    {snippet?.name ?? `缺失词条 #${index + 1} · 卸载`} <X />
                  </button>
                ))}
              </div>
            )}

            <PromptEditor
              id="base-positive-prompt"
              label="正向提示词 (Base Prompt)"
              shortLabel="正向提示词"
              rows={5}
              placeholder={'输入中英文标签，用英文逗号分隔。\n例如白发, 逆光, soft light'}
              value={recipe.prompt}
              model={recipe.model}
              furryMode={recipe.furryMode}
              tokenBudget={eff.tokenBudget}
              client={client}
              onChange={(val) => onChangeRecipe((prev) => ({ ...prev, prompt: val }))}
              onRegisterInserter={onRegisterInserter}
              actions={(readSelection) => (
                <div className="prompt-save-actions">
                  <button type="button" className="chip-btn" title="优先保存选中的文字，未选中时带入全部正向词"
                    onClick={() => library.editPreset(newPreset('artist', readSelection() || recipe.prompt))}>
                    <Palette /> 存为画师串
                  </button>
                  <button type="button" className="chip-btn" title="保存正反向原文，不含挂载词条和生成设置"
                    onClick={() => library.editPreset(newPreset('prompt', recipe.prompt, recipe.negativePrompt))}>
                    <Save /> 保存提示词组
                  </button>
                </div>
              )}
            />

            <PromptEditor
              id="base-negative-prompt"
              label="反向提示词 (Undesired Content)"
              shortLabel="反向提示词"
              rows={2}
              disabled={eff.effectiveMedium}
              disabledNote="草稿已保留，切回 High 或启用精准参考后生效。"
              placeholder="填写想排除的元素，与预设合并。"
              value={recipe.negativePrompt}
              model={recipe.model}
              furryMode={recipe.furryMode}
              client={client}
              onChange={(val) => onChangeRecipe((prev) => ({ ...prev, negativePrompt: val }))}
              onRegisterInserter={onRegisterInserter}
            />
            <details className="prompt-help">
              <summary>
                <Keyboard /> 标签与权重
                <span>⌘ / Ctrl + ↑ ↓</span>
                <ChevronDown />
              </summary>
              <dl>
                <dt>⌘ / Ctrl + ↑ ↓</dt><dd>增减标签权重 0.1</dd>
                <dt>同时按 Shift</dt><dd>每次微调 0.05</dd>
                <dt>Enter 或 Tab</dt><dd>选中高亮的补全词</dd>
                <dt>Esc</dt><dd>关闭补全列表</dd>
                <dt><code>__name__</code></dt><dd>引用通配符</dd>
                <dt><code>||a|b||</code></dt><dd>随机选择一项</dd>
              </dl>
            </details>
          </section>

          <CharacterStage
            recipe={recipe}
            client={client}
            onChangeRecipe={onChangeRecipe}
            library={library}
            onRegisterInserter={onRegisterInserter}
          />
        </>}
      </div>
      <div className="right-tab-content" id="studio-queue-panel" role="tabpanel"
        aria-labelledby="studio-queue-tab" hidden={tab !== 'queue'}>
        {tab === 'queue' && (
          <QueuePanel
            queue={queue}
            onPauseQueue={onPauseQueue}
            onResumeQueue={onResumeQueue}
            onCancelItem={onCancelQueueItem}
            onRetryItem={onRetryQueueItem}
            onRemoveItem={onRemoveQueueItem}
            onClearFinished={onClearFinishedQueue}
            onRefreshAccount={onRefreshAccount}
          />
        )}
      </div>
    </aside>
  )
}
