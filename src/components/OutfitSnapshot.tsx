import { Shirt, X } from 'lucide-react'
import type { Outfit } from '../types/domain'

interface OutfitSnapshotProps {
  outfit: Outfit
  index: number
  medium: boolean
  onRemove?: () => void
}

export function OutfitSnapshot({ outfit, index, medium, onRemove }: OutfitSnapshotProps) {
  return (
    <div className="outfit-snapshot" id={onRemove ? `outfit-${index}` : undefined}
      role="group" aria-label={`角色 #${index + 1} ${onRemove ? '当前穿搭' : '归档穿搭'}`}>
      <div className="section-header">
        <strong><Shirt /> <span>{outfit.name}</span></strong>
        {onRemove && (
          <button type="button" className="chip-btn" aria-label={`角色 #${index + 1} 移除穿搭`}
            onClick={onRemove}><X /> 移除穿搭</button>
        )}
      </div>
      <p>{outfit.prompt}</p>
      {outfit.negativePrompt && (
        <p className="subtle-note">反向{medium ? '（Medium 暂停）' : ''}：{outfit.negativePrompt}</p>
      )}
    </div>
  )
}
