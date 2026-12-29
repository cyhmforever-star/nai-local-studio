import { useState } from 'react'
import { PenLine, X } from 'lucide-react'
import { computeEffectiveState } from '../lib/recipe'
import type { Library } from '../lib/useLibrary'
import type { GenerationRecipe } from '../types/domain'
import { LibraryDialog } from './LibraryDialog'

interface AppliedPromptProps {
  recipe: GenerationRecipe
  library: Library
  onChangeRecipe: (updater: (prev: GenerationRecipe) => GenerationRecipe) => void
}

/** A group copies both text fields. Never overwrite its source or clear later edits. */
export function AppliedPrompt({ recipe, library, onChangeRecipe }: AppliedPromptProps) {
  const [clearing, setClearing] = useState<GenerationRecipe | null>(null)
  const source = recipe.promptGroup
  if (!source) return null
  const medium = computeEffectiveState(recipe).effectiveMedium
  function edit() {
    const id = recipe.prompt || medium ? 'base-positive-prompt' : 'base-negative-prompt'
    const input = document.getElementById(id)
    input?.focus({ preventScroll: true })
    input?.scrollIntoView?.({ block: 'nearest' })
    if (medium && !recipe.prompt) library.notify('反向词已保留，切回 High 后可以编辑。')
  }

  return (
    <div className="active-recipe-row">
      <span className="active-recipe-label">提示词组</span>
      <div className="active-recipe-items">
        <span className="active-item">
          <button type="button" className="active-item-edit" aria-label={`编辑当前提示词组 ${source.name}`}
            data-help="定位到当前提示词。修改原文后，组名会消失，素材库保留原件。" onClick={edit}>
            <span className="active-item-name">{source.name}</span><PenLine />
          </button>
          <button type="button" className="active-item-remove" aria-label={`移除当前提示词组 ${source.name}`}
            data-help="确认后清空当前正反向提示词，保留素材库里的提示词组" onClick={() => setClearing(recipe)}>
            <X />
          </button>
        </span>
      </div>
      {clearing && (
        <LibraryDialog title="移除当前提示词组？" confirm="清空两栏" destructive
          valid={clearing === recipe} error={clearing !== recipe ? '配方已变化，请取消后重新核对。' : undefined}
          onCancel={() => setClearing(null)}
          onConfirm={() => {
            onChangeRecipe(prev => prev === clearing ? { ...prev, prompt: '', negativePrompt: '', promptGroup: undefined } : prev)
            setClearing(null)
          }}>
          <p>清空「{source.name}」带入的正向词和反向词{medium && '（包括 Medium 暂停的反向词）'}。保留词条挂载、角色、生成参数和库中原件。</p>
        </LibraryDialog>
      )}
    </div>
  )
}
