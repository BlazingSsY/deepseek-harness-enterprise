/**
 * Framework-free boot page and failure report. It remains available when a
 * client plugin fails because React arrives only with the UI renderer. Every
 * circular graphic is inline SVG built through `createElementNS`, so the page
 * issues no network or font request and its stylesheet needs no full-round
 * `border-radius`.
 * @module @deepseek-ai/dsh-client-web/src/boot-page
 */
import type { LoaderEntryState } from './loader-status.ts'
import { BOOT_LOGO_DATA_URI } from './boot-logo-data.ts'
import css from './boot-page.module.css'

/** Product title shown while loading and on the failure report. */
const BRAND_TITLE = '机载Harness办公助手'
/** Loading status shown below the title. */
const LOADING_HINT = '正在加载智能工作台组件…'
/** Heading of the failure report. */
const FAILURE_TITLE = '工作台组件加载异常'

const SVG_NS = 'http://www.w3.org/2000/svg'
/** Instrument viewBox edge length; every coordinate below is in these units. */
const STAGE_SIZE = 160
const CENTER = STAGE_SIZE / 2
/** Radius of the progress track and arc. */
const PROGRESS_RADIUS = 62
/** Arc length of one full progress revolution, matching the `stroke-dasharray`. */
const PROGRESS_CIRCUMFERENCE = 2 * Math.PI * PROGRESS_RADIUS
/** Radius of the continuously rotating telemetry orbit inside the progress ring. */
const ORBIT_RADIUS = 53
/** Radius of the static compass ring that frames the emblem. */
const COMPASS_RADIUS = 40
/** Square edge length and centered offset of the official AVIC logo image. */
const EMBLEM_SIZE = 54
const EMBLEM_OFFSET = (STAGE_SIZE - EMBLEM_SIZE) / 2
/** Outer and inner radii of the calibration dial ticks. */
const TICK_OUTER = 76
const TICK_MINOR_INNER = 72.5
const TICK_MAJOR_INNER = 69.5
/** Arc angle drawn before any entry activates and the span it grows by. */
const ARC_START_DEG = 72
const ARC_SPAN_DEG = 216

/** Create a div with one module class and optional text. */
function div(className: string | undefined, text?: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className ?? ''
  if (text !== undefined) el.textContent = text
  return el
}

/** Create one SVG element with a module class and presentation attributes. */
function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  className: string | undefined,
  attributes: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  if (className !== undefined && className !== '') el.setAttribute('class', className)
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, String(value))
  return el
}

/** Create a decorative, square SVG canvas over the instrument viewBox. */
function canvas(className: string | undefined): SVGSVGElement {
  return svg('svg', className, {
    viewBox: `0 0 ${String(STAGE_SIZE)} ${String(STAGE_SIZE)}`,
    'aria-hidden': 'true',
    focusable: 'false',
  })
}

/** Format an SVG length with two decimals and no trailing zeros. */
function units(value: number): string {
  return String(Math.round(value * 100) / 100)
}

/**
 * Official AVIC airborne logo rendered as an inline PNG data URI inside the
 * SVG stage, centered in the compass disc with zero network requests.
 */
function emblem(): SVGGElement {
  const mark = svg('g', css.emblem)
  mark.dataset.dshBootEmblem = ''
  mark.append(svg('image', undefined, {
    href: BOOT_LOGO_DATA_URI,
    x: EMBLEM_OFFSET,
    y: EMBLEM_OFFSET,
    width: EMBLEM_SIZE,
    height: EMBLEM_SIZE,
    preserveAspectRatio: 'xMidYMid meet',
  }))
  return mark
}

/**
 * Static instrument bezel: calibration dial ticks, horizon/compass ring, and
 * the centered official AVIC logo emblem. It stays on the failure report.
 */
function instrument(): SVGSVGElement {
  const root = canvas(css.instrument)
  const ticks = svg('g', css.ticks)
  for (let index = 0; index < 60; index += 1) {
    const major = index % 5 === 0
    ticks.append(svg('line', major ? css.tickMajor : css.tick, {
      x1: CENTER,
      y1: CENTER - TICK_OUTER,
      x2: CENTER,
      y2: CENTER - (major ? TICK_MAJOR_INNER : TICK_MINOR_INNER),
      transform: `rotate(${String(index * 6)} ${String(CENTER)} ${String(CENTER)})`,
    }))
  }
  const horizon = svg('g', css.horizon)
  horizon.append(
    svg('circle', css.compass, { cx: CENTER, cy: CENTER, r: COMPASS_RADIUS }),
    svg('line', css.horizonBar, { x1: CENTER - 49, y1: CENTER, x2: CENTER - 43, y2: CENTER }),
    svg('line', css.horizonBar, { x1: CENTER + 43, y1: CENTER, x2: CENTER + 49, y2: CENTER }),
    svg('path', css.heading, { d: `M${String(CENTER)} 36 L${String(CENTER - 3.5)} 31 H${String(CENTER + 3.5)} Z` }),
  )
  root.append(ticks, horizon, emblem())
  return root
}

/** Kernel-owned page mounted below the application's root element. */
export class BootPage {
  private readonly root: HTMLDivElement
  private readonly card: HTMLDivElement
  private readonly stage: HTMLDivElement
  private readonly instrument: SVGSVGElement
  private readonly wordmark: HTMLDivElement
  private readonly spinner: HTMLDivElement
  private readonly arc: SVGCircleElement
  private readonly hint: HTMLDivElement
  private readonly states = new Map<string, LoaderEntryState>()
  private readonly active = new Set<string>()
  private total = 0
  private failure: string | undefined

  /**
   * Build and attach the boot page as a direct child of the container:
   * `div[data-dsh-boot].boot > div.card > (stage, wordmark, hint)`, with the
   * progress spinner inside the stage.
   * @param container - Application mount point.
   */
  constructor(container: HTMLElement) {
    this.root = div(css.boot)
    this.root.dataset.dshBoot = ''
    this.card = div(css.card)
    this.stage = div(css.stage)
    this.instrument = instrument()
    this.spinner = div(css.spinner)
    this.spinner.dataset.dshBootSpinner = ''
    const dial = canvas(css.dial)
    const orbit = svg('g', css.orbit)
    orbit.append(
      svg('circle', css.orbitTrack, { cx: CENTER, cy: CENTER, r: ORBIT_RADIUS }),
      svg('circle', css.orbitSweep, {
        cx: CENTER,
        cy: CENTER,
        r: ORBIT_RADIUS,
        'stroke-dasharray': `${units(ORBIT_RADIUS * 0.9)} ${units(ORBIT_RADIUS * Math.PI - ORBIT_RADIUS * 0.9)}`,
      }),
    )
    this.arc = svg('circle', css.arc, {
      cx: CENTER,
      cy: CENTER,
      r: PROGRESS_RADIUS,
      transform: `rotate(-90 ${String(CENTER)} ${String(CENTER)})`,
      'stroke-dasharray': units(PROGRESS_CIRCUMFERENCE),
    })
    this.arc.dataset.dshBootArc = ''
    const head = svg('g', css.head)
    head.append(
      svg('circle', css.pulse, { cx: CENTER, cy: CENTER - PROGRESS_RADIUS, r: 4 }),
      svg('circle', css.beacon, { cx: CENTER, cy: CENTER - PROGRESS_RADIUS, r: 3.2 }),
    )
    dial.append(
      svg('circle', css.track, { cx: CENTER, cy: CENTER, r: PROGRESS_RADIUS }),
      orbit,
      this.arc,
      head,
    )
    this.spinner.append(dial)
    this.stage.append(this.instrument, this.spinner)
    this.wordmark = div(css.wordmark, BRAND_TITLE)
    this.hint = div(css.hint, LOADING_HINT)
    this.card.append(this.stage, this.wordmark, this.hint)
    this.root.append(this.card)
    container.append(this.root)
    this.updateProgress()
  }

  /**
   * Set the number of loader entries represented by the progress arc.
   * @param total - Complete boot roster size.
   */
  setTotal(total: number): void {
    this.total = total
    this.updateProgress()
  }

  /**
   * Project one loader entry's fiber state. Repeated `active` reports for one
   * entry count once.
   * @param id - Loader entry name.
   * @param state - Projected fiber state.
   */
  setState(id: string, state: LoaderEntryState): void {
    this.states.set(id, state)
    if (state === 'active') this.active.add(id)
    this.updateProgress()
    this.render()
  }

  /**
   * Display the boot failure report. Later entry states never restore the
   * loading view.
   * @param message - Failure report text.
   */
  fail(message: string): void {
    this.failure = message
    this.render()
  }

  /** Detach the page before or after the UI renderer takes the mount point. */
  dispose(): void {
    this.root.remove()
  }

  /** Redraw the state-dependent content around the emblem and wordmark. */
  private render(): void {
    const failed = [...this.states].filter(([, state]) => state === 'failed').map(([id]) => id)
    if (this.failure === undefined && failed.length === 0) {
      if (this.spinner.parentElement !== this.stage) {
        this.stage.removeAttribute('data-state')
        this.stage.replaceChildren(this.instrument, this.spinner)
        this.card.replaceChildren(this.stage, this.wordmark, this.hint)
      }
      return
    }
    const report = div(css.failed)
    report.append(div(css.failedTitle, FAILURE_TITLE))
    for (const id of failed) report.append(div(css.failedItem, id))
    if (this.failure !== undefined) report.append(div(css.failedItem, this.failure))
    this.stage.dataset.state = 'failed'
    this.stage.replaceChildren(this.instrument)
    this.card.replaceChildren(this.stage, this.wordmark, report)
  }

  /**
   * Grow the progress arc monotonically as loader entries activate: the
   * spinner's `--dsh-boot-arc` angle (72deg empty, 288deg complete) rotates
   * the beacon, and the matching `stroke-dashoffset` draws the arc.
   */
  private updateProgress(): void {
    const ratio = this.total === 0 ? 0 : Math.min(this.active.size / this.total, 1)
    const degrees = Math.round(ARC_START_DEG + ratio * ARC_SPAN_DEG)
    this.spinner.style.setProperty('--dsh-boot-arc', `${String(degrees)}deg`)
    this.arc.setAttribute('stroke-dashoffset', units(PROGRESS_CIRCUMFERENCE * (1 - degrees / 360)))
  }
}
