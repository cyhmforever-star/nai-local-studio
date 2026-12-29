import { buttonHelpText } from './buttonHelpText'

const targets = 'button, [role="button"], input:is([type="button"], [type="submit"], [type="reset"]), label.import-trigger-btn, label.parameter-upload, summary'
const id = 'studio-button-help'
const delay = 2000

function buttonAt(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>(targets) : null
}

function position(tip: HTMLElement, button: HTMLElement) {
  const rect = button.getBoundingClientRect()
  const { width, height } = tip.getBoundingClientRect()
  const gap = 8
  const left = Math.min(rect.left + (rect.width - width) / 2, window.innerWidth - width - gap)
  const below = rect.bottom + gap
  const above = rect.top - gap - height
  tip.style.left = Math.max(gap, left) + 'px'
  tip.style.top = Math.max(gap, below + height + gap <= window.innerHeight ? below : above) + 'px'
}

// Capture pointer events so disabled controls and children (e.g. SVG icons)
// use the same timer. Only the hovered control's titles need suppression.
export function installButtonHelp() {
  let active: HTMLElement | null = null
  let timer: number | undefined
  const tip = document.createElement('div')
  tip.id = id
  tip.setAttribute('role', 'tooltip')
  const titles = new Map<Element, string | null>()

  function suppressTitles(button: HTMLElement) {
    for (const element of [button, ...button.querySelectorAll('[title], input[type="file"]')]) {
      const value = element.getAttribute('title')
      if (value === '') continue
      titles.set(element, value)
      // An empty title also prevents inheriting a title from a parent.
      element.setAttribute('title', '')
    }
  }

  function dismiss() {
    window.clearTimeout(timer)
    if (active && tip.parentNode) {
      tip.remove()
      const owners = active.getAttribute('aria-describedby')?.split(/\s+/).filter(token => token !== id)
      if (owners?.length) active.setAttribute('aria-describedby', owners.join(' '))
      else active.removeAttribute('aria-describedby')
    }
  }

  function leave() {
    observer.disconnect()
    dismiss()
    active = null
    for (const [element, value] of titles) {
      if (element.getAttribute('title') !== '') continue
      if (value === null) element.removeAttribute('title')
      else element.setAttribute('title', value)
    }
    titles.clear()
  }

  function display(button: HTMLElement) {
    const description = buttonHelpText(button, titles.get(button))
    const unavailable = button.matches(':disabled, [aria-disabled="true"]') || button.querySelector('input:disabled')
    const message = unavailable ? '当前不可用 · ' + description : description
    if (tip.textContent !== message) tip.textContent = message
    if (!tip.parentNode) {
      // Body children render behind a modal dialog in the browser's top layer.
      const container = button.closest('dialog') || document.body
      container.append(tip)
      const existing = button.getAttribute('aria-describedby')
      button.setAttribute('aria-describedby', existing ? existing + ' ' + id : id)
    }
    position(tip, button)
  }

  // React may replace the target without firing pointerout, or update its
  // title and disabled state while a request is in flight.
  const observer = new MutationObserver(records => {
    if (!active?.isConnected || active.closest('[hidden], dialog:not([open])')) return leave()
    if (!records.some(record => active?.contains(record.target))) return
    suppressTitles(active)
    if (tip.isConnected) display(active)
  })

  function over(event: PointerEvent) {
    const button = buttonAt(event.target)
    if (event.pointerType === 'touch' || active === button) return
    leave()
    if (!button || event.buttons) return
    active = button
    suppressTitles(button)
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['hidden', 'open'] })
    observer.observe(button, {
      subtree: true, childList: true, characterData: true,
      attributeFilter: ['title', 'disabled', 'aria-disabled', 'aria-label', 'data-help', 'aria-pressed'],
    })
    timer = window.setTimeout(() => {
      if (button === active && button.isConnected) display(button)
    }, delay)
  }

  function out(event: PointerEvent) {
    if (active && buttonAt(event.relatedTarget) !== active) leave()
  }

  function reposition() {
    // Scroll events can arrive after pointerover for a newly revealed button.
    if (!active) return
    if (!active.matches(':hover')) leave()
    else if (tip.isConnected) position(tip, active)
  }

  function key(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    if (tip.isConnected && !event.isComposing) {
      // The first Escape dismisses visible help without closing a dialog.
      event.preventDefault()
      event.stopPropagation()
    }
    dismiss()
  }

  const controller = new AbortController()
  const options = { signal: controller.signal, capture: true }
  document.addEventListener('pointerover', over, options)
  document.addEventListener('pointerout', out, options)
  document.addEventListener('pointercancel', leave, options)
  document.addEventListener('pointerdown', dismiss, options)
  document.addEventListener('click', dismiss, options)
  document.addEventListener('keydown', key, options)
  document.addEventListener('scroll', reposition, options)
  document.addEventListener('visibilitychange', leave, options)
  window.addEventListener('blur', leave, { signal: controller.signal })
  window.addEventListener('resize', reposition, options)
  return () => {
    controller.abort()
    leave()
  }
}
