import mitt from 'mitt'
import MqttAdapter from './mqtt'
import PhoenixSocket from './phoenix-socket'

export const REALTIME_TOKEN_PATH = 'api/v2/sdk/realtime_token'
export const REALTIME_ROOM_TOKEN_PATH = 'api/v2/sdk/realtime_room_token'
export const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10000, 30000]

/**
 * Turns the app's `realtime_url` (wss://host[/path]) into the websocket URL
 * of the gateway's socket. Only `wss://` is accepted (a socket token is a
 * credential); `ws://` only when `allowInsecure` (local tests).
 *
 * @return {string|null} null when the URL is not usable
 */
export function buildSocketUrl(base, token, allowInsecure = false) {
  if (typeof base !== 'string' || base.length === 0) return null
  if (typeof token !== 'string' || token.length === 0) return null
  let u
  try {
    u = new URL(base)
  } catch (_) {
    return null
  }
  const okScheme = u.protocol === 'wss:' || (allowInsecure && u.protocol === 'ws:')
  if (!okScheme || u.username || u.password || u.search || u.hash) return null
  let path = u.pathname.replace(/\/+$/, '')
  if (!/\/socket\/websocket$/.test(path)) {
    path = /\/socket$/.test(path) ? `${path}/websocket` : `${path}/socket/websocket`
  }
  u.pathname = path
  u.search = `?token=${encodeURIComponent(token)}&vsn=2.0.0`
  return u.toString()
}

const M = MqttAdapter.prototype
const borrowedGetters = [
  'reNewMessage',
  'reNotification',
  'reTyping',
  'reRoomTyping',
  'reDelivery',
  'reRead',
  'reMessageUpdated',
]

/**
 * Realtime over the qismo-realtime gateway (Phoenix channels).
 *
 * The gateway forwards the SAME payloads sdk-api would have published on
 * MQTT, so incoming events are handed to MqttAdapter's own handlers with the
 * MQTT-shaped topic rebuilt: the SDK emits exactly the events it emits today.
 *
 * - `user:me`: messages, edits, notifications, app control events
 *   (transport changed, resync). After every join the SDK must run a sync:
 *   the gateway does not replay what was published while it was away.
 * - `room:<id>`: ticks and typing of the room; joined with a room token that
 *   sdk-api signs only for a member.
 * - Every connect and reconnect uses a FRESH one-time socket token
 *   (`GET api/v2/sdk/realtime_token`, user token in the header).
 * - Presence is not carried (product decision): presence calls are no-ops.
 */
export default class PhoenixAdapter {
  /**
   * @param {any} core the QiscusSDK instance
   * @param {Object} opts
   * @param {string} opts.url the app's realtime_url from /sdk/config
   * @param {() => any} [opts.getHttp] HTTP adapter getter (default core.HTTPAdapter)
   * @param {Function} [opts.WebSocket]
   * @param {boolean} [opts.allowInsecure] accept ws:// (tests only)
   * @param {() => number} [opts.random]
   * @param {number[]} [opts.reconnectStepsMs]
   * @param {number} [opts.heartbeatMs]
   * @param {number} [opts.timeoutMs]
   */
  constructor(core, opts = {}) {
    this.core = core
    this.url = opts.url
    this.getHttp = opts.getHttp || (() => core.HTTPAdapter)
    this.allowInsecure = opts.allowInsecure === true
    this.random = opts.random || Math.random
    this.steps = opts.reconnectStepsMs || RECONNECT_STEPS_MS
    this.emitter = mitt()
    this.wanted = false
    this.rooms = new Set() // room ids (strings) the SDK wants
    this.roomRetry = new Map() // room id -> { timer, attempt }
    this.attempt = 0
    this.reconnectTimer = null
    this.connecting = false
    this.gen = 0
    this.everConnected = false
    this.socket = new PhoenixSocket({
      WebSocket: opts.WebSocket,
      heartbeatMs: opts.heartbeatMs,
      timeoutMs: opts.timeoutMs,
      onMessage: (topic, event, payload) => this._dispatch(topic, event, payload),
      onClose: (info) => this._onSocketClose(info),
      logger: (...a) => this.logger(...a),
    })
  }

  // #region MqttAdapter compatibility (used by the borrowed handlers)
  emit(...args) {
    this.emitter.emit(...args)
  }
  on(...args) {
    this.emitter.on(...args)
  }
  off(...args) {
    this.emitter.off(...args)
  }
  get logger() {
    if (!this.core.debugMQTTMode) return () => {}
    return console.log.bind(console, 'QRealtime(phoenix) ->')
  }
  // #endregion

  get connected() {
    return this.socket.isJoined('user:me')
  }

  /** Start (or keep) a connection. Safe to call many times. */
  start() {
    this.wanted = true
    if (this.connected || this.connecting || this.reconnectTimer != null) return
    this._connect()
  }

  /** Stop and stay stopped until start(). */
  stop() {
    this.wanted = false
    this.gen += 1
    this.connecting = false
    this._clearReconnect()
    this.roomRetry.forEach((r) => clearTimeout(r.timer))
    this.roomRetry.clear()
    this.socket.close(1000, 'stop')
  }

  /** Drop the socket and connect again with a fresh token (token refreshed). */
  reconnectNow() {
    if (!this.wanted) return
    this.gen += 1
    this.socket.close(1000, 'reconnect')
    // after close: its close handler may have scheduled a retry
    this._clearReconnect()
    this.connecting = false
    this._connect()
  }

  async _connect() {
    if (!this.wanted || this.connecting || this.connected) return
    this.connecting = true
    const gen = ++this.gen
    try {
      const { token, url } = await this._fetchSocketToken()
      if (!this.wanted || gen !== this.gen) return
      const wsUrl = buildSocketUrl(url || this.url, token, this.allowInsecure)
      if (wsUrl == null) throw new Error('realtime_url is not a wss:// gateway URL')
      await this.socket.connect(wsUrl)
      if (!this.wanted || gen !== this.gen) {
        this.socket.close(1000, 'stale')
        return
      }
      await this.socket.join('user:me', {})
      if (!this.wanted || gen !== this.gen) return
      this.attempt = 0
      const wasConnected = this.everConnected
      this.everConnected = true
      this.logger('connected')
      if (wasConnected) this.emit('reconnect')
      this.emit('connected')
      // nothing published while away is replayed: sync now
      this.emit('resync', { reason: 'join', jitterMs: 0 })
      this.rooms.forEach((room) => this._joinRoom(room))
    } catch (err) {
      if (gen !== this.gen) return
      this.logger('connect failed', err && err.message)
      if (err && err.status === 404) this.emit('unavailable')
      this.socket.close(1000, 'connect failed')
      this._scheduleReconnect()
    } finally {
      if (gen === this.gen) this.connecting = false
    }
  }

  async _fetchSocketToken() {
    const res = await this.getHttp().get(REALTIME_TOKEN_PATH)
    const results = res && res.body && res.body.results
    if (results == null || typeof results.token !== 'string') {
      throw new Error('realtime token missing in response')
    }
    return { token: results.token, url: results.url }
  }

  _onSocketClose(info) {
    this.logger('socket closed', info && info.code)
    this.emit('close', info)
    if (!this.wanted) return
    if (this.connecting) return // _connect handles its own failure
    this._scheduleReconnect()
  }

  _scheduleReconnect() {
    if (!this.wanted || this.reconnectTimer != null) return
    const step = this.steps[Math.min(this.attempt, this.steps.length - 1)]
    this.attempt += 1
    // 50-100 % of the step, so the sockets of one app do not come back in lockstep
    const delay = Math.round(step * (0.5 + 0.5 * this.random()))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this._connect()
    }, delay)
  }

  _clearReconnect() {
    if (this.reconnectTimer != null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  // #region rooms
  subscribeRoom(roomId) {
    if (roomId == null) return
    const room = String(roomId)
    this.rooms.add(room)
    if (this.connected) this._joinRoom(room)
  }

  unsubscribeRoom(roomId) {
    if (roomId == null) return
    const room = String(roomId)
    this.rooms.delete(room)
    const r = this.roomRetry.get(room)
    if (r) clearTimeout(r.timer)
    this.roomRetry.delete(room)
    this.socket.leave(`room:${room}`)
  }

  async _joinRoom(room) {
    const topic = `room:${room}`
    if (!this.rooms.has(room) || this.socket.isJoined(topic)) return
    const gen = this.gen
    try {
      const res = await this.getHttp().get(
        `${REALTIME_ROOM_TOKEN_PATH}?room_id=${encodeURIComponent(room)}`
      )
      const token = res && res.body && res.body.results && res.body.results.token
      if (typeof token !== 'string') throw new Error('room token missing')
      if (gen !== this.gen || !this.rooms.has(room) || !this.connected) return
      await this.socket.join(topic, { token })
      this.roomRetry.delete(room)
    } catch (err) {
      const status = err && err.status
      // 4xx from sdk-api (not a member, bad id) or a refused join: give up
      // for this room; anything else (network, timeout) retries
      const refused = (status >= 400 && status < 500) || (err && err.joinRefused === true)
      this.logger('room join failed', room, err && err.message)
      if (refused) {
        this.rooms.delete(room)
        return
      }
      this._retryRoom(room)
    }
  }

  _retryRoom(room) {
    if (!this.rooms.has(room)) return
    const prev = this.roomRetry.get(room)
    if (prev && prev.timer != null) return
    const attempt = prev ? prev.attempt : 0
    const step = this.steps[Math.min(attempt, this.steps.length - 1)]
    const delay = Math.round(step * (0.5 + 0.5 * this.random()))
    const entry = { attempt: attempt + 1, timer: null }
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (this.connected) this._joinRoom(room)
    }, delay)
    this.roomRetry.set(room, entry)
  }

  /** @param {number|string} roomId @param {0|1} status */
  publishTyping(roomId, status) {
    if (roomId == null) return
    const topic = `room:${roomId}`
    if (!this.socket.isJoined(topic)) return
    this.socket
      .push(topic, 'typing', { status: Number(status) === 1 ? 1 : 0 })
      .catch(() => {})
  }
  // #endregion

  // #region incoming
  _dispatch(topic, event, payload) {
    try {
      if (topic === 'user:me') return this._userEvent(event, payload)
      if (topic.startsWith('room:')) return this._roomEvent(topic.slice(5), event, payload)
    } catch (err) {
      this.logger('bad event', topic, event, err && err.message)
    }
  }

  _userEvent(event, payload) {
    switch (event) {
      case 'message':
        return M.newMessageHandler.call(this, '', payload.payload)
      case 'message_updated':
        return M.messageUpdatedHandler.call(this, '', payload.payload)
      case 'notification':
        return M.notificationHandler.call(this, '', payload.payload)
      case 'transport_changed':
        return this.emit('transport-changed', parseInner(payload))
      case 'resync': {
        const inner = parseInner(payload)
        const jitterMs = Number(inner.jitter_ms) > 0 ? Number(inner.jitter_ms) : 0
        return this.emit('resync', { reason: inner.reason || 'gateway', jitterMs })
      }
      case 'phx_error':
      case 'phx_close':
        // the user channel is gone: start over with a fresh socket
        return this.reconnectNow()
      default:
        return undefined
    }
  }

  _roomEvent(room, event, payload) {
    const user = payload.user
    const body = payload.payload
    switch (event) {
      case 'delivered':
        return M.deliveryReceiptHandler.call(this, `r/${room}/${room}/${user}/d`, body)
      case 'read':
        return M.readReceiptHandler.call(this, `r/${room}/${room}/${user}/r`, body)
      case 'typing':
        return M.typingHandler.call(this, `r/${room}/${room}/${user}/t`, String(body))
      case 'room_typing':
        return M.roomTypingHandler.call(this, `r/${room}/typing`, body)
      case 'room_left':
        // removed from the room: stop wanting it (the server closes the channel)
        this.rooms.delete(room)
        return undefined
      case 'phx_error':
      case 'phx_close':
        if (this.rooms.has(room)) this._retryRoom(room)
        return undefined
      default:
        return undefined
    }
  }
  // #endregion

  // presence is not carried by the gateway (product decision)
  publishPresence() {}
  subscribeUserPresence() {}
  unsubscribeUserPresence() {}
}

borrowedGetters.forEach((name) => {
  const desc = Object.getOwnPropertyDescriptor(M, name)
  if (desc) Object.defineProperty(PhoenixAdapter.prototype, name, desc)
})

function parseInner(payload) {
  const raw = payload && payload.payload
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  try {
    const v = JSON.parse(raw)
    return v != null && typeof v === 'object' ? v : {}
  } catch (_) {
    return {}
  }
}
