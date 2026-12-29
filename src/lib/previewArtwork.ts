// In-memory demonstration image for the browser preview. There is no native
// generation or recognition here. Only a previous preview PNG can be the input.
import type { RetouchDraft } from '../types/retouch'
import { HALO_ALPHA, PAINT_ALPHA, renderMask } from './retouchMask'

function drawScene(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const sky = ctx.createLinearGradient(0, 0, 0, h)
  sky.addColorStop(0, '#102747')
  sky.addColorStop(0.36, '#88689d')
  sky.addColorStop(0.59, '#ffab88')
  sky.addColorStop(0.8, '#6d6c99')
  sky.addColorStop(1, '#142e52')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, w, h)
  const r = Math.min(w, h) * 0.116, x = 0.66 * w, y = 0.305 * h
  const light = ctx.createRadialGradient(x, y, 0, x, y, 3 * r)
  light.addColorStop(0, '#fffbc4')
  light.addColorStop(0.33, '#ffddab')
  light.addColorStop(0.34, '#ffb99370')
  light.addColorStop(1, '#ffab8800')
  ctx.fillStyle = light
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = '#fff9d9'
  for (let i = 1; i <= 90; i++) {
    const size = Math.max(1, r * (0.008 + 0.016 * (i % 3)))
    ctx.fillRect(((i * 0.618) % 1) * w, Math.sin(i * 97) ** 2 * h * 0.34, size, size)
  }
  ctx.scale(w / 800, h / 1000)
  function shape(color: string, path: string) {
    ctx.fillStyle = color
    ctx.fill(new Path2D(path))
  }
  shape('#ffe0ce88', 'M0 328Q125 296 160 317Q220 292 340 336L0 351ZM800 389Q689 330 557 368L403 387Z')
  shape('#77658e', 'M0 600V441L105 388L182 481L283 433L398 530L475 485L607 536L764 452L800 491V600Z')
  shape('#414c79', 'M0 618V464L125 533L157 510L255 561L434 605L554 543L649 566L800 460V618Z')
  shape('#233b60', 'M0 641V498L78 528L155 591L338 638ZM800 670V510L637 638L555 657Z')
  for (let i = 1; i < 99; i++) {
    const distance = (i * 17) % 311
    ctx.fillStyle = i % 3 ? '#f7ac9777' : '#ffd8a3cc'
    ctx.fillRect(528 + Math.cos(i) * (29 + distance / 4) - (i % 7) * 6, 621 + distance, (i % 7) * 12, 2)
  }
  shape('#132c4b', 'M0 1000V713Q101 759 172 858Q263 900 427 958Q620 940 800 752V1000Z')
  for (const [cx, cy, size] of [[13, 811, 380], [87, 841, 262], [159, 884, 183], [746, 855, 271], [666, 910, 146], [792, 806, 331]]) {
    for (let i = 1; i <= 6; i++) {
      const d = size * i / 20, base = cy - size + size * i / 6
      shape('#102741', 'M' + cx + ' ' + (base - size / 3) + 'L' + (cx - d) + ' ' + base + 'h' + (2 * d) + 'Z')
    }
  }
}

export function createPreviewArtwork(fallback: string) {
  let last: { key: string, url: string } | undefined
  return async function artwork(width: number, height: number, ordinal: number, draft?: RetouchDraft, source?: string) {
    // jsdom tests have no rendering backend. Avoid large allocations on XY grids.
    if (typeof CanvasRenderingContext2D === 'undefined' || width * height > 12_582_912
      || Math.max(width, height) > 16_384) return source ?? fallback
    const key = width + '/' + height
    if (!draft && last?.key === key) return last.url
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    try {
      const ctx = canvas.getContext('2d')
      if (!ctx) return fallback
      if (!draft || !source) {
        drawScene(ctx, width, height)
        last = { key, url: canvas.toDataURL() }
        return last.url
      }
      const img = new Image()
      img.src = source
      await img.decode()
      ctx.drawImage(img, 0, 0, width, height)
      const { tool, selection } = draft
      if (selection) {
        // Use the same source-resolution mask as the overlay, including the
        // optional transition band. Never tint a protected or clear pixel.
        const mask = new Uint32Array(width * height)
        renderMask(selection, draft.blend, mask)
        const frame = ctx.getImageData(0, 0, width, height)
        const bytes = new Uint8Array(mask.buffer)
        const rgb = tool === 'focus' ? [255, 155, 82] : [142, 255, 255]
        for (let i = 0; i < bytes.length; i += 4) {
          const alpha = bytes[i + 3]
          if (alpha !== PAINT_ALPHA && alpha !== HALO_ALPHA) continue
          const amount = draft.strength * (alpha === PAINT_ALPHA ? 0.82 : 0.18)
          for (let j = 0; j < 3; j++) frame.data[i + j] += (rgb[j] - frame.data[i + j]) * amount
        }
        ctx.putImageData(frame, 0, 0)
      } else if (tool === 'background') {
        ctx.globalCompositeOperation = 'destination-in'
        ctx.beginPath()
        ctx.arc(width * 0.66, height * 0.305, Math.min(width, height) * (0.116 + ordinal * 0.005), 0, Math.PI * 2)
        ctx.fill()
      } else if (tool !== 'upscale') {
        ctx.filter = tool === 'lineArt' ? 'grayscale(1) contrast(' + (draft.sketch ? 1.4 : 2) + ')'
          : 'hue-rotate(' + (20 + ordinal * 45) + 'deg) saturate(1.3)'
        ctx.drawImage(img, 0, 0, width, height)
      }
      return canvas.toDataURL()
    } catch {
      return source ?? fallback
    } finally {
      canvas.width = canvas.height = 0
    }
  }
}
