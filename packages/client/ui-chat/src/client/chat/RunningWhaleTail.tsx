/** Animated geometric dual-arc and trail pulse for the running Chat status. */
import css from './ChatView.module.css'

const OUTER_ARC_PATH = 'M2.6 9.6A5.4 5.4 0 0 1 12.4 5.4'
const INNER_ARC_PATH = 'M5.4 10.8A3.1 3.1 0 0 1 10.5 7.4'
const PULSE_PATH = 'M11.8 10.9L13 12.1L11.8 13.3L10.6 12.1Z'

/**
 * Render the decorative running icon as an inline SVG driven by standard CSS motion.
 * @returns the aria-hidden geometric arcs and pulse; reduced motion keeps the static icon.
 */
export function RunningWhaleTail() {
  return (
    <span className={css.runningIcon} aria-hidden="true">
      <svg className={css.runningGlyph} width="100%" height="100%" viewBox="0 0 16 16" fill="none">
        <g className={css.runningArcs}>
          <path d={OUTER_ARC_PATH} stroke="#0081cc" strokeWidth={1.4} strokeLinecap="round" />
          <path d={INNER_ARC_PATH} stroke="#0081cc" strokeWidth={1.2} strokeLinecap="round" />
        </g>
        <path className={css.runningPulse} d={PULSE_PATH} fill="#0081cc" />
      </svg>
    </span>
  )
}
