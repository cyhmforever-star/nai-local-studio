import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import { createPreviewIpc, PREVIEW_PNG_BASE64 } from '../lib/ipc'
import { adjustTagWeightPure, parseXyValues, snapV45Coord } from '../lib/recipe'
import type { AccountState, QueueItem } from '../types/domain'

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
    expect(within(dialog).getByText(/Generation \(nai-diffusion-5-full\)/)).toBeVisible()
    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    expect(enqueueSpy.mock.calls[0][2]).toBeNull()

    // Confirm paid Anlas spend -> re-submits with exact allowPaidSpendToken
    const confirmBtn = within(dialog).getByRole('button', { name: /确认消耗 .* Anlas 并执行/ })
    await user.click(confirmBtn)

    await waitFor(() => {
      expect(enqueueSpy).toHaveBeenCalledTimes(2)
    })
    expect(enqueueSpy.mock.calls[1][2]).toMatch(/^preview-confirm-/)

    // Live DenoisingFrame streams into the Center Stage viewport, then completes into Archived Image
    expect(await screen.findByText(/实时去噪预览 · Step/)).toBeVisible()
    expect(await screen.findByRole('button', { name: /锁定此 Seed/ })).toBeVisible()

    // Switch to Queue tab and verify Completed item + MaybeProcessed warning safety
    await user.click(screen.getByRole('tab', { name: /生成队列/ }))
    expect(await screen.findByText('已完成')).toBeVisible()

    // Simulate a MaybeProcessed billing-uncertain queue event from StudioCore
    const currentQueue = await client.listQueue()
    const uncertainItem: QueueItem = {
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
    expect(await screen.findByText('连接中断前可能已扣费，已禁止自动重试')).toBeVisible()
    await user.click(screen.getByRole('button', { name: /确认手动重试/ }))
    const retryDialog = await screen.findByRole('dialog')
    await user.click(within(retryDialog).getByRole('button', { name: /确认消耗 17 Anlas 并执行/ }))
    expect(maybeClient.retryQueueItem).toHaveBeenCalledWith('q-maybe-billed', 'retry-token-17')
  })

  it('manages Modular Library, validates & runs XY Matrix Sweeps, reverse-imports PNG & Vibe files, and restores recipes from Gallery', async () => {
    const user = userEvent.setup()
    const client = createPreviewIpc(opusAccount)
    render(<App client={client} />)

    // 1. Modular Library: Snippet, Wildcard & Character Card
    await user.type(await screen.findByLabelText('词条名称'), '赛博光影')
    await user.type(screen.getByLabelText('词条内容'), 'neon_lights, depth_of_field')
    await user.click(screen.getByRole('button', { name: /新建词条/ }))
    expect(await screen.findByText('赛博光影')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '挂载至配方' }))
    expect(screen.getByText('已挂载')).toBeVisible()

    // Wildcard creation & 1-click insertion into active prompt
    await user.click(screen.getByRole('tab', { name: /通配符/ }))
    await user.type(screen.getByLabelText('通配符名称'), 'sky_mood')
    await user.type(screen.getByLabelText('通配符候选项'), 'starry_sky\nsunset')
    await user.click(screen.getByRole('button', { name: /新建通配符/ }))
    await user.click(await screen.findByRole('button', { name: '插入 __sky_mood__' }))

    const promptBox = screen.getByLabelText('正向提示词 (Base Prompt)') as HTMLTextAreaElement
    expect(promptBox.value).toContain('__sky_mood__')
    expect(screen.getByText(/通配符 __sky_mood__/)).toBeVisible()

    // Character Card creation & instantiation
    await user.click(screen.getByRole('tab', { name: /角色卡/ }))
    await user.type(screen.getByLabelText('角色卡名称'), '白发魔女')
    await user.type(screen.getByLabelText('角色卡正向词'), '1girl, white_hair, witch_hat')
    await user.click(screen.getByRole('button', { name: /保存角色卡/ }))
    await user.click(await screen.findByRole('button', { name: /载入角色/ }))
    expect((await screen.findByLabelText('角色 #1 正向提示词') as HTMLTextAreaElement).value).toBe(
      '1girl, white_hair, witch_hat',
    )

    // 2. XY Matrix Sweep: > 40 cells rejection + valid 2x2 Opus-free sweep submission
    await user.click(screen.getByRole('button', { name: /XY 变量矩阵/ }))
    const xyDialog = await screen.findByRole('dialog')

    const xInput = within(xyDialog).getByLabelText('X 轴取值列表')
    const yInput = within(xyDialog).getByLabelText('Y 轴取值列表')
    await user.clear(xInput)
    await user.type(xInput, '1-10:1')
    await user.selectOptions(within(xyDialog).getByLabelText('Y 轴变量'), 'steps')
    await user.clear(yInput)
    await user.type(yInput, '10-14:1')

    // 10 * 5 = 50 cells > 40 limit -> rejected with alert and disabled submit button
    expect(within(xyDialog).getByRole('alert')).toHaveTextContent('最多允许 40 个单元格')
    expect(within(xyDialog).getByRole('button', { name: /提交 XY 矩阵扫描/ })).toBeDisabled()

    // Valid 2x2 sweep (4 cells, Opus free)
    await user.clear(xInput)
    await user.type(xInput, '5.5, 7.0')
    await user.clear(yInput)
    await user.type(yInput, '20, 24')
    expect(within(xyDialog).queryByRole('alert')).not.toBeInTheDocument()

    const submitXyBtn = within(xyDialog).getByRole('button', { name: /提交 XY 矩阵扫描 \(4 格\)/ })
    expect(submitXyBtn).not.toBeDisabled()
    await user.click(submitXyBtn)

    // Wait for all 4 cells + composite xy-grid sheet to finish indexing
    await waitFor(async () => {
      const imgs = await client.listArchivedImages()
      expect(imgs.length).toBeGreaterThanOrEqual(5)
    }, { timeout: 3000 })

    // 3. Reverse Import: PNG with tEXt Comment chunk + .naiv4vibe file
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

    const reverseInput = screen.getByLabelText('导入图片 / Vibe 逆向解析')
    await user.upload(reverseInput, pngFile)

    expect(await screen.findByText('已从图片元数据完整还原生成配方')).toBeVisible()
    expect(screen.getByText(/来源: PNG Comment/)).toBeVisible()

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

    // 4. Fullscreen Gallery: Search, Star filter, XY badge & 1-click "一键回填至工作台"
    await user.click(screen.getByRole('button', { name: '图库' }))
    expect(await screen.findByRole('heading', { name: '本地图库' })).toBeVisible()
    expect(await screen.findByText('XY 对比矩阵')).toBeVisible()

    // Star the currently inspected artwork, toggle starredOnly filter, then restore to workbench
    await user.click(screen.getByRole('button', { name: '加入收藏' }))
    await user.click(screen.getByRole('button', { name: /仅看收藏/ }))
    const galleryGrid = screen.getByRole('list', { name: '归档作品网格' })
    await waitFor(() => {
      expect(within(galleryGrid).getAllByRole('listitem')).toHaveLength(1)
    })

    const searchInput = screen.getByLabelText('搜索归档图片')
    await user.type(searchInput, 'neon_lights')
    await waitFor(() => {
      expect(within(galleryGrid).getAllByRole('listitem')).toHaveLength(1)
    })

    await act(async () => {
      await user.click(screen.getByRole('button', { name: /一键回填至工作台/ }))
    })

    // Automatically returns to Workbench with the archived image's recipe restored
    expect(await screen.findByLabelText('正向提示词 (Base Prompt)')).toHaveValue('__sky_mood__, ')
    expect(screen.getByText(/已从归档作品/)).toBeVisible()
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
    expect(screen.getByText('0.45')).toBeVisible()
    await user.click(screen.getByLabelText('清除 Img2Img 底图'))
    expect(screen.queryByText('已载入重绘底图')).not.toBeInTheDocument()

    // Switch to V4.5 Full, create two Vibes from images, toggle normalization & export bundle
    await user.click(screen.getByRole('button', { name: /V4\.5 Full/ }))
    const vibeImgInput = screen.getByLabelText('上传图片提取 Vibe')
    await user.upload(vibeImgInput, makeDummyPngFile('vibe-alpha.png'))
    await user.upload(vibeImgInput, makeDummyPngFile('vibe-beta.png'))
    expect(await screen.findByText('vibe-alpha')).toBeVisible()
    expect(await screen.findByText('vibe-beta')).toBeVisible()
    expect(screen.getByText('多 Vibe 强度总和超 1.0 时自动归一化')).toBeVisible()

    await user.click(screen.getByRole('button', { name: /导出 Vibe 包/ }))
    expect(exportSpy).toHaveBeenCalledOnce()

    // Save a character directly from CharacterStage into Character Cards library
    await user.click(screen.getByRole('button', { name: /添加角色/ }))
    await user.type(screen.getByLabelText('角色 #1 正向提示词'), '1boy, blue_eyes')
    await user.click(screen.getByRole('button', { name: /存为角色卡/ }))
    const cardNameInput = screen.getByLabelText('角色 #1 角色卡名称')
    await user.clear(cardNameInput)
    await user.type(cardNameInput, '蓝瞳少年')
    await user.click(screen.getByRole('button', { name: '确认保存角色卡' }))

    await user.click(screen.getByRole('tab', { name: /角色卡/ }))
    expect(await screen.findByText('蓝瞳少年')).toBeVisible()
  })
})
