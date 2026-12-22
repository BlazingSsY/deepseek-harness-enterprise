/** RFC 6455 control-frame validation on the enterprise server tunnel WebSocket peer. */
import { connect as netConnect, createServer as createNetServer } from 'node:net'
import { Duplex } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { WebSocketPeer } from '../src/services/local-llm-ws.ts'

function maskedClientFrame(firstByte: number, payload: Buffer): Buffer {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44])
  let header: Buffer
  if (payload.length < 126) {
    header = Buffer.from([firstByte, 0x80 | payload.length])
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = firstByte
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = firstByte
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  const masked = Buffer.allocUnsafe(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index]! ^ mask[index & 3]!
  }
  return Buffer.concat([header, mask, masked])
}

describe('LocalLlm WebSocketPeer control frame validation', () => {
  it.each([
    ['fragmented ping', 0x09, Buffer.alloc(0)],
    ['oversized ping', 0x89, Buffer.alloc(126)],
  ])('closes the connection on a %s with protocol error 1002', async (_label, firstByte, payload) => {
    const errors: Error[] = []
    let closedResolve: (() => void) | undefined
    const closed = new Promise<void>((resolve) => { closedResolve = resolve })
    const server = createNetServer((socket) => {
      socket.on('error', () => {})
      new WebSocketPeer(socket, undefined, {
        onError: (error) => { errors.push(error) },
        onClose: () => { closedResolve?.() },
      })
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('peer server did not bind')
    const client = netConnect({ host: '127.0.0.1', port: address.port })
    client.on('error', () => {})
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve)
        client.once('error', reject)
      })
      client.write(maskedClientFrame(firstByte, payload))
      await Promise.race([
        closed,
        new Promise<void>((_resolve, reject) => { setTimeout(() => { reject(new Error('peer did not close')) }, 1500) }),
      ])
      expect(errors.some(error => error.message.includes('WebSocket protocol error: invalid control frame'))).toBe(true)
    } finally {
      client.destroy()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })
})


class ControlledSocket extends Duplex {
  readonly writes: Buffer[] = []
  private pendingWrite: (() => void) | undefined
  holdWrites: boolean

  constructor(holdWrites = false) {
    super({ writableHighWaterMark: 1, readableHighWaterMark: 1 })
    this.holdWrites = holdWrites
  }

  override _read(): void {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.writes.push(Buffer.from(chunk))
    if (this.holdWrites) {
      this.pendingWrite = () => { callback() }
      return
    }
    callback()
  }

  releaseWrite(): void {
    const callback = this.pendingWrite
    this.pendingWrite = undefined
    callback?.()
  }

  feed(chunk: Buffer | string): void {
    this.emit('data', chunk)
  }
}

function delayTick(ms = 10): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function manualFrame(firstByte: number, declaredLength: number, masked: boolean): Buffer {
  const header = Buffer.alloc(10)
  header[0] = firstByte
  header[1] = (masked ? 0x80 : 0) | 127
  header.writeBigUInt64BE(BigInt(declaredLength), 2)
  return header
}

function unmaskedFrame(firstByte: number, payload: Buffer): Buffer {
  const header = payload.length < 126
    ? Buffer.from([firstByte, payload.length])
    : Buffer.from([firstByte, 126, payload.length >> 8, payload.length & 0xff])
  return Buffer.concat([header, payload])
}

describe('LocalLlm WebSocketPeer framing, receive buffering, and outbound backpressure', () => {
  it('parses fragmented, multi-chunk, string-chunk, and control frames in O(n) receive order', async () => {
    const socket = new ControlledSocket()
    const messages: Array<{ type: string; text: string }> = []
    const errors: Error[] = []
    let activityCount = 0
    let closedCode: number | undefined
    let closedReason = ''
    let closedResolve: (() => void) | undefined
    const closed = new Promise<void>((resolve) => { closedResolve = resolve })
    const peer = new WebSocketPeer(socket, Buffer.alloc(0), {
      onMessage: (message) => { messages.push({ type: message.type, text: message.data.toString('utf8') }) },
      onActivity: () => { activityCount += 1 },
      onClose: (code, reason) => {
        closedCode = code
        closedReason = reason
        closedResolve?.()
      },
      onError: (error) => { errors.push(error) },
    })

    const stringSocket = new ControlledSocket()
    const stringPeer = new WebSocketPeer(stringSocket, undefined, {})
    stringSocket.feed('x')
    stringPeer.terminate()
    socket.feed(Buffer.alloc(0))
    socket.feed(Buffer.from([0x81]))
    socket.feed(Buffer.from([0x82, 0x11, 0x22, 0x33]))
    socket.feed(Buffer.from([0x44]))
    const helloPayload = Buffer.from('hi')
    socket.feed(Buffer.from(helloPayload.map((byte, i) => byte ^ [0x11, 0x22, 0x33, 0x44][i & 3] as number)))
    expect(messages).toEqual([{ type: 'text', text: 'hi' }])

    const firstFrame = maskedClientFrame(0x81, Buffer.from('one'))
    const secondFrame = maskedClientFrame(0x81, Buffer.from('two'))
    const combined = Buffer.concat([firstFrame, secondFrame])
    socket.feed(combined.subarray(0, 3))
    socket.feed(combined.subarray(3, 10))
    socket.feed(combined.subarray(10))
    expect(messages.slice(1)).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' },
    ])

    const medium = maskedClientFrame(0x82, Buffer.alloc(200, 0x41))
    socket.feed(medium.subarray(0, 1))
    expect(errors).toEqual([])
    socket.feed(medium.subarray(1, 3))
    socket.feed(medium.subarray(3))
    expect(messages[messages.length - 1]?.type).toBe('binary')
    expect(messages[messages.length - 1]?.text.length).toBe(200)

    const large = maskedClientFrame(0x82, Buffer.alloc(70_000, 0x42))
    socket.feed(large.subarray(0, 5))
    socket.feed(large.subarray(5, 9))
    socket.feed(large.subarray(9))
    expect(messages[messages.length - 1]?.text.length).toBe(70_000)

    socket.feed(maskedClientFrame(0x01, Buffer.from('fr')))
    socket.feed(maskedClientFrame(0x00, Buffer.from('ag')))
    socket.feed(maskedClientFrame(0x80, Buffer.from('ment')))
    expect(messages[messages.length - 1]?.text).toBe('fragment')

    const beforePingWrites = socket.writes.length
    socket.feed(maskedClientFrame(0x89, Buffer.from('p')))
    expect(socket.writes.length).toBeGreaterThan(beforePingWrites)
    socket.feed(maskedClientFrame(0x8a, Buffer.from('p')))
    expect(activityCount).toBeGreaterThanOrEqual(7)

    expect(peer.sendBinary(Buffer.alloc(200, 0x43))).toBe(true)
    expect(peer.sendBinary(Buffer.alloc(70_000, 0x44))).toBe(true)
    peer.ping()
    peer.ping(Buffer.alloc(300))

    socket.feed(maskedClientFrame(0x88, Buffer.from([0x03, 0xe8, 0x62, 0x79, 0x65])))
    await closed
    expect(closedCode).toBe(1000)
    expect(closedReason).toBe('bye')
    expect(peer.isOpen).toBe(false)
    expect(peer.sendText('after-close')).toBe(false)

    socket.feed(maskedClientFrame(0x81, Buffer.from('late')))
    expect(messages[messages.length - 1]?.text).toBe('fragment')
  })

  it('handles close frames without code, close after local close, and send guards in every state', async () => {
    const socket = new ControlledSocket()
    const errors: Error[] = []
    let closedCount = 0
    const peer = new WebSocketPeer(socket, undefined, {
      onError: (error) => { errors.push(error) },
      onClose: () => { closedCount += 1 },
    })
    socket.feed(maskedClientFrame(0x88, Buffer.from([0x03, 0xe8])))
    await delayTick()
    expect(peer.isOpen).toBe(false)
    expect(peer.sendText('after-close')).toBe(false)
    peer.close()
    peer.close()
    expect(closedCount).toBe(1)
    expect(errors).toEqual([])

    const emptyCloseSocket = new ControlledSocket()
    let emptyClosedCode: number | undefined = 1
    const emptyClosePeer = new WebSocketPeer(emptyCloseSocket, undefined, {
      onClose: (code) => { emptyClosedCode = code },
    })
    emptyCloseSocket.feed(maskedClientFrame(0x88, Buffer.alloc(0)))
    await delayTick()
    expect(emptyClosedCode).toBeUndefined()
    expect(emptyClosePeer.isOpen).toBe(false)

    const lateCloseSocket = new ControlledSocket()
    const lateClosePeer = new WebSocketPeer(lateCloseSocket, undefined, {})
    lateClosePeer.close(1000, 'local')
    lateCloseSocket.feed(maskedClientFrame(0x88, Buffer.from([0x03, 0xe8])))
    expect(lateClosePeer.isOpen).toBe(false)

    const errorSocket = new ControlledSocket()
    const transportErrors: Error[] = []
    let errorClosed = 0
    const errorPeer = new WebSocketPeer(errorSocket, undefined, {
      onError: (error) => { transportErrors.push(error) },
      onClose: () => { errorClosed += 1 },
    })
    errorSocket.emit('error', new Error('transport-break'))
    errorSocket.emit('close')
    expect(transportErrors.map(error => error.message)).toEqual(['transport-break'])
    expect(errorClosed).toBe(1)
    expect(errorPeer.isOpen).toBe(false)

    const destroyedSocket = new ControlledSocket()
    const destroyedPeer = new WebSocketPeer(destroyedSocket, undefined, {})
    destroyedSocket.destroy()
    expect(destroyedPeer.sendText('x')).toBe(false)
    destroyedPeer.terminate()
    await delayTick()

    const nonWritable = new ControlledSocket()
    Object.defineProperty(nonWritable, 'writable', { value: false })
    const nonWritablePeer = new WebSocketPeer(nonWritable, undefined, {})
    expect(nonWritablePeer.isOpen).toBe(false)
    expect(nonWritablePeer.sendText('x')).toBe(false)
  })

  it('rejects every protocol violation with the correct close code', async () => {
    const cases: Array<{ name: string; frames: Buffer[]; code: number; message: string; maxMessageBytes?: number }> = [
      { name: 'reserved bits', frames: [maskedClientFrame(0x71, Buffer.alloc(0))], code: 1002, message: 'reserved bits set' },
      { name: 'unmasked', frames: [unmaskedFrame(0x81, Buffer.from('x'))], code: 1002, message: 'client frames must be masked' },
      { name: 'invalid ping', frames: [maskedClientFrame(0x09, Buffer.alloc(0))], code: 1002, message: 'invalid control frame' },
      { name: 'invalid pong', frames: [maskedClientFrame(0x0a, Buffer.alloc(0))], code: 1002, message: 'invalid control frame' },
      { name: 'invalid close length', frames: [maskedClientFrame(0x88, Buffer.from([0x03]))], code: 1002, message: 'invalid close frame' },
      { name: 'interleaved data', frames: [maskedClientFrame(0x01, Buffer.from('a')), maskedClientFrame(0x81, Buffer.from('b'))], code: 1002, message: 'interleaved data message' },
      { name: 'unexpected continuation', frames: [maskedClientFrame(0x80, Buffer.from('a'))], code: 1002, message: 'unexpected continuation frame' },
      { name: 'unsupported opcode', frames: [maskedClientFrame(0x83, Buffer.from('a'))], code: 1002, message: 'unsupported opcode' },
      { name: '126 oversized', frames: [maskedClientFrame(0x81, Buffer.alloc(20))], code: 1009, message: 'message too large', maxMessageBytes: 10 },
      { name: 'fragment overflow', frames: [maskedClientFrame(0x01, Buffer.from('abc')), maskedClientFrame(0x80, Buffer.from('def'))], code: 1009, message: 'message too large', maxMessageBytes: 5 },
    ]
    for (const testCase of cases) {
      const socket = new ControlledSocket()
      const errors: string[] = []
      const peer = new WebSocketPeer(socket, undefined, {
        maxMessageBytes: testCase.maxMessageBytes ?? 4 * 1024 * 1024,
        onError: (error) => { errors.push(error.message) },
      })
      for (const frame of testCase.frames) socket.feed(frame)
      await delayTick()
      const closeFrame = socket.writes.find(buf => ((buf[0] as number) & 0x0f) === 0x8)
      const closeCode = closeFrame === undefined ? undefined : closeFrame.readUInt16BE(2)
      expect(errors.some(message => message.includes(testCase.message)), testCase.name).toBe(true)
      expect(closeCode, testCase.name).toBe(testCase.code)
      expect(peer.isOpen).toBe(false)
    }

    const hugeSocket = new ControlledSocket()
    const hugeErrors: string[] = []
    const hugePeer = new WebSocketPeer(hugeSocket, undefined, {
      maxMessageBytes: 64,
      onError: (error) => { hugeErrors.push(error.message) },
    })
    hugeSocket.feed(manualFrame(0x82, 65, true))
    await delayTick()
    expect(hugeErrors.some(message => message.includes('message too large'))).toBe(true)
    expect(hugePeer.isOpen).toBe(false)
  })

  it('accepts constructor head data and propagates socket end/write errors with normalization', async () => {
    const headFrame = maskedClientFrame(0x81, Buffer.from('head'))
    const headSocket = new ControlledSocket()
    const headMessages: string[] = []
    const headPeer = new WebSocketPeer(headSocket, Buffer.from(headFrame), {
      onMessage: (message) => { headMessages.push(message.data.toString('utf8')) },
    })
    await delayTick()
    expect(headMessages).toEqual(['head'])
    headPeer.terminate()

    const sendErrorSocket = new ControlledSocket()
    const sendErrors: Error[] = []
    const sendErrorPeer = new WebSocketPeer(sendErrorSocket, undefined, {
      onError: (error) => { sendErrors.push(error) },
    })
    const writeSpy = vi.spyOn(sendErrorSocket, 'write').mockImplementationOnce(() => { throw new Error('write boom') })
    expect(sendErrorPeer.sendText('x')).toBe(false)
    writeSpy.mockRestore()
    expect(sendErrors.map(error => error.message)).toEqual(['write boom'])

    const closeEndSpy = vi.spyOn(sendErrorSocket, 'end').mockImplementationOnce(() => { throw 'end-string' as never })
    sendErrorPeer.close()
    closeEndSpy.mockRestore()
    expect(sendErrors.some(error => error.message === 'end-string')).toBe(true)

    const handleCloseSocket = new ControlledSocket()
    const handleCloseErrors: Error[] = []
    const handleClosePeer = new WebSocketPeer(handleCloseSocket, undefined, {
      onError: (error) => { handleCloseErrors.push(error) },
    })
    const handleEndSpy = vi.spyOn(handleCloseSocket, 'end').mockImplementationOnce(() => { throw new Error('end boom') })
    handleCloseSocket.feed(maskedClientFrame(0x88, Buffer.from([0x03, 0xe8])))
    handleEndSpy.mockRestore()
    expect(handleCloseErrors.map(error => error.message)).toContain('end boom')
    expect(handleClosePeer.isOpen).toBe(false)
  })

  it('tracks backpressure with drain waits, multiple waiters, overflow, and flush failures', async () => {
    const socket = new ControlledSocket(true)
    const errors: Error[] = []
    const peer = new WebSocketPeer(socket, undefined, {
      maxOutboundBytes: 1024,
      onError: (error) => { errors.push(error) },
    })
    expect(peer.sendText('first')).toBe(true)
    expect(peer.sendText('second')).toBe(true)
    const wait1 = peer.waitForDrain()
    const wait2 = peer.waitForDrain()
    let settled = false
    void wait1.then(() => { settled = true })
    await delayTick(10)
    expect(settled).toBe(false)
    socket.holdWrites = false
    socket.releaseWrite()
    await delayTick(20)
    expect(await wait1).toBe(true)
    expect(await wait2).toBe(true)
    expect(await peer.waitForDrain()).toBe(true)
    expect(socket.writes).toHaveLength(2)
    peer.terminate()
    expect(errors).toEqual([])

    const overflowSocket = new ControlledSocket(true)
    const overflowErrors: Error[] = []
    const overflowPeer = new WebSocketPeer(overflowSocket, undefined, {
      maxOutboundBytes: 32,
      onError: (error) => { overflowErrors.push(error) },
    })
    expect(overflowPeer.sendText('a')).toBe(true)
    expect(overflowPeer.sendText('x'.repeat(100))).toBe(false)
    expect(overflowErrors.some(error => error.message.includes('outbound backpressure limit exceeded'))).toBe(true)
    overflowPeer.terminate()

    const destroySocket = new ControlledSocket(true)
    const destroyPeer = new WebSocketPeer(destroySocket, undefined, {})
    expect(destroyPeer.sendText('pending')).toBe(true)
    const destroyedWait = destroyPeer.waitForDrain()
    destroyPeer.terminate()
    expect(await destroyedWait).toBe(false)
    destroySocket.emit('drain')
    expect(await destroyPeer.waitForDrain()).toBe(false)

    const multiSocket = new ControlledSocket(true)
    const multiPeer = new WebSocketPeer(multiSocket, undefined, {})
    expect(multiPeer.sendText('one')).toBe(true)
    expect(multiPeer.sendText('two')).toBe(true)
    const multiWait = multiPeer.waitForDrain()
    multiSocket.releaseWrite()
    await delayTick(10)
    let multiDone = false
    void multiWait.then(() => { multiDone = true })
    await delayTick(10)
    expect(multiDone).toBe(false)
    multiSocket.holdWrites = false
    multiSocket.releaseWrite()
    await delayTick(20)
    expect(await multiWait).toBe(true)
    expect(multiSocket.writes).toHaveLength(2)

    const flushSocket = new ControlledSocket(true)
    const flushErrors: Error[] = []
    const flushPeer = new WebSocketPeer(flushSocket, undefined, {
      onError: (error) => { flushErrors.push(error) },
    })
    expect(flushPeer.sendText('queued')).toBe(true)
    expect(flushPeer.sendText('next')).toBe(true)
    const flushWait = flushPeer.waitForDrain()
    flushSocket.holdWrites = false
    const flushWriteSpy = vi.spyOn(flushSocket, 'write').mockImplementationOnce(() => { throw new Error('flush boom') })
    flushSocket.releaseWrite()
    await delayTick(10)
    flushWriteSpy.mockRestore()
    expect(await flushWait).toBe(false)
    expect(flushErrors.map(error => error.message)).toEqual(['flush boom'])

    const stringFlushSocket = new ControlledSocket(true)
    const stringFlushErrors: Error[] = []
    const stringFlushPeer = new WebSocketPeer(stringFlushSocket, undefined, {
      onError: (error) => { stringFlushErrors.push(error) },
    })
    expect(stringFlushPeer.sendText('queued')).toBe(true)
    expect(stringFlushPeer.sendText('next')).toBe(true)
    const stringFlushWait = stringFlushPeer.waitForDrain()
    stringFlushSocket.holdWrites = false
    const stringSpy = vi.spyOn(stringFlushSocket, 'write').mockImplementationOnce(() => { throw 'flush string' as never })
    stringFlushSocket.releaseWrite()
    await delayTick(10)
    stringSpy.mockRestore()
    expect(await stringFlushWait).toBe(false)
    expect(stringFlushErrors.some(error => error.message === 'flush string')).toBe(true)
    expect(await multiPeer.waitForDrain()).toBe(true)
    multiPeer.terminate()
  })

  it('writes protocol error CLOSE frames onto the wire before delayed termination', async () => {
    const cases: Array<{
      name: string
      code: number
      maxOutboundBytes?: number
      maxMessageBytes?: number
      trigger: (peer: WebSocketPeer, socket: ControlledSocket) => void
    }> = [
      {
        name: '1008 outbound backpressure overflow',
        code: 1008,
        maxOutboundBytes: 32,
        trigger: (peer) => {
          expect(peer.sendText('a')).toBe(true)
          expect(peer.sendText('x'.repeat(100))).toBe(false)
        },
      },
      {
        name: '1009 message too large',
        code: 1009,
        maxMessageBytes: 10,
        trigger: (_peer, socket) => {
          socket.feed(maskedClientFrame(0x81, Buffer.alloc(20)))
        },
      },
      {
        name: '1002 protocol error',
        code: 1002,
        trigger: (_peer, socket) => {
          socket.feed(maskedClientFrame(0x71, Buffer.alloc(0)))
        },
      },
    ]
    for (const testCase of cases) {
      const socket = new ControlledSocket()
      const errors: string[] = []
      const peer = new WebSocketPeer(socket, undefined, {
        ...(testCase.maxOutboundBytes === undefined ? {} : { maxOutboundBytes: testCase.maxOutboundBytes }),
        ...(testCase.maxMessageBytes === undefined ? {} : { maxMessageBytes: testCase.maxMessageBytes }),
        onError: (error) => { errors.push(error.message) },
      })
      let timerHandler: (() => void) | undefined
      const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: TimerHandler) => {
        timerHandler = handler as () => void
        return { unref: () => {} } as never
      })
      try {
        testCase.trigger(peer, socket)
      } finally {
        timerSpy.mockRestore()
      }
      const closeFrames = socket.writes.filter(frame => ((frame[0] as number) & 0x0f) === 0x8)
      expect(closeFrames.length, testCase.name).toBe(1)
      expect(closeFrames[0]?.readUInt16BE(2), testCase.name).toBe(testCase.code)
      expect(errors.some(message => message.includes('WebSocket protocol error')), testCase.name).toBe(true)
      expect(socket.destroyed, testCase.name).toBe(false)
      expect(peer.isOpen, testCase.name).toBe(false)
      expect(timerHandler, testCase.name).toBeDefined()
      timerHandler?.()
      expect(socket.destroyed, testCase.name).toBe(true)
    }
  })

  it('handles failing close frame write errors and non-writable sockets without hanging', () => {
    const writeErrorSocket = new ControlledSocket(true)
    const writeErrors: string[] = []
    const writeErrorPeer = new WebSocketPeer(writeErrorSocket, undefined, {
      maxOutboundBytes: 32,
      onError: (error) => { writeErrors.push(error.message) },
    })
    expect(writeErrorPeer.sendText('a')).toBe(true)
    const writeSpy = vi.spyOn(writeErrorSocket, 'write').mockImplementationOnce(() => {
      throw new Error('close write boom')
    })
    expect(writeErrorPeer.sendText('x'.repeat(100))).toBe(false)
    writeSpy.mockRestore()
    expect(writeErrors.some(message => message === 'close write boom')).toBe(true)
    expect(writeErrorSocket.destroyed).toBe(true)

    const nonWritableSocket = new ControlledSocket()
    const nonWritableErrors: string[] = []
    const nonWritablePeer = new WebSocketPeer(nonWritableSocket, undefined, {
      onError: (error) => { nonWritableErrors.push(error.message) },
    })
    Object.defineProperty(nonWritableSocket, 'writable', { value: false })
    nonWritableSocket.feed(maskedClientFrame(0x71, Buffer.alloc(0)))
    expect(nonWritableErrors.some(message => message.includes('reserved bits set'))).toBe(true)
    expect(nonWritableSocket.destroyed).toBe(true)
    expect(nonWritablePeer.isOpen).toBe(false)
  })

  it('terminates the socket when the graceful close timer fires', () => {
    let closeTimerHandler: (() => void) | undefined
    const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: TimerHandler) => {
      closeTimerHandler = handler as () => void
      return { unref: () => {} } as never
    })
    const socket = new ControlledSocket()
    const peer = new WebSocketPeer(socket, undefined, {})
    let closed = 0
    const closeSocket = new WebSocketPeer(new ControlledSocket(), undefined, {
      onClose: () => { closed += 1 },
    })
    void closeSocket
    try {
      peer.close(1000, 'timer')
    } finally {
      timerSpy.mockRestore()
    }
    expect(closeTimerHandler).toBeDefined()
    closeTimerHandler?.()
    expect(socket.destroyed).toBe(true)
    expect(peer.isOpen).toBe(false)
    expect(closed).toBe(0)
  })
})
