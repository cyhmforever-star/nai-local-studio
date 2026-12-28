import type { CSSProperties } from 'react'
import { WandSparkles } from 'lucide-react'
import type { GenerationRecipe } from '../types/domain'
import { billedDimensions } from '../lib/billing'

export function CanvasGuide({ recipe, previewMode, hasToken, connected, onExample }: {
  recipe: GenerationRecipe
  previewMode: boolean
  hasToken: boolean
  connected: boolean
  onExample: () => void
}) {
  const { width, height } = billedDimensions(recipe)
  const needsToken = !previewMode && !hasToken && !connected
  const authored = !!(recipe.prompt || recipe.characters.length || recipe.snippetIds.length || recipe.img2img)
  return (
    <div className="empty-stage">
      <div className="aspect-guide" style={{ '--ratio': width / height } as CSSProperties} aria-hidden="true">
        <i /><i /><i /><i />
      </div>
      <div className="canvas-intro">
        <svg viewBox="0 0 192 132" fill="none" className="canvas-mark" aria-hidden="true">
          <defs>
            <linearGradient id="artboard" x1=".1" x2=".85" y2="1">
              <stop stopColor="#344f86" /><stop offset="1" stopColor="#192d56" />
            </linearGradient>
            <linearGradient id="ridge" x1="0" y1="0" x2=".8" y2="1">
              <stop stopColor="#9cdcff" /><stop offset="1" stopColor="#648bea" />
            </linearGradient>
          </defs>
          <g strokeWidth="1.5">
            <rect x="51" y="22" width="96" height="77" rx="13" transform="rotate(12 99 60)" fill="#15223c" stroke="#435f99" />
            <path d="m143 37-9 56a11 11 0 0 1-13 9l-64-9" stroke="#729de3" opacity=".65" />
            <g transform="rotate(-8 92 70)">
              <rect x="40" y="30" width="103" height="82" rx="13" fill="url(#artboard)" stroke="#83abff" />
              <rect x="47" y="37" width="89" height="68" rx="8" fill="#182847" stroke="#496ca5" />
              <circle cx="71" cy="57" r="10" fill="#ffcf86" />
              <path d="m48 90 23-15 13 8 25-28 26 31v11a7 7 0 0 1-7 7H55a7 7 0 0 1-7-7Z" fill="url(#ridge)" />
              <path d="m74 104 38-27 23 18v3q0 6-7 6Z" fill="#395db9" />
              <path d="m97 69 12-14 11 13-11-6-4 5-2-1Z" fill="#e3f2ff" />
              <path d="M59 46h.2m58 1h.2m-25 7h.2m-8 14h.2" stroke="#c3dcff" strokeLinecap="round" strokeWidth="2" />
            </g>
            <path d="M145 14q2 16 16 18-14 1-16 17-2-16-16-17 14-2 16-18Z" fill="#a9cdff" stroke="#14223c" />
            <path d="M28 58q1 9 9 10-8 1-9 10-1-9-9-10 8-1 9-10Z" fill="#7cafff" />
            <path d="M159 74v9m-5-4.5h10M53 17v8m-4-4h8" stroke="#7cafff" strokeLinecap="round" />
            <circle cx="39" cy="38" r="2.3" fill="#ffcf86" />
            <circle cx="165" cy="51" r="2" fill="#8ab3f0" />
          </g>
        </svg>
        <h2>{needsToken ? '连接 NovelAI 开始创作' : authored ? '等待生成画面' : '从一段提示词开始'}</h2>
        <p>{needsToken ? '在右上角设置中添加 API 令牌。'
          : !connected && !previewMode ? '请刷新账户，核对余额和免费电量。'
            : authored ? '核对下方费用后，点击生成。' : '在右侧描述画面，或拖入图片还原配方。'}</p>
        {!authored && !needsToken && (
          <button type="button" className="outline sm example-action" onClick={onExample}>
            <WandSparkles /> 填入示例提示词
          </button>
        )}
      </div>
    </div>
  )
}
