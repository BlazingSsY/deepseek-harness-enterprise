/**
 * Minimal ES2023+/Web API polyfills for Chromium 108 (Electron 22 on Windows 7 SP1).
 *
 * Covers both first-party frontend code and bundled libraries (including PDF.js 6
 * main-thread and worker runtimes). Each helper installs only when the host runtime
 * lacks the native method, so modern Chromium runs native implementations directly.
 */

interface PromiseWithResolversResult<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

interface PolyfillArrayPrototype {
  toSorted?: <T>(this: readonly T[], compareFn?: (a: T, b: T) => number) => T[]
  toReversed?: <T>(this: readonly T[]) => T[]
  toSpliced?: <T>(this: readonly T[], start: number, deleteCount?: number, ...items: T[]) => T[]
  with?: <T>(this: readonly T[], index: number, value: T) => T[]
}

interface PolyfillPromiseConstructor {
  new <T>(executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void): Promise<T>
  withResolvers?: <T>() => PromiseWithResolversResult<T>
  try?: <T, A extends readonly unknown[]>(callbackFn: (...args: A) => T | PromiseLike<T>, ...args: A) => Promise<T>
}

interface PolyfillAbortSignalConstructor {
  any?: ((signals: AbortSignal[]) => AbortSignal) | ((signals: Iterable<AbortSignal>) => AbortSignal)
  timeout?: (milliseconds: number) => AbortSignal
}

interface PolyfillURLConstructor {
  new (url: string | URL, base?: string | URL): URL
  canParse?: (url: string | URL, base?: string | URL) => boolean
  parse?: (url: string | URL, base?: string | URL) => URL | null
}

interface PolyfillObjectConstructor {
  groupBy?: <K extends PropertyKey, T>(
    items: Iterable<T>,
    keySelector: (item: T, index: number) => K,
  ) => Partial<Record<K, T[]>>
}

interface PolyfillMapPrototype {
  readonly size: number
  getOrInsert?: <K, V>(this: Map<K, V>, key: K, defaultValue: V) => V
  getOrInsertComputed?: <K, V>(this: Map<K, V>, key: K, callbackFn: (key: K) => V) => V
}

interface PolyfillMapConstructor {
  new <K, V>(): Map<K, V>
  prototype: PolyfillMapPrototype
  groupBy?: <K, T>(
    items: Iterable<T>,
    keySelector: (item: T, index: number) => K,
  ) => Map<K, T[]>
}

interface PolyfillMath {
  readonly PI: number
  sumPrecise?: (items: Iterable<number>) => number
}

interface Base64Options {
  alphabet?: 'base64' | 'base64url'
  omitPadding?: boolean
}

interface FromBase64Options {
  alphabet?: 'base64' | 'base64url'
  lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial'
}

interface PolyfillUint8ArrayPrototype {
  readonly byteLength: number
  toBase64?: (this: Uint8Array, options?: Base64Options) => string
  toHex?: (this: Uint8Array) => string
}

interface PolyfillUint8ArrayConstructor {
  new (length: number): Uint8Array
  prototype: PolyfillUint8ArrayPrototype
  fromBase64?: (input: string, options?: FromBase64Options) => Uint8Array
}

interface PolyfillRegExpConstructor {
  readonly prototype: RegExp
  escape?: (input: string) => string
}

interface PolyfillArrayBufferPrototype {
  readonly byteLength: number
  transfer?: (this: ArrayBuffer, newByteLength?: number) => ArrayBuffer
  transferToFixedLength?: (this: ArrayBuffer, newByteLength?: number) => ArrayBuffer
}

interface PolyfillArrayBufferConstructor {
  new (byteLength: number): ArrayBuffer
  prototype: PolyfillArrayBufferPrototype
}

interface SetLike<T> {
  readonly size: number
  has(value: T): boolean
  keys(): IterableIterator<T>
}

interface PolyfillSetPrototype {
  readonly size: number
  intersection?: <T>(this: Set<T>, other: ReadonlySet<T> | SetLike<T>) => Set<T>
}

interface PolyfillSetConstructor {
  new <T>(): Set<T>
  prototype: PolyfillSetPrototype
}

interface PolyfillIteratorPrototype {
  [Symbol.iterator]?: () => Iterator<unknown>
  map?: <T, U>(this: Iterator<T>, mapper: (value: T, index: number) => U) => IterableIterator<U>
  filter?: <T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown) => IterableIterator<T>
  flatMap?: <T, U>(this: Iterator<T>, mapper: (value: T, index: number) => Iterable<U> | Iterator<U>) => IterableIterator<U>
  take?: <T>(this: Iterator<T>, limit: number) => IterableIterator<T>
  drop?: <T>(this: Iterator<T>, limit: number) => IterableIterator<T>
  toArray?: <T>(this: Iterator<T>) => T[]
  forEach?: <T>(this: Iterator<T>, fn: (value: T, index: number) => void) => void
  reduce?: <T, U = T>(this: Iterator<T>, reducer: (acc: U, value: T, index: number) => U, initialValue?: U) => U
  some?: <T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown) => boolean
  every?: <T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown) => boolean
  find?: <T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown) => T | undefined
}

interface PolyfillIteratorConstructor {
  prototype: PolyfillIteratorPrototype
  from?: <T>(iterable: Iterable<T> | Iterator<T>) => IterableIterator<T>
}

/** Subset of globals inspected and patched for Chromium 108 compatibility. */
export interface Chromium108GlobalTarget {
  Promise?: PolyfillPromiseConstructor
  Array?: { prototype: PolyfillArrayPrototype }
  AbortSignal?: PolyfillAbortSignalConstructor
  AbortController?: typeof AbortController
  URL?: PolyfillURLConstructor
  Object?: PolyfillObjectConstructor
  Map?: PolyfillMapConstructor
  Math?: PolyfillMath
  Uint8Array?: PolyfillUint8ArrayConstructor
  RegExp?: PolyfillRegExpConstructor
  ArrayBuffer?: PolyfillArrayBufferConstructor
  Set?: PolyfillSetConstructor
  Iterator?: PolyfillIteratorConstructor
}

function defineMethod(target: object, key: string, value: (...args: never[]) => unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  })
}

const derivedControllers = new WeakMap<AbortSignal, AbortController>()

interface AbortListenerState {
  readonly listeners: Array<{ signal: AbortSignal; handler: () => void }>
  cleaned: boolean
}

function detachAbortListeners(state: AbortListenerState): void {
  if (state.cleaned) return
  state.cleaned = true
  for (const entry of state.listeners) {
    entry.signal.removeEventListener('abort', entry.handler)
  }
  state.listeners.length = 0
}

const abortSignalRegistry = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry<AbortListenerState>(detachAbortListeners)
  : undefined

/**
 * Attach abort listeners holding only a WeakRef to the derived signal so neither
 * `controller` nor `derivedSignal` is lexically captured by long-lived parent signals.
 */
function attachDerivedAbortListeners(
  sources: readonly AbortSignal[],
  derivedRef: WeakRef<AbortSignal>,
  unregisterToken: object,
): AbortListenerState {
  const state: AbortListenerState = { listeners: [], cleaned: false }
  for (const source of sources) {
    const handler = (): void => {
      detachAbortListeners(state)
      abortSignalRegistry?.unregister(unregisterToken)
      const derived = derivedRef.deref()
      const ctrl = derived !== undefined ? derivedControllers.get(derived) : undefined
      ctrl?.abort(source.reason)
    }
    state.listeners.push({ signal: source, handler })
    source.addEventListener('abort', handler, { once: true })
  }
  return state
}

function createAbortSignalAny(
  AbortControllerCtor: typeof AbortController,
): (signals: Iterable<AbortSignal>) => AbortSignal {
  return function abortSignalAny(signals: Iterable<AbortSignal>): AbortSignal {
    const list = Array.from(signals)
    const controller = new AbortControllerCtor()
    for (const signal of list) {
      if (signal.aborted) {
        controller.abort(signal.reason)
        return controller.signal
      }
    }
    if (list.length === 0) return controller.signal

    const derivedSignal = controller.signal
    derivedControllers.set(derivedSignal, controller)
    const unregisterToken = {}
    const state = attachDerivedAbortListeners(list, new WeakRef(derivedSignal), unregisterToken)
    abortSignalRegistry?.register(derivedSignal, state, unregisterToken)
    return derivedSignal
  }
}

/** Shewchuk adaptive floating-point expansion sum for `Math.sumPrecise`. */
function sumPrecise(items: Iterable<number>): number {
  let hasAny = false
  let allNegativeZero = true
  let posInf = false
  let negInf = false
  let hasNaN = false
  const partials: number[] = []

  for (const value of items) {
    if (typeof value !== 'number') {
      throw new TypeError('Math.sumPrecise requires numeric elements')
    }
    hasAny = true
    if (Number.isNaN(value)) {
      hasNaN = true
      continue
    }
    if (value === Infinity) {
      posInf = true
      continue
    }
    if (value === -Infinity) {
      negInf = true
      continue
    }
    if (value !== 0 || 1 / value > 0) allNegativeZero = false
    if (hasNaN || posInf || negInf) continue

    let x = value
    let write = 0
    for (let i = 0; i < partials.length; i++) {
      let y = partials[i] as number
      if (Math.abs(x) < Math.abs(y)) {
        const tmp = x
        x = y
        y = tmp
      }
      const hi = x + y
      const lo = y - (hi - x)
      if (lo !== 0) partials[write++] = lo
      x = hi
    }
    partials.length = write
    if (x !== 0) partials.push(x)
  }

  if (!hasAny) return -0
  if (hasNaN || (posInf && negInf)) return NaN
  if (posInf) return Infinity
  if (negInf) return -Infinity
  if (allNegativeZero) return -0

  let total = 0
  for (let i = 0; i < partials.length; i++) total += partials[i] as number
  return total
}

const BASE64_STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const HEX_DIGITS = '0123456789abcdef'

function encodeBase64(bytes: Uint8Array, options?: Base64Options): string {
  const alphabet = options?.alphabet === 'base64url' ? BASE64_URL : BASE64_STD
  const omitPadding = options?.omitPadding === true
  let out = ''
  let i = 0
  const len = bytes.length
  while (i + 2 < len) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number)
    out += alphabet.charAt((n >> 18) & 63)
      + alphabet.charAt((n >> 12) & 63)
      + alphabet.charAt((n >> 6) & 63)
      + alphabet.charAt(n & 63)
    i += 3
  }
  const rem = len - i
  if (rem === 1) {
    const n = (bytes[i] as number) << 16
    out += alphabet.charAt((n >> 18) & 63) + alphabet.charAt((n >> 12) & 63)
    if (!omitPadding) out += '=='
  } else if (rem === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8)
    out += alphabet.charAt((n >> 18) & 63)
      + alphabet.charAt((n >> 12) & 63)
      + alphabet.charAt((n >> 6) & 63)
    if (!omitPadding) out += '='
  }
  return out
}

function decodeBase64(
  Uint8ArrayCtor: PolyfillUint8ArrayConstructor,
  input: string,
  options?: FromBase64Options,
): Uint8Array {
  if (typeof input !== 'string') throw new TypeError('Uint8Array.fromBase64 expects a string')
  const alphabet = options?.alphabet === 'base64url' ? BASE64_URL : BASE64_STD
  const clean = input.replace(/[\t\n\f\r ]+/g, '')
  const trimmed = clean.replace(/=+$/, '')
  const outLen = Math.floor((trimmed.length * 3) / 4)
  const out = new Uint8ArrayCtor(outLen)
  let buffer = 0
  let bits = 0
  let offset = 0
  for (let i = 0; i < trimmed.length; i++) {
    const idx = alphabet.indexOf(trimmed.charAt(i))
    if (idx === -1) throw new SyntaxError(`Invalid base64 character at index ${String(i)}`)
    buffer = (buffer << 6) | idx
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[offset++] = (buffer >> bits) & 0xff
    }
  }
  return out
}

function encodeHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] as number
    out += HEX_DIGITS.charAt(byte >> 4) + HEX_DIGITS.charAt(byte & 0x0f)
  }
  return out
}

const REGEXP_SYNTAX_CHARS = new Set([
  '^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/',
])
const REGEXP_OTHER_PUNCTUATORS = new Set([
  ',', '-', '=', '<', '>', '#', '&', '!', '%', ':', ';', '@', '~', '\'', '`', '"',
])
const REGEXP_CONTROL_ESCAPES: Readonly<Record<string, string>> = {
  '\t': '\\t',
  '\n': '\\n',
  '\v': '\\v',
  '\f': '\\f',
  '\r': '\\r',
}

function escapeRegExp(input: string): string {
  if (typeof input !== 'string') throw new TypeError('RegExp.escape requires a string')
  let out = ''
  let first = true
  for (const ch of input) {
    const cp = ch.codePointAt(0) as number
    if (first && ((cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a))) {
      out += `\\x${cp.toString(16).padStart(2, '0')}`
    } else if (REGEXP_SYNTAX_CHARS.has(ch)) {
      out += `\\${ch}`
    } else if (REGEXP_CONTROL_ESCAPES[ch] !== undefined) {
      out += REGEXP_CONTROL_ESCAPES[ch]
    } else if (
      REGEXP_OTHER_PUNCTUATORS.has(ch)
      || /\s/u.test(ch)
      || (cp >= 0xd800 && cp <= 0xdfff)
    ) {
      out += cp <= 0xff
        ? `\\x${cp.toString(16).padStart(2, '0')}`
        : `\\u${cp.toString(16).padStart(4, '0')}`
    } else {
      out += ch
    }
    first = false
  }
  return out
}

/**
 * Install missing Chromium 109–145 runtime methods onto the given global scope.
 * @param target - Global object to patch; defaults to `globalThis`.
 */
export function installChromium108Polyfills(target: Chromium108GlobalTarget = globalThis): void {
  const PromiseCtor = target.Promise
  if (PromiseCtor !== undefined) {
    if (typeof PromiseCtor.withResolvers !== 'function') {
      defineMethod(PromiseCtor, 'withResolvers', function withResolvers<T>(this: PolyfillPromiseConstructor): PromiseWithResolversResult<T> {
        let resolve!: (value: T | PromiseLike<T>) => void
        let reject!: (reason?: unknown) => void
        const promise = new this<T>((res, rej) => {
          resolve = res
          reject = rej
        })
        return { promise, resolve, reject }
      })
    }

    if (typeof PromiseCtor.try !== 'function') {
      defineMethod(
        PromiseCtor,
        'try',
        function promiseTry<T, A extends readonly unknown[]>(
          this: PolyfillPromiseConstructor,
          callbackFn: (...args: A) => T | PromiseLike<T>,
          ...args: A
        ): Promise<T> {
          return new this<T>((resolve) => {
            resolve(callbackFn(...args))
          })
        },
      )
    }
  }

  const arrayProto = target.Array?.prototype
  if (arrayProto !== undefined) {
    if (typeof arrayProto.toSorted !== 'function') {
      defineMethod(arrayProto, 'toSorted', function toSorted<T>(this: readonly T[], compareFn?: (a: T, b: T) => number): T[] {
        if (compareFn !== undefined && typeof compareFn !== 'function') {
          throw new TypeError('The comparison function must be either a function or undefined')
        }
        return Array.from(this).sort(compareFn)
      })
    }

    if (typeof arrayProto.toReversed !== 'function') {
      defineMethod(arrayProto, 'toReversed', function toReversed<T>(this: readonly T[]): T[] {
        return Array.from(this).reverse()
      })
    }

    if (typeof arrayProto.toSpliced !== 'function') {
      defineMethod(
        arrayProto,
        'toSpliced',
        function toSpliced<T>(this: readonly T[], start: number, deleteCount?: number, ...items: T[]): T[] {
          const copy = Array.from(this)
          if (arguments.length === 0) return copy
          if (arguments.length === 1) {
            copy.splice(start)
            return copy
          }
          copy.splice(start, deleteCount ?? 0, ...items)
          return copy
        },
      )
    }

    if (typeof arrayProto.with !== 'function') {
      defineMethod(arrayProto, 'with', function arrayWith<T>(this: readonly T[], index: number, value: T): T[] {
        const copy = Array.from(this)
        const len = copy.length
        const relative = Math.trunc(index) || 0
        const actual = relative >= 0 ? relative : len + relative
        if (actual < 0 || actual >= len) {
          throw new RangeError(`Invalid index : ${String(index)}`)
        }
        copy[actual] = value
        return copy
      })
    }
  }

  const AbortSignalCtor = target.AbortSignal
  const AbortControllerCtor = target.AbortController
  if (AbortSignalCtor !== undefined && AbortControllerCtor !== undefined) {
    if (typeof AbortSignalCtor.any !== 'function') {
      defineMethod(AbortSignalCtor, 'any', createAbortSignalAny(AbortControllerCtor))
    }
    if (typeof AbortSignalCtor.timeout !== 'function') {
      defineMethod(AbortSignalCtor, 'timeout', function abortSignalTimeout(milliseconds: number): AbortSignal {
        const controller = new AbortControllerCtor()
        const delay = Math.max(0, milliseconds || 0)
        setTimeout(() => {
          const reason = typeof DOMException === 'function'
            ? new DOMException('signal timed out', 'TimeoutError')
            : Object.assign(new Error('signal timed out'), { name: 'TimeoutError' })
          controller.abort(reason)
        }, delay)
        return controller.signal
      })
    }
  }

  const URLCtor = target.URL
  if (URLCtor !== undefined) {
    if (typeof URLCtor.canParse !== 'function') {
      defineMethod(URLCtor, 'canParse', function canParse(url: string | URL, base?: string | URL): boolean {
        try {
          void new URLCtor(url, base)
          return true
        } catch (_invalidUrl) {
          return false
        }
      })
    }

    if (typeof URLCtor.parse !== 'function') {
      defineMethod(URLCtor, 'parse', function parse(url: string | URL, base?: string | URL): URL | null {
        try {
          return new URLCtor(url, base)
        } catch (_invalidUrl) {
          return null
        }
      })
    }
  }

  const ObjectCtor = target.Object
  if (ObjectCtor !== undefined && typeof ObjectCtor.groupBy !== 'function') {
    defineMethod(
      ObjectCtor,
      'groupBy',
      function objectGroupBy<K extends PropertyKey, T>(
        items: Iterable<T>,
        keySelector: (item: T, index: number) => K,
      ): Partial<Record<K, T[]>> {
        const groups = Object.create(null) as Partial<Record<K, T[]>>
        let index = 0
        for (const item of items) {
          const key = keySelector(item, index++)
          const bucket = groups[key]
          if (bucket === undefined) {
            groups[key] = [item]
          } else {
            bucket.push(item)
          }
        }
        return groups
      },
    )
  }

  const MapCtor = target.Map
  if (MapCtor !== undefined) {
    if (typeof MapCtor.groupBy !== 'function') {
      defineMethod(
        MapCtor,
        'groupBy',
        function mapGroupBy<K, T>(
          items: Iterable<T>,
          keySelector: (item: T, index: number) => K,
        ): Map<K, T[]> {
          const groups = new MapCtor<K, T[]>()
          let index = 0
          for (const item of items) {
            const key = keySelector(item, index++)
            const bucket = groups.get(key)
            if (bucket === undefined) {
              groups.set(key, [item])
            } else {
              bucket.push(item)
            }
          }
          return groups
        },
      )
    }

    const mapProto = MapCtor.prototype
    if (typeof mapProto.getOrInsert !== 'function') {
      defineMethod(mapProto, 'getOrInsert', function getOrInsert<K, V>(this: Map<K, V>, key: K, defaultValue: V): V {
        if (this.has(key)) return this.get(key) as V
        this.set(key, defaultValue)
        return defaultValue
      })
    }

    if (typeof mapProto.getOrInsertComputed !== 'function') {
      defineMethod(
        mapProto,
        'getOrInsertComputed',
        function getOrInsertComputed<K, V>(this: Map<K, V>, key: K, callbackFn: (key: K) => V): V {
          if (this.has(key)) return this.get(key) as V
          const value = callbackFn(key)
          this.set(key, value)
          return value
        },
      )
    }
  }

  const MathObj = target.Math
  if (MathObj !== undefined && typeof MathObj.sumPrecise !== 'function') {
    defineMethod(MathObj, 'sumPrecise', sumPrecise)
  }

  const Uint8ArrayCtor = target.Uint8Array
  if (Uint8ArrayCtor !== undefined) {
    if (typeof Uint8ArrayCtor.fromBase64 !== 'function') {
      defineMethod(
        Uint8ArrayCtor,
        'fromBase64',
        function fromBase64(input: string, options?: FromBase64Options): Uint8Array {
          return decodeBase64(Uint8ArrayCtor, input, options)
        },
      )
    }

    const u8Proto = Uint8ArrayCtor.prototype
    if (typeof u8Proto.toBase64 !== 'function') {
      defineMethod(u8Proto, 'toBase64', function toBase64(this: Uint8Array, options?: Base64Options): string {
        return encodeBase64(this, options)
      })
    }
    if (typeof u8Proto.toHex !== 'function') {
      defineMethod(u8Proto, 'toHex', function toHex(this: Uint8Array): string {
        return encodeHex(this)
      })
    }
  }

  const RegExpCtor = target.RegExp
  if (RegExpCtor !== undefined && typeof RegExpCtor.escape !== 'function') {
    defineMethod(RegExpCtor, 'escape', escapeRegExp)
  }

  const ArrayBufferCtor = target.ArrayBuffer
  const arrayBufferProto = ArrayBufferCtor?.prototype
  if (ArrayBufferCtor !== undefined && arrayBufferProto !== undefined) {
    const transferBuffer = function transfer(this: ArrayBuffer, newByteLength?: number): ArrayBuffer {
      const targetLen = newByteLength === undefined
        ? this.byteLength
        : Math.max(0, Math.trunc(newByteLength) || 0)
      const next = new ArrayBufferCtor(targetLen)
      const copyLen = Math.min(this.byteLength, targetLen)
      if (copyLen > 0) {
        new Uint8Array(next, 0, copyLen).set(new Uint8Array(this, 0, copyLen))
      }
      return next
    }
    if (typeof arrayBufferProto.transfer !== 'function') {
      defineMethod(arrayBufferProto, 'transfer', transferBuffer)
    }
    if (typeof arrayBufferProto.transferToFixedLength !== 'function') {
      defineMethod(arrayBufferProto, 'transferToFixedLength', transferBuffer)
    }
  }

  const SetCtor = target.Set
  const setProto = SetCtor?.prototype
  if (SetCtor !== undefined && setProto !== undefined && typeof setProto.intersection !== 'function') {
    defineMethod(
      setProto,
      'intersection',
      function setIntersection<T>(this: Set<T>, other: ReadonlySet<T> | SetLike<T>): Set<T> {
        const result = new SetCtor<T>()
        for (const value of this) {
          if (other.has(value)) result.add(value)
        }
        return result
      },
    )
  }

  const nativeIteratorProto = Object.getPrototypeOf(
    Object.getPrototypeOf([][Symbol.iterator]()),
  ) as PolyfillIteratorPrototype
  let IteratorCtor = target.Iterator
  if (IteratorCtor === undefined) {
    const Ctor = function Iterator(this: object): void {
      if (new.target === Ctor) throw new TypeError('Abstract class Iterator not directly constructable')
    }
    Object.defineProperty(Ctor, 'prototype', {
      value: nativeIteratorProto,
      writable: false,
      configurable: false,
      enumerable: false,
    })
    Object.defineProperty(target, 'Iterator', {
      value: Ctor,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    IteratorCtor = Ctor
  }
  if (typeof IteratorCtor.from !== 'function') {
    defineMethod(
      IteratorCtor,
      'from',
      function* iteratorFrom<T>(iterable: Iterable<T> | Iterator<T>): IterableIterator<T> {
        if ((typeof iterable === 'object' || typeof iterable === 'function')
          && Symbol.iterator in iterable && typeof iterable[Symbol.iterator] === 'function') {
          yield* iterable
          return
        }
        const iter = iterable as Iterator<T>
        for (;;) {
          const step = iter.next()
          if (step.done === true) return
          yield step.value
        }
      },
    )
  }

  const iterProto = IteratorCtor.prototype
  if (typeof iterProto.map !== 'function') {
    defineMethod(iterProto, 'map', function* iterMap<T, U>(this: Iterator<T>, mapper: (value: T, index: number) => U): IterableIterator<U> {
      let index = 0
      for (;;) {
        const step = this.next()
        if (step.done === true) return
        yield mapper(step.value, index++)
      }
    })
  }
  if (typeof iterProto.filter !== 'function') {
    defineMethod(iterProto, 'filter', function* iterFilter<T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown): IterableIterator<T> {
      let index = 0
      for (;;) {
        const step = this.next()
        if (step.done === true) return
        if (predicate(step.value, index++)) yield step.value
      }
    })
  }
  if (typeof iterProto.flatMap !== 'function') {
    defineMethod(
      iterProto,
      'flatMap',
      function* iterFlatMap<T, U>(this: Iterator<T>, mapper: (value: T, index: number) => Iterable<U> | Iterator<U>): IterableIterator<U> {
        let index = 0
        for (;;) {
          const step = this.next()
          if (step.done === true) return
          const inner = mapper(step.value, index++)
          if ((typeof inner === 'object' || typeof inner === 'function')
            && Symbol.iterator in inner && typeof inner[Symbol.iterator] === 'function') {
            yield* inner
          } else {
            const innerIter = inner as Iterator<U>
            for (;;) {
              const innerStep = innerIter.next()
              if (innerStep.done === true) break
              yield innerStep.value
            }
          }
        }
      },
    )
  }
  if (typeof iterProto.take !== 'function') {
    defineMethod(iterProto, 'take', function* iterTake<T>(this: Iterator<T>, limit: number): IterableIterator<T> {
      const n = Math.trunc(limit)
      if (Number.isNaN(n) || n < 0) throw new RangeError('Iterator.prototype.take limit must be non-negative')
      let remaining = n
      while (remaining > 0) {
        const step = this.next()
        if (step.done === true) return
        remaining--
        yield step.value
      }
    })
  }
  if (typeof iterProto.drop !== 'function') {
    defineMethod(iterProto, 'drop', function* iterDrop<T>(this: Iterator<T>, limit: number): IterableIterator<T> {
      const n = Math.trunc(limit)
      if (Number.isNaN(n) || n < 0) throw new RangeError('Iterator.prototype.drop limit must be non-negative')
      let remaining = n
      while (remaining > 0) {
        const step = this.next()
        if (step.done === true) return
        remaining--
      }
      for (;;) {
        const step = this.next()
        if (step.done === true) return
        yield step.value
      }
    })
  }
  if (typeof iterProto.toArray !== 'function') {
    defineMethod(iterProto, 'toArray', function iterToArray<T>(this: Iterator<T>): T[] {
      const out: T[] = []
      for (;;) {
        const step = this.next()
        if (step.done === true) return out
        out.push(step.value)
      }
    })
  }
  if (typeof iterProto.forEach !== 'function') {
    defineMethod(iterProto, 'forEach', function iterForEach<T>(this: Iterator<T>, fn: (value: T, index: number) => void): void {
      let index = 0
      for (;;) {
        const step = this.next()
        if (step.done === true) return
        fn(step.value, index++)
      }
    })
  }
  if (typeof iterProto.reduce !== 'function') {
    defineMethod(
      iterProto,
      'reduce',
      function iterReduce(
        this: Iterator<unknown>,
        reducer: (acc: unknown, value: unknown, index: number) => unknown,
        initialValue?: unknown,
      ): unknown {
        let index = 0
        let acc: unknown
        if (arguments.length >= 2) {
          acc = initialValue
        } else {
          const first = this.next()
          if (first.done === true) throw new TypeError('Reduce of empty iterator with no initial value')
          acc = first.value
          index = 1
        }
        for (;;) {
          const step = this.next()
          if (step.done === true) return acc
          acc = reducer(acc, step.value, index++)
        }
      },
    )
  }
  if (typeof iterProto.some !== 'function') {
    defineMethod(iterProto, 'some', function iterSome<T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown): boolean {
      let index = 0
      for (;;) {
        const step = this.next()
        if (step.done === true) return false
        if (predicate(step.value, index++)) return true
      }
    })
  }
  if (typeof iterProto.every !== 'function') {
    defineMethod(iterProto, 'every', function iterEvery<T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown): boolean {
      let index = 0
      for (;;) {
        const step = this.next()
        if (step.done === true) return true
        if (!predicate(step.value, index++)) return false
      }
    })
  }
  if (typeof iterProto.find !== 'function') {
    defineMethod(iterProto, 'find', function iterFind<T>(this: Iterator<T>, predicate: (value: T, index: number) => unknown): T | undefined {
      let index = 0
      for (;;) {
        const step = this.next()
        if (step.done === true) return undefined
        if (predicate(step.value, index++)) return step.value
      }
    })
  }
}

const C108_VIEWPORT_MARGIN = 8
const C108_ANCHOR_GAP = 6
const C108_STATIC_TARGET_SELECTOR = '[data-c108-anchor-target], [role="menu"], [role="dialog"], [role="listbox"], [data-popover], [data-slot-inspector-layer]'

function c108SupportsAnchorPositioning(): boolean {
  return typeof CSS !== 'undefined'
    && typeof CSS.supports === 'function'
    && CSS.supports('anchor-name', '--a')
}

function c108EscapeAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function c108ResolveAnchorName(target: HTMLElement): string {
  const attr = target.getAttribute('data-c108-anchor-target')
  if (attr !== null && attr.trim() !== '') return attr.trim()
  const computed = getComputedStyle(target).getPropertyValue('--c108-position-anchor').trim()
  if (computed !== '') return computed
  return ''
}

function c108FindAnchorElement(anchorName: string): HTMLElement | null {
  const direct = document.querySelector<HTMLElement>(`[data-c108-anchor="${c108EscapeAttr(anchorName)}"]`)
  if (direct !== null) return direct
  const candidates = document.querySelectorAll<HTMLElement>('[style*="anchor-name"], [style*="--dsh-"], [style*="--slot-inspector-anchor-name"]')
  for (const el of candidates) {
    if (getComputedStyle(el).getPropertyValue('--c108-anchor-name').trim() === anchorName) {
      return el
    }
  }
  return null
}

function c108InferPlacement(target: HTMLElement): string {
  const explicit = target.getAttribute('data-c108-placement')
  if (explicit !== null && explicit.trim() !== '') return explicit.trim().toLowerCase()
  const side = target.getAttribute('data-anchor-side')
  const align = target.getAttribute('data-anchor-align')
  if (side !== null) return `${side}-${align ?? 'start'}`.toLowerCase()
  const area = getComputedStyle(target).getPropertyValue('--c108-position-area').trim().toLowerCase()
  if (area.includes('block-start')) return 'top-start'
  if (area.includes('block-end')) return 'bottom-start'
  if (area.includes('inline-end')) return 'right-start'
  if (area.includes('inline-start')) return 'left-start'
  return 'bottom-start'
}

function c108PositionOne(target: HTMLElement): void {
  const anchorName = c108ResolveAnchorName(target)
  if (anchorName === '') return
  const anchorEl = c108FindAnchorElement(anchorName)
  if (anchorEl === null) return
  const anchorRect = anchorEl.getBoundingClientRect()
  if (anchorRect.width === 0 && anchorRect.height === 0 && anchorRect.top === 0 && anchorRect.left === 0) return

  const vw = window.innerWidth
  const vh = window.innerHeight
  const placement = c108InferPlacement(target)
  const isSide = placement.startsWith('right') || placement.startsWith('left')

  // Measure target with viewport caps before placing.
  target.style.position = 'fixed'
  target.style.right = 'auto'
  target.style.bottom = 'auto'
  target.style.maxWidth = `${Math.max(120, vw - C108_VIEWPORT_MARGIN * 2)}px`
  target.style.maxHeight = `${Math.max(80, vh - C108_VIEWPORT_MARGIN * 2)}px`

  const rect = target.getBoundingClientRect()
  const width = Math.min(rect.width || 240, vw - C108_VIEWPORT_MARGIN * 2)
  const height = Math.min(rect.height || 160, vh - C108_VIEWPORT_MARGIN * 2)

  let left = anchorRect.left
  let top = anchorRect.bottom + C108_ANCHOR_GAP
  let maxHeight = vh - C108_VIEWPORT_MARGIN * 2

  if (isSide) {
    const spaceRight = vw - anchorRect.right - C108_ANCHOR_GAP - C108_VIEWPORT_MARGIN
    const spaceLeft = anchorRect.left - C108_ANCHOR_GAP - C108_VIEWPORT_MARGIN
    const preferRight = placement.startsWith('right')
    const placeRight = preferRight ? (spaceRight >= width || spaceRight >= spaceLeft) : !(spaceLeft >= width || spaceLeft >= spaceRight)
    left = placeRight ? anchorRect.right + C108_ANCHOR_GAP : anchorRect.left - width - C108_ANCHOR_GAP
    top = placement.endsWith('end') ? anchorRect.bottom - height : anchorRect.top
    maxHeight = vh - C108_VIEWPORT_MARGIN * 2
  } else {
    const spaceBelow = vh - anchorRect.bottom - C108_ANCHOR_GAP - C108_VIEWPORT_MARGIN
    const spaceAbove = anchorRect.top - C108_ANCHOR_GAP - C108_VIEWPORT_MARGIN
    const preferTop = placement.startsWith('top')
    const placeTop = preferTop ? (spaceAbove >= height || spaceAbove >= spaceBelow) : (spaceBelow < height && spaceAbove > spaceBelow)
    if (placeTop) {
      maxHeight = Math.max(80, spaceAbove)
      top = anchorRect.top - Math.min(height, maxHeight) - C108_ANCHOR_GAP
    } else {
      maxHeight = Math.max(80, spaceBelow)
      top = anchorRect.bottom + C108_ANCHOR_GAP
    }
    left = placement.endsWith('end') ? anchorRect.right - width : anchorRect.left
  }

  left = Math.max(C108_VIEWPORT_MARGIN, Math.min(left, vw - C108_VIEWPORT_MARGIN - width))
  top = Math.max(C108_VIEWPORT_MARGIN, Math.min(top, vh - C108_VIEWPORT_MARGIN - Math.min(height, maxHeight)))

  target.style.left = `${Math.round(left)}px`
  target.style.top = `${Math.round(top)}px`
  target.style.maxHeight = `${Math.round(maxHeight)}px`
}

let c108AnchorInstalled = false

/**
 * Install a lightweight viewport-clamped Anchor Positioning fallback when
 * running on Chromium 108 (`!CSS.supports('anchor-name', '--a')`).
 * Modern browsers exit immediately with zero listeners or observers.
 */
export function installChromium108AnchorPositioner(): void {
  if (c108AnchorInstalled) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (c108SupportsAnchorPositioning()) return
  c108AnchorInstalled = true

  let rafId = 0
  const repositionAll = (): void => {
    rafId = 0
    const nodes = document.querySelectorAll<HTMLElement>(C108_STATIC_TARGET_SELECTOR)
    for (const node of nodes) {
      c108PositionOne(node)
    }
  }
  const schedule = (): void => {
    if (rafId !== 0) return
    rafId = window.requestAnimationFrame(repositionAll)
  }

  const start = (): void => {
    const body = document.querySelector('body')
    if (body === null) return
    const observer = new MutationObserver(schedule)
    observer.observe(body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'data-c108-anchor',
        'data-c108-anchor-target',
        'data-c108-placement',
        'data-anchor-side',
        'data-anchor-align',
        'open',
        'hidden',
        'aria-expanded',
      ],
    })
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    window.addEventListener('resize', schedule, { passive: true })
    schedule()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true })
  } else {
    start()
  }
}

installChromium108Polyfills(globalThis)
installChromium108AnchorPositioner()
