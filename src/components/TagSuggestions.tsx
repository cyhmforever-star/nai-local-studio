import { useLayoutEffect, useRef } from 'react'
import { formatPostCount } from '../lib/recipe'
import type { TagSuggestion } from '../types/domain'

interface TagSuggestionsProps {
  id: string
  label: string
  items: TagSuggestion[]
  activeIndex: number
  onPick: (item: TagSuggestion) => void
}

export function TagSuggestions({ id, label, items, activeIndex, onPick }: TagSuggestionsProps) {
  const menuRef = useRef<HTMLUListElement>(null)

  // Anchor outside the text area AND its save actions. A character near the
  // foot of a short window needs its suggestions above the field instead.
  useLayoutEffect(() => {
    const menu = menuRef.current
    const anchor = menu?.parentElement
    if (!menu || !anchor) return
    const pane = anchor.closest('.right-tab-content')
    const previous = anchor.closest('.prompt-editor')?.previousElementSibling
    const actions = previous?.querySelector('.prompt-save-actions, .wardrobe-actions')
    const position = () => {
      const field = anchor.getBoundingClientRect()
      const clip = pane?.getBoundingClientRect()
      const above = field.top - Math.max(0, clip?.top ?? 0) - 8
      const below = Math.min(window.innerHeight, clip?.bottom ?? window.innerHeight) - field.bottom - 8
      // Prefer a short, scrollable list below over covering the preceding
      // editor's quick-save buttons. Keep those buttons clear on an up-flip.
      const upwards = below < Math.min(112, menu.scrollHeight + 2) && above > below
      const gap = actions && upwards ? field.top - actions.getBoundingClientRect().top : 0
      const reserved = gap > 0 && above - gap >= 80 ? gap : 0
      menu.classList.toggle('opens-up', upwards)
      menu.style.setProperty('--action-gap', reserved + 'px')
      menu.style.maxHeight = Math.min(224, Math.max(56, upwards ? above - reserved : below)) + 'px'
    }
    position()
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : null
    resize?.observe(anchor)
    if (pane) resize?.observe(pane)
    window.addEventListener('resize', position)
    pane?.addEventListener('scroll', position)
    return () => {
      resize?.disconnect()
      window.removeEventListener('resize', position)
      pane?.removeEventListener('scroll', position)
    }
  }, [items])

  // Only scroll the list. scrollIntoView() would move the entire inspector.
  useLayoutEffect(() => {
    const menu = menuRef.current
    const active = menu?.children[activeIndex] as HTMLElement | undefined
    if (!menu || !active) return
    const top = active.offsetTop - 4
    const bottom = active.offsetTop + active.offsetHeight + 4
    if (top < menu.scrollTop) menu.scrollTop = top
    else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight
  }, [items, activeIndex])

  return (
    <ul ref={menuRef} id={id} className="tag-autocomplete-popup" role="listbox"
      aria-label={`${label} 双语标签建议`}>
      {items.map((item, idx) => (
        <li
          key={item.tag}
          id={`${id}-${idx}`}
          role="option"
          aria-selected={idx === activeIndex}
          className="tag-suggestion-item"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onPick(item)}
        >
          <div className="tag-suggestion-main">
            <span className="tag-canonical mono-token">{item.tag}</span>
            {item.aliases.length > 0 && (
              <span className="tag-aliases">{item.aliases.slice(0, 3).join(' · ')}</span>
            )}
          </div>
          <span className="tag-post-count mono-readout">{formatPostCount(item.count)}</span>
        </li>
      ))}
    </ul>
  )
}
