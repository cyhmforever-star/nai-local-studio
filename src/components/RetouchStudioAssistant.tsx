import { useLayoutEffect, useRef } from 'react'
import {
  ArrowRight, CheckCircle2, ChevronRight, Loader2, MessageSquareText, ScanEye,
  Send, ShieldCheck, SlidersHorizontal, Sparkles, Square,
} from 'lucide-react'
import type { RetouchAssistant } from '../lib/useRetouchAssistant'
import { isLocal, usesGeneration } from '../lib/useRetouchDraft'
import type { AssistantPlan, Region } from '../types/retouch'
import { emotionLabel, tools } from './RetouchStudioTools'

const modes = [
  ['direct', '直接给方案', '准备一套可以核对的微调方案。'],
  ['options', '给出备选', '请助手比较两到三种改法并推荐一种。'],
  ['discuss', '继续讨论', '保留当前要求，先讨论不确定的细节。'],
] as const

function Plan({ plan, region, selected, onPick, onUseRegion }: {
  plan: AssistantPlan
  region: Region | null
  selected: boolean
  onPick: () => void
  onUseRegion: (region: Region) => void
}) {
  const local = isLocal(plan.tool)
  return (
    <div className="rt-idea">
      <button type="button" className="rt-plan" aria-pressed={selected} onClick={onPick}
        data-help="把这套改法填入工具栏，核对后由你决定是否出图。">
        <strong>{selected && <CheckCircle2 />}{plan.title}
          {plan.recommended && <span className="status-tag mint">推荐</span>}
        </strong>
        <span>{plan.description}</span>
        <small>{plan.tool === 'lineArt' && plan.sketch != null ? plan.sketch ? '草图' : '线稿' : tools[plan.tool].name}
          {' · '}{local ? (region ? '有建议选区' : '请手动确认选区') : '影响整图'}
          {usesGeneration(plan.tool) && ' · 幅度 ' + plan.strength.toFixed(2)}
          {plan.tool === 'variation' && plan.count != null && ' · ' + plan.count + ' 张'}
          {plan.tool === 'emotion' && plan.emotion && ' · ' + emotionLabel(plan.emotion)}
          {(plan.tool === 'emotion' || plan.tool === 'colorize') && plan.defry != null && ' · 等级 ' + plan.defry}
        </small>
      </button>
      {selected && local && region && (
        <button type="button" className="text-button" data-help="用助手建议替换选框，保留手绘和保护笔。"
          onClick={() => onUseRegion(region)}>套用建议范围</button>
      )}
      {(plan.prompt || plan.negativePrompt) && (
        <details className="rt-plan-prompt">
          <summary data-help="展开或收起方案中拟使用的提示词。">查看提示词</summary>
          {plan.prompt && <p>{plan.prompt}</p>}
          {plan.negativePrompt && <p>反向词 · {plan.negativePrompt}</p>}
        </details>
      )}
    </div>
  )
}

function Consent({ assistant, onTools, preview }: {
  assistant: RetouchAssistant
  onTools: () => void
  preview: boolean
}) {
  return (
    <section className="rt-consent rt-scroll" tabIndex={0} aria-label="启用修图助手">
      <h3><ScanEye /> 先看看这张图</h3>
      <p>Antigravity 可以结合画面提建议，你也可以用中文说想改哪里、保留什么。</p>
      {preview && <p className="inline-banner muted">当前为浏览器预览，使用模拟助手和示例选区。</p>}
      <div className="rt-disclosure">
        <h4><ShieldCheck /> 启用前请确认</h4>
        <p>桌面端通过官方 agy 向 Google 发送这张图的可见副本和完整生成参数，包括提示词与角色位置。参考图、底图和 Vibe 只描述设置。</p>
        <p>无法保证只用 Google 订阅额度。开启超额使用可能扣 AI 积分。无法确认已禁用全部扩展。请先检查官方额度、扩展授权与自动执行设置。</p>
        <p>本次运行中，主动打开作品微调时会自动分析。可随时关闭。出图需单独提交给 NovelAI。</p>
      </div>
      <button type="button" className="primary" onClick={assistant.analyze}
        data-help={preview ? '用模拟助手演示分析和建议，关闭页面后清空。' : '同意本次运行中启用 agy，并开始分析当前作品。'}>
        <Sparkles />同意并分析这张图
      </button>
      <button type="button" className="outline" onClick={onTools} data-help="跳过助手，直接在本机选区和填写参数。">
        <SlidersHorizontal />只用手动工具
      </button>
    </section>
  )
}

export function RetouchStudioAssistant({ assistant, applied, onApply, onTools, preview }: {
  assistant: RetouchAssistant
  applied: AssistantPlan | null
  onApply: (plan: AssistantPlan, region: Region | null) => void
  onTools: () => void
  preview: boolean
}) {
  const { busy, turns, ready, choice, idea } = assistant
  const latest = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    latest.current?.scrollIntoView?.({ block: 'start' })
  }, [turns])
  if (!assistant.enabled) return <Consent assistant={assistant} onTools={onTools} preview={preview} />

  return (
    <section className="rt-chat" aria-label="中文修图助手">
      <header className="rt-row">
        <h3><MessageSquareText />{preview ? '模拟助手' : 'Antigravity'}</h3>
        <button type="button" className="ghost-btn" data-help="结束当前会话，并关闭本次运行中的自动看图。"
          onClick={() => assistant.cancel(true)}>关闭助手</button>
      </header>
      <div className="rt-turns rt-scroll" tabIndex={0} role="log" aria-label="讨论记录">
        {turns.map(({ message, reply }, index) => (
          <article key={reply.requestId} ref={index === turns.length - 1 ? latest : null}>
            {message && <p className="rt-user">{message}</p>}
            <p className="rt-message">{reply.message}</p>
            {!!reply.plans.length && (
              <div className="rt-plans" role="group" aria-label={'第 ' + (index + 1) + ' 轮方案'}>
                {reply.plans.map((plan, i) => {
                  const region = plan.region ?? (plan.recommended || reply.plans.length === 1 ? reply.region : null)
                  return <Plan key={i} plan={plan} region={region} selected={plan === applied}
                    onPick={() => onApply(plan, region)} onUseRegion={assistant.useRegion} />
                })}
              </div>
            )}
          </article>
        ))}
        {assistant.error && <p className="inline-banner danger" role="alert">{assistant.error}</p>}
        {!busy && !ready && (
          <>
            <p className="subtle-note">重新分析会建立新会话。已有图片、编辑草稿和选区会保留。</p>
            <button type="button" className="outline sm" data-help="重新发送这张图和生成参数，开始新的 agy 会话。"
              onClick={assistant.analyze}>重新分析</button>
          </>
        )}
      </div>
      <div className="rt-composer">
        {busy && (
          <div className="rt-row" role="status">
            <span><Loader2 className="spin" />{busy === 'analyze' ? '正在分析画面…' : busy === 'locate' ? '正在识别选区…' : '正在准备建议…'}</span>
            <button type="button" className="chip-btn" data-help="停止助手请求并结束本图会话，保留当前编辑。"
              onClick={() => assistant.cancel()}><Square />停止</button>
          </div>
        )}
        <div className="rt-options" role="group" aria-label="助手回复方式">
          {modes.map(([mode, label, help]) => (
            <button type="button" key={mode} data-help={help} aria-pressed={choice === mode}
              onClick={() => assistant.setChoice(mode)}>{label}</button>
          ))}
        </div>
        <div className="rt-input">
          <textarea aria-label="我的想法" placeholder="例如，笑得自然一点，发型和背景别动" value={idea} rows={2}
            onChange={(e) => assistant.setIdea(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && !e.repeat) {
                e.preventDefault()
                assistant.discuss()
              }
            }} />
          <button type="button" className="icon-button" aria-label="发送给助手" disabled={!ready || !!busy || !idea.trim()}
            data-help="把要求和当前选区范围交给助手讨论，可用 ⌘ 或 Ctrl 加回车发送。"
            onClick={assistant.discuss}><Send /></button>
        </div>
        <div className="rt-row">
          <span className="muted-caption">{preview ? '示意回复与选区' : '使用 Google 账号额度'}</span>
          <button type="button" className={applied ? 'primary' : 'text-button'} onClick={onTools}
            data-help="核对微调工具、提示词和 Anlas 预估，尚未提交出图。">
            {applied ? '核对选中方案' : '手动调整'}{applied ? <ArrowRight /> : <ChevronRight />}
          </button>
        </div>
      </div>
    </section>
  )
}
