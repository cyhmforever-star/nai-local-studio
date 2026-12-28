import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { GenerationRecipe, Img2Img } from '../types/domain'
import { fileToDataUrl } from './recipe'

export function imagePreviewUrl(data: string) {
  return data.startsWith('data:') ? data : `data:image/png;base64,${data}`
}

// The source belongs to the edited recipe, independently of the selected result.
// One in-memory undo restores only the source, never a previous draft or queued job.
export function useBaseImage(
  image: Img2Img | null,
  setRecipe: Dispatch<SetStateAction<GenerationRecipe>>,
  notify: (text: string) => void,
) {
  const [removed, setRemoved] = useState<Img2Img | null>(null)
  const [reading, setReading] = useState(false)
  const readId = useRef(0)
  const edits = useRef(0)
  const data = image?.imageBase64
  const url = useMemo(() => data == null ? undefined : imagePreviewUrl(data), [data])
  useEffect(() => () => { readId.current++ }, [])

  function cancelRead() {
    readId.current++
    setReading(false)
  }

  function select(imageBase64: string) {
    cancelRead()
    edits.current++
    setRemoved(null)
    setRecipe((current) => ({
      ...current,
      img2img: {
        imageBase64,
        strength: current.img2img?.strength ?? 0.65,
        noise: current.img2img?.noise ?? 0,
      },
    }))
  }

  async function upload(file: File) {
    const request = ++readId.current
    setReading(true)
    const result = await fileToDataUrl(file).catch(() => null)
    if (request !== readId.current) return
    if (!result) {
      setReading(false)
      notify('无法读取重绘底图，请重新选择图片。')
      return
    }
    // Read the latest sliders at commit time. Changing a slider is not a new pick.
    select(result)
  }

  function remove() {
    if (!image) return
    cancelRead()
    edits.current++
    setRemoved(image)
    setRecipe((current) => current.img2img === image ? { ...current, img2img: null } : current)
  }

  function undo() {
    if (!removed) return
    cancelRead()
    edits.current++
    setRecipe((current) => current.img2img ? current : { ...current, img2img: removed })
    setRemoved(null)
  }

  return {
    image, url, reading, edits, upload, cancelRead, select, remove, undo,
    canUndo: !!removed, dismiss: () => setRemoved(null),
  }
}

export type BaseImageControls = ReturnType<typeof useBaseImage>
