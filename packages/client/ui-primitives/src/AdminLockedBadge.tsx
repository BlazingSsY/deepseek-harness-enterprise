/**
 * Read-only policy-locked badge ("Configured by administrator").
 * Pure React atom with zero Cordis runtime dependencies.
 */

import clsx from 'clsx'
import { Tag } from './Tag.tsx'
import css from './AdminLockedBadge.module.css'

/** Props for {@link AdminLockedBadge}. */
export interface AdminLockedBadgeProps {
  /** Localized copy rendered inside the badge, owned by the caller. */
  label: string
  /** Optional extra class name for layout placement. */
  className?: string | undefined
}

/**
 * Render a read-only capsule badge indicating a field or control is configured by system policy.
 * @param props - Localized badge text and optional class name.
 * @returns The rendered policy-locked badge element.
 */
export function AdminLockedBadge({ label, className }: AdminLockedBadgeProps) {
  return (
    <Tag tone="neutral" className={clsx(css.badge, className)}>
      <svg
        className={css.icon}
        width="11"
        height="11"
        viewBox="0 0 12 12"
        fill="none"
        aria-hidden="true"
      >
        <rect x="2.25" y="5.25" width="7.5" height="5" rx="1.2" stroke="currentColor" strokeWidth="1.1" />
        <path d="M4 5.25V3.75a2 2 0 1 1 4 0v1.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
      </svg>
      <span className={css.text} title={label} data-admin-locked-badge="true">{label}</span>
    </Tag>
  )
}
