import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

// 右クリックした位置に出すメニュー。画面からはみ出す分は内側へ寄せ、外を押すか Escape で閉じる。
export function ContextMenu(props: { x: number; y: number; className?: string; onClose: () => void; children: ReactNode }) {
  const { x, y, onClose } = props
  const ref = useRef<HTMLDivElement>(null)
  const [point, setPoint] = useState({ x, y })

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    setPoint({
      x: Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)),
    })
  }, [x, y])

  useEffect(() => {
    const onPointer = (event: MouseEvent) => {
      if (ref.current?.contains(event.target as Node)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onPointer)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('mousedown', onPointer)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose])

  return (
    <div ref={ref} className={`context-menu ${props.className ?? ''}`} role="menu" style={{ left: point.x, top: point.y }}>
      {props.children}
    </div>
  )
}
