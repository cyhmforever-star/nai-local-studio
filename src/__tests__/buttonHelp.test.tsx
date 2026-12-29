import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installButtonHelp } from '../lib/buttonHelp'
import { RetouchStudioTools } from '../components/RetouchStudioTools'
import { useRetouchDraft } from '../lib/useRetouchDraft'
import type { ArchiveEntry } from '../types/domain'

let removeHelp: () => void
let button: HTMLButtonElement

beforeEach(() => {
  vi.useFakeTimers()
  removeHelp = installButtonHelp()
  document.body.innerHTML = `
    <main title="上级说明">
      <button aria-describedby="usage-status" title="查看账户用量">
        <svg><path /></svg>
        <span title="余额明细">账户</span>
      </button>
      <button class="generate-trigger" disabled>生成 / 加入队列</button>
    </main>
  `
  button = document.querySelector('button')!
})

afterEach(() => {
  removeHelp()
  document.body.replaceChildren()
  vi.useRealTimers()
})

const tip = () => screen.queryByRole('tooltip')
const wait = (ms = 2000) => vi.advanceTimersByTime(ms)

describe('按钮悬停说明', () => {
  it('从进入同一按钮连续计时，1999 ms 不显示，2000 ms 显示，图标切换不重置', () => {
    const icon = button.querySelector('path')!
    const span = button.querySelector('span')!
    fireEvent.pointerOver(icon)
    expect(button.title).toBe('')
    expect(span.title).toBe('')
    wait(1400)
    fireEvent.pointerOut(icon, { relatedTarget: span })
    fireEvent.pointerOver(span, { relatedTarget: icon })
    wait(599)
    expect(tip()).toBeNull()
    wait(1)
    expect(tip()).toHaveTextContent('查看账户用量')
    expect(button).toHaveAttribute('aria-describedby', 'usage-status ' + tip()!.id)
    fireEvent.pointerOut(span)
    expect(tip()).toBeNull()
    expect(button).toHaveAttribute('aria-describedby', 'usage-status')
    expect(button.title).toBe('查看账户用量')
    expect(span.title).toBe('余额明细')
  })

  it('移到禁用按钮时重新计时，说明用途，离开后恢复原始属性', () => {
    const disabled = document.querySelector('button:disabled')!
    fireEvent.pointerOver(button)
    wait(1900)
    fireEvent.pointerOut(button, { relatedTarget: disabled })
    fireEvent.pointerOver(disabled, { relatedTarget: button })
    wait(1999)
    expect(tip()).toBeNull()
    wait(1)
    expect(tip()).toHaveTextContent(/当前不可用.*配方.*Anlas/)
    expect(disabled).toHaveAttribute('title', '')
    fireEvent.pointerOut(disabled)
    expect(tip()).toBeNull()
    expect(disabled).not.toHaveAttribute('title')
    expect(disabled).not.toHaveAttribute('aria-describedby')
  })

  it.each(['pointerOut', 'click', 'pointerDown', 'Escape'] as const)('%s 在计时中与已显示时均取消', action => {
    const cancel = () => action === 'Escape'
      ? fireEvent.keyDown(document, { key: 'Escape' })
      : fireEvent[action](button)
    fireEvent.pointerOver(button)
    wait(1999)
    cancel()
    wait()
    expect(tip()).toBeNull()
    fireEvent.pointerOut(button)
    fireEvent.pointerOver(button)
    wait()
    expect(tip()).toBeVisible()
    cancel()
    expect(tip()).toBeNull()
    if (action !== 'pointerOut') {
      // Suppress the native tooltip until the pointer actually leaves.
      expect(button.title).toBe('')
      fireEvent.pointerOver(button.querySelector('span')!)
      wait()
      expect(tip()).toBeNull()
    }
  })

  it('展开微调工具箱后，十项操作各自显示中文用途', () => {
    const image: ArchiveEntry = {
      id: 'sample', path: 'sample.png', width: 832, height: 1216, model: 'nai-diffusion-5-full',
      modelHash: null, seed: 1, tags: [], starred: false, createdAt: 1,
      resolved: { prompt: '', negativePrompt: '', seed: 1, characters: [] },
    }
    function Tools() {
      return <RetouchStudioTools image={image} editor={useRetouchDraft(image)} />
    }
    render(<Tools />)
    fireEvent.click(screen.getByRole('button', { name: '全部工具' }))
    const controls = screen.getAllByRole('group').flatMap(group => within(group).queryAllByRole('button'))
    const messages = new Set<string>()
    expect(controls).toHaveLength(10)
    for (const control of controls) {
      fireEvent.pointerOver(control)
      wait()
      const message = screen.getByRole('tooltip').textContent!
      expect(message).toMatch(/[一-龥]{4}/)
      expect(message).not.toContain('执行「')
      messages.add(message)
      fireEvent.pointerOut(control)
    }
    expect(messages.size).toBe(10)
  })

  it('在动态插入的微调弹窗内显示自定义用途，Esc 优先收起提示', () => {
    const dialog = document.createElement('dialog')
    dialog.open = true
    dialog.innerHTML = '<button data-help="只允许重绘选中区域" title="原生说明">局部重绘</button>'
    document.body.append(dialog)
    const control = dialog.querySelector('button')!
    fireEvent.pointerOver(control)
    wait()
    expect(dialog).toContainElement(tip())
    expect(tip()).toHaveTextContent('只允许重绘选中区域')
    expect(control.title).toBe('')
    expect(fireEvent.keyDown(control, { key: 'Escape' })).toBe(false)
    expect(fireEvent.keyDown(control, { key: 'Escape' })).toBe(true)
  })

  it('区分普通重试、可能重复扣费和本地归档动作', () => {
    button.parentElement!.className = 'queue-item-actions'
    for (const [label, hint] of [
      ['重试', '重新核价'],
      ['确认手动重试', '重复扣费'],
      ['仅重试本地归档', '不会再次请求生成'],
      ['取消', '仍可能扣费'],
    ]) {
      button.textContent = label
      fireEvent.pointerOver(button)
      wait()
      expect(tip()).toHaveTextContent(hint)
      fireEvent.pointerOut(button)
    }
  })

  it('跟随悬停期间的标题和禁用状态更新，移除按钮后清除说明', async () => {
    fireEvent.pointerOver(button)
    button.title = '更新后的用途'
    await Promise.resolve()
    expect(button.title).toBe('')
    wait()
    expect(tip()).toHaveTextContent('更新后的用途')
    button.disabled = true
    await Promise.resolve()
    expect(tip()).toHaveTextContent('当前不可用')
    button.remove()
    await Promise.resolve()
    expect(tip()).toBeNull()
    expect(button.title).toBe('更新后的用途')
  })

  it('滚动到新按钮后仍悬停时，延后的 scroll 事件不会取消计时', () => {
    const matches = button.matches.bind(button)
    let hovered = true
    vi.spyOn(button, 'matches').mockImplementation(selector => selector === ':hover' ? hovered : matches(selector))
    fireEvent.pointerOver(button)
    wait(100)
    fireEvent.scroll(button.parentElement!)
    wait(1900)
    expect(tip()).toBeVisible()
    hovered = false
    fireEvent.scroll(button.parentElement!)
    expect(tip()).toBeNull()
  })

  it('文件选择按钮也抑制原生文件名提示，未悬停的控件不受影响', () => {
    const upload = document.createElement('label')
    upload.className = 'parameter-upload'
    upload.innerHTML = '选择重绘底图<input type="file">'
    document.body.append(upload)
    const file = upload.querySelector('input')!
    fireEvent.pointerOver(file)
    expect(file).toHaveAttribute('title', '')
    expect(button.title).toBe('查看账户用量')
    wait()
    expect(tip()).toHaveTextContent('重绘')
    fireEvent.pointerOut(file)
    expect(file).not.toHaveAttribute('title')
  })

  it('在弹窗底部向上显示，避免右侧越界', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this === button
        ? new DOMRect(window.innerWidth - 48, window.innerHeight - 40, 48, 40)
        : new DOMRect(0, 0, 220, 40)
    })
    fireEvent.pointerOver(button)
    wait()
    expect(parseInt(tip()!.style.top) + 40).toBeLessThan(window.innerHeight - 40)
    expect(parseInt(tip()!.style.left) + 220).toBeLessThan(window.innerWidth)
  })

  it('忽略触屏、拖动和焦点变化，卸载后不残留计时器或标题副作用', () => {
    fireEvent.focus(button)
    fireEvent.pointerOver(button, { pointerType: 'touch' })
    fireEvent.pointerOver(button, { buttons: 1 })
    wait()
    expect(tip()).toBeNull()
    fireEvent.pointerOver(button)
    removeHelp()
    fireEvent.pointerOver(button)
    wait()
    expect(tip()).toBeNull()
    expect(button.title).toBe('查看账户用量')
  })
})
