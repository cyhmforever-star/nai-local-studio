import { useState, type UIEvent } from 'react'
import { Box, Check, Image, Layers, SlidersHorizontal, Sparkles } from 'lucide-react'
import type { Library } from '../lib/useLibrary'
import {
  computeEffectiveState, createDefaultRecipe, isV5FullFamily, isV5Model, maxSamplesForPixels,
  MODEL_OPTIONS, type EffectiveRecipeState,
} from '../lib/recipe'
import type { CharacterCard, EffortMode, GenerationRecipe, ModelId, TextPreset } from '../types/domain'
import { LibraryPanel } from './LibraryPanel'
import { ReferenceSettings } from './ReferenceSettings'
import { SamplingSettings } from './SamplingSettings'

export interface LeftInspectorProps {
  recipe: GenerationRecipe
  restoreRevision: { current: number }
  library: Library
  onChangeRecipe: (updater: (prev: GenerationRecipe) => GenerationRecipe) => void
  onReferencesReading: (pending: boolean) => void
  onUploadBase: (file: File) => Promise<void>
  onPrepareVibeFromImage: (file: File) => Promise<void>
  onImportVibeFile: (file: File) => Promise<void>
  onExportVibes: (includeSources: boolean) => Promise<void>
  onInsertPromptToken: (token: string) => void
  onApplyPreset: (preset: TextPreset, target?: number) => void
  onApplyCharacterCard: (card: CharacterCard) => void
}

export interface ParameterControls extends Pick<LeftInspectorProps, 'recipe' | 'onChangeRecipe' | 'restoreRevision'> {
  eff: EffectiveRecipeState
  sampleLimit: number
  invalidSamples: boolean
}

const jumps = [
  { id: 'studio-parameters', Icon: SlidersHorizontal, label: '参数', name: '参数与参考' },
  { id: 'studio-references', Icon: Image, label: '底图与参考' },
  { id: 'studio-library', Icon: Layers, label: '素材库' },
]

export function LeftInspector({
  recipe,
  restoreRevision,
  library,
  onChangeRecipe,
  onUploadBase,
  onReferencesReading,
  onPrepareVibeFromImage,
  onImportVibeFile,
  onExportVibes,
  onInsertPromptToken,
  onApplyPreset,
  onApplyCharacterCard,
}: LeftInspectorProps) {
  const [activeSection, setActiveSection] = useState(jumps[0].id)
  const eff = computeEffectiveState(recipe)
  const sampleLimit = maxSamplesForPixels(eff.pixels)
  const controls: ParameterControls = {
    recipe, onChangeRecipe, eff, sampleLimit, restoreRevision,
    invalidSamples: !Number.isInteger(recipe.nSamples) || recipe.nSamples > sampleLimit || recipe.nSamples < 1,
  }
  const v5FullSelected = isV5FullFamily(recipe.model)
  const selectedModel = v5FullSelected ? 'nai-diffusion-5-full' : recipe.model

  function selectModelFamily(target: ModelId) {
    if (target === selectedModel) return
    onChangeRecipe((prev) => {
      const nextV5 = isV5Model(target)
      const useDefaultScale = prev.scale === createDefaultRecipe(prev.model).scale
      const effort = prev.model === 'nai-diffusion-5-full-medium' ? 'medium' : prev.effort
      let enabledCount = 0
      const characters = nextV5
        ? prev.characters
        : prev.characters.map((ch) => {
          if (!ch.enabled) return ch
          enabledCount += 1
          return enabledCount <= 6 ? ch : { ...ch, enabled: false }
        })
      // GenerationPlan resolves unavailable presets and ignores V5-only
      // switches. Keep authored choices when temporarily comparing models.
      return {
        ...prev,
        model: target === 'nai-diffusion-5-full' && effort === 'medium'
          ? 'nai-diffusion-5-full-medium'
          : target,
        effort,
        scale: useDefaultScale ? createDefaultRecipe(target).scale : prev.scale,
        characters,
      }
    })
  }

  function selectEffort(mode: EffortMode) {
    onChangeRecipe((prev) => ({
      ...prev,
      effort: mode,
      model: mode === 'medium' ? 'nai-diffusion-5-full-medium' : 'nai-diffusion-5-full',
    }))
  }

  function jumpTo(id: string) {
    const section = document.getElementById(id)
    section?.scrollIntoView?.({ block: 'start' })
    section?.focus({ preventScroll: true })
    setActiveSection(id)
  }

  function trackSection(event: UIEvent<HTMLElement>) {
    const nav = event.currentTarget.querySelector('.inspector-jumps')
    if (!nav) return
    const top = nav.getBoundingClientRect().bottom + 2
    let active = jumps[0].id
    for (const { id } of jumps) {
      const section = document.getElementById(id)
      if (section && section.getBoundingClientRect().top <= top) active = id
    }
    setActiveSection(active)
  }

  return (
    <aside className="left-inspector" aria-label="生成参数与参考控制" onScroll={trackSection}>
      <nav className="inspector-jumps" aria-label="工作台快捷导航">
        {jumps.map(({ id, Icon, label, name }) => (
          <button
            key={id}
            type="button"
            aria-label={name}
            aria-controls={id}
            aria-current={activeSection === id ? 'location' : undefined}
            onClick={() => jumpTo(id)}
          >
            <Icon /> {label}
          </button>
        ))}
      </nav>
      <section className="panel-section parameter-section" id="studio-parameters" tabIndex={-1}>
        <div className="section-header">
          <h3><Box /> 生成模型</h3>
          <span className="parameter-caption">{eff.tokenBudget.toLocaleString('en-US')} tokens</span>
        </div>
        <div className="model-grid" role="group" aria-label="模型家族">
          {MODEL_OPTIONS.map((opt) => {
            const selected = selectedModel === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                title={opt.subtitle}
                aria-pressed={selected}
                onClick={() => selectModelFamily(opt.id)}
              >
                {opt.label.replace('NAI Diffusion ', '')}
                {selected && <Check />}
              </button>
            )
          })}
        </div>
        {!eff.effectiveV5 && recipe.characters.length > eff.maxCharacters && (
          <p className="subtle-note" role="status">
            V4.5 最多同时启用 {eff.maxCharacters} 名角色。其余角色仍保留在右侧，可调整启用状态。
          </p>
        )}
        {v5FullSelected && (
          <>
            <div className="effort-choices" role="group" aria-label="V5 Effort Mode">
              <span>算力</span>
              <button
                type="button"
                aria-label="Medium (14步极速)"
                aria-pressed={eff.requestedMedium}
                onClick={() => selectEffort('medium')}
              >
                Medium · 14 步
              </button>
              <button
                type="button"
                aria-label="High (标准高精)"
                aria-pressed={!eff.requestedMedium}
                onClick={() => selectEffort('high')}
              >
                High · 高精
              </button>
            </div>
            {eff.promotedToHigh && (
              <div className="inline-banner gold" role="status">
                <Sparkles />
                <span>精准参考使本次生成自动升格为 <b>V5 High Effort</b>，按 {eff.effectiveSteps} 步预估。
                  {recipe.steps === 14 && '若需 14 步，请直接选择 High。'}
                </span>
              </div>
            )}
            {eff.effectiveMedium && (
              <p className="subtle-note">固定 14 步与 Euler A，跳过反向词和 CFG Rescale。</p>
            )}
          </>
        )}
      </section>
      <SamplingSettings {...controls} />
      <ReferenceSettings
        {...controls}
        library={library}
        onUploadBase={onUploadBase}
        onReferencesReading={onReferencesReading}
        onPrepareVibeFromImage={onPrepareVibeFromImage}
        onImportVibeFile={onImportVibeFile}
        onExportVibes={onExportVibes}
      />
      <div className="parameter-library-anchor">
        <LibraryPanel
          recipe={recipe}
          library={library}
          onToggleSnippetId={(id) => onChangeRecipe((prev) => ({
            ...prev,
            snippetIds: prev.snippetIds.includes(id)
              ? prev.snippetIds.filter((s) => s !== id)
              : [...prev.snippetIds, id],
          }))}
          onInsertPromptToken={onInsertPromptToken}
          onApplyPreset={onApplyPreset}
          onApplyCharacterCard={onApplyCharacterCard}
        />
      </div>
    </aside>
  )
}
