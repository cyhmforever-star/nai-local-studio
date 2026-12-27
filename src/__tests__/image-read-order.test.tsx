import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc } from '../lib/ipc'
import { createDefaultRecipe, MAX_REFERENCES } from '../lib/recipe'

const base = '上传 Img2Img 底图'
const references = '上传精准参考图'
const imageUrl = (name: string) => `data:image/png;base64,${btoa(name)}`
const referenceUrls = () => screen.queryAllByAltText(/^精准参考 \d+$/).map((img) => img.getAttribute('src'))

function upload(label: string, ...names: string[]) {
  const files = names.map((name) => new File([name], name, { type: 'image/png' }))
  fireEvent.change(screen.getByLabelText(label), { target: { files } })
}

async function workbench() {
  // Keep real change events and FileReader callbacks, but decide when each file finishes.
  const pending = new Map<string, FileReader>()
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader, file) {
    pending.set((file as File).name, this)
  })
  async function finish(name: string, event = 'load') {
    const reader = pending.get(name)
    if (!reader) throw new Error(`No pending read for ${name}`)
    pending.delete(name)
    Object.defineProperty(reader, 'result', { value: imageUrl(name) })
    await act(async () => { reader.dispatchEvent(new ProgressEvent(event)) })
  }

  const client = createPreviewIpc()
  const recipe = { ...createDefaultRecipe(), prompt: 'archived image', seed: 19 }
  vi.spyOn(client, 'listArchivedImages').mockResolvedValue([{
    id: 'archived', path: 'archived.png', model: recipe.model, modelHash: null, seed: 19,
    width: recipe.width, height: recipe.height, starred: false, createdAt: 1, tags: [], recipe,
    resolved: { prompt: recipe.prompt, negativePrompt: '', seed: 19, characters: [] },
  }])
  vi.spyOn(client, 'readArchivedImageDataUrl').mockResolvedValue(imageUrl('archived'))
  render(<App client={client} />)
  const restore = await screen.findByRole('button', { name: '逆向回填参数' })
  return { client, finish, restore }
}

describe('Image read order', () => {
  it('discards pending files on archive restore and starts new batches without waiting for them', async () => {
    const { finish, restore } = await workbench()
    upload(base, 'old')
    upload(references, 'ref1', 'ref2')
    await finish('ref2')
    fireEvent.click(restore)
    expect(screen.getByLabelText('正向提示词 (Base Prompt)')).toHaveValue('archived image')
    upload(references, 'new')
    await finish('new')
    expect(referenceUrls()).toEqual([imageUrl('new')])
    await finish('old')
    await finish('ref1')
    expect(screen.getByLabelText(base)).toBeInTheDocument()
    expect(referenceUrls()).toEqual([imageUrl('new')])
  })

  it('invalidates older files at reverse import start and any outstanding reads when it commits', async () => {
    const { client, finish } = await workbench()
    const recipe = { ...createDefaultRecipe(), prompt: 'imported' }
    vi.spyOn(client, 'reverseImportImage').mockResolvedValue({ recipe, source: 'fixture', warnings: [] })
    upload(base, 'old')
    upload(references, 'oldRef')
    upload('导入图片 / Vibe 逆向解析', 'import.png')
    await finish('old')
    await finish('oldRef')
    expect(screen.getByLabelText(base)).toBeInTheDocument()
    expect(referenceUrls()).toEqual([])
    upload(references, 'during')
    await finish('import.png')
    await finish('during')
    expect(screen.getByLabelText('正向提示词 (Base Prompt)')).toHaveValue('imported')
    expect(referenceUrls()).toEqual([])
  })

  it('keeps the latest base and appends references in selection order across concurrent Vibe preparation', async () => {
    const { finish } = await workbench()
    upload(base, 'first')
    upload(base, 'second')
    upload(references, 'a', 'b')
    upload(references, 'c')
    upload('上传图片提取 Vibe', 'source.png')
    await finish('source.png')
    await finish('second')
    await finish('first')
    await finish('c')
    await finish('b')
    expect(referenceUrls()).toEqual([])
    await finish('a')
    expect(screen.getByAltText('Img2Img 底图预览')).toHaveAttribute('src', imageUrl('second'))
    expect(referenceUrls()).toEqual(['a', 'b', 'c'].map(imageUrl))
    expect(screen.getByLabelText('移除 Vibe source')).toBeInTheDocument()
  })

  it.each(['style.naiv4vibe', 'style.naiv4vibebundle.png', 'style.JSON'])(
    'keeps pending images when importing an explicit Vibe document through the top bar (%s)',
    async (filename) => {
      const { client, finish } = await workbench()
      const vibe = await client.prepareVibeFromImage('AA==', 'style', 0.7, 0.6)
      vi.spyOn(client, 'importVibeFile').mockResolvedValue([vibe])
      upload(base, 'base')
      upload(references, 'ref')
      upload('导入图片 / Vibe 逆向解析', filename)
      await finish(filename)
      await finish('base')
      await finish('ref')
      expect(screen.getByLabelText('移除 Vibe style')).toBeInTheDocument()
      expect(screen.getByAltText('Img2Img 底图预览')).toHaveAttribute('src', imageUrl('base'))
      expect(referenceUrls()).toEqual([imageUrl('ref')])
    },
  )

  it.each([false, true])('respects a newer canvas choice (cleared=%s) independently of references', async (cleared) => {
    const { finish } = await workbench()
    upload(base, 'old')
    upload(references, 'ref')
    fireEvent.click(screen.getByRole('button', { name: '设为 Img2Img 底图' }))
    if (cleared) fireEvent.click(screen.getByLabelText('清除 Img2Img 底图'))
    await finish('old')
    await finish('ref')
    if (cleared) expect(screen.queryByAltText('Img2Img 底图预览')).not.toBeInTheDocument()
    else expect(screen.getByAltText('Img2Img 底图预览')).toHaveAttribute('src', imageUrl('archived'))
    expect(referenceUrls()).toEqual([imageUrl('ref')])
  })

  it('drops file callbacks after navigating away from the workbench and back', async () => {
    const { finish } = await workbench()
    upload(base, 'old')
    upload(references, 'ref')
    fireEvent.click(screen.getByRole('button', { name: '图库' }))
    fireEvent.click(screen.getByRole('button', { name: '工作台' }))
    await finish('old')
    await finish('ref')
    expect(screen.getByLabelText(base)).toBeInTheDocument()
    expect(referenceUrls()).toEqual([])
  })

  it('skips a failed batch atomically and lets the next selection through', async () => {
    const { finish } = await workbench()
    upload(references, 'a', 'broken')
    upload(references, 'next')
    await finish('next')
    await finish('a')
    await finish('broken', 'error')
    expect(screen.getByText(/本批未添加/)).toBeVisible()
    expect(referenceUrls()).toEqual([imageUrl('next')])
  })

  it('fills the remaining reference slots in selection order even when the last batch finishes first', async () => {
    const { finish } = await workbench()
    const first = Array.from({ length: MAX_REFERENCES - 1 }, (_, i) => `image-${i}`)
    upload(references, ...first)
    upload(references, 'last', 'excess')
    await finish('excess')
    await finish('last')
    for (const file of first) await finish(file)
    expect(referenceUrls()).toEqual([...first, 'last'].map(imageUrl))
  })

  it('keeps the base picker available after a read error and accepts another selection', async () => {
    const { finish } = await workbench()
    upload(base, 'broken')
    await finish('broken', 'error')
    expect(screen.getByText(/无法读取重绘底图/)).toBeVisible()
    upload(base, 'retry')
    await finish('retry')
    expect(screen.getByAltText('Img2Img 底图预览')).toHaveAttribute('src', imageUrl('retry'))
  })
})
