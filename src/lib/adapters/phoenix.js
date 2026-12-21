import mitt from 'mitt'
import MqttAdapter from './mqtt'
import PhoenixSocket from './phoenix-socket'

export const REALTIME_TOKEN_PATH = 'api/v2/sdk/realtime_token'
export const REALTIME_ROOM_TOKEN_PATH = 'api/v2/sdk/realtime_room_token'
export const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10000, 30000]
// a connection (or room join) counts as healthy only after this long: the
// backoff resets then, not on every successful join (no tight loops)
export const STABLE_MS = 30000
// after a LIVE socket closes (node restart, max age) every socket of the app
// closes at once: the first reconnect is spread over 0.2..this
export const FIRST_RECONNECT_SPREAD_MS = 5000
// the sync after a REconnect is spread over 0..this (/sdk/sync is not hit by
// every tab in the same second)
export const RECONNECT_SYNC_JITTER_MS = 3000
// sdk-api answers 400 when the user may not join the room (membership,
// bad id): final. 403 is a bad/rotated USER token (refresh in flight) and 404
// a pod whose route table lags: both retry (404 also re-reads the config).
const ROOM_REFUSED = [400]
// presence:<email> refusals that are final for the email (bad_user) or for
// the whole socket (presence_disabled: the gateway runs without the dot)
const PRESENCE_OFF = 'presence_disabled'


export function withTimeout(promise, ms) {
  let t = null
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t))
}

function retryAfterMs(err) {
  const h = err && err.response && err.response.headers
  const v = h && (h['retry-after'] || h['Retry-After'])
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.min(n, 300) * 1000 : 0
}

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
    this.stableMs = opts.stableMs ?? STABLE_MS
    this.firstSpreadMs = opts.firstReconnectSpreadMs ?? FIRST_RECONNECT_SPREAD_MS
    this.reconnectSyncJitterMs = opts.reconnectSyncJitterMs ?? RECONNECT_SYNC_JITTER_MS
    this.stableTimer = null
    this.live = false // user:me was joined on the socket that is (or was) open
    this.roomQueue = new Set() // rooms waiting for a token + join, one at a time
    this.pumping = false
    this.pumpGen = 0 // a stop() abandons the running pump loop
    this.timeoutMs = opts.timeoutMs || 10000
    this.emitter = mitt()
    this.wanted = false
    this.rooms = new Set() // room ids (strings) the SDK wants
    // who wants each room: 'room' (chat), 'event' (custom events) or
    // 'publish' (a queued custom_event push). A room stays joined while
    // at least one source remains, so one feature leaving never drops
    // the room the other feature is using.
    this.roomSources = new Map() // room id -> Set of sources
    this.customEventQueue = new Map() // room id -> queued data payloads
    // gateway limit is 5/s per socket per room, burst 10: the queue holds at
    // most 10 per room and drains one push per 200ms. An item older than
    // the TTL (the dedup window of CustomEventAdapter) is dropped, not sent.
    this.customEventQueueMax = 10
    this.customEventTtlMs = 5000
    this.customEventGapMs = 200
    this.customEventTimers = new Map() // room id -> drain timer
    this.roomRetry = new Map() // room id -> { timer, attempt }
    // the online dot: emails the SDK watches (presence:<email>), joined one
    // at a time, re-joined on every connect
    this.watched = new Set()
    this.presenceRetry = new Map() // email -> timer
    this.presenceAttempts = new Map() // email -> failed joins in a row (backoff grows)
    this.presenceChain = Promise.resolve()
    this.presenceOff = false // the gateway refused presence_disabled on this socket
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
    this._clearStable()
    this.roomRetry.forEach((r) => clearTimeout(r.timer))
    this.roomRetry.clear()
    this.roomQueue.clear()
    this._dropPublishState()
    this.presenceRetry.forEach((t) => clearTimeout(t))
    this.presenceRetry.clear()
    this.presenceAttempts.clear()
    this.pumpGen += 1
    this.pumping = false
    this.socket.close(1000, 'stop')
  }

  /** stop() and forget the session (logout). */
  reset() {
    this.stop()
    this.rooms.clear()
    this.roomSources.clear()
    this.customEventQueue.clear()
    this.watched.clear()
    this.everConnected = false
    this.attempt = 0
    this.live = false
  }

  _clearStable() {
    if (this.stableTimer != null) clearTimeout(this.stableTimer)
    this.stableTimer = null
  }

  /** Drop the socket and connect again with a fresh token (token refreshed). */
  reconnectNow() {
    if (!this.wanted) return
    const attempt = this.attempt
    this.gen += 1
    this.socket.close(1000, 'reconnect')
    // after close: its close handler may have scheduled a retry (and counted
    // it): a deliberate reconnect is not a failure
    this._clearReconnect()
    this.attempt = attempt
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
      this.live = true
      this._clearStable()
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null
        this.attempt = 0
      }, this.stableMs)
      const wasConnected = this.everConnected
      this.everConnected = true
      this.logger('connected')
      if (wasConnected) this.emit('reconnect')
      this.emit('connected')
      // nothing published while away is replayed: sync (spread on reconnects)
      this.emit('resync', {
        reason: 'join',
        jitterMs: wasConnected ? this.reconnectSyncJitterMs : 0,
      })
      this.rooms.forEach((room) => this._queueRoom(room))
      // a new socket may run on a gateway that has the dot turned on
      this.presenceOff = false
      this.watched.forEach((email) => this._joinPresence(email))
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
    // bounded like the room tokens: a request that never answers (sleep/wake,
    // captive portal) must not leave the adapter "connecting" forever
    const res = await withTimeout(this.getHttp().get(REALTIME_TOKEN_PATH), this.timeoutMs)
    const results = res && res.body && res.body.results
    if (results == null || typeof results.token !== 'string') {
      throw new Error('realtime token missing in response')
    }
    return { token: results.token, url: results.url }
  }

  _onSocketClose(info) {
    this.logger('socket closed', info && info.code)
    const wasLive = this.live
    this.live = false
    this._clearStable()
    this.emit('close', info)
    if (!this.wanted) return
    if (this.connecting) return // _connect handles its own failure
    this._scheduleReconnect(wasLive)
  }

  _scheduleReconnect(afterLive = false) {
    if (!this.wanted || this.reconnectTimer != null) return
    let delay
    if (afterLive && this.attempt === 0) {
      // a healthy socket closed: every socket of the app is closing now
      const lo = Math.min(200, this.firstSpreadMs)
      delay = Math.round(lo + this.random() * Math.max(0, this.firstSpreadMs - lo))
    } else {
      const step = this.steps[Math.min(this.attempt, this.steps.length - 1)]
      // 50-100 % of the step, so the sockets of one app do not come back in lockstep
      delay = Math.round(step * (0.5 + 0.5 * this.random()))
    }
    this.attempt += 1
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
  _acquireRoom(room, source) {
    let sources = this.roomSources.get(room)
    if (sources == null) {
      sources = new Set()
      this.roomSources.set(room, sources)
    }
    const isNew = !sources.has(source)
    sources.add(source)
    this.rooms.add(room)
    if (isNew && this.connected) this._queueRoom(room)
  }

  _releaseRoom(room, source) {
    const sources = this.roomSources.get(room)
    if (sources != null) {
      sources.delete(source)
      if (sources.size > 0) return // another feature still uses this room
      this.roomSources.delete(room)
    }
    this.rooms.delete(room)
    const r = this.roomRetry.get(room)
    if (r) clearTimeout(r.timer)
    this.roomRetry.delete(room)
    this.roomQueue.delete(room)
    this.socket.leave('room:' + room)
  }

  subscribeRoom(roomId) {
    if (roomId == null) return
    this._acquireRoom(String(roomId), 'room')
  }

  unsubscribeRoom(roomId) {
    if (roomId == null) return
    this._releaseRoom(String(roomId), 'room')
  }

  // custom events share the room channel with chat: acquire/release the
  // 'event' source instead of joining/leaving independently
  subscribeCustomEvent(roomId) {
    if (roomId == null) return
    this._acquireRoom(String(roomId), 'event')
  }

  unsubscribeCustomEvent(roomId) {
    if (roomId == null) return
    this._releaseRoom(String(roomId), 'event')
  }

  // room tokens are fetched one at a time: sdk-api rate-limits per user and
  // path, and a burst after a reconnect must not turn into 429s
  _queueRoom(room) {
    this.roomQueue.add(room)
    this._pumpRooms()
  }

  async _pumpRooms() {
    if (this.pumping) return
    this.pumping = true
    const pumpGen = this.pumpGen
    try {
      while (this.roomQueue.size > 0 && pumpGen === this.pumpGen) {
        const room = this.roomQueue.values().next().value
        this.roomQueue.delete(room)
        const pauseMs = await this._joinRoom(room)
        if (pauseMs > 0 && pumpGen === this.pumpGen) {
          // throttled: the whole queue waits, not only this room
          await new Promise((r) => setTimeout(r, pauseMs))
        }
      }
    } finally {
      if (pumpGen === this.pumpGen) this.pumping = false
    }
  }

  /** @return {Promise<number>} ms the room queue should pause (429) */
  async _joinRoom(room) {
    const topic = `room:${room}`
    if (!this.rooms.has(room) || this.socket.isJoined(topic)) return 0
    const gen = this.gen
    try {
      const res = await withTimeout(
        this.getHttp().get(`${REALTIME_ROOM_TOKEN_PATH}?room_id=${encodeURIComponent(room)}`),
        this.timeoutMs
      )
      const token = res && res.body && res.body.results && res.body.results.token
      if (typeof token !== 'string') throw new Error('room token missing')
      if (gen !== this.gen || !this.rooms.has(room) || !this.connected) return 0
      await this.socket.join(topic, { token })
      const prev = this.roomRetry.get(room)
      this.roomRetry.set(room, { attempt: prev ? prev.attempt : 0, timer: null, okAt: Date.now() })
      this._flushCustomEvents(room)
      return 0
    } catch (err) {
      if (!this.wanted || gen !== this.gen) return 0
      const status = err && err.status
      // final: sdk-api says the user may not join (membership, bad id, app
      // not on the gateway) or the gateway refused the join. Anything else
      // (401 during a token refresh, 429, 5xx, network) retries with backoff.
      const refused = ROOM_REFUSED.includes(status) || (err && err.joinRefused === true)
      this.logger('room join failed', room, err && err.message)
      if (refused) {
        this._forgetRoom(room)
        return 0
      }
      if (status === 404) this.emit('unavailable')
      if (status === 429) {
        // back to the head of the queue; the pump pauses for everyone
        const step = this.steps[Math.min(1, this.steps.length - 1)]
        const pause = Math.max(retryAfterMs(err), Math.round(step * (0.5 + 0.5 * this.random())))
        this.roomQueue = new Set([room, ...this.roomQueue])
        return pause
      }
      this._retryRoom(room, retryAfterMs(err))
      return 0
    }
  }

  _forgetRoom(room) {
    const sources = this.roomSources.get(room)
    const hadEvent = sources != null && sources.has('event')
    this.rooms.delete(room)
    this.roomSources.delete(room)
    if (hadEvent) this.emit('custom-event-room-lost', { roomId: room })
    this._failCustomEvents(room, 'room forgotten')
    this.roomQueue.delete(room)
    const r = this.roomRetry.get(room)
    if (r) clearTimeout(r.timer)
    this.roomRetry.delete(room)
  }

  _retryRoom(room, minDelayMs = 0) {
    if (!this.wanted || !this.rooms.has(room)) return
    const prev = this.roomRetry.get(room)
    if (prev && prev.timer != null) return
    // the backoff resets only after the room stayed joined for stableMs
    const stable = prev && prev.okAt != null && Date.now() - prev.okAt >= this.stableMs
    const attempt = prev && !stable ? prev.attempt : 0
    const step = this.steps[Math.min(attempt, this.steps.length - 1)]
    const delay = Math.max(minDelayMs, Math.round(step * (0.5 + 0.5 * this.random())))
    const entry = { attempt: attempt + 1, timer: null, okAt: null }
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (this.connected) this._queueRoom(room)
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
  /**
   * Push a custom event on the room channel. The gateway stamps the
   * sender from the socket token, so only the caller's data goes out.
   * If the room is not joined yet the push is queued (and the room is
   * joined for it) and flushed as soon as the join lands; queued pushes
   * for a room that is forgotten/refused are dropped and logged, never
   * retried silently forever.
   * @param {number|string} roomId @param {any} data
   */
  publishCustomEvent(roomId, data, opts = {}) {
    if (roomId == null) return
    const room = String(roomId)
    const topic = 'room:' + room
    if (this.socket.isJoined(topic)) {
      this._pushCustomEvent(room, data)
      return
    }
    // opts.queue === false (mode 'both': MQTT already carried it): a late
    // copy after the join would only be a duplicate, so do not queue
    if (opts.queue === false) {
      this.logger('custom_event not queued (room not joined)', room)
      return
    }
    this._acquireRoom(room, 'publish')
    let queue = this.customEventQueue.get(room)
    if (queue == null) {
      queue = []
      this.customEventQueue.set(room, queue)
    }
    if (queue.length >= this.customEventQueueMax) {
      queue.shift()
      this.logger('custom_event queue full: dropping oldest', room)
    }
    queue.push({ data, expiry: Date.now() + this.customEventTtlMs })
    if (this.connected) this._queueRoom(room)
  }

  // drain one push per customEventGapMs (gateway rate limit), dropping
  // expired items; the join the queue bought is released when it is empty
  _flushCustomEvents(room) {
    if (this.customEventTimers.has(room)) return
    const queue = this.customEventQueue.get(room)
    if (queue == null) return
    const step = () => {
      this.customEventTimers.delete(room)
      const q = this.customEventQueue.get(room)
      if (q == null) return
      const now = Date.now()
      let item = q.shift()
      while (item != null && item.expiry <= now) {
        this.logger('custom_event expired in queue: dropped', room)
        item = q.shift()
      }
      if (item != null) this._pushCustomEvent(room, item.data)
      if (q.length > 0 && this.wanted) {
        this.customEventTimers.set(room, setTimeout(step, this.customEventGapMs))
        return
      }
      this.customEventQueue.delete(room)
      // chat or a custom-event subscription may still want the room
      this._releaseRoom(room, 'publish')
    }
    step()
  }

  _failCustomEvents(room, reason) {
    const timer = this.customEventTimers.get(room)
    if (timer != null) clearTimeout(timer)
    this.customEventTimers.delete(room)
    const queue = this.customEventQueue.get(room)
    if (queue == null || queue.length === 0) return
    this.customEventQueue.delete(room)
    this.logger('custom_event dropped', room, queue.length, reason)
  }

  // stop(): the socket is closing, so no leave is sent; just clear the
  // queue and let go of every 'publish' hold on a room
  _dropPublishState() {
    this.customEventTimers.forEach((t) => clearTimeout(t))
    this.customEventTimers.clear()
    this.customEventQueue.forEach((q, room) => {
      if (q.length > 0) this.logger('custom_event dropped', room, q.length, 'stopped')
    })
    this.customEventQueue.clear()
    this.roomSources.forEach((sources, room) => {
      if (!sources.delete('publish') || sources.size > 0) return
      this.roomSources.delete(room)
      this.rooms.delete(room)
    })
  }

  _pushCustomEvent(room, data) {
    const topic = 'room:' + room
    return this.socket.push(topic, 'custom_event', { data }).then(
      (reply) => {
        const status = reply && reply.status
        const reason = reply && reply.response && reply.response.reason
        if ((status != null && status !== 'ok') || reason != null) {
          this.logger('custom_event rejected', room, reason || status)
        }
      },
      (err) => {
        this.logger('custom_event push failed', room, err && err.message)
      }
    )
  }
  // #endregion rooms + custom events

  // #region incoming
  _dispatch(topic, event, payload) {
    try {
      if (topic === 'user:me') return this._userEvent(event, payload)
      if (topic.startsWith('room:')) return this._roomEvent(topic.slice(5), event, payload)
      if (topic.startsWith('presence:')) return this._presenceEvent(topic.slice(9), event, payload)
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
        // at least 1 s: a resync reaches every socket of the app at once
        const jitterMs = Math.max(1000, Number(inner.jitter_ms) > 0 ? Number(inner.jitter_ms) : 0)
        return this.emit('resync', { reason: inner.reason || 'gateway', jitterMs })
      }
      case 'phx_error':
      case 'phx_close':
        // the user channel is gone: start over with a fresh socket, WITH the
        // backoff (a channel that keeps crashing must not loop)
        return this.socket.close(4002, 'user channel closed')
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
      case 'custom_event': {
        const raw = payload.payload !== undefined ? payload.payload : payload
        const parsed = parseCustomEventPayload(raw)
        if (parsed == null || typeof parsed !== 'object') {
          this.logger('custom_event: bad payload', room)
          return undefined
        }
        return this.emit('custom-event', {
          roomId: room,
          sender: parsed.sender,
          data: parsed.data,
        })
      }
      case 'room_left':
        // removed from the room: stop wanting it (the server closes the channel)
        this._forgetRoom(room)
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

  // #region presence (the online dot)
  // Online status is tracked by the gateway from user:me joins: there is
  // nothing to publish (no 3.5 s loop, no retained message, no last will).
  publishPresence() {}

  /** Watch whether `email` (a user of the same app) is online. */
  subscribeUserPresence(email) {
    if (email == null || email === '') return
    const user = String(email)
    this.watched.add(user)
    if (this.connected) this._joinPresence(user)
  }

  unsubscribeUserPresence(email) {
    if (email == null || email === '') return
    const user = String(email)
    this.watched.delete(user)
    const t = this.presenceRetry.get(user)
    if (t != null) clearTimeout(t)
    this.presenceRetry.delete(user)
    this.presenceAttempts.delete(user)
    this.socket.leave(`presence:${user}`)
  }

  // joins go out one at a time (a list of 50 customers must not become 50
  // parallel joins on a fresh socket)
  _joinPresence(user) {
    this.presenceChain = this.presenceChain
      .then(() => this._joinPresenceNow(user))
      .catch(() => {})
    return this.presenceChain
  }

  async _joinPresenceNow(user) {
    const topic = `presence:${user}`
    if (this.presenceOff || !this.watched.has(user) || !this.connected) return
    if (this.socket.isJoined(topic)) return
    const gen = this.gen
    try {
      await this.socket.join(topic, {})
      this.presenceAttempts.delete(user)
    } catch (err) {
      if (!this.wanted || gen !== this.gen) return
      const reason = err && err.reply && err.reply.reason
      this.logger('presence join failed', reason || (err && err.message))
      if (reason === PRESENCE_OFF) {
        // phase 1 gateway: the dot stays grey until the next socket
        this.presenceOff = true
        return
      }
      if (err && err.joinRefused === true) {
        this.watched.delete(user) // bad_user and other final refusals
        return
      }
      this._retryPresence(user)
    }
  }

  _retryPresence(user) {
    if (!this.wanted || !this.watched.has(user) || this.presenceRetry.has(user)) return
    // the normal reconnect step table, per email: a gateway that keeps
    // failing presence:<email> is retried less and less often (review)
    const attempt = (this.presenceAttempts.get(user) || 0) + 1
    this.presenceAttempts.set(user, attempt)
    const step = this.steps[Math.min(attempt, this.steps.length - 1)]
    const delay = Math.round(step * (0.5 + 0.5 * this.random()))
    this.presenceRetry.set(
      user,
      setTimeout(() => {
        this.presenceRetry.delete(user)
        if (this.connected) this._joinPresence(user)
      }, delay)
    )
  }

  _presenceEvent(user, event, payload) {
    switch (event) {
      case 'presence': {
        if (!this.watched.has(user) || payload == null) return undefined
        const ts = Number(payload.ts) > 0 ? Math.floor(Number(payload.ts)) : Date.now()
        // the same "x:<ms>" message MQTT u/<email>/s carried
        const message = `${payload.online === true ? 1 : 0}:${ts}`
        return this.emit('presence', { message, userId: user })
      }
      case 'phx_error':
      case 'phx_close':
        if (this.watched.has(user)) this._retryPresence(user)
        return undefined
      default:
        return undefined
    }
  }
  // #endregion
}

borrowedGetters.forEach((name) => {
  const desc = Object.getOwnPropertyDescriptor(M, name)
  if (desc) Object.defineProperty(PhoenixAdapter.prototype, name, desc)
})

/**
 * The gateway pushes custom events as { room_id, payload, ts } where
 * payload is the MQTT-shaped JSON string { sender, data }. Handle a
 * payload that already arrived decoded (map) and double-encoded strings.
 * @return {object|null}
 */
export function parseCustomEventPayload(raw) {
  let value = raw
  for (let i = 0; i < 2 && typeof value === 'string'; i += 1) {
    try {
      value = JSON.parse(value)
    } catch (_) {
      return null
    }
  }
  return value != null && typeof value === 'object' ? value : null
}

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
