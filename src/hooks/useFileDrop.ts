import { useRef, useState } from 'react'
import type { DragEvent } from 'react'
import { getFileDropTargets, useDeviceStore } from '../store/useDeviceStore'
import type { AndroidDevice } from '../types/droidwall'

interface FileDrag {
  focusedSerial: string | null
  targets: string[]
}

export function useFileDrop(devices: AndroidDevice[], focusedSerial: string | null) {
  const view = { devices, focusedSerial }
  const targets = getFileDropTargets(view)
  const dropFilesToDevices = useDeviceStore((s) => s.dropFilesToDevices)
  const dragRef = useRef<FileDrag | null>(null)
  const [drag, setDrag] = useState<FileDrag | null>(null)

  const rememberDrag = (): FileDrag => {
    if (dragRef.current) return dragRef.current

    const next = { focusedSerial, targets }
    dragRef.current = next
    setDrag(next)
    return next
  }

  const clearDrag = (): FileDrag | null => {
    const previous = dragRef.current
    if (!previous) return null
    dragRef.current = null
    setDrag(null)
    return previous
  }

  const handleDragOver = (event: DragEvent<HTMLElement>): void => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    const requested = rememberDrag().targets
    event.dataTransfer.dropEffect = getFileDropTargets(view, requested).length > 0 ? 'copy' : 'none'
  }

  const handleDragLeave = (event: DragEvent<HTMLElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clearDrag()
  }

  const handleDrop = (event: DragEvent<HTMLElement>): void => {
    event.preventDefault()
    const previous = clearDrag()
    if (!previous || previous.targets.length === 0) return

    const paths = Array.from(event.dataTransfer.files)
      .map((file) => window.droidWall.getPathForFile(file))
      .filter(Boolean)
    if (paths.length > 0) void dropFilesToDevices(previous.targets, paths)
  }

  return {
    targets,
    dragTargetCount: drag ? getFileDropTargets(view, drag.targets).length : null,
    dragFocusedSerial: drag?.focusedSerial,
    rememberDrag,
    clearDrag,
    handleDragOver,
    handleDragLeave,
    handleDrop
  }
}
