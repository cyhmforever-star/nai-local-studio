import { useMemo } from 'react'
import { Bookmark, ListOrdered, Palette, Save, Sparkles, X } from 'lucide-react'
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
  onPauseQueue: () => void
  onResumeQueue: () => void
  onCancelQueueItem: (id: string) => void
  onRetryQueueItem: (id: string) => void
  onRemoveQueueItem: (id: string) => void
  onClearFinishedQueue: () => void
  onRefreshAccount: () => void
  onOpenXyModal: () => void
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
  onOpenXyModal,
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

  return (
    <aside className="right-inspector" aria-label="双语提示词、多角色舞台与队列">
      <div className="inspector-tabs" role="tablist" aria-label="右侧面板切换">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'prompts'}
          className={tab === 'prompts' ? 'active' : ''}
          onClick={() => onTabChange('prompts')}
        >
          <Sparkles /> 提示词与多角色
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'queue'}
          className={tab === 'queue' ? 'active' : ''}
          onClick={() => onTabChange('queue')}
        >
          <ListOrdered /> 生成队列 ({queueCount})
        </button>
      </div>

      {tab === 'prompts' ? (
        <div className="right-tab-content">
          <section className="panel-section">
            {activeSnippets.length > 0 && (
              <div className="mounted-snippets-bar" role="group" aria-label="已挂载词条">
                <span className="mounted-label"><Bookmark /> 已挂载词条:</span>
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
              rows={4}
              placeholder="输入中文或英文标签，例如白发、逆光。支持 __通配符__ 和 ||a|b||。"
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
              disabledNote="V5 Medium 极速档位跳过反向词预设与自定义反向词（启用精准参考自动升格 High 后可生效）。"
              placeholder="想排除的元素，会与反向词预设合并。"
              value={recipe.negativePrompt}
              model={recipe.model}
              furryMode={recipe.furryMode}
              client={client}
              onChange={(val) => onChangeRecipe((prev) => ({ ...prev, negativePrompt: val }))}
              onRegisterInserter={onRegisterInserter}
            />
          </section>

          <CharacterStage
            recipe={recipe}
            client={client}
            onChangeRecipe={onChangeRecipe}
            library={library}
            onRegisterInserter={onRegisterInserter}
          />
        </div>
      ) : (
        <div className="right-tab-content">
          <QueuePanel
            queue={queue}
            onPauseQueue={onPauseQueue}
            onResumeQueue={onResumeQueue}
            onCancelItem={onCancelQueueItem}
            onRetryItem={onRetryQueueItem}
            onRemoveItem={onRemoveQueueItem}
            onClearFinished={onClearFinishedQueue}
            onRefreshAccount={onRefreshAccount}
            onOpenXyModal={onOpenXyModal}
          />
        </div>
      )}
    </aside>
  )
}
