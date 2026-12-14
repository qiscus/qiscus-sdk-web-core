// Minimal Phoenix Channels client (JSON serializer, vsn 2.0.0).
// Port of the hardened reference client in sdk-core-phoenix5. This client
// never reconnects or rejoins on its own; the Phoenix adapter decides when,
// because socket and room tokens are one-time credentials.

export type PhoenixSocketOpts = {
  WebSocket?: any
  heartbeatMs?: number
  timeoutMs?: number
  onMessage?: (topic: string, event: string, payload: any) => void
  onClose?: (info: { code?: number; reason?: string; wasOpen?: boolean }) => void
  logger?: (...args: any[]) => void
}

export class PhoenixSocket {
  WS: any
  heartbeatMs: number
  timeoutMs: number
  onMessage: (topic: string, event: string, payload: any) => void
  onCloseCb: (info: { code?: number; reason?: string; wasOpen?: boolean }) => void
  logger: (...args: any[]) => void
  ws: any = null
  ref = 0
  pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void; timer: any }>()
  joinRefs = new Map<string, string>()
  joined = new Set<string>()
  heartbeatTimer: any = null
  heartbeatRef: string | null = null
  closedNotified = false

  constructor(opts: PhoenixSocketOpts = {}) {
    this.WS = opts.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null)
    this.heartbeatMs = opts.heartbeatMs != null ? opts.heartbeatMs : 30000
    this.timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 10000
    this.onMessage = opts.onMessage || (() => {})
    this.onCloseCb = opts.onClose || (() => {})
    this.logger = opts.logger || (() => {})
  }

  get connected(): boolean {
    return this.ws != null && this.ws.readyState === 1
  }

  nextRef(): string {
    this.ref += 1
    return String(this.ref)
  }

  connect(url: string): Promise<void> {
    if (this.WS == null) return Promise.reject(new Error('WebSocket is not available'))
    this.close()
    this.closedNotified = false
    return new Promise<void>((resolve, reject) => {
      let opened = false
      let ws: any
      try {
        ws = new this.WS(url)
      } catch (err) {
        reject(err)
        return
      }
      this.ws = ws
      const timer = setTimeout(() => {
        if (!opened) {
          this._teardown(ws, 4001, 'connect timeout')
          reject(new Error('connect timeout'))
        }
      }, this.timeoutMs)
      ws.onopen = () => {
        opened = true
        clearTimeout(timer)
        this._startHeartbeat()
        resolve()
      }
      ws.onerror = () => {}
      ws.onclose = (ev: any) => {
        clearTimeout(timer)
        if (this.ws === ws) this._closed(ev && ev.code, ev && ev.reason, opened)
        if (!opened) reject(new Error('socket closed before open (' + (ev && ev.code) + ')'))
      }
      ws.onmessage = (ev: any) => this._receive(ev.data)
    })
  }

  close(code = 1000, reason = 'client close'): void {
    if (this.ws == null) return
    const ws = this.ws
    this._teardown(ws, code, reason)
  }

  _teardown(ws: any, code: number, reason: string): void {
    try {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason)
    } catch (_) {}
    if (this.ws === ws) this._closed(code, reason, true)
  }

  _closed(code: any, reason: any, wasOpen: any): void {
    this._stopHeartbeat()
    this.ws = null
    this.joinRefs.clear()
    this.joined.clear()
    this.pending.forEach((p) => {
      clearTimeout(p.timer)
      p.reject(new Error('socket closed'))
    })
    this.pending.clear()
    if (this.closedNotified) return
    this.closedNotified = true
    this.onCloseCb({ code, reason, wasOpen })
  }

  _send(msg: any): void {
    if (!this.connected) throw new Error('socket is not connected')
    this.ws.send(JSON.stringify(msg))
  }

  _request(joinRef: any, topic: string, event: string, payload: any): Promise<any> {
    const ref = this.nextRef()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(ref)
        reject(new Error(event + ' timeout'))
      }, this.timeoutMs)
      this.pending.set(ref, { resolve, reject, timer })
      try {
        this._send([joinRef, ref, topic, event, payload])
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(ref)
        reject(err)
      }
    })
  }

  async join(topic: string, params: any = {}): Promise<any> {
    const joinRef = this.nextRef()
    this.joinRefs.set(topic, joinRef)
    this.joined.delete(topic)
    let reply: any
    try {
      reply = await this._request(joinRef, topic, 'phx_join', params)
    } catch (err) {
      if (this.joinRefs.get(topic) === joinRef) this.joinRefs.delete(topic)
      throw err
    }
    if (reply.status !== 'ok') {
      if (this.joinRefs.get(topic) === joinRef) this.joinRefs.delete(topic)
      const err: any = new Error('join ' + reply.status)
      err.joinRefused = true
      err.reply = reply.response
      throw err
    }
    if (this.joinRefs.get(topic) !== joinRef) throw new Error('join superseded')
    this.joined.add(topic)
    return reply.response
  }

  isJoined(topic: string): boolean {
    return this.connected && this.joined.has(topic)
  }

  leave(topic: string): void {
    const joinRef = this.joinRefs.get(topic)
    if (joinRef == null) return
    this.joinRefs.delete(topic)
    this.joined.delete(topic)
    if (!this.connected) return
    this._request(joinRef, topic, 'phx_leave', {}).catch(() => {})
  }

  push(topic: string, event: string, payload: any): Promise<any> {
    const joinRef = this.joinRefs.get(topic)
    if (joinRef == null || !this.isJoined(topic)) {
      return Promise.reject(new Error('channel is not joined'))
    }
    return this._request(joinRef, topic, event, payload)
  }

  _receive(raw: any): void {
    let msg: any
    try {
      msg = JSON.parse(raw)
    } catch (_) {
      this.logger('phoenix: bad frame')
      return
    }
    if (!Array.isArray(msg) || msg.length !== 5) return
    const joinRef = msg[0]
    const ref = msg[1]
    const topic = msg[2]
    const event = msg[3]
    const payload = msg[4]

    if (event === 'phx_reply' && ref != null) {
      if (ref === this.heartbeatRef) {
        this.heartbeatRef = null
        return
      }
      const p = this.pending.get(ref)
      if (p == null) return
      clearTimeout(p.timer)
      this.pending.delete(ref)
      p.resolve(payload || {})
      return
    }

    if (joinRef != null && this.joinRefs.get(topic) !== joinRef) return

    if (event === 'phx_close' || event === 'phx_error') {
      this.joinRefs.delete(topic)
      this.joined.delete(topic)
    }
    this.onMessage(topic, event, payload || {})
  }

  _startHeartbeat(): void {
    this._stopHeartbeat()
    this.heartbeatRef = null
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected) return
      if (this.heartbeatRef != null) {
        this.logger('phoenix: heartbeat timeout')
        this.close(4000, 'heartbeat timeout')
        return
      }
      this.heartbeatRef = this.nextRef()
      try {
        this._send([null, this.heartbeatRef, 'phoenix', 'heartbeat', {}])
      } catch (_) {}
    }, this.heartbeatMs)
  }

  _stopHeartbeat(): void {
    if (this.heartbeatTimer != null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.heartbeatRef = null
  }
}

export default PhoenixSocket
