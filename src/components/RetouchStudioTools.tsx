import { useState } from 'react'
import {
  ArrowUpRight, BatteryCharging, Brush, ChevronDown, ChevronRight, Coins, CopyPlus, Eraser, Focus, ImageUpscale,
  Loader2, Palette, PencilLine, Scissors, ShieldCheck, ShieldOff, Smile, Sparkles, WandSparkles,
} from 'lucide-react'
import { formatCount, freeGenerationCount } from '../lib/billing'
import { isLocal, usesGeneration, type RetouchEditor } from '../lib/useRetouchDraft'
import type { useRetouchSubmission } from '../lib/useRetouchSubmission'
import type { ArchiveEntry } from '../types/domain'
import type { RetouchDraft, RetouchTool } from '../types/retouch'
import { CostBreakdown } from './CostBreakdown'
import { ParameterSlider } from './ParameterSlider'
import { StudioDialog } from './StudioDialog'

export const tools = {
  inpaint: { name: '局部重绘', icon: Brush, help: '重绘选中部位，保留选区外的原始像素。' },
  focus: { name: '聚焦重绘', icon: Focus, help: '放大小区域来精修，完成后贴回原位。放大框与修改范围分别显示。' },
  emotion: { name: '表情调整', icon: Smile, help: '按情绪调整人物表情，可能改变脸部以外的内容。' },
  cleanup: { name: '杂物清理', icon: Eraser, help: '清理杂物、文字和视觉干扰，也可能改变其他细节。' },
  enhance: { name: '画面增强', icon: WandSparkles, help: '重新绘制整张图的光影、色彩和细节，变化幅度越小越接近起点。' },
  variation: { name: '相似变体', icon: CopyPlus, help: '一次生成几张相似的图，可从任意一张继续微调。' },
  upscale: { name: '高清放大', icon: ImageUpscale, help: '通过独立放大工具提高分辨率，尽量保留原来的画面内容。' },
  background: { name: '背景移除', icon: Scissors, help: '分离透明背景的主体。所有实际返回的结果都可以在历史中比较。' },
  lineArt: { name: '线稿与草图', icon: PencilLine, help: '提取清晰线稿或更松散的草图，每次选择一种输出。' },
  colorize: { name: '自动上色', icon: Palette, help: '为线稿上色，或用颜色描述调整已有的配色。' },
} satisfies Record<RetouchTool, { name: string, icon: typeof Brush, help: string }>

export function actionName(draft: Pick<RetouchDraft, 'tool' | 'sketch'>) {
  if (draft.tool === 'lineArt') return draft.sketch ? '草图' : '线稿'
  return tools[draft.tool].name
}

const groups = [
  { name: '局部与人物', items: ['inpaint', 'focus', 'emotion', 'cleanup'] },
  { name: '整体与输出', items: ['enhance', 'variation', 'upscale'] },
  { name: '背景与绘画', items: ['background', 'lineArt', 'colorize'] },
] as const

const emotions = {
  neutral: '平静', happy: '开心', sad: '难过', angry: '生气', scared: '害怕',
  surprised: '惊讶', embarrassed: '害羞', excited: '兴奋', smug: '得意', confused: '困惑',
}

export function emotionLabel(value: string) {
  return emotions[value as keyof typeof emotions] ?? value
}

function ToolPicker({ active, onPick }: { active: RetouchTool, onPick: (tool: RetouchTool) => void }) {
  const [expanded, setExpanded] = useState(false)
  const quick: RetouchTool[] = ['inpaint', 'focus', 'enhance']
  if (!quick.includes(active)) quick[1] = active

  function button(tool: RetouchTool) {
    const { name, icon: Icon, help } = tools[tool]
    return (
      <button type="button" key={tool} data-help={help} aria-pressed={tool === active}
        onClick={() => { onPick(tool); setExpanded(false) }}>
        <Icon />{name}
      </button>
    )
  }
  return (
    <section className="rt-toolbox" aria-label="微调工具箱">
      <div className="section-header">
        <h3>选择工具</h3>
        <button type="button" className="text-button" aria-expanded={expanded}
          data-help={expanded ? '收起工具箱，保留常用工具和当前选择。' : '按用途查看全部十项微调工具。'}
          onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '全部工具'}<ChevronDown />
        </button>
      </div>
      {expanded ? groups.map((group) => (
        <div key={group.name} role="group" aria-label={group.name}>
          <p className="muted-caption">{group.name}</p>
          <div className="rt-options">{group.items.map(button)}</div>
        </div>
      )) : <div className="rt-options rt-quick">{quick.map(button)}</div>}
    </section>
  )
}

function GenerationOptions({ editor, image }: { editor: RetouchEditor, image: ArchiveEntry }) {
  const { fields, update, draft, seedInvalid } = editor
  const local = isLocal(fields.tool)
  return (
    <>
      {local && image.model === 'nai-diffusion-5-curated' &&
        <p className="inline-banner gold">本次局部重绘使用 V4.5 Curated，画风可能有变化。</p>}
      {fields.tool === 'variation' && (
        <label className="rt-row">同组张数
          <select value={fields.count} onChange={(e) => update({ count: Number(e.target.value) })}>
            {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} 张</option>)}
          </select>
        </label>
      )}
      <ParameterSlider id="rt-strength" label="变化幅度" min={0.01} max={local ? 1 : 0.99}
        step={0.01} value={draft.strength} onChange={editor.strength} />
      <label className="rt-field">正向词
        <textarea rows={3} spellCheck={false} value={fields.prompt} placeholder="想保留或加入的内容"
          onChange={(e) => update({ prompt: e.target.value })} />
      </label>
      {image.model === 'nai-diffusion-5-full-medium' ?
        <p className="subtle-note">V5 Full Medium 使用固定的反向词设置。</p> :
        <label className="rt-field">反向词
          <textarea rows={2} spellCheck={false} value={fields.negativePrompt} placeholder="希望避免的内容"
            onChange={(e) => update({ negativePrompt: e.target.value })} />
        </label>}
      <div className="rt-row">
        <label htmlFor="rt-seed">种子</label>
        <input id="rt-seed" inputMode="numeric" className="mono-input" placeholder="留空随机" value={fields.seed}
          aria-invalid={seedInvalid} onChange={(e) => update({ seed: e.target.value })} />
        <button type="button" className="chip-btn" data-help="把本次种子设为修改起点的种子。"
          disabled={image.seed == null} onClick={() => update({ seed: String(image.seed) })}>沿用起点</button>
      </div>
    </>
  )
}

function DirectorOptions({ editor }: { editor: RetouchEditor }) {
  const { fields, update } = editor
  switch (fields.tool) {
    case 'emotion':
      return (
        <>
          <label className="rt-row">情绪
            <select value={fields.emotion} onChange={(e) => update({ emotion: e.target.value })}>
              {Object.entries(emotions).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
          </label>
          <ParameterSlider id="rt-emotion-level" label="表情等级" min={0} max={5} step={1} precision={0}
            value={fields.emotionLevel} onChange={(emotionLevel) => update({ emotionLevel })} />
          <label className="rt-field">表情描述
            <textarea rows={2} value={fields.emotionPrompt} placeholder="例如 closed mouth, light smile"
              onChange={(e) => update({ emotionPrompt: e.target.value })} />
          </label>
        </>
      )
    case 'colorize':
      return (
        <>
          <label className="rt-field">配色描述
            <textarea rows={3} value={fields.colorPrompt} placeholder="例如 warm colors, blue eyes"
              onChange={(e) => update({ colorPrompt: e.target.value })} />
          </label>
          <ParameterSlider id="rt-color-level" label="去浓色等级" min={0} max={5} step={1} precision={0}
            value={fields.colorLevel} onChange={(colorLevel) => update({ colorLevel })} />
        </>
      )
    case 'lineArt':
      return (
        <div className="rt-options" role="group" aria-label="绘画输出">
          <button type="button" aria-pressed={!fields.sketch} data-help="生成轮廓清晰的线稿。"
            onClick={() => update({ sketch: false })}>线稿</button>
          <button type="button" aria-pressed={fields.sketch} data-help="生成线条较松散的草图。"
            onClick={() => update({ sketch: true })}>草图</button>
        </div>
      )
    default: return null
  }
}

export function RetouchStudioTools({ image, editor }: { image: ArchiveEntry, editor: RetouchEditor }) {
  const { fields, update, hasArea } = editor
  const { tool } = fields
  const local = isLocal(tool)
  const warn = hasArea || tool === 'emotion' || tool === 'cleanup'
  return (
    <div className="rt-tool-settings rt-scroll" role="region" aria-label="微调参数" tabIndex={0}>
      <ToolPicker active={tool} onPick={(tool) => update({ tool })} />
      <p className="subtle-note">{tools[tool].help}</p>
      {local ? (
        <div className="rt-protection">
          <label className="checkbox-row">
            <input type="checkbox" checked={fields.blend} onChange={(e) => update({ blend: e.target.checked })} />
            自然融合
          </label>
          <p className={fields.blend ? 'rt-amber' : 'subtle-note'}>
            {fields.blend ? '允许向外过渡，请检查额外影响的范围。保护笔涂过的位置保持不变。'
              : '严格保护已开启，选区外的像素保持不变。'}
          </p>
        </div>
      ) : warn && (
        <div className="rt-protection">
          <p className="rt-amber">此工具会处理整图，选区和保护笔不生效。</p>
          <button type="button" className="text-button" data-help="改用局部重绘，并恢复当前选区和保护笔。"
            onClick={() => update({ tool: 'inpaint' })}>只改局部 <ArrowUpRight /></button>
        </div>
      )}
      {usesGeneration(tool) ? <GenerationOptions image={image} editor={editor} /> : <DirectorOptions editor={editor} />}
      {tool === 'upscale' && <p>分辨率 ×{editor.draft.scale}，实际尺寸以返回结果为准。</p>}
    </div>
  )
}

export function RetouchSubmit({ editor, submission, guardrail, preview }: {
  editor: RetouchEditor
  submission: ReturnType<typeof useRetouchSubmission>
  guardrail: boolean
  preview: boolean
}) {
  const [details, setDetails] = useState(false)
  const { estimate, quoteError, retry, disabled, submit, busy, error } = submission
  const { draft, issue } = editor
  const freeCount = freeGenerationCount(estimate)
  const paid = editor.billingMode === 'paid'
  const paidChoiceRequired = !preview && !paid && !!estimate && estimate.totalAnlas > 0
  const detail = isLocal(draft.tool) ? draft.blend ? '允许向外融合' : '严格保护' : '整图'
  const summary = actionName(draft) + ' · ' + detail + (draft.count > 1 ? ' · ' + draft.count + ' 张' : '')
  return (
    <footer className="rt-submit" aria-label="微调出图">
      {error && <p role="alert" className="danger-text">{error}</p>}
      {issue ? <p className="subtle-note" role="status">{issue}</p> : quoteError ? (
        <div className="rt-row">
          <p className="danger-text" role="alert">{quoteError}</p>
          <button type="button" className="chip-btn" data-help="重新计算本次费用，不提交出图。"
            onClick={retry}>重新预估</button>
        </div>
      ) : (
        <div className="rt-row" aria-live="polite">
          <strong className={freeCount ? 'rt-free' : 'rt-amber'}>
            {freeCount ? <BatteryCharging /> : <Coins />}
            {!estimate ? '正在预估…' : freeCount && estimate.totalAnlas > 0
              ? `免费电量 ${freeCount} 次 + 预计 ${formatCount(estimate.totalAnlas)} Anlas`
              : freeCount ? `预计使用免费电量 ${freeCount} 次 · 0 Anlas`
                : '预计 ' + formatCount(estimate.totalAnlas) + ' Anlas'}
          </strong>
          <button type="button" className="text-button" data-help="核对修改范围和预估的 Anlas 明细。"
            disabled={!estimate} onClick={() => setDetails(true)}>费用明细 <ChevronRight /></button>
        </div>
      )}
      <p className={guardrail ? 'muted-caption' : 'rt-amber'}>
        {guardrail ? <ShieldCheck /> : <ShieldOff />}{summary} · {guardrail ? '扣费保护已开' : '提交即执行'}
      </p>
      <fieldset className="rt-billing-choice" disabled={busy}>
        <legend>计费方式</legend>
        <label className="checkbox-row">
          <input type="radio" name="retouch-billing" checked={!paid}
            onChange={() => editor.setBillingMode('free')} />
          优先使用免费电量
        </label>
        <label className="checkbox-row">
          <input type="radio" name="retouch-billing" checked={paid}
            onChange={() => editor.setBillingMode('paid')} />
          手动使用付费点数
        </label>
      </fieldset>
      {!paidChoiceRequired && paid && <p className="subtle-note">已选择付费点数，提交前仍会显示 Anlas 明细。</p>}
      {paidChoiceRequired && <p className="rt-amber" role="status">本次仍有付费项目，请手动选择付费点数后再提交。</p>}
      <button type="button" className="primary" disabled={disabled || paidChoiceRequired} aria-haspopup={guardrail ? 'dialog' : undefined}
        data-help={preview ? '预览模式只模拟提交和生成，不会访问真实服务。'
          : '将本次微调加入 NovelAI 队列，收到的图片只进入微调历史。'}
        onClick={(e) => { if (e.detail < 2) void submit() }}>
        {busy ? <Loader2 className="spin" /> : <Sparkles />}
        {busy ? '提交中…' : '提交微调 / 加入队列'}
      </button>
      {details && (
        <StudioDialog title="微调费用明细" id="rt-estimate-title" className="rt-price-dialog" onClose={() => setDetails(false)}>
          <div className="dialog-scroll">
            <strong>{summary}</strong>
            {estimate ? <CostBreakdown estimate={estimate} /> : <p>{issue || quoteError || '重新预估中…'}</p>}
            <p className="subtle-note">免费电量只减免符合 Opus 条件的基础生成费，其他项目继续使用 Anlas。实际扣费和返回数量以 NovelAI 为准。Antigravity 的额度另计。</p>
            <p className="subtle-note">收到的结果保存在微调历史中，选中满意的版本后可加入主图库。</p>
          </div>
        </StudioDialog>
      )}
    </footer>
  )
}
