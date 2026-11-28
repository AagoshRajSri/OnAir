import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import type { ContextEditAction, Settings } from '../../../shared/types'

export interface ContextMenuState {
  x: number
  y: number
  isEditable: boolean
  hasSelection: boolean
}

interface ContextMenuProps {
  menu: ContextMenuState
  settings: Settings
  shellRef: React.RefObject<HTMLDivElement | null>
  onClose: () => void
  onEditAction: (action: ContextEditAction) => void
  onOpenSettings: () => void
  onOpenFile: () => void
  onImportClipboard: () => void
  onTogglePageMode: () => void
  onSnapDefault: () => void
  onCaptureDefault: () => void
  onToggleLock: () => void
  onToggleAlwaysOnTop: () => void
  onToggleGhost: () => void
  onHide: () => void
  onQuit: () => void
}

export default function ContextMenu({
  menu,
  settings,
  shellRef,
  onClose,
  onEditAction,
  onOpenSettings,
  onOpenFile,
  onImportClipboard,
  onTogglePageMode,
  onSnapDefault,
  onCaptureDefault,
  onToggleLock,
  onToggleAlwaysOnTop,
  onToggleGhost,
  onHide,
  onQuit
}: ContextMenuProps): ReactElement {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number }>({
    left: menu.x,
    top: menu.y,
    maxHeight: 360
  })

  useLayoutEffect(() => {
    const shell = shellRef.current
    const el = menuRef.current
    if (!shell || !el) return
    const shellRect = shell.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const pad = 4
    const maxW = Math.max(120, shellRect.width - pad * 2)
    const maxH = Math.max(48, shellRect.height - pad * 2)
    const clampedW = Math.min(elRect.width, maxW)
    const clampedH = Math.min(elRect.height, maxH)
    const left = Math.max(pad, Math.min(menu.x, shellRect.width - clampedW - pad))
    const top = Math.max(pad, Math.min(menu.y, shellRect.height - clampedH - pad))
    setPos({ left, top, maxHeight: maxH })
  }, [menu.x, menu.y, shellRef])

  useEffect(() => {
    const onPointerDown = (e: PointerEvent): void => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    const onBlur = (): void => onClose()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [onClose])

  const run = (fn: () => void): void => {
    onClose()
    fn()
  }

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {menu.isEditable && (
        <>
          <button
            type="button"
            className="cm-item"
            role="menuitem"
            onClick={() => run(() => onEditAction('cut'))}
          >
            <span>Cut</span>
            <span className="cm-shortcut">Ctrl+X</span>
          </button>
          <button
            type="button"
            className="cm-item"
            role="menuitem"
            onClick={() => run(() => onEditAction('copy'))}
          >
            <span>Copy</span>
            <span className="cm-shortcut">Ctrl+C</span>
          </button>
          <button
            type="button"
            className="cm-item"
            role="menuitem"
            onClick={() => run(() => onEditAction('paste'))}
          >
            <span>Paste</span>
            <span className="cm-shortcut">Ctrl+V</span>
          </button>
          <button
            type="button"
            className="cm-item"
            role="menuitem"
            onClick={() => run(() => onEditAction('selectAll'))}
          >
            <span>Select All</span>
            <span className="cm-shortcut">Ctrl+A</span>
          </button>
          <div className="cm-sep" />
        </>
      )}

      {!menu.isEditable && menu.hasSelection && (
        <>
          <button
            type="button"
            className="cm-item"
            role="menuitem"
            onClick={() => run(() => onEditAction('copy'))}
          >
            <span>Copy</span>
            <span className="cm-shortcut">Ctrl+C</span>
          </button>
          <div className="cm-sep" />
        </>
      )}

      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onOpenSettings)}>
        <span>Settings</span>
        <span className="cm-shortcut">Ctrl+Alt+S</span>
      </button>
      <button
        type="button"
        className="cm-item"
        role="menuitem"
        onClick={() => run(onOpenFile)}
      >
        <span>Open file</span>
        <span className="cm-shortcut">{settings.contentProtection ? 'Drop stays hidden' : 'Ctrl+O'}</span>
      </button>
      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onImportClipboard)}>
        <span>Import clipboard</span>
        <span className="cm-shortcut">Ctrl+Alt+V</span>
      </button>
      <button
        type="button"
        className="cm-item"
        role="menuitemcheckbox"
        aria-checked={settings.pageMode}
        onClick={() => run(onTogglePageMode)}
      >
        <span>Page-by-page view</span>
        <span className="cm-check">{settings.pageMode ? '✓' : ''}</span>
      </button>

      <div className="cm-sep" />

      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onSnapDefault)}>
        <span>Snap to default location</span>
        <span className="cm-shortcut">{settings.shortcuts.snapDefault}</span>
      </button>
      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onCaptureDefault)}>
        <span>Save current size &amp; location as default</span>
      </button>
      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onToggleLock)}>
        <span>{settings.locked ? 'Unlock from screen' : 'Lock on screen'}</span>
        <span className="cm-shortcut">Ctrl+Alt+L</span>
      </button>
      <button
        type="button"
        className="cm-item"
        role="menuitemcheckbox"
        aria-checked={settings.alwaysOnTop}
        onClick={() => run(onToggleAlwaysOnTop)}
      >
        <span>Always on top</span>
        <span className="cm-check">{settings.alwaysOnTop ? '✓' : ''}</span>
      </button>
      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onToggleGhost)}>
        <span>Ghost mode (click-through)</span>
        <span className="cm-shortcut">{settings.shortcuts.toggleGhost}</span>
      </button>

      <div className="cm-sep" />

      <button type="button" className="cm-item" role="menuitem" onClick={() => run(onHide)}>
        <span>Hide</span>
        <span className="cm-shortcut">{settings.shortcuts.toggleWindow}</span>
      </button>
      <button type="button" className="cm-item cm-danger" role="menuitem" onClick={() => run(onQuit)}>
        <span>Quit</span>
      </button>
    </div>
  )
}

