import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createHash, webcrypto } from 'node:crypto'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { ALL_FIELDS, applyImport } from '../lib/importRecipe'
import { createPreviewIpc, PREVIEW_PNG_BASE64, type StudioIpc } from '../lib/ipc'
import {
  adjustTagWeightPure,
  applyAutocompleteSuggestion,
  createDefaultRecipe,
  extractAutocompleteToken,
  parseXyValues,
  snapV45Coord,
} from '../lib/recipe'
import type { AccountState, ArchivedImage, QueueItem, QueueRow } from '../types/domain'

const opusAccount: AccountState = {
  tier: 3,
  active: true,
  isOpus: true,
  expiresAt: 4102444800,
  accountType: 0,
  perks: {
    maxPriorityActions: null,
    startPriority: null,
    contextTokens: 28672,
    unlimitedMaxPriority: true,
    moduleTrainingSteps: null,
  },
  fixedTrainingStepsLeft: 920,
  purchasedTrainingSteps: 145,
  anlasBalance: 1065,
  usageBattery: {
    available: true,
    percent: 78,
    purchasedPercent: 0,
    timeUntilNextPercent: 60,
    remaining: null,
    capacity: null,
  },
}

function makeArchiveFixture(idx: number): ArchivedImage {
  const r = createDefaultRecipe('nai-diffusion-5-full')
  r.prompt = `tag_${idx}`
  r.seed = 2000 + idx
  return {
    id: `arch-${idx}`,
    path: `/tmp/archive/arch-${idx}.png`,
    model: 'nai-diffusion-5-full',
    modelHash: '657484A5',
    seed: 2000 + idx,
    width: 832,
    height: 1216,
    tags: [`tag_${idx}`],
    starred: false,
    recipe: r,
    resolved: { prompt: r.prompt, negativePrompt: '', seed: 2000 + idx, characters: [] },
    createdAt: 1700000000 + idx,
  }
}

/** Build a genuine binary PNG file carrying a PNG `tEXt` chunk (`Comment` JSON + `Source`). */
function buildPngWithTextChunks(chunks: Record<string, string>, fileName = 'sample.png'): File {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
  ]

  function pushChunk(type: string, data: Uint8Array) {
    const header = new Uint8Array(8)
    new DataView(header.buffer).setUint32(0, data.length, false)
    for (let i = 0; i < 4; i += 1) header[4 + i] = type.charCodeAt(i)
    const crc = new Uint8Array(4) // CRC ignored by tEXt reader
    parts.push(header, data, crc)
  }

  // Minimal 13-byte IHDR (832x1216, 8-bit RGBA)
  const ihdr = new Uint8Array(13)
  const ihdrView = new DataView(ihdr.buffer)
  ihdrView.setUint32(0, 832, false)
  ihdrView.setUint32(4, 1216, false)
  ihdr[8] = 8
  ihdr[9] = 6
  pushChunk('IHDR', ihdr)

  for (const [key, value] of Object.entries(chunks)) {
    const kBytes = encoder.encode(key)
    const vBytes = encoder.encode(value)
    const payload = new Uint8Array(kBytes.length + 1 + vBytes.length)
    payload.set(kBytes, 0)
    payload[kBytes.length] = 0
    payload.set(vBytes, kBytes.length + 1)
    pushChunk('tEXt', payload)
  }

  pushChunk('IEND', new Uint8Array(0))
  const totalLen = parts.reduce((acc, p) => acc + p.length, 0)
  const merged = new Uint8Array(totalLen)
  let offset = 0
  for (const p of parts) {
    merged.set(p, offset)
    offset += p.length
  }
  return new File([merged], fileName, { type: 'image/png' })
}

function makeDummyPngFile(name = 'ref.png'): File {
  const binary = atob(PREVIEW_PNG_BASE64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new File([bytes], name, { type: 'image/png' })
}

describe('M3 Studio Workbench, 2D Stage, Guardrail & Gallery Workflows', () => {
  it('completes bilingual CN->EN Danbooru tags and adjusts/unwraps weight::tag:: via Ctrl/Meta+Up/Down', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const weightSpy = vi.spyOn(client, 'adjustTagWeight')
    render(<App client={client} />)

    const promptBox = (await screen.findByLabelText('正向提示词 (Base Prompt)')) as HTMLTextAreaElement
    await user.type(promptBox, '1girl, 白发')

    const listbox = await screen.findByRole('listbox', {
      name: /正向提示词 \(Base Prompt\) 双语标签建议/,
    })
    expect(within(listbox).getByText('white_hair')).toBeVisible()
    expect(within(listbox).getByText(/白发/)).toBeVisible()

    // Pick canonical English tag with Enter
    await user.keyboard('{Enter}')
    expect(promptBox.value).toBe('1girl, white_hair, ')

    // Place caret inside `white_hair` and press Ctrl+ArrowUp twice, then Meta+ArrowDown twice to unwrap at 1.0
    promptBox.focus()
    promptBox.setSelectionRange(10, 10)

    fireEvent.keyDown(promptBox, { key: 'ArrowUp', ctrlKey: true })
    expect(promptBox.value).toBe('1girl, 1.1::white_hair::, ')
    expect(weightSpy).toHaveBeenCalled()

    // Selection is preserved across repeated presses
    fireEvent.keyDown(promptBox, { key: 'ArrowUp', ctrlKey: true })
    expect(promptBox.value).toBe('1girl, 1.2::white_hair::, ')

    // Shift + Meta + ArrowDown fine-steps by -0.05
    fireEvent.keyDown(promptBox, { key: 'ArrowDown', metaKey: true, shiftKey: true })
    expect(promptBox.value).toBe('1girl, 1.15::white_hair::, ')

    // Step back down to 1.0 -> cleanly unwraps `weight::tag::` back to `white_hair`
    fireEvent.keyDown(promptBox, { key: 'ArrowDown', metaKey: true, shiftKey: true })
    expect(promptBox.value).toBe('1girl, 1.1::white_hair::, ')
    fireEvent.keyDown(promptBox, { key: 'ArrowDown', metaKey: true })
    expect(promptBox.value).toBe('1girl, white_hair, ')
  })

  it('auto-promotes V5 Medium to High on Precise Reference with Vibe suspension, and snaps V4.5 2D stage to 5x5 grid vs V5 freeform', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    render(<App client={client} />)

    // Switch V5 Full to Medium (14步极速)
    const mediumBtn = await screen.findByRole('button', { name: 'Medium (14步极速)' })
    await user.click(mediumBtn)

    const stepsSlider = screen.getByLabelText('步数 Steps') as HTMLInputElement
    const negBox = screen.getByLabelText('反向提示词 (Undesired Content)') as HTMLTextAreaElement
    expect(stepsSlider).toBeDisabled()
    expect(stepsSlider.value).toBe('14')
    expect(negBox).toBeDisabled()

    // Upload a Precise Reference -> auto-promotes V5 Medium to V5 High Effort & suspends Vibes
    const refInput = screen.getByLabelText('上传精准参考图')
    await user.upload(refInput, makeDummyPngFile('outfit-ref.png'))

    expect(await screen.findByText(/自动升格为/)).toHaveTextContent('V5 High Effort')
    expect(screen.getByText('Vibe 已自动挂起 (启用精准参考时暂停发送)')).toBeVisible()
    expect(stepsSlider).not.toBeDisabled()
    expect(negBox).not.toBeDisabled()
    expect(screen.getByText('保持同款服装 (Prefer Same Outfit)')).toBeVisible()

    // Test 2D Character Stage on V5 (freeform continuous coordinates)
    await user.click(screen.getByRole('button', { name: /添加角色/ }))
    const xInput = screen.getByLabelText('角色 #1 X 坐标') as HTMLInputElement
    const yInput = screen.getByLabelText('角色 #1 Y 坐标') as HTMLInputElement

    fireEvent.change(xInput, { target: { value: '0.37' } })
    fireEvent.change(yInput, { target: { value: '0.62' } })
    expect(Number(xInput.value)).toBeCloseTo(0.37, 2)
    expect(Number(yInput.value)).toBeCloseTo(0.62, 2)
    expect(screen.getByText('(0.37, 0.62)')).toBeVisible()

    // Switch to V4.5 Full -> 2D Stage renders 5x5 grid (A1..E5) and snaps coordinates to 0.1/0.3/0.5/0.7/0.9
    await user.click(screen.getByRole('button', { name: /V4\.5 Full/ }))
    expect(screen.getByRole('group', { name: 'V4.5 5×5 坐标网格' })).toBeVisible()

    const stage = screen.getByTestId('character-2d-stage')
    // Fallback stage rect is 250x250 in JSDOM -> clientX=92 (0.368 -> snaps to 0.3), clientY=155 (0.62 -> snaps to 0.7 = B4)
    fireEvent.pointerDown(stage, { clientX: 92, clientY: 155 })
    expect(Number((screen.getByLabelText('角色 #1 X 坐标') as HTMLInputElement).value)).toBe(0.3)
    expect(Number((screen.getByLabelText('角色 #1 Y 坐标') as HTMLInputElement).value)).toBe(0.7)
    expect(screen.getByText('B4 (0.3, 0.7)')).toBeVisible()

    // Clicking grid cell D2 snaps directly to (0.7, 0.3)
    await user.click(screen.getByRole('button', { name: '网格 D2' }))
    expect(screen.getByText('D2 (0.7, 0.3)')).toBeVisible()
  })

  it('enforces Anlas Guardrail modal breakdown, submits allowPaidSpendToken, streams DenoisingFrame, and guards MaybeProcessed retries', async () => {
    const user = userEvent.setup()
    // Disconnected / non-Opus preview session -> paid Anlas > 0
    const client = createPreviewIpc()
    const enqueueSpy = vi.spyOn(client, 'enqueueGeneration')
    const firstRender = render(<App client={client} />)

    const promptBox = await screen.findByLabelText('正向提示词 (Base Prompt)')
    await user.type(promptBox, 'starry_sky, moonlight')

    // Wait for paid cost estimate badge
    await waitFor(() => {
      expect(screen.getByText(/预计消耗/)).toBeVisible()
    })

    // Trigger generation -> Guardrail blocks initial submission and opens GuardrailModal
    await user.click(screen.getByRole('button', { name: /生成 \/ 加入队列/ }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/Anlas 支出保护确认/)).toBeVisible()
    expect(within(dialog).getByText('基础生成 · V5 Full')).toBeVisible()
    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    expect(enqueueSpy.mock.calls[0][2]).toBeNull()

    // Confirm paid Anlas spend -> re-submits with exact allowPaidSpendToken
    const confirmBtn = within(dialog).getByRole('button', { name: /确认消耗 .* Anlas 并执行/ })
    // Stop between the preview worker's two events, even on a busy CI host.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await act(async () => {
        fireEvent.click(confirmBtn)
        await vi.advanceTimersByTimeAsync(5)
      })
      expect(enqueueSpy).toHaveBeenCalledTimes(2)
      expect(enqueueSpy.mock.calls[1][2]).toMatch(/^preview-confirm-/)
      expect(screen.getByText(/实时去噪预览 · Step/)).toBeVisible()
      await act(async () => { await vi.advanceTimersByTimeAsync(30) })
    } finally {
      vi.useRealTimers()
    }
    expect(await screen.findByRole('button', { name: /锁定此 Seed/ })).toBeVisible()

    // Switch to Queue tab and verify Completed item + MaybeProcessed warning safety
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    expect(await screen.findByText('已完成')).toBeVisible()

    // Simulate a MaybeProcessed billing-uncertain queue event from StudioCore
    const currentQueue = await client.listQueue()
    const uncertainItem: QueueRow = {
      ...currentQueue[0],
      id: 'q-maybe-billed',
      status: 'MaybeProcessed',
      estimatedAnlas: 17,
      error: 'NovelAI returned HTTP 502 during paid generation; verify balance before retrying',
    }
    vi.spyOn(client, 'listQueue').mockResolvedValue([uncertainItem])
    // Trigger QueueUpdated via pauseQueue or custom listener by clicking retry flow:
    // Re-render with pre-populated MaybeProcessed item to test warning UI & manual retry guardrail
    firstRender.unmount()
    const maybeClient = {
      ...client,
      listQueue: vi.fn().mockResolvedValue([uncertainItem]),
      retryQueueItem: vi.fn().mockRejectedValueOnce({
        code: 'GuardrailConfirmationRequired',
        data: {
          totalAnlas: 17,
          lineItems: [{ label: 'Generation (nai-diffusion-5-full)', quantity: 1, unitAnlas: 17, totalAnlas: 17 }],
          allowPaidSpendToken: 'retry-token-17',
        },
      }).mockResolvedValueOnce([{ ...uncertainItem, status: 'Pending', error: null }]),
    }
    render(<App client={maybeClient} />)
    await user.click(await screen.findByRole('tab', { name: /生成队列/ }))
    expect(await screen.findByText('请求可能已扣费，已禁止自动重试')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /确认手动重试/ }))
    const retryDialog = await screen.findByRole('dialog')
    await user.click(within(retryDialog).getByRole('button', { name: /确认消耗 17 Anlas 并执行/ }))
    expect(maybeClient.retryQueueItem).toHaveBeenCalledWith('q-maybe-billed', 'retry-token-17')
  })

  it('separates local-only recovery from retrying a possibly billed generation', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    const row: QueueRow = {
      id: 'saved', status: 'MaybeProcessed', localRetryOnly: true,
      model: 'nai-diffusion-4-5-full', prompt: 'local test', error: 'archive failed',
      archivedImageIds: [], estimatedAnlas: 17, sweepId: null, createdAt: 1,
    }
    vi.spyOn(client, 'listQueue').mockResolvedValue([row])
    const retry = vi.spyOn(client, 'retryQueueItem').mockResolvedValue([])
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /生成队列/ }))
    const panel = within(screen.getByRole('region', { name: '生成队列管理' }))
    expect(await panel.findByText('已收到图片，不会重新生成')).toBeVisible()
    expect(panel.queryByRole('button', { name: /移除队列项|核对账户余额|确认手动重试/ })).toBeNull()
    await user.click(panel.getByRole('button', { name: '仅重试本地归档' }))
    expect(retry).toHaveBeenCalledWith('saved', null)
  })

  it('discards a failed spend confirmation and shows the error inside the open XY editor', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc()
    const submit = vi.spyOn(client, 'enqueueXySweep')
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: /XY 变量矩阵/ }))
    const editor = await screen.findByRole('dialog', { name: /XY 变量对照矩阵/ })
    const scan = within(editor).getByRole('button', { name: /提交 XY 矩阵扫描/ })
    await waitFor(() => expect(scan).toBeEnabled())
    await user.click(scan)
    const confirm = await screen.findByRole('dialog', { name: /支出保护确认/ })
    submit.mockRejectedValueOnce({ code: 'InvalidArchiveDirectory' })
    await user.click(within(confirm).getByRole('button', { name: /确认消耗/ }))
    expect(confirm).not.toBeInTheDocument()
    expect(within(editor).getByRole('alert')).toHaveTextContent('请选择有效的本地文件夹')
    await user.click(scan)
    expect(submit.mock.calls[2][1]).toBeNull()
    expect(await screen.findByRole('dialog', { name: /支出保护确认/ })).toBeVisible()
  })

  it('creates and applies snippets, wildcards and character cards from the Modular Library', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    render(<App client={client} />)

    await user.type(await screen.findByLabelText('词条名称'), '赛博光影')
    fireEvent.change(screen.getByLabelText('词条内容'), { target: { value: 'neon_lights, depth_of_field' } })
    await user.click(screen.getByRole('button', { name: /新建词条/ }))
    expect(await screen.findByText('赛博光影')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '挂载至配方' }))
    expect(screen.getByText('已挂载')).toBeVisible()

    // Wildcard creation & 1-click insertion into active prompt
    await user.click(screen.getByRole('tab', { name: /通配符/ }))
    await user.type(screen.getByLabelText('通配符名称'), 'sky_mood')
    fireEvent.change(screen.getByLabelText('通配符候选项'), { target: { value: 'starry_sky\nsunset' } })
    await user.click(screen.getByRole('button', { name: /新建通配符/ }))
    await user.click(await screen.findByRole('button', { name: '插入 __sky_mood__' }))

    const promptBox = screen.getByLabelText('正向提示词 (Base Prompt)') as HTMLTextAreaElement
    expect(promptBox.value).toContain('__sky_mood__')
    expect(screen.getByText(/通配符 __sky_mood__/)).toBeVisible()

    // Character Card creation & instantiation
    await user.click(screen.getByRole('tab', { name: /角色卡/ }))
    await user.type(screen.getByLabelText('角色卡名称'), '白发魔女')
    fireEvent.change(screen.getByLabelText('角色卡正向词'), { target: { value: '1girl, white_hair, witch_hat' } })
    await user.click(screen.getByRole('button', { name: /保存角色卡/ }))
    await user.click(await screen.findByRole('button', { name: /载入角色/ }))
    expect((await screen.findByLabelText('角色 #1 正向提示词') as HTMLTextAreaElement).value).toBe(
      '1girl, white_hair, witch_hat',
    )
  })

  it('rejects oversized XY sweeps and restores a starred 2x2 sweep recipe from the filtered Gallery', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    await client.upsertSnippet({ id: 'lighting', name: '赛博光影', text: 'neon_lights, depth_of_field' })
    await client.upsertWildcard({ id: 'sky', name: 'sky_mood', entries: ['starry_sky', 'sunset'] })
    const query = vi.spyOn(client, 'listArchivedImages')
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '挂载至配方' }))
    await user.click(screen.getByRole('tab', { name: /通配符/ }))
    await user.click(await screen.findByRole('button', { name: '插入 __sky_mood__' }))

    await user.click(screen.getByRole('button', { name: /XY 变量矩阵/ }))
    const xyDialog = await screen.findByRole('dialog')

    const xInput = within(xyDialog).getByLabelText('X 轴取值列表')
    const yInput = within(xyDialog).getByLabelText('Y 轴取值列表')
    fireEvent.change(xInput, { target: { value: '1-10:1' } })
    await user.selectOptions(within(xyDialog).getByLabelText('Y 轴变量'), 'steps')
    fireEvent.change(yInput, { target: { value: '10-14:1' } })

    // 10 * 5 = 50 cells > 40 limit -> rejected with alert and disabled submit button
    expect(within(xyDialog).getByRole('alert')).toHaveTextContent('最多允许 40 个单元格')
    expect(within(xyDialog).getByRole('button', { name: /提交 XY 矩阵扫描/ })).toBeDisabled()

    // Valid 2x2 sweep (4 cells, Opus free)
    fireEvent.change(xInput, { target: { value: '5.5, 7.0' } })
    fireEvent.change(yInput, { target: { value: '20, 24' } })
    expect(within(xyDialog).queryByRole('alert')).not.toBeInTheDocument()

    const submitXyBtn = within(xyDialog).getByRole('button', { name: /提交 XY 矩阵扫描 \(4 格\)/ })
    await waitFor(() => expect(submitXyBtn).toBeEnabled())
    await user.click(submitXyBtn)

    // Wait for all 4 cells + composite xy-grid sheet to finish indexing
    await waitFor(async () => {
      const imgs = await client.listArchivedImages()
      expect(imgs.length).toBeGreaterThanOrEqual(5)
    }, { timeout: 3000 })

    // Change the active recipe first: a no-op restore must not pass this test.
    await user.click(screen.getByRole('tab', { name: /提示词与多角色/ }))
    const prompt = screen.getByLabelText('正向提示词 (Base Prompt)')
    fireEvent.change(prompt, { target: { value: 'different draft' } })
    expect(prompt).toHaveValue('different draft')
    await user.click(screen.getByRole('button', { name: '图库' }))
    expect(await screen.findByRole('heading', { name: '本地图库' })).toBeVisible()
    expect(await screen.findByText('XY 对比矩阵')).toBeVisible()

    await user.click(screen.getByRole('button', { name: '加入收藏' }))
    await user.click(screen.getByRole('button', { name: /仅看收藏/ }))
    const galleryGrid = screen.getByRole('list', { name: '归档作品网格' })
    await waitFor(() => expect(within(galleryGrid).getAllByRole('listitem')).toHaveLength(1))
    fireEvent.change(screen.getByLabelText('搜索归档图片'), { target: { value: 'neon_lights' } })
    await waitFor(() => expect(query).toHaveBeenCalledWith(expect.objectContaining({
      searchQuery: 'neon_lights', starredOnly: true,
    })))
    expect(within(galleryGrid).getAllByRole('listitem')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: /一键回填至工作台/ }))
    expect(await screen.findByLabelText('正向提示词 (Base Prompt)')).toHaveValue('__sky_mood__, ')
    expect(screen.getByText(/已从归档作品/)).toBeVisible()
  })

  it('reverse-imports PNG metadata and Vibe files through the same input', async () => {
    const user = userEvent.setup()
    render(<App client={createPreviewIpc(opusAccount)} />)
    const importedComment = JSON.stringify({
      model: 'nai-diffusion-4-5-full',
      prompt: '1girl, cherry_blossoms, backlighting, very aesthetic, masterpiece, no text',
      uc: 'blurry, lowres',
      width: 1216,
      height: 832,
      steps: 26,
      scale: 5.5,
      sampler: 'k_dpmpp_2m_sde',
      seed: 88997766,
      use_coords: true,
      characterPrompts: [
        { prompt: 'girl, silver_hair', uc: 'bad_hands', center: { x: 0.3, y: 0.5 }, enabled: true },
      ],
    })
    const pngFile = buildPngWithTextChunks(
      { Comment: importedComment, Source: 'NovelAI Diffusion V4.5 4BDE2A90' },
      'reverse-fixture.png',
    )

    const reverseInput = await screen.findByLabelText('导入图片 / Vibe 逆向解析')
    await user.upload(reverseInput, pngFile)

    expect(await screen.findByText('已从图片元数据完整还原生成配方')).toBeVisible()
    expect(screen.getByText(/来源 · PNG Comment/)).toBeVisible()

    await user.click(screen.getByRole('tab', { name: /提示词与多角色/ }))
    expect((screen.getByLabelText('正向提示词 (Base Prompt)') as HTMLTextAreaElement).value).toBe(
      '1girl, cherry_blossoms, backlighting',
    )
    expect((screen.getByLabelText('随机种子 Seed') as HTMLInputElement).value).toBe('88997766')

    // Import a .naiv4vibe file via the same global import entry
    const vibePayload = JSON.stringify({
      identifier: 'novelai-vibe-transfer',
      version: 1,
      type: 'encoding',
      id: 'a'.repeat(64),
      name: 'Nocturnal Ink Vibe',
      importInfo: { strength: 0.65, information_extracted: 0.7 },
      encodings: {
        'v4-5full': {
          p1: { encoding: 'encoded-vector-payload' },
        },
      },
    })
    const vibeFile = new File([vibePayload], 'nocturnal.naiv4vibe', { type: 'application/json' })
    await user.upload(reverseInput, vibeFile)
    expect(await screen.findByText('Nocturnal Ink Vibe')).toBeVisible()
  })

  it('applies the same local conditioning and snippet policy before and after changing imported fields', () => {
    const before = createDefaultRecipe()
    before.seed = 27
    before.snippetIds = ['pinned']
    before.img2img = { imageBase64: 'base', strength: 0.7, noise: 0.1 }
    before.preciseReferences = [{
      imageBase64: 'private', kind: 'style', strength: 0.5, fidelity: 0.9, preferSameOutfit: false, enabled: true,
    }]
    const source = { ...createDefaultRecipe(), seed: 58, prompt: 'orchard', snippetIds: ['foreign'] }
    const initial = applyImport(before, source, ALL_FIELDS)
    expect(initial).toMatchObject({ seed: 58, prompt: 'orchard', snippetIds: ['pinned'], img2img: null, preciseReferences: before.preciseReferences })
    expect(applyImport(before, source, { ...ALL_FIELDS, seed: false })).toEqual({ ...initial, seed: 27 })
    expect(applyImport(before, source, { ...ALL_FIELDS, settings: false }).img2img).toEqual(before.img2img)
  })

  it('distinguishes Vibe documents, cards and ordinary PNG drops without creating paid sources', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const reverse = vi.spyOn(client, 'reverseImportImage')
    const prepare = vi.spyOn(client, 'prepareVibeFromImage')
    const { container } = render(<App client={client} />)
    const input = await screen.findByLabelText('导入 Vibe 文件')
    const root = container.querySelector('.studio')!
    const drop = (file: File) => fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [file] } })
    const payload = (name: string) => JSON.stringify({
      identifier: 'novelai-vibe-transfer', version: 1, type: 'encoding', name,
      encodings: { v45full: { h1: { encoding: 'VECTOR' } } },
    })
    await user.upload(input, new File([payload('json-one')], 'one.JSON'))
    expect(await screen.findByText('json-one')).toBeVisible()
    const Comment = JSON.stringify({ prompt: 'imported landscape', steps: 26 })
    await user.upload(input, buildPngWithTextChunks({ Comment, naidata: btoa(payload('only-vibe')) }))
    expect(await screen.findByText('only-vibe')).toBeVisible()
    for (const name of ['sample.naiv4vibe.png', 'bundle.naiv4vibebundle.png']) {
      drop(buildPngWithTextChunks({ Comment, naidata: btoa(payload(name)) }, name))
      expect(await screen.findByText(name, { selector: '.conditioning-card *' })).toBeVisible()
    }
    expect(reverse).not.toHaveBeenCalled()
    drop(buildPngWithTextChunks({ naidata: btoa(payload('standalone-card')) }))
    expect(await screen.findByText('standalone-card')).toBeVisible()
    drop(makeDummyPngFile('nothing.png'))
    expect(await screen.findByText(/未在该图片中检测到/)).toBeVisible()
    expect(prepare).not.toHaveBeenCalled()
    drop(buildPngWithTextChunks({ Comment, naidata: btoa(payload('attached')) }))
    expect(await screen.findByText('attached')).toBeVisible()
    expect(screen.getByLabelText('正向提示词 (Base Prompt)')).toHaveValue('imported landscape')
    expect(screen.queryByText('standalone-card')).not.toBeInTheDocument()
    drop(new File([JSON.stringify({ vibes: Array.from({ length: 16 }, () => JSON.parse(payload('overflow'))) })], 'over.json'))
    expect(await screen.findByText(/超出上限，本次未导入/)).toBeVisible()
    expect(screen.queryByText('overflow')).not.toBeInTheDocument()
  })

  it('uses native save on desktop and never falls back to a download after cancellation', async () => {
    const user = userEvent.setup()
    const client = { ...createPreviewIpc(opusAccount), preview: false, saveVibeBundle: vi.fn().mockResolvedValue(false) }
    const download = vi.spyOn(client, 'exportVibeBundle')
    render(<App client={client} />)
    await user.upload(await screen.findByLabelText('上传图片提取 Vibe'), makeDummyPngFile())
    await user.click(await screen.findByRole('button', { name: /导出 Vibe 包/ }))
    expect(client.saveVibeBundle).toHaveBeenCalledOnce()
    expect(client.saveVibeBundle).toHaveBeenLastCalledWith(expect.any(Array), false)
    await user.click(screen.getByText(/私用备份（含参考素材）/))
    await user.click(screen.getByRole('button', { name: '含原图和遮罩另存' }))
    expect(client.saveVibeBundle).toHaveBeenLastCalledWith(expect.any(Array), true)
    await user.click(screen.getByRole('button', { name: /导出 Vibe 包/ }))
    expect(client.saveVibeBundle).toHaveBeenLastCalledWith(expect.any(Array), false)
    expect(download).not.toHaveBeenCalled()
  })

  it('exports only portable vectors by default and never invents an encoding for a preview image', async () => {
    vi.stubGlobal('crypto', webcrypto)
    try {
      const client = createPreviewIpc(opusAccount)
      const item = await client.prepareVibeFromImage(PREVIEW_PNG_BASE64, 'private-file', 0.7, 0.4)
      item.mask = 'cHJpdmF0ZQ=='
      await expect(client.exportVibeBundle([item], false)).rejects.toMatchObject({ code: 'Validation' })
      item.encodings = [{ model: 'nai-diffusion-4-5-full', paramsSha256: 'a'.repeat(64), encoding: 'saved-vector' }]
      const safe = await client.exportVibeBundle([item], false)
      expect(safe).not.toContain(PREVIEW_PNG_BASE64)
      expect(safe).not.toContain(item.mask)
      expect(safe).not.toContain('private-file')
      expect(JSON.parse(safe)).toMatchObject({ type: 'encoding', id: expect.stringMatching(/^[a-f0-9]{64}$/) })
      const [roundtrip] = await client.importVibeFile(btoa(safe), 'share.naiv4vibe')
      expect(roundtrip.encodings).toEqual(item.encodings)
      expect(roundtrip.imageBase64).toBeNull()
      expect(roundtrip.mask).toBeNull()
      const backup = await client.exportVibeBundle([item], true, true)
      const [restored] = await client.importVibeFile(btoa(backup), 'backup.naiv4vibebundle')
      expect(restored).toMatchObject({ imageBase64: item.imageBase64, mask: item.mask, thumbnail: item.thumbnail })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('supports window-wide OS drag-and-drop overlay for PNG reverse import and selective field toggles', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const { container } = render(<App client={client} />)

    const seedInput = (await screen.findByLabelText('随机种子 Seed')) as HTMLInputElement
    await user.type(seedInput, '12345')
    expect(seedInput.value).toBe('12345')

    const studioRoot = container.querySelector('.studio')!
    const droppedPng = buildPngWithTextChunks(
      {
        Comment: JSON.stringify({
          model: 'nai-diffusion-5-curated',
          prompt: '1girl, night_sky, starry_sky',
          uc: 'lowres',
          width: 1024,
          height: 1024,
          steps: 24,
          scale: 6.5,
          seed: 99887766,
        }),
        Source: 'NovelAI Diffusion V5 DB276663',
      },
      'dropped.png',
    )

    fireEvent.dragEnter(studioRoot, {
      dataTransfer: { types: ['Files'], files: [droppedPng] },
    })
    expect(await screen.findByText('释放文件以逆向导入配方或 Vibe')).toBeVisible()

    fireEvent.drop(studioRoot, {
      dataTransfer: { types: ['Files'], files: [droppedPng] },
    })

    await waitFor(() => {
      expect(screen.queryByText('释放文件以逆向导入配方或 Vibe')).not.toBeInTheDocument()
    })
    expect(await screen.findByText('已从图片元数据完整还原生成配方')).toBeVisible()
    expect((screen.getByLabelText('正向提示词 (Base Prompt)') as HTMLTextAreaElement).value).toBe(
      '1girl, night_sky, starry_sky',
    )
    expect((screen.getByLabelText('随机种子 Seed') as HTMLInputElement).value).toBe('99887766')

    // Uncheck selective "Seed" import -> restores prior workbench seed (12345) while keeping imported prompt
    const selectiveGroup = screen.getByRole('group', { name: '选择导入字段' })
    await user.click(within(selectiveGroup).getByLabelText('Seed'))
    expect((screen.getByLabelText('随机种子 Seed') as HTMLInputElement).value).toBe('12345')
    expect((screen.getByLabelText('正向提示词 (Base Prompt)') as HTMLTextAreaElement).value).toBe(
      '1girl, night_sky, starry_sky',
    )
  })

  it('handles upload-only Img2Img, V4.5 Vibe image preparation & export, stage-to-card saving, and pure parity helpers', async () => {
    // Pure parity helper invariants
    expect(snapV45Coord(0)).toBe(0.1)
    expect(snapV45Coord(0.19)).toBe(0.1)
    expect(snapV45Coord(0.21)).toBe(0.3)
    expect(snapV45Coord(0.55)).toBe(0.5)
    expect(snapV45Coord(0.99)).toBe(0.9)
    expect(parseXyValues('steps', '16-28:6')).toEqual(['16', '22', '28'])
    expect(adjustTagWeightPure('solo, depth_of_field', 8, 8, -0.1)).toEqual({
      prompt: 'solo, 0.9::depth_of_field::',
      selectionStart: 6,
      selectionEnd: 27,
    })

    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const exportSpy = vi.spyOn(client, 'exportVibeBundle')
    if (!URL.createObjectURL) {
      URL.createObjectURL = vi.fn(() => 'blob:preview')
      URL.revokeObjectURL = vi.fn()
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    }

    render(<App client={client} />)

    // Upload Img2Img base image and clear it
    const img2imgInput = await screen.findByLabelText('上传 Img2Img 底图')
    await user.upload(img2imgInput, makeDummyPngFile('base.png'))
    expect(await screen.findByText('已载入重绘底图')).toBeVisible()
    fireEvent.change(screen.getByLabelText('重绘幅度 Strength'), { target: { value: '0.45' } })
    expect(screen.getByLabelText('重绘幅度 Strength')).toHaveValue('0.45')
    expect(screen.getByLabelText('当前重绘底图')).toHaveTextContent('0.45')
    await user.click(screen.getByRole('button', { name: '移除底图' }))
    expect(screen.queryByText('已载入重绘底图')).not.toBeInTheDocument()

    // Switch to V4.5 Full, create two Vibes from images, toggle normalization & export bundle
    await user.click(screen.getByRole('button', { name: /V4\.5 Full/ }))
    const vibeImgInput = screen.getByLabelText('上传图片提取 Vibe')
    await user.upload(vibeImgInput, makeDummyPngFile('vibe-alpha.png'))
    expect(await screen.findByText('vibe-alpha')).toBeVisible()
    await user.upload(vibeImgInput, makeDummyPngFile('vibe-beta.png'))
    expect(await screen.findByText('vibe-beta')).toBeVisible()
    expect(screen.getByText('多 Vibe 强度总和超 1.0 时自动归一化')).toBeVisible()

    vi.stubGlobal('crypto', webcrypto)
    try {
      await user.click(screen.getByText(/私用备份（含参考素材）/))
      await user.click(screen.getByRole('button', { name: '含原图和遮罩另存' }))
      expect(exportSpy).toHaveBeenCalledWith(expect.any(Array), true, true)
      await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled())
    } finally {
      vi.unstubAllGlobals()
    }

    // Save a character directly from CharacterStage into Character Cards library
    const stage = within(screen.getByLabelText('多角色空间提示词与 2D 舞台'))
    await user.click(stage.getByRole('button', { name: /添加角色/ }))
    await user.click(stage.getByLabelText('角色 #1 正向提示词'))
    await user.paste('1boy, blue_eyes')
    await user.click(stage.getByRole('button', { name: /存为角色卡/ }))
    const cardNameInput = stage.getByLabelText('角色 #1 角色卡名称')
    await user.clear(cardNameInput)
    await user.type(cardNameInput, '蓝瞳少年')
    await user.click(stage.getByRole('button', { name: '确认保存角色卡' }))

    await user.click(screen.getByRole('tab', { name: /角色卡/ }))
    expect(await screen.findByText('蓝瞳少年')).toBeVisible()
    expect((await client.listCharacterCards())[0].vibes).toHaveLength(2)
  })

  it('binds destructive gallery confirmation to one image and ignores out-of-order search results', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const first = makeArchiveFixture(1)
    const second = makeArchiveFixture(2)
    let resolveSlow!: (result: ArchivedImage[]) => void
    const slow = new Promise<ArchivedImage[]>((resolve) => { resolveSlow = resolve })
    const query = vi.spyOn(client, 'listArchivedImages').mockImplementation(async (params) => {
      if (params?.searchQuery === 'slow') return slow
      if (params?.searchQuery === 'new') return [second]
      return [first, second]
    })
    const remove = vi.spyOn(client, 'deleteArchivedImage').mockResolvedValue(undefined)
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '图库' }))
    await user.click(await screen.findByRole('button', { name: '删除记录' }))
    expect(screen.getByRole('button', { name: '同时删除本地 PNG' })).toBeVisible()
    const input = screen.getByLabelText('搜索归档图片')
    fireEvent.change(input, { target: { value: 'slow' } })
    await waitFor(() => expect(query).toHaveBeenCalledWith(expect.objectContaining({ searchQuery: 'slow' })))
    fireEvent.change(input, { target: { value: 'new' } })
    await waitFor(() => expect(screen.getByText('1 张 PNG')).toBeVisible())
    expect(screen.queryByRole('button', { name: '同时删除本地 PNG' })).not.toBeInTheDocument()
    await act(async () => resolveSlow([first]))
    expect(screen.getByRole('listitem')).toHaveAttribute('data-image-id', second.id)
    expect(remove).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '删除记录' }))
    await user.click(screen.getByRole('button', { name: '仅移出索引' }))
    expect(remove).toHaveBeenCalledWith(second.id, false)
  })

  it('pages beyond 100 images and keeps the starred filter after reindex and unstar', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const fixtures = Array.from({ length: 101 }, (_, idx) => makeArchiveFixture(idx))
    fixtures[100].starred = true
    vi.spyOn(client, 'listArchivedImages').mockImplementation(async (params = {}) => {
      const rows = params.starredOnly ? fixtures.filter((img) => img.starred) : fixtures
      const offset = params.offset ?? 0
      return rows.slice(offset, offset + (params.limit ?? 50))
    })
    vi.spyOn(client, 'toggleArchivedStar').mockImplementation(async (id, starred) => {
      const img = fixtures.find((image) => image.id === id)!
      img.starred = starred
      return { ...img }
    })
    const reindex = vi.spyOn(client, 'reindexArchive').mockResolvedValue(0)
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '图库' }))
    await user.click(await screen.findByRole('button', { name: '下一页' }))
    await waitFor(() => expect(screen.getByText('第 2 页')).toBeVisible())
    await user.click(await screen.findByRole('button', { name: '下一页' }))
    await waitFor(() => expect(screen.getByText('1 张 PNG')).toBeVisible())
    expect(screen.getByRole('listitem')).toHaveAttribute('data-image-id', 'arch-100')
    await user.click(screen.getByRole('button', { name: '仅看收藏' }))
    await waitFor(() => expect(screen.queryByText('第 3 页')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: '重新扫描归档目录' }))
    expect(reindex).toHaveBeenCalledOnce()
    await user.click(await screen.findByRole('button', { name: '取消收藏' }))
    await waitFor(() => expect(screen.getByText('0 张 PNG')).toBeVisible())
  })

  it('budgets all samples and excess Vibe slots per image, not per batch', async () => {
    const client = createPreviewIpc(opusAccount)
    const recipe = createDefaultRecipe('nai-diffusion-4-5-full')
    Object.assign(recipe, { width: 832, height: 1216, steps: 28, nSamples: 2 })
    const vibe = await client.prepareVibeFromImage(PREVIEW_PNG_BASE64, 'Ink', 1, 0.7)
    recipe.vibes = Array.from({ length: 5 }, (_, i) => ({
      ...vibe, id: `cached-${i}`,
      encodings: [{ model: recipe.model, paramsSha256: createHash('sha256').update('information_extracted:1').digest('hex'), encoding: `vector-${i}` }],
    }))
    expect((await client.estimateCost(recipe)).totalAnlas).toBe(44)
    recipe.nSamples = 1
    expect((await client.estimateCost(recipe, 2)).totalAnlas).toBe(4)
  })

  it('keeps the marginal price of each preview job instead of averaging a one-time encoding', async () => {
    const client = createPreviewIpc(opusAccount)
    await client.pauseQueue()
    const recipe = createDefaultRecipe('nai-diffusion-4-5-full')
    const vibe = await client.prepareVibeFromImage(PREVIEW_PNG_BASE64, 'Ink', 1, 0.7)
    recipe.vibes = [vibe]
    const quote = await client.estimateCost(recipe, 3)
    expect(quote.totalAnlas).toBe(2)
    const jobs = await client.enqueueGeneration(recipe, 3, quote.allowPaidSpendToken)
    expect(jobs.map((job) => job.estimatedAnlas)).toEqual([2, 0, 0])
    const samePixels = { ...vibe, id: 'also-ink' }
    recipe.vibes = [vibe, samePixels]
    expect((await client.estimateCost(recipe)).totalAnlas).toBe(2)
    samePixels.mask = PREVIEW_PNG_BASE64
    expect((await client.estimateCost(recipe)).totalAnlas).toBe(4)
  })

  it('does not roll back a live Running update when resume returns an older snapshot', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    await client.pauseQueue()
    const [paused] = await client.enqueueGeneration(createDefaultRecipe(), 1)
    let publish: ((items: QueueRow[]) => void) | undefined
    const listen = client.listen.bind(client)
    vi.spyOn(client, 'listen').mockImplementation(async (event, handler) => {
      if (event === 'QueueUpdated') publish = handler as (items: QueueRow[]) => void
      return listen(event, handler)
    })
    vi.spyOn(client, 'resumeQueue').mockImplementationOnce(async () => {
      publish?.([{ ...paused, status: 'Running' }])
      return [{ ...paused, status: 'Pending' }]
    })
    render(<App client={client} />)
    await user.click(await screen.findByRole('tab', { name: /生成队列/ }))
    expect(await screen.findByText('已暂停')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /继续队列/ }))
    expect(await screen.findByText('生成中')).toBeVisible()
    expect(screen.queryByText('排队中')).toBeNull()
  })

  it('quotes only cost fields, skips prompt edits and submits the original conditioning images without a preview token', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const quotes = vi.spyOn(client, 'estimateCost')
    const xy = vi.spyOn(client, 'estimateXyCost')
    const enqueue = vi.spyOn(client, 'enqueueGeneration').mockResolvedValue([])
    render(<App client={client} />)
    await user.upload(await screen.findByLabelText('上传 Img2Img 底图'), makeDummyPngFile('base.png'))
    await user.upload(screen.getByLabelText('上传精准参考图'), makeDummyPngFile('ref.png'))
    await user.upload(screen.getByLabelText('上传图片提取 Vibe'), makeDummyPngFile('suspended.png'))
    // FileReader and preparation can finish after upload() returns. Wait for the
    // last conditioning change before using the current quote as the baseline.
    await screen.findByLabelText('移除 Vibe suspended')
    const submit = screen.getByRole('button', { name: '生成 / 加入队列' })
    await waitFor(() => expect(submit).toBeEnabled())
    const preview = quotes.mock.calls.at(-1)![0]
    expect(preview.img2img?.imageBase64).toBe('')
    expect(preview.preciseReferences[0].imageBase64).toBe('')
    expect(preview.vibes).toHaveLength(0)
    quotes.mockClear()
    await user.type(screen.getByLabelText('正向提示词 (Base Prompt)'), 'private prompt')
    expect(submit).toBeEnabled()
    await user.click(submit)
    const [actual, , token] = enqueue.mock.calls[0]
    expect(token).toBeNull()
    expect(actual.prompt).toBe('private prompt')
    expect(actual.img2img?.imageBase64).toBeTruthy()
    expect(actual.preciseReferences[0].imageBase64).toBeTruthy()
    expect(actual.vibes[0].imageBase64).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /XY 变量矩阵/ }))
    await waitFor(() => expect(xy).toHaveBeenCalled())
    expect(xy.mock.calls.at(-1)![0].recipe).toMatchObject({ prompt: '', img2img: { imageBase64: '' }, vibes: [] })
    expect(quotes).not.toHaveBeenCalled()
  })

  it('uses the native batch price verbatim and never substitutes a free estimate on failure', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    const estimate = vi.spyOn(client, 'estimateCost').mockResolvedValue({
      totalAnlas: 17,
      lineItems: [{ label: 'Batch', quantity: 1, unitAnlas: 17, totalAnlas: 17 }],
      allowPaidSpendToken: 'fixture-price',
    })
    render(<App client={client} />)
    const count = await screen.findByLabelText('批量生成次数')
    await user.selectOptions(count, '3')
    await waitFor(() => expect(estimate).toHaveBeenCalledWith(expect.anything(), 3))
    expect(await screen.findByTitle('Batch: 1 × 17 = 17 Anlas')).toHaveTextContent('预计消耗 17 Anlas')
    estimate.mockRejectedValue({ code: 'Network' })
    await user.selectOptions(count, '4')
    expect(await screen.findByText('预估失败')).toBeVisible()
    expect(screen.queryByText('预计免费', { exact: false })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成 / 加入队列' })).toBeDisabled()
  })

  it('deduplicates Gallery PNG reads to O(N), hydrates items >36, and isolates Gallery filters from Workbench recent images', async () => {
    const user = userEvent.setup()
    const fixtures = Array.from({ length: 42 }, (_, i) => makeArchiveFixture(i))
    const readCounts = new Map<string, number>()
    const base = createPreviewIpc(opusAccount)
    const client: StudioIpc = {
      ...base,
      listArchivedImages: vi.fn(async (params) => {
        if (params?.searchQuery === 'non-existent-tag') return []
        return fixtures
      }),
      readArchivedImageDataUrl: vi.fn(async (id) => {
        readCounts.set(id, (readCounts.get(id) ?? 0) + 1)
        await new Promise((resolve) => setTimeout(resolve, 4))
        return `data:image/png;base64,${PREVIEW_PNG_BASE64}`
      }),
    }

    render(<App client={client} />)
    expect(await screen.findByText('Seed 2000')).toBeVisible()

    // Switch to Gallery -> inspect item #40 (beyond initial 24/36 batch) and verify single-read O(N) guarantee
    await user.click(screen.getByRole('button', { name: '图库' }))
    const grid = await screen.findByRole('list', { name: '归档作品网格' })
    await waitFor(() => expect(within(grid).getAllByRole('listitem')).toHaveLength(42))

    await user.click(within(grid).getAllByRole('listitem')[40])
    await waitFor(() => expect(readCounts.get('arch-40') ?? 0).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 120))
    const maxReads = Math.max(0, ...Array.from(readCounts.values()))
    expect(maxReads).toBe(1)
    expect([...readCounts.keys()]).toEqual(['arch-0', 'arch-40'])

    // Filter Gallery to 0 matches, then return to Workbench -> recent output Seed 2000 remains intact
    await user.type(screen.getByLabelText('搜索归档图片'), 'non-existent-tag')
    await waitFor(() => expect(screen.getByText('0 张 PNG')).toBeVisible())
    await user.click(screen.getByRole('button', { name: '工作台' }))
    expect(screen.getByText('Seed 2000')).toBeVisible()
  })

  it('only requests visible thumbnails, loads editable recipes on demand and exports an explicit native copy', async () => {
    const user = userEvent.setup()
    const { recipe, ...entry } = makeArchiveFixture(17)
    let intersect!: (target: Element) => void
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
        intersect = (target) => callback([{ target, isIntersecting: true }])
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    try {
      const client: StudioIpc = {
        ...createPreviewIpc(opusAccount), preview: false,
        listArchivedImages: vi.fn(async (params) => params?.limit === 12 ? [] : [entry]),
        readArchiveThumbnail: vi.fn(async () => `data:image/png;base64,${PREVIEW_PNG_BASE64}`),
        readArchivedImageDataUrl: vi.fn(async () => `data:image/png;base64,${PREVIEW_PNG_BASE64}`),
        getArchiveDetails: vi.fn(async () => ({
          prompt: 'archived detail', negativePrompt: '', characters: [], steps: 24,
          sampler: 'k_euler_ancestral', scale: 6, canExportVibe: true,
        })),
        getArchivedRecipe: vi.fn(async () => recipe),
        saveArchivedVibePng: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
      }
      render(<App client={client} />)
      await user.click(await screen.findByRole('button', { name: '图库' }))
      const card = await screen.findByRole('listitem')
      expect(await screen.findByText('archived detail')).toBeVisible()
      expect(client.readArchiveThumbnail).not.toHaveBeenCalled()
      await act(async () => intersect(card))
      expect(client.readArchiveThumbnail).toHaveBeenCalledWith(entry.id)
      const save = screen.getByRole('button', { name: /导出含 Vibe 向量/ })
      await user.click(save)
      expect(screen.queryByText('已保存 PNG 副本')).not.toBeInTheDocument()
      await user.click(save)
      expect(client.saveArchivedVibePng).toHaveBeenCalledWith(entry.id)
      expect(await screen.findByText('已保存 PNG 副本')).toBeVisible()
      expect(client.getArchivedRecipe).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: '一键回填至工作台' }))
      expect(client.getArchivedRecipe).toHaveBeenCalledWith(entry.id)
      expect(await screen.findByLabelText('正向提示词 (Base Prompt)')).toHaveValue('tag_17')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('discards stale gallery and recent reads when changing the archive directory', async () => {
    const user = userEvent.setup()
    let finish!: (items: ArchivedImage[]) => void
    const old = new Promise<ArchivedImage[]>((resolve) => { finish = resolve })
    const base = createPreviewIpc(opusAccount)
    const client: StudioIpc = {
      ...base, preview: false,
      chooseArchiveDirectory: async () => '/new-scope',
      listArchivedImages: vi.fn(async () => {
        const { settings } = await base.getBootstrapState()
        return settings.archiveDir === '/new-scope' ? [makeArchiveFixture(9)] : old
      }),
      readArchivedImageDataUrl: vi.fn(async () => `data:image/png;base64,${PREVIEW_PNG_BASE64}`),
    }
    render(<App client={client} />)
    await user.click(await screen.findByRole('button', { name: '图库' }))
    await waitFor(() => expect(client.listArchivedImages).toHaveBeenCalledTimes(2))
    await user.click(screen.getByRole('button', { name: /^(选择|更改)归档目录$/ }))
    expect(await screen.findByRole('listitem')).toHaveAttribute('data-image-id', 'arch-9')
    await act(async () => finish([makeArchiveFixture(2)]))
    expect(screen.getByRole('listitem')).toHaveAttribute('data-image-id', 'arch-9')
    await user.click(screen.getByRole('button', { name: '工作台' }))
    expect(await screen.findByText('Seed 2009')).toBeVisible()
    expect(client.readArchivedImageDataUrl).not.toHaveBeenCalledWith('arch-2')
  })

  it('surfaces Library CRUD errors without losing drafts, deduplicates CharacterCard references, and preserves live QueueUpdated status', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)

    // QueueUpdated delivers Running before enqueueGeneration promise settles
    let queueHandler: ((items: QueueItem[]) => void) | null = null
    const origListen = client.listen.bind(client)
    vi.spyOn(client, 'listen').mockImplementation(async (event, handler) => {
      if (event === 'QueueUpdated') {
        queueHandler = handler as (items: QueueItem[]) => void
      }
      return origListen(event, handler)
    })
    vi.spyOn(client, 'enqueueGeneration').mockImplementationOnce(async (recipe) => {
      const runningItem: QueueItem = {
        id: 'q-live-fast',
        recipe,
        resolved: { prompt: recipe.prompt, negativePrompt: '', seed: 777, characters: [] },
        status: 'Running',
        estimatedAnlas: 0,
        error: null,
        sweepId: null,
        archivedImageIds: [],
        createdAt: 1,
      }
      queueHandler?.([runningItem])
      // Return older Pending snapshot after live Running event already arrived
      return [{ ...runningItem, status: 'Pending' }]
    })

    render(<App client={client} />)

    // 1. Library duplicate snippet name surfaces alert and retains typed draft
    const snipName = (await screen.findByLabelText('词条名称')) as HTMLInputElement
    const snipBody = screen.getByLabelText('词条内容') as HTMLTextAreaElement
    await user.type(snipName, '胶片光')
    await user.type(snipBody, 'film_grain')
    await user.click(screen.getByRole('button', { name: /新建词条/ }))
    expect(snipName.value).toBe('')

    await user.type(snipName, '胶片光')
    await user.type(snipBody, 'duplicate_body')
    await user.click(screen.getByRole('button', { name: /新建词条/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('同名素材')
    expect(snipName.value).toBe('胶片光')

    // 2. Character Card with bound PreciseReference deduplicates (kind, imageBase64) across repeated applies
    await user.upload(screen.getByLabelText('上传精准参考图'), makeDummyPngFile('bound-ref.png'))
    await user.click(screen.getByRole('tab', { name: /角色卡/ }))
    await user.type(screen.getByLabelText('角色卡名称'), '双子角色')
    await user.type(screen.getByLabelText('角色卡正向词'), '1girl, twin_braids')
    await user.click(screen.getByRole('button', { name: /保存角色卡/ }))
    const applyBtn = await screen.findByRole('button', { name: /载入角色/ })
    await user.click(applyBtn)
    await user.click(applyBtn)
    // Two characters instantiated, but Precise Reference remains 1/16 (not duplicated to 2/16 or 3/16)
    const refs = within(screen.getByRole('region', { name: '精准参考' }))
    expect(refs.getByText('1 / 16 张')).toBeVisible()
    expect(refs.getByText('已启用 1 个，每次 +5 Anlas')).toBeVisible()
    expect(screen.getByText('2 / 32 角色')).toBeVisible()

    // 3. Disable guardrail for direct enqueue test and verify Running status is not clobbered back to Pending
    await user.click(screen.getByRole('switch', { name: 'Anlas Guardrail' }))
    const generate = screen.getByRole('button', { name: /生成 \/ 加入队列/ })
    await waitFor(() => expect(generate).toBeEnabled())
    await user.click(generate)
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    expect(await screen.findByText('生成中')).toBeVisible()
  })

  it('guards PromptEditor caret on no-op shortcuts, preserves :: on weighted autocomplete, and cleans up unmounted inserters', async () => {
    // Weighted autocomplete with trailing space preserves closing `::`
    const weightedText = '1.2::白发:: '
    const span = extractAutocompleteToken(weightedText, 7)
    expect(span).not.toBeNull()
    expect(applyAutocompleteSuggestion(weightedText, span!, 'white_hair').text).toBe(
      '1.2::white_hair::, ',
    )

    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    render(<App client={client} />)

    // 1. No-op Ctrl+ArrowUp after trailing comma must not hijack caret on subsequent edit
    const promptBox = (await screen.findByLabelText('正向提示词 (Base Prompt)')) as HTMLTextAreaElement
    fireEvent.change(promptBox, { target: { value: '1girl, ' } })
    promptBox.setSelectionRange(7, 7)
    fireEvent.keyDown(promptBox, { key: 'ArrowUp', ctrlKey: true })
    promptBox.setSelectionRange(0, 0)
    fireEvent.change(promptBox, {
      target: { value: 'a1girl, ', selectionStart: 1, selectionEnd: 1 },
    })
    expect(promptBox.selectionStart).toBe(1)

    // 2. Unmounted PromptEditor cleans up inserter so inserting snippet on Queue tab never reverts restored prompt
    fireEvent.focus(promptBox)
    fireEvent.change(promptBox, { target: { value: 'stale_draft' } })
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    // Update prompt via reverse import while PromptEditor is unmounted
    const importedPng = buildPngWithTextChunks({
      Comment: JSON.stringify({
        model: 'nai-diffusion-5-full',
        prompt: 'restored_night_scene',
        width: 832,
        height: 1216,
        steps: 23,
        scale: 7,
        seed: 5566,
      }),
    })
    await user.upload(screen.getByLabelText('导入图片 / Vibe 逆向解析'), importedPng)
    await user.type(screen.getByLabelText('词条名称'), '光效')
    await user.type(screen.getByLabelText('词条内容'), 'backlighting')
    await user.click(screen.getByRole('button', { name: /新建词条/ }))
    await user.click(await screen.findByRole('button', { name: '插入提示词' }))
    await user.click(screen.getByRole('tab', { name: /提示词与多角色/ }))
    const remountedPrompt = (await screen.findByLabelText('正向提示词 (Base Prompt)')) as HTMLTextAreaElement
    expect(remountedPrompt.value).toContain('restored_night_scene')
    expect(remountedPrompt.value).toContain('backlighting')
    expect(remountedPrompt.value).not.toContain('stale_draft')
  })

  it('retains V5/V4.5 stage limits, UC controls and pointer capture semantics when switching models', async () => {
    const user = userEvent.setup()
    render(<App client={createPreviewIpc(opusAccount)} />)

    // V5 Medium disabled UC preset shows 'none' (matching Rust UcPreset::None)
    await user.click(await screen.findByRole('button', { name: 'Medium (14步极速)' }))
    const ucSelect = screen.getByLabelText('反向词预设') as HTMLSelectElement
    expect(ucSelect).toBeDisabled()
    expect(ucSelect.value).toBe('none')
    await user.click(screen.getByRole('button', { name: 'High (标准高精)' }))

    // V5 (7 chars) -> V4.5 caps enabled characters at 6, sets X/Y min=0.1 step=0.2, and releases pointer outside stage
    const addCharBtn = screen.getByRole('button', { name: /添加角色/ })
    for (let i = 0; i < 7; i += 1) {
      await user.click(addCharBtn)
    }
    const models = within(screen.getByLabelText('生成参数与参考控制'))
    await user.click(models.getByRole('button', { name: /V4\.5 Full/ }))
    const char7Toggle = screen.getByLabelText('启用角色 #7') as HTMLInputElement
    expect(char7Toggle).toBeDisabled()
    const board = screen.getByTestId('character-2d-stage')
    expect(within(board).getAllByRole('button', { name: /角色标记 #\d+/ })).toHaveLength(6)

    const char1X = screen.getByLabelText('角色 #1 X 坐标') as HTMLInputElement
    expect(char1X.min).toBe('0.1')
    expect(char1X.max).toBe('0.9')
    expect(char1X.step).toBe('0.2')

    const pin1 = within(board).getByRole('button', { name: '角色标记 #1' })
    // Synthetic pointerMove (buttons === 0 in jsdom) drags pin1 cleanly to snapped cell (0.9, 0.1)
    fireEvent.pointerDown(pin1, { clientX: 125, clientY: 125, pointerId: 1 })
    fireEvent.pointerMove(board, { clientX: 225, clientY: 25, pointerId: 1 })
    expect(char1X.value).toBe('0.9')
    // Releasing pointer outside stage stops drag so subsequent hover move does not reposition pin1
    fireEvent.pointerUp(document.body, { clientX: 240, clientY: 240, pointerId: 1 })
    fireEvent.pointerMove(board, { clientX: 15, clientY: 15, buttons: 0, pointerId: 1 })
    expect(char1X.value).toBe('0.9')
  })

  it('updates the Vibe cache badge for the target V4.5 model', async () => {
    const user = userEvent.setup()
    render(<App client={createPreviewIpc(opusAccount)} />)
    await user.click(await screen.findByRole('button', { name: /V4\.5 Full/ }))
    const fullOnlyVibe = new File(
      [
        JSON.stringify({
          identifier: 'novelai-vibe-transfer',
          version: 1,
          type: 'encoding',
          name: 'ModelScopedVibe',
          encodings: { v45full: { h1: { encoding: 'ENC_DATA' } } },
        }),
      ],
      'scoped.naiv4vibe',
      { type: 'application/json' },
    )
    await user.upload(screen.getByLabelText('导入 Vibe 文件'), fullOnlyVibe)
    const vibeCard = (await screen.findByText('ModelScopedVibe')).closest('.conditioning-card')!
    expect(vibeCard).toHaveTextContent('已有本模型向量')
    await user.click(screen.getByRole('button', { name: /V4\.5 Curated/ }))
    expect(vibeCard).toHaveTextContent('缺少本模型向量')
  })
})
