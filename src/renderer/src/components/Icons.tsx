import type { ReactElement } from 'react'
import type { ReadingMode } from '../../../shared/types'

export interface IconProps {
  size?: number
  className?: string
}

const DEFAULT_SVG_PROPS = {
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
  focusable: 'false' as const
}

function joinClass(className?: string): string {
  return className ? `tb-icon ${className}` : 'tb-icon'
}

export function IconFolder({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.7l1.3 1.5h5A1.5 1.5 0 0 1 14 6v6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V4.5z" />
    </svg>
  )
}

export function IconClipboard({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <rect x="4" y="3" width="8" height="10.5" rx="1.2" />
      <path d="M6 3V2.2A1.2 1.2 0 0 1 7.2 1h1.6A1.2 1.2 0 0 1 10 2.2V3" />
      <path d="M6 7h4M6 9.5h3" />
    </svg>
  )
}

export function IconEdit({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M11 2.5l2.5 2.5-7 7L4 12.5l.5-2.5 6.5-7.5z" />
      <path d="M2.5 14h11" />
    </svg>
  )
}

export function IconSparkles({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg
      {...DEFAULT_SVG_PROPS}
      width={size}
      height={size}
      className={joinClass(className)}
      fill="currentColor"
      stroke="none"
    >
      <path d="M8 1.5L9.3 5.2 13 6.5 9.3 7.8 8 11.5 6.7 7.8 3 6.5 6.7 5.2 8 1.5z" />
      <path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4z" />
      <path d="M3 10.5l.5 1 1 .5-1 .5-.5 1-.5-1-1-.5 1-.5.5-1z" />
    </svg>
  )
}

export function IconMode({
  mode,
  size = 14,
  className
}: IconProps & { mode: ReadingMode }): ReactElement {
  if (mode === 'rsvp') {
    return (
      <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
        <circle cx="8" cy="8" r="5.5" />
        <path d="M8 5v3l2.2 1.4" />
      </svg>
    )
  }
  if (mode === 'bionic') {
    return (
      <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
        <path d="M2.5 4.5h3.5M2.5 8h4.5M2.5 11.5h3" strokeWidth="2.3" />
        <path d="M8.5 4.5h5M9.5 8h4M8 11.5h5.5" opacity="0.55" />
      </svg>
    )
  }
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M2.5 4h11M2.5 8h8M2.5 12h10" />
    </svg>
  )
}

export function IconTopCenter({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" opacity="0.45" />
      <rect x="5" y="4" width="6" height="2.2" rx="0.8" fill="currentColor" stroke="none" />
      <path d="M8 11.5V8M6.2 9.7L8 7.9l1.8 1.8" />
    </svg>
  )
}

export function IconLock({
  locked,
  size = 14,
  className
}: IconProps & { locked: boolean }): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.3" />
      {locked ? (
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
      ) : (
        <path d="M5.5 7V5a2.5 2.5 0 0 1 4.8-.9" />
      )}
    </svg>
  )
}

export function IconSettings({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M3.6 12.4l1-1M11.4 4.6l1-1" />
    </svg>
  )
}

export function IconEye({
  hidden = false,
  size = 14,
  className
}: IconProps & { hidden?: boolean }): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8z" />
      <circle cx="8" cy="8" r="1.8" />
      {hidden && <path d="M2.5 13.5l11-11" />}
    </svg>
  )
}

export function IconMinimize({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M3.5 8h9" />
    </svg>
  )
}

export function IconMaximize({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <rect x="3.2" y="3.2" width="9.6" height="9.6" rx="1.2" />
    </svg>
  )
}

export function IconClose({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  )
}

export function IconChevronLeft({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M10 3.5L5.5 8 10 12.5" />
    </svg>
  )
}

export function IconChevronRight({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M6 3.5L10.5 8 6 12.5" />
    </svg>
  )
}

export function IconDoubleChevronLeft({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M8.5 3.5L4 8l4.5 4.5M12.5 3.5L8 8l4.5 4.5" />
    </svg>
  )
}

export function IconDoubleChevronRight({ size = 13, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M3.5 3.5L8 8l-4.5 4.5M7.5 3.5L12 8l-4.5 4.5" />
    </svg>
  )
}

export function IconPlay({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M5 3.3l7.5 4.7-7.5 4.7V3.3z" fill="currentColor" />
    </svg>
  )
}

export function IconPause({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M5.5 3.5v9M10.5 3.5v9" strokeWidth="2.1" />
    </svg>
  )
}

export function IconMinus({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M3.5 8h9" />
    </svg>
  )
}

export function IconPlus({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  )
}

export function IconStop({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function IconReturn({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M12.5 3.5v4.5a2 2 0 0 1-2 2H4M6.5 7.5L4 10l2.5 2.5" />
    </svg>
  )
}

export function IconDragCorner({ size = 11, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <path d="M9.5 13.5l4-4M5.5 13.5l8-8" />
    </svg>
  )
}

export function IconMic({ size = 14, className }: IconProps): ReactElement {
  return (
    <svg {...DEFAULT_SVG_PROPS} width={size} height={size} className={joinClass(className)}>
      <rect x="5.5" y="1.5" width="5" height="8" rx="2.5" />
      <path d="M3 8.5a5 5 0 0 0 10 0M8 13.5v-4.5" />
    </svg>
  )
}

