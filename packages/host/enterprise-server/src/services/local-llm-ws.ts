/** Minimal RFC 6455 frame peer used by the local model tunnel on the enterprise server. */
import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'

/** WebSocket handshake GUID from RFC 6455. */
export const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_OUTBOUND_BYTES = 16 * 1024 * 1024
const OPCODE_CONTINUATION = 0x0
const OPCODE_TEXT = 0x1
const OPCODE_BINARY = 0x2
const OPCODE_CLOSE = 0x8
const OPCODE_PING = 0x9
const OPCODE_PONG = 0xa

/** Decoded data message delivered to the peer owner. */
export interface WebSocketMessage {
  readonly type: 'text' | 'binary'
  readonly data: Buffer
}

/** Callbacks and framing limits for one server-side WebSocket peer. */
export interface WebSocketPeerOptions {
  /** Maximum reassembled message size in bytes. Default: 4 MiB. */
  readonly maxMessageBytes?: number
  /** Maximum queued outbound bytes while the socket is backpressured. Default: 16 MiB. */
  readonly maxOutboundBytes?: number
  /** Invoked for every complete text or binary message. */
  readonly onMessage?: (message: WebSocketMessage) => void
  /** Invoked once when the underlying socket closes. */
  readonly onClose?: (code: number | undefined, reason: string) => void
  /** Invoked for every received frame, including control frames. */
  readonly onActivity?: () => void
  /** Invoked for protocol or transport errors before closing. */
  readonly onError?: (error: Error) => void
}

/**
 * Compute the `Sec-WebSocket-Accept` value for a client handshake key.
 * @param key - Value of the client's `Sec-WebSocket-Key` header.
 * @returns Base64 SHA-1 accept token.
 */
export function computeWebSocketAccept(key: string): string {
  return createHash('sha1').update(key + WEBSOCKET_GUID).digest('base64')
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

/** Encode one unmasked server-to-client frame. */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  let headerLength = 2
  if (payload.length >= 126 && payload.length <= 0xffff) headerLength = 4
  else if (payload.length > 0xffff) headerLength = 10
  const frame = Buffer.allocUnsafe(headerLength + payload.length)
  frame[0] = 0x80 | opcode
  if (payload.length < 126) {
    frame[1] = payload.length
  } else if (payload.length <= 0xffff) {
    frame[1] = 126
    frame.writeUInt16BE(payload.length, 2)
  } else {
    frame[1] = 127
    frame.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  payload.copy(frame, headerLength)
  return frame
}

/**
 * WebSocket connection over an already upgraded server socket.
 * The server expects masked client frames and emits unmasked server frames.
 */
export class WebSocketPeer {
  private readonly socket: Duplex
  private readonly maxMessageBytes: number
  private readonly maxOutboundBytes: number
  private readonly onMessage: ((message: WebSocketMessage) => void) | undefined
  private readonly onClose: ((code: number | undefined, reason: string) => void) | undefined
  private readonly onActivity: (() => void) | undefined
  private readonly onError: ((error: Error) => void) | undefined
  private rxChunks: Buffer[] = []
  private rxBytes = 0
  private rxHeadOffset = 0
  private txQueue: Buffer[] = []
  private txBytes = 0
  private txDraining = false
  private failing = false
  private readonly drainWaiters: Array<(ok: boolean) => void> = []
  private fragments: Buffer[] = []
  private fragmentOpcode: number | undefined
  private fragmentBytes = 0
  private closed = false
  private closeSent = false
  private closeCode: number | undefined
  private closeReason = ''
  private closeTimer: NodeJS.Timeout | undefined

  constructor(socket: Duplex, head: Buffer | undefined, options: WebSocketPeerOptions = {}) {
    this.socket = socket
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    this.maxOutboundBytes = options.maxOutboundBytes ?? DEFAULT_MAX_OUTBOUND_BYTES
    this.onMessage = options.onMessage
    this.onClose = options.onClose
    this.onActivity = options.onActivity
    this.onError = options.onError
    if (head !== undefined && head.byteLength > 0) {
      this.rxChunks.push(Buffer.from(head))
      this.rxBytes = head.byteLength
    }

    socket.on('data', (chunk: Buffer | string) => {
      this.onData(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    socket.on('error', (error: Error) => {
      this.onError?.(error)
      this.finalize()
    })
    socket.on('close', () => {
      this.finalize()
    })
    if (this.rxBytes > 0) {
      queueMicrotask(() => { this.drainFrames() })
    }
  }

  /** Whether the peer can still send frames. */
  get isOpen(): boolean {
    return !this.closed && !this.closeSent && this.socket.writable && !this.socket.destroyed
  }

  /**
   * Send a text frame. The payload is encoded as UTF-8.
   * @param text - UTF-8 message text.
   * @returns `false` when the socket is no longer writable or outbound buffering overflowed.
   */
  sendText(text: string): boolean {
    return this.sendFrame(OPCODE_TEXT, Buffer.from(text, 'utf8'))
  }

  /**
   * Send a binary frame.
   * @param data - Raw payload bytes.
   * @returns `false` when the socket is no longer writable or outbound buffering overflowed.
   */
  sendBinary(data: Buffer): boolean {
    return this.sendFrame(OPCODE_BINARY, data)
  }

  /**
   * Send a WebSocket ping control frame.
   * @param payload - Optional ping payload (maximum 125 bytes).
   */
  ping(payload: Buffer = Buffer.alloc(0)): void {
    this.sendFrame(OPCODE_PING, payload.subarray(0, 125))
  }

  /**
   * Wait for any queued outbound frames to drain.
   * @returns `true` once the outbound queue is empty and the peer remains open, or `false` when the peer is closed.
   */
  waitForDrain(): Promise<boolean> {
    if (!this.isOpen) return Promise.resolve(false)
    if (!this.txDraining) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      this.drainWaiters.push(resolve)
    })
  }

  /**
   * Send a close frame and end the socket gracefully.
   * @param code - Close status code.
   * @param reason - Short UTF-8 close reason.
   */
  close(code = 1000, reason = ''): void {
    if (this.closed || this.closeSent) return
    const reasonBuffer = Buffer.from(reason, 'utf8').subarray(0, 123)
    const payload = Buffer.allocUnsafe(2 + reasonBuffer.length)
    payload.writeUInt16BE(code, 0)
    reasonBuffer.copy(payload, 2)
    this.sendFrame(OPCODE_CLOSE, payload)
    this.closeSent = true
    try {
      this.socket.end()
    } catch (error: unknown) {
      this.onError?.(normalizeError(error))
    }
    this.closeTimer = setTimeout(() => { this.terminate() }, 1_000)
    this.closeTimer.unref()
  }

  /** Destroy the underlying socket immediately. */
  terminate(): void {
    if (!this.socket.destroyed) this.socket.destroy()
    this.finalize()
  }

  private sendFrame(opcode: number, payload: Buffer): boolean {
    if (this.closed || this.closeSent) return false
    const frame = encodeFrame(opcode, payload)
    if (opcode === OPCODE_CLOSE && this.failing) {
      if (this.socket.destroyed || !this.socket.writable) {
        this.terminate()
        return false
      }
      try {
        this.socket.write(frame)
      } catch (error: unknown) {
        this.onError?.(normalizeError(error))
        this.terminate()
        return false
      }
      return true
    }
    if (this.socket.destroyed || !this.socket.writable) return false
    if (!this.failing && this.txBytes + frame.byteLength > this.maxOutboundBytes) {
      this.txQueue.length = 0
      this.txBytes = 0
      this.fail(1008, 'outbound backpressure limit exceeded')
      return false
    }
    if (!this.txDraining) {
      let wrote: boolean
      try {
        wrote = this.socket.write(frame)
      } catch (error: unknown) {
        this.onError?.(normalizeError(error))
        return false
      }
      if (!wrote) {
        this.txDraining = true
        this.socket.once('drain', () => { this.flushOutbound() })
      }
      return true
    }
    this.txQueue.push(frame)
    this.txBytes += frame.byteLength
    return true
  }

  private flushOutbound(): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      this.txDraining = false
      this.resolveDrainWaiters(false)
      return
    }
    while (this.txQueue.length > 0) {
      const frame = this.txQueue.shift() as Buffer
      this.txBytes -= frame.byteLength
      let wrote: boolean
      try {
        wrote = this.socket.write(frame)
      } catch (error: unknown) {
        this.onError?.(normalizeError(error))
        this.txDraining = false
        this.resolveDrainWaiters(false)
        return
      }
      if (!wrote) {
        this.socket.once('drain', () => { this.flushOutbound() })
        return
      }
    }
    this.txDraining = false
    this.resolveDrainWaiters(this.isOpen)
  }

  private resolveDrainWaiters(ok: boolean): void {
    if (this.drainWaiters.length === 0) return
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length)
    for (const resolve of waiters) resolve(ok)
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    if (chunk.byteLength > 0) {
      this.rxChunks.push(chunk)
      this.rxBytes += chunk.byteLength
    }
    this.drainFrames()
  }

  private peekHeader(maxBytes: number): Buffer {
    const target = Math.min(maxBytes, this.rxBytes)
    const first = this.rxChunks[0] as Buffer
    const firstRemaining = first.byteLength - this.rxHeadOffset
    if (firstRemaining >= target) return first.subarray(this.rxHeadOffset, this.rxHeadOffset + target)
    const out = Buffer.allocUnsafe(target)
    let copied = 0
    let chunkIndex = 0
    let offset = this.rxHeadOffset
    while (copied < target) {
      const chunk = this.rxChunks[chunkIndex] as Buffer
      const available = chunk.byteLength - offset
      const take = Math.min(available, target - copied)
      chunk.copy(out, copied, offset, offset + take)
      copied += take
      chunkIndex += 1
      offset = 0
    }
    return out
  }

  private consumeBytes(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0)
    const first = this.rxChunks[0] as Buffer
    const firstRemaining = first.byteLength - this.rxHeadOffset
    if (firstRemaining >= length) {
      const out = first.subarray(this.rxHeadOffset, this.rxHeadOffset + length)
      this.rxHeadOffset += length
      this.rxBytes -= length
      if (this.rxHeadOffset === first.byteLength) {
        this.rxChunks.shift()
        this.rxHeadOffset = 0
      }
      return out
    }
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length) {
      const chunk = this.rxChunks[0] as Buffer
      const available = chunk.byteLength - this.rxHeadOffset
      const take = Math.min(available, length - copied)
      chunk.copy(out, copied, this.rxHeadOffset, this.rxHeadOffset + take)
      copied += take
      this.rxHeadOffset += take
      if (this.rxHeadOffset === chunk.byteLength) {
        this.rxChunks.shift()
        this.rxHeadOffset = 0
      }
    }
    this.rxBytes -= length
    return out
  }

  private drainFrames(): void {
    while (!this.closed) {
      if (this.rxBytes < 2) return
      const head = this.peekHeader(2)
      const first = head[0] as number
      const second = head[1] as number
      if ((first & 0x70) !== 0) {
        this.fail(1002, 'reserved bits set')
        return
      }
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      if (!masked) {
        this.fail(1002, 'client frames must be masked')
        return
      }
      if (opcode >= 0x8 && (!fin || (second & 0x7f) > 125)) {
        this.fail(1002, 'invalid control frame')
        return
      }
      let payloadLength = second & 0x7f
      let headerLength = 2
      if (payloadLength === 126) {
        const prefix = this.peekHeader(4)
        if (prefix.length < 4) return
        payloadLength = prefix.readUInt16BE(2)
        headerLength = 4
      } else if (payloadLength === 127) {
        const prefix = this.peekHeader(10)
        if (prefix.length < 10) return
        const bigLength = prefix.readBigUInt64BE(2)
        if (bigLength > BigInt(this.maxMessageBytes)) {
          this.fail(1009, 'message too large')
          return
        }
        payloadLength = Number(bigLength)
        headerLength = 10
      }
      if (payloadLength > this.maxMessageBytes) {
        this.fail(1009, 'message too large')
        return
      }
      const frameLength = headerLength + 4 + payloadLength
      if (this.rxBytes < frameLength) return
      this.consumeBytes(headerLength)
      const mask = this.consumeBytes(4)
      const maskedPayload = this.consumeBytes(payloadLength)
      const payload = Buffer.allocUnsafe(payloadLength)
      for (let index = 0; index < payloadLength; index += 1) {
        payload[index] = (maskedPayload[index] as number) ^ (mask[index & 3] as number)
      }
      this.onActivity?.()
      this.handleFrame(fin, opcode, payload)
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OPCODE_CLOSE) {
      if (payload.length === 1) {
        this.fail(1002, 'invalid close frame')
        return
      }
      if (payload.length >= 2) {
        this.closeCode = payload.readUInt16BE(0)
        this.closeReason = payload.subarray(2).toString('utf8')
      }
      if (!this.closeSent) {
        const echo = Buffer.allocUnsafe(2)
        echo.writeUInt16BE(this.closeCode ?? 1000, 0)
        this.sendFrame(OPCODE_CLOSE, echo)
        this.closeSent = true
      }
      try {
        this.socket.end()
      } catch (error: unknown) {
        this.onError?.(normalizeError(error))
      }
      this.finalize()
      return
    }
    if (opcode === OPCODE_PING) {
      this.sendFrame(OPCODE_PONG, payload)
      return
    }
    if (opcode === OPCODE_PONG) return
    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (this.fragmentOpcode !== undefined) {
        this.fail(1002, 'interleaved data message')
        return
      }
      if (fin) {
        this.deliver(opcode, payload)
        return
      }
      this.fragmentOpcode = opcode
      this.fragments = [payload]
      this.fragmentBytes = payload.length
      return
    }
    if (opcode === OPCODE_CONTINUATION) {
      if (this.fragmentOpcode === undefined) {
        this.fail(1002, 'unexpected continuation frame')
        return
      }
      this.fragmentBytes += payload.length
      if (this.fragmentBytes > this.maxMessageBytes) {
        this.fail(1009, 'message too large')
        return
      }
      this.fragments.push(payload)
      if (!fin) return
      const complete = Buffer.concat(this.fragments)
      const messageOpcode = this.fragmentOpcode
      this.fragments = []
      this.fragmentBytes = 0
      this.fragmentOpcode = undefined
      this.deliver(messageOpcode, complete)
      return
    }
    this.fail(1002, 'unsupported opcode')
  }

  private deliver(opcode: number, payload: Buffer): void {
    this.onMessage?.({
      type: opcode === OPCODE_TEXT ? 'text' : 'binary',
      data: payload,
    })
  }

  private fail(code: number, reason: string): void {
    this.failing = true
    this.onError?.(new Error(`WebSocket protocol error: ${reason}`))
    this.txQueue.length = 0
    this.txBytes = 0
    this.resolveDrainWaiters(false)
    this.close(code, reason)
  }

  private finalize(): void {
    if (this.closed) return
    this.closed = true
    if (this.closeTimer !== undefined) {
      clearTimeout(this.closeTimer)
      this.closeTimer = undefined
    }
    this.rxChunks = []
    this.rxBytes = 0
    this.rxHeadOffset = 0
    this.txQueue.length = 0
    this.txBytes = 0
    this.txDraining = false
    this.resolveDrainWaiters(false)
    this.onClose?.(this.closeCode, this.closeReason)
  }
}
