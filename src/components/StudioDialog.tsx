import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'

interface Props {
  className: string
  id: string
  title: string
  children: ReactNode
  onClose: () => void
}

export function StudioDialog({ className, id, title, children, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])

  return (
    <dialog ref={ref} className={`studio-dialog ${className}`} aria-labelledby={id}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === ref.current) onClose() }}>
      <div className="dialog-interior">
        <header>
          <h2 id={id}>{title}</h2>
          <button type="button" className="icon-button" aria-label={`关闭${title}`} onClick={onClose}><X /></button>
        </header>
        {children}
      </div>
    </dialog>
  )
}
