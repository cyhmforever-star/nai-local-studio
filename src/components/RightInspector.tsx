import { Bookmark, ListOrdered, Sparkles, X } from 'lucide-react'
import type { StudioIpc } from '../lib/ipc'
import { computeEffectiveState } from '../lib/recipe'
import type {
  CharacterPrompt,
  GenerationRecipe,
  Snippet,
} from '../types/domain'
import { CharacterStage } from './CharacterStage'
import { PromptEditor } from './PromptEditor'
import { QueuePanel, type QueueView } from './QueuePanel'

export type RightTab = 'prompts' | 'queue'

interface RightInspectorProps {
  tab: RightTab
  onTabChange: (tab: RightTab) => void
  recipe: GenerationRecipe
  snippets: Snippet[]
  queue: QueueView
  client: StudioIpc
  onChangeRecipe: (updater: (prev: GenerationRecipe) => GenerationRecipe) => void
  onSaveCharacterAsCard: (name: string, character: CharacterPrompt) => Promise<boolean>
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
  snippets,
  queue,
  client,
  onChangeRecipe,
  onSaveCharacterAsCard,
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
  const activeSnippets = snippets.filter((s) => recipe.snippetIds.includes(s.id))
  const activeQueueCount = queue.rows.filter((q) =>
    ['Running', 'Pending', 'Paused', 'MaybeProcessed'].includes(q.status),
  ).length
  const queueCount = activeQueueCount > 0 ? `${activeQueueCount}/${queue.rows.length}` : queue.rows.length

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
          <ListOrdered /> 生成队列 ({queue.status === 'ready' ? queueCount : queue.status === 'failed' ? '读取失败' : '…'})
        </button>
      </div>

      {tab === 'prompts' ? (
        <div className="right-tab-content">
          <section className="panel-section">
            {activeSnippets.length > 0 && (
              <div className="mounted-snippets-bar" aria-label="已挂载词条">
                <span className="mounted-label"><Bookmark /> 已挂载词条:</span>
                {activeSnippets.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className="chip-btn active"
                    title={`点击卸载: ${s.text}`}
                    onClick={() => onChangeRecipe((prev) => ({
                      ...prev,
                      snippetIds: prev.snippetIds.filter((id) => id !== s.id),
                    }))}
                  >
                    {s.name} <X />
                  </button>
                ))}
              </div>
            )}

            <PromptEditor
              id="base-positive-prompt"
              label="正向提示词 (Base Prompt)"
              rows={4}
              placeholder="输入英文 Danbooru 标签或中文别名（如：白发、景深、逆光）触发补全；支持 __wildcard__ 与 ||a|b||"
              value={recipe.prompt}
              model={recipe.model}
              furryMode={recipe.furryMode}
              tokenBudget={eff.tokenBudget}
              client={client}
              onChange={(val) => onChangeRecipe((prev) => ({ ...prev, prompt: val }))}
              onRegisterInserter={onRegisterInserter}
            />

            <PromptEditor
              id="base-negative-prompt"
              label="反向提示词 (Undesired Content)"
              rows={2}
              disabled={eff.effectiveMedium}
              disabledNote="V5 Medium 极速档位跳过反向词预设与自定义反向词（启用精准参考自动升格 High 后可生效）。"
              placeholder="需要排除的元素标签（与左侧反向词预设自动拼装）"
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
            onSaveCharacterAsCard={onSaveCharacterAsCard}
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
