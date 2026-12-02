/**
 * Minimal Phoenix Channels client (JSON serializer, vsn 2.0.0) for the
 * qismo-realtime gateway.
 *
 * Why not the `phoenix` npm client: the gateway takes a ONE-TIME socket token
 * that must be fetched (async) before every connect and reconnect, and a room
 * token before every join. The npm client reconnects and rejoins by itself
 * with the params it already has, which the gateway refuses. This client
 * never reconnects or rejoins on its own; `PhoenixAdapter` decides when.
 *
 * Wire format (vsn 2.0.0): `[join_ref, ref, topic, event, payload]`.
 */
export default class PhoenixSocket {
  /**
   * @param {Object} opts
   * @param {Function} [opts.WebSocket] WebSocket constructor (default: global)
   * @param {number} [opts.heartbeatMs] heartbeat period (Phoenix default 30 s)
   * @param {number} [opts.timeoutMs] connect / join / push timeout
   * @param {Function} [opts.onMessage] (topic, event, payload) for server pushes
   * @param {Function} [opts.onClose] ({ code, reason, wasOpen }) once per socket
   * @param {Function} [opts.logger]
   */
  constructor({
    WebSocket: WS,
    heartbeatMs = 30000,
    timeoutMs = 10000,
    onMessage = () => {},
    onClose = () => {},
    logger = () => {},
  } = {}) {
    this.WS = WS || (typeof WebSocket !== 'undefined' ? WebSocket : null)
    this.heartbeatMs = heartbeatMs
    this.timeoutMs = timeoutMs
    this.onMessage = onMessage
    this.onClose = onClose
    this.logger = logger
    this.ws = null
    this.ref = 0
    this.pending = new Map() // ref -> { resolve, reject, timer }
    this.joinRefs = new Map() // topic -> join_ref of the latest join sent
    this.joined = new Set() // topics whose latest join the server confirmed
    this.heartbeatTimer = null
    this.heartbeatRef = null
    this.closedNotified = false
  }

  get connected() {
    return this.ws != null && this.ws.readyState === 1
  }

  nextRef() {
    this.ref += 1
    return String(this.ref)
  }

  /**
   * Opens the websocket. Resolves when open, rejects when it closes or fails
   * before opening (a refused token closes the upgrade).
   * @param {string} url full websocket URL including the token query
   */
  connect(url) {
    if (this.WS == null) return Promise.reject(new Error('WebSocket is not available'))
    this.close()
    this.closedNotified = false
    return new Promise((resolve, reject) => {
      let opened = false
      let ws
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
      ws.onerror = () => {
        // onclose follows; nothing to do here
      }
      ws.onclose = (ev) => {
        clearTimeout(timer)
        if (this.ws === ws) this._closed(ev?.code, ev?.reason, opened)
        if (!opened) reject(new Error(`socket closed before open (${ev?.code})`))
      }
      ws.onmessage = (ev) => this._receive(ev.data)
    })
  }

  close(code = 1000, reason = 'client close') {
    if (this.ws == null) return
    const ws = this.ws
    this._teardown(ws, code, reason)
  }

  _teardown(ws, code, reason) {
    try {
      ws.onopen = ws.onmessage = ws.onerror = null
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(code, reason)
    } catch (_) {
      // ignore
    }
    if (this.ws === ws) this._closed(code, reason, true)
  }

  _closed(code, reason, wasOpen) {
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
    this.onClose({ code, reason, wasOpen })
  }

  _send(msg) {
    if (!this.connected) throw new Error('socket is not connected')
    this.ws.send(JSON.stringify(msg))
  }

  _request(joinRef, topic, event, payload) {
    const ref = this.nextRef()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(ref)
        reject(new Error(`${event} timeout`))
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

  /**
   * Joins a channel. Resolves with the reply response on `ok`, rejects with
   * an Error carrying `.response` on `error`.
   */
  async join(topic, params = {}) {
    const joinRef = this.nextRef()
    this.joinRefs.set(topic, joinRef)
    this.joined.delete(topic)
    let reply
    try {
      reply = await this._request(joinRef, topic, 'phx_join', params)
    } catch (err) {
      if (this.joinRefs.get(topic) === joinRef) this.joinRefs.delete(topic)
      throw err
    }
    if (reply.status !== 'ok') {
      if (this.joinRefs.get(topic) === joinRef) this.joinRefs.delete(topic)
      const err = new Error(`join ${reply.status}`)
      err.joinRefused = true
      err.reply = reply.response
      throw err
    }
    // a newer join (or a leave) may have replaced this one meanwhile
    if (this.joinRefs.get(topic) !== joinRef) throw new Error('join superseded')
    this.joined.add(topic)
    return reply.response
  }

  isJoined(topic) {
    return this.connected && this.joined.has(topic)
  }

  leave(topic) {
    const joinRef = this.joinRefs.get(topic)
    if (joinRef == null) return
    this.joinRefs.delete(topic)
    this.joined.delete(topic)
    if (!this.connected) return
    this._request(joinRef, topic, 'phx_leave', {}).catch(() => {})
  }

  /** Pushes an event on a joined channel; resolves with the reply (if any). */
  push(topic, event, payload) {
    const joinRef = this.joinRefs.get(topic)
    if (joinRef == null || !this.isJoined(topic)) {
      return Promise.reject(new Error('channel is not joined'))
    }
    return this._request(joinRef, topic, event, payload)
  }

  _receive(raw) {
    let msg
    try {
      msg = JSON.parse(raw)
    } catch (_) {
      this.logger('phoenix: bad frame')
      return
    }
    if (!Array.isArray(msg) || msg.length !== 5) return
    const [joinRef, ref, topic, event, payload] = msg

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

    // a push for an older join of this topic (left / rejoined since)
    if (joinRef != null && this.joinRefs.get(topic) !== joinRef) return

    if (event === 'phx_close' || event === 'phx_error') {
      this.joinRefs.delete(topic)
      this.joined.delete(topic)
    }
    this.onMessage(topic, event, payload || {})
  }

  _startHeartbeat() {
    this._stopHeartbeat()
    this.heartbeatRef = null
    this.heartbeatTimer = setInterval(() => {
      if (!this.connected) return
      if (this.heartbeatRef != null) {
        // the previous heartbeat got no reply: the connection is dead
        this.logger('phoenix: heartbeat timeout')
        this.close(4000, 'heartbeat timeout')
        return
      }
      this.heartbeatRef = this.nextRef()
      try {
        this._send([null, this.heartbeatRef, 'phoenix', 'heartbeat', {}])
      } catch (_) {
        // closed in between
      }
    }, this.heartbeatMs)
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer != null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.heartbeatRef = null
  }
}
