'use strict';

/**
 * Minimal RFC 6455 WebSocket client for Electron 22 / Node 16 (no global WebSocket).
 * Uses node:http / node:https Upgrade so enterprise CA verification stays explicit.
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

function computeWebSocketAccept(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}

function encodeClientFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  let headerLength = 2;
  if (data.length >= 126 && data.length <= 0xffff) headerLength = 4;
  else if (data.length > 0xffff) headerLength = 10;
  const maskLength = 4;
  const frame = Buffer.allocUnsafe(headerLength + maskLength + data.length);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (data.length < 126) {
    frame[1] = 0x80 | data.length;
  } else if (data.length <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(data.length, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(data.length), 2);
    offset = 10;
  }
  const mask = crypto.randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < data.length; i += 1) {
    frame[offset + i] = data[i] ^ mask[i & 3];
  }
  return frame;
}

class WebSocketClient {
  constructor(url, options = {}) {
    this.url = url instanceof URL ? url : new URL(String(url));
    this.headers = options.headers || {};
    this.ca = options.ca || null;
    this.rejectUnauthorized = options.rejectUnauthorized !== false;
    this.maxMessageBytes = options.maxMessageBytes || DEFAULT_MAX_MESSAGE_BYTES;
    this.handshakeTimeoutMs = Number.isFinite(Number(options.handshakeTimeoutMs)) && Number(options.handshakeTimeoutMs) > 0
      ? Number(options.handshakeTimeoutMs)
      : 15000;
    this.onOpen = options.onOpen || null;
    this.onMessage = options.onMessage || null;
    this.onClose = options.onClose || null;
    this.onError = options.onError || null;
    this.onHttpReject = options.onHttpReject || null;
    this.onActivity = options.onActivity || null;

    this.req = null;
    this.socket = null;
    this.opened = false;
    this.finished = false;
    this.closeSent = false;
    this.closeCode = undefined;
    this.closeReason = '';
    this.rxChunks = [];
    this.rxHeadOffset = 0;
    this.rxBytes = 0;
    this.handshakeTimer = null;
    this.fragments = [];
    this.fragmentOpcode = undefined;
    this.fragmentBytes = 0;
    this.closeTimer = null;
  }

  get isOpen() {
    return this.opened && !this.finished && Boolean(this.socket) && !this.socket.destroyed;
  }

  connect() {
    if (this.req || this.socket || this.finished) return;
    const protocol = this.url.protocol;
    if (protocol !== 'ws:' && protocol !== 'wss:') {
      queueMicrotask(() => {
        if (this.onError) this.onError(new Error('Unsupported WebSocket URL protocol'));
        this._finish();
      });
      return;
    }
    const isSecure = protocol === 'wss:';
    const transport = isSecure ? https : http;
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = computeWebSocketAccept(key);
    const headers = Object.assign(
      {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
      this.headers,
    );
    const options = {
      protocol: isSecure ? 'https:' : 'http:',
      hostname: this.url.hostname,
      port: this.url.port ? Number(this.url.port) : (isSecure ? 443 : 80),
      path: `${this.url.pathname}${this.url.search}`,
      method: 'GET',
      headers,
      agent: false,
    };
    if (isSecure) {
      // Main tunnel TLS always verifies the enterprise certificate chain.
      options.rejectUnauthorized = this.rejectUnauthorized === true;
      if (this.ca) options.ca = this.ca;
    }

    const req = transport.request(options);
    this.req = req;
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.finished || this.opened) return;
      this._emitError(new Error('WebSocket handshake timeout'));
      this.terminate();
    }, this.handshakeTimeoutMs);
    if (this.handshakeTimer && this.handshakeTimer.unref) this.handshakeTimer.unref();

    req.on('upgrade', (res, socket, head) => {
      this._clearHandshakeTimer();
      if (this.finished) {
        socket.destroy();
        return;
      }
      const accept = res.headers['sec-websocket-accept'];
      if (res.statusCode !== 101 || typeof accept !== 'string' || accept !== expectedAccept) {
        socket.destroy();
        this._emitError(new Error('WebSocket upgrade failed: invalid handshake response'));
        this._finish();
        return;
      }
      this.req = null;
      this.socket = socket;
      this.opened = true;
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
      socket.on('data', (chunk) => { this._onData(chunk); });
      socket.on('error', (error) => { this._emitError(error); });
      socket.on('close', () => {
        this._finish(this.closeCode, this.closeReason);
      });
      if (head && head.length > 0) this._onData(head);
      if (!this.finished && this.onOpen) this.onOpen();
    });

    req.on('response', (res) => {
      this._clearHandshakeTimer();
      if (this.req === req) this.req = null;
      const status = res.statusCode || 0;
      res.resume();
      res.on('error', () => {});
      res.on('end', () => {
        if (this.finished) return;
        if (this.onHttpReject) this.onHttpReject(status);
        this._finish();
      });
    });

    req.on('error', (error) => {
      if (this.req === req) this.req = null;
      this._emitError(error);
      this._finish();
    });

    req.end();
  }

  sendText(text) {
    return this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  sendBinary(data) {
    return this._sendFrame(0x2, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  sendPing(payload) {
    return this._sendFrame(0x9, payload ? Buffer.from(payload).subarray(0, 125) : Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.finished) return;
    if (!this.socket || !this.opened) {
      if (this.req) this.req.destroy();
      this.req = null;
      this._finish(code, reason);
      return;
    }
    if (!this.closeSent) {
      const reasonBuf = Buffer.from(String(reason), 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this._sendFrame(0x8, payload);
      this.closeSent = true;
    }
    try {
      this.socket.end();
    } catch (_) {
      // Socket already closing.
    }
    this.closeTimer = setTimeout(() => { this.terminate(); }, 500);
    if (this.closeTimer.unref) this.closeTimer.unref();
  }

  terminate() {
    this._clearHandshakeTimer();
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.req) {
      try { this.req.destroy(); } catch (_) { /* ignore */ }
      this.req = null;
    }
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.destroy(); } catch (_) { /* ignore */ }
    }
    this._finish(this.closeCode, this.closeReason);
  }

  _clearHandshakeTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  _emitError(error) {
    if (this.onError) {
      try { this.onError(error); } catch (_) { /* ignore observer errors */ }
    }
  }

  _sendFrame(opcode, payload) {
    if (!this.isOpen || this.closeSent) return false;
    try {
      return this.socket.write(encodeClientFrame(opcode, payload));
    } catch (error) {
      this._emitError(error);
      return false;
    }
  }

  _onData(chunk) {
    if (this.finished) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (data.length === 0) return;
    this.rxChunks.push(data);
    this.rxBytes += data.length;
    this._drainFrames();
  }

  _peekExact(count) {
    if (this.rxBytes < count) return null;
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    let index = 0;
    let offset = this.rxHeadOffset;
    while (written < count) {
      const chunk = this.rxChunks[index];
      const take = Math.min(chunk.length - offset, count - written);
      chunk.copy(out, written, offset, offset + take);
      written += take;
      index += 1;
      offset = 0;
    }
    return out;
  }

  _consumeBytes(count) {
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count) {
      const head = this.rxChunks[0];
      const available = head.length - this.rxHeadOffset;
      const take = Math.min(available, count - written);
      head.copy(out, written, this.rxHeadOffset, this.rxHeadOffset + take);
      written += take;
      this.rxHeadOffset += take;
      this.rxBytes -= take;
      if (this.rxHeadOffset >= head.length) {
        this.rxChunks.shift();
        this.rxHeadOffset = 0;
      }
    }
    return out;
  }

  _drainFrames() {
    while (!this.finished) {
      const headerBase = this._peekExact(2);
      if (!headerBase) return;
      const first = headerBase[0];
      const second = headerBase[1];
      if ((first & 0x70) !== 0) {
        this._protocolError('reserved bits set');
        return;
      }
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      if (masked) {
        this._protocolError('server frames must not be masked');
        return;
      }
      if (opcode >= 0x8 && (!fin || (second & 0x7f) > 125)) {
        this._protocolError('invalid control frame');
        return;
      }
      let length = second & 0x7f;
      let headerLength = 2;
      if (length === 126) {
        const extended = this._peekExact(4);
        if (!extended) return;
        length = extended.readUInt16BE(2);
        headerLength = 4;
      } else if (length === 127) {
        const extended = this._peekExact(10);
        if (!extended) return;
        const big = extended.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessageBytes)) {
          this._protocolError('message too large');
          return;
        }
        length = Number(big);
        headerLength = 10;
      }
      if (length > this.maxMessageBytes) {
        this._protocolError('message too large');
        return;
      }
      if (this.rxBytes < headerLength + length) return;
      this._consumeBytes(headerLength);
      const payload = this._consumeBytes(length);
      if (this.onActivity) {
        try { this.onActivity(); } catch (_) { /* ignore */ }
      }
      this._handleFrame(fin, opcode, payload);
      if (this.finished) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      if (payload.length === 1) {
        this._protocolError('invalid close frame');
        return;
      }
      if (payload.length >= 2) {
        this.closeCode = payload.readUInt16BE(0);
        this.closeReason = payload.subarray(2).toString('utf8');
      }
      if (!this.closeSent) {
        const echo = Buffer.allocUnsafe(2);
        echo.writeUInt16BE(this.closeCode === undefined ? 1000 : this.closeCode, 0);
        this._sendFrame(0x8, echo);
        this.closeSent = true;
      }
      if (this.socket) this.socket.end();
      this._finish(this.closeCode, this.closeReason);
      return;
    }
    if (opcode === 0x9) {
      if (!fin || payload.length > 125) {
        this._protocolError('invalid ping frame');
        return;
      }
      this._sendFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) {
      if (!fin || payload.length > 125) {
        this._protocolError('invalid pong frame');
        return;
      }
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragmentOpcode !== undefined) {
        this._protocolError('interleaved data message');
        return;
      }
      if (fin) {
        this._deliver(opcode, payload);
        return;
      }
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      this.fragmentBytes = payload.length;
      return;
    }
    if (opcode === 0x0) {
      if (this.fragmentOpcode === undefined) {
        this._protocolError('unexpected continuation frame');
        return;
      }
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxMessageBytes) {
        this._protocolError('message too large');
        return;
      }
      this.fragments.push(payload);
      if (!fin) return;
      const complete = Buffer.concat(this.fragments);
      const messageOpcode = this.fragmentOpcode;
      this.fragments = [];
      this.fragmentBytes = 0;
      this.fragmentOpcode = undefined;
      this._deliver(messageOpcode, complete);
      return;
    }
    this._protocolError('unsupported opcode');
  }

  _deliver(opcode, payload) {
    if (!this.onMessage) return;
    try {
      this.onMessage({
        type: opcode === 0x1 ? 'text' : 'binary',
        data: payload,
      });
    } catch (error) {
      this._emitError(error);
    }
  }

  _protocolError(message) {
    this._emitError(new Error(`WebSocket protocol error: ${message}`));
    this.close(1002, message);
    this.terminate();
  }

  _finish(code, reason) {
    if (this.finished) return;
    this.finished = true;
    this._clearHandshakeTimer();
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.destroy(); } catch (_) { /* ignore */ }
    }
    if (this.onClose) {
      try {
        this.onClose(code === undefined ? this.closeCode : code, reason === undefined ? this.closeReason : reason);
      } catch (_) { /* ignore observer errors */ }
    }
  }
}

module.exports = {
  WS_GUID,
  computeWebSocketAccept,
  encodeClientFrame,
  WebSocketClient,
};
