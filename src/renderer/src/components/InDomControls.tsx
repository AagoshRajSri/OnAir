import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { createPortal } from 'react-dom'

export interface SelectOption {
  value: string
  label: string
}

interface CustomSelectProps {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  placeholder?: string
  style?: CSSProperties
  ariaLabel?: string
}

export function CustomSelect({
  value,
  options,
  onChange,
  placeholder = 'Select…',
  style,
  ariaLabel
}: CustomSelectProps): ReactElement {
  const [open, setOpen] = useState(false)
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({})
  const rootRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const selected = options.find((o) => o.value === value)

  useLayoutEffect(() => {
    if (!open || !rootRef.current) return
    const triggerRect = rootRef.current.getBoundingClientRect()
    const boundary =
      (rootRef.current.closest('.app-shell') as HTMLElement | null)?.getBoundingClientRect() ?? {
        left: 0,
        top: 0,
        right: window.innerWidth,
        bottom: window.innerHeight,
        width: window.innerWidth,
        height: window.innerHeight
      }
    const pad = 6
    const spaceBelow = boundary.bottom - triggerRect.bottom - pad
    const spaceAbove = triggerRect.top - boundary.top - pad
    const openUp = spaceBelow < 110 && spaceAbove > spaceBelow
    const maxHeight = Math.max(60, Math.min(180, openUp ? spaceAbove : spaceBelow))
    const width = Math.min(triggerRect.width, Math.max(80, boundary.width - pad * 2))
    const left = Math.max(
      boundary.left + pad,
      Math.min(triggerRect.left, boundary.right - width - pad)
    )
    if (openUp) {
      setMenuStyle({
        position: 'fixed',
        left,
        bottom: window.innerHeight - triggerRect.top + 3,
        width,
        maxHeight
      })
    } else {
      setMenuStyle({
        position: 'fixed',
        left,
        top: triggerRect.bottom + 3,
        width,
        maxHeight
      })
    }
  }, [open, options.length])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent): void => {
      if (rootRef.current?.contains(e.target as Node)) return
      if (listRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      }
    }
    const onScroll = (): void => setOpen(false)
    const panelEl = rootRef.current?.closest('.settings-panel')
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    panelEl?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      panelEl?.removeEventListener('scroll', onScroll)
    }
  }, [open])

  return (
    <div ref={rootRef} className="sp-cselect-wrap" style={style}>
      <button
        type="button"
        className={`sp-select sp-cselect-trigger${open ? ' open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="sp-cselect-text">{selected ? selected.label : placeholder}</span>
        <span className="sp-cselect-chevron" aria-hidden="true">
          ▾
        </span>
      </button>
      {open &&
        createPortal(
          <div ref={listRef} className="sp-cselect-menu" role="listbox" style={menuStyle}>
            {options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={opt.value === value}
                className={`sp-cselect-opt${opt.value === value ? ' active' : ''}`}
                onClick={() => {
                  onChange(opt.value)
                  setOpen(false)
                }}
              >
                <span>{opt.label}</span>
                {opt.value === value && <span className="sp-cselect-check">✓</span>}
              </button>
            ))}
          </div>,
          document.body
        )}
    </div>
  )
}

/* ─── HSL <-> Hex utilities for pure in-DOM color picker ─────────────────── */

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').padEnd(6, '0')
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return [
    Number.isFinite(r) ? r : 0,
    Number.isFinite(g) ? g : 0,
    Number.isFinite(b) ? b : 0
  ]
}

function hexToHsl(hex: string): [number, number, number] {
  const [rRaw, gRaw, bRaw] = hexToRgb(hex)
  const r = rRaw / 255
  const g = gRaw / 255
  const b = bRaw / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, Math.round(l * 100)]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)]
}

function hslToHex(hDeg: number, sPct: number, lPct: number): string {
  const h = (((hDeg % 360) + 360) % 360) / 360
  const s = Math.max(0, Math.min(100, sPct)) / 100
  const l = Math.max(0, Math.min(100, lPct)) / 100
  if (s === 0) {
    const v = Math.round(l * 255).toString(16).padStart(2, '0')
    return `#${v}${v}${v}`
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const hue2rgb = (tRaw: number): number => {
    let t = tRaw
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const toHex = (v: number): string =>
    Math.round(Math.max(0, Math.min(255, v * 255)))
      .toString(16)
      .padStart(2, '0')
  return `#${toHex(hue2rgb(h + 1 / 3))}${toHex(hue2rgb(h))}${toHex(hue2rgb(h - 1 / 3))}`
}

const COLOR_SWATCHES = [
  '#000000', '#0d0d0d', '#0f1115', '#1c1917', '#1e293b', '#0b1220',
  '#0f1a14', '#27272a', '#ffffff', '#f2f2f2', '#e6e8ec', '#dbe4ff',
  '#d8ecd9', '#f1e9dd', '#f59e0b', '#fbbf24', '#60a5fa', '#38bdf8',
  '#4ade80', '#ff5252', '#f87171', '#c084fc', '#f472b6', '#94a3b8'
]

export function ColorRow({
  label,
  value,
  onChange
}: {
  label: string
  value: string
  onChange: (v: string) => void
}): ReactElement {
  const [draft, setDraft] = useState(value)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [hsl, setHsl] = useState<[number, number, number]>(() => hexToHsl(value))
  const rowWrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setDraft(value)
    setHsl(hexToHsl(value))
  }, [value])

  useEffect(() => {
    if (!pickerOpen) return
    const onPointerDown = (e: PointerEvent): void => {
      if (rowWrapRef.current && !rowWrapRef.current.contains(e.target as Node)) {
        setPickerOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setPickerOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [pickerOpen])

  const applyHsl = (nextH: number, nextS: number, nextL: number): void => {
    setHsl([nextH, nextS, nextL])
    const hex = hslToHex(nextH, nextS, nextL)
    setDraft(hex)
    onChange(hex)
  }

  return (
    <div ref={rowWrapRef} className="sp-color-block">
      <div className="sp-color-row">
        <span className="sp-label">{label}</span>
        <button
          type="button"
          className="sp-color-preview"
          style={{ background: value }}
          aria-label={`Choose ${label}`}
          aria-expanded={pickerOpen}
          data-tooltip="Pick color"
          onClick={() => setPickerOpen((v) => !v)}
        />
        <input
          type="text"
          className="sp-input"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          maxLength={7}
          style={{ width: 76, fontFamily: 'var(--ui-font-mono)', fontSize: 10 }}
          onChange={(e) => {
            const v = e.target.value
            if (/^#[0-9a-fA-F]{0,6}$/.test(v)) {
              setDraft(v)
              if (/^#[0-9a-fA-F]{6}$/.test(v)) {
                setHsl(hexToHsl(v))
                onChange(v)
              }
            }
          }}
          onBlur={() => setDraft(value)}
        />
      </div>
      {pickerOpen && (
        <div className="sp-color-popover">
          <div className="sp-color-swatch-grid">
            {COLOR_SWATCHES.map((sw) => (
              <button
                key={sw}
                type="button"
                className={`sp-color-chip${value.toLowerCase() === sw ? ' active' : ''}`}
                style={{ background: sw }}
                aria-label={sw}
                onClick={() => {
                  setDraft(sw)
                  setHsl(hexToHsl(sw))
                  onChange(sw)
                }}
              />
            ))}
          </div>
          <div className="sp-color-sliders">
            <label className="sp-color-slider-row">
              <span>H</span>
              <input
                type="range"
                className="sp-range"
                min={0}
                max={359}
                value={hsl[0]}
                onChange={(e) => applyHsl(Number(e.target.value), hsl[1], hsl[2])}
              />
            </label>
            <label className="sp-color-slider-row">
              <span>S</span>
              <input
                type="range"
                className="sp-range"
                min={0}
                max={100}
                value={hsl[1]}
                onChange={(e) => applyHsl(hsl[0], Number(e.target.value), hsl[2])}
              />
            </label>
            <label className="sp-color-slider-row">
              <span>L</span>
              <input
                type="range"
                className="sp-range"
                min={0}
                max={100}
                value={hsl[2]}
                onChange={(e) => applyHsl(hsl[0], hsl[1], Number(e.target.value))}
              />
            </label>
          </div>
        </div>
      )}
    </div>
  )
}
