import mitt from 'mitt'
import PhoenixAdapter, { buildSocketUrl } from './phoenix'

export const TRANSPORTS = ['mqtt', 'both', 'phoenix']
export const DISABLED_BROKER_HOST = 'realtime-disabled.invalid'
export const CONFIG_PATH = 'api/v2/sdk/config'
// a transport change reaches every socket of the app at the same moment:
// each client waits a random 0..this before it acts on it
export const TRANSPORT_CHANGE_JITTER_MS = 5000

// events both transports emit; in `both` each is delivered once
const FORWARDED = [
  'new-message',
  'message:updated',
  'comment-deleted',
  'room-cleared',
  'typing',
  'room-typing',
  'message-delivered',
  'message-read',
  'presence',
]

/**
 * Whether /sdk/config asks for the gateway: `both` or `phoenix` with a
 * usable wss:// realtime_url. Anything else (mqtt, unknown, missing fields
 * from an older sdk-api) keeps the plain MqttAdapter, unchanged.
 */
export function wantsGateway(transport, url, allowInsecure = false) {
  if (transport !== 'both' && transport !== 'phoenix') return false
  return buildSocketUrl(url, 'x', allowInsecure) != null
}

/**
 * Builds `core.realtimeAdapter`. For an app on `mqtt` this returns the given
 * MqttAdapter itself: nothing changes for those apps.
 */
export function createRealtimeAdapter(core, mqttAdapter, { transport, url, ...opts } = {}) {
  if (!wantsGateway(transport, url, opts.allowInsecure === true)) return mqttAdapter
  return new RealtimeRouter(core, mqttAdapter, { transport, url, ...opts })
}

/**
 * Same interface as MqttAdapter (what core, CustomEventAdapter and
 * qiscus-ui-vue call), over MQTT, the gateway, or both:
 *
 * - `both`: MQTT works exactly as today; the gateway runs beside it. Every
 *   incoming event is delivered ONCE (whichever transport brings it first).
 *   Typing is published on both, so tabs on either transport see it.
 * - `phoenix`: gateway only. MQTT stays closed; presence calls are no-ops.
 *   While the gateway is unreachable `connected` is false, so the sync
 *   adapter polls as it does today without MQTT.
 *
 * The app's transport can change while the tab is open (`transport_changed`
 * from the gateway, or the token endpoint saying the app is not on the
 * gateway any more): the router re-reads /sdk/config and moves.
 */
export class RealtimeRouter {
  constructor(core, mqttAdapter, opts = {}) {
    this.core = core
    this.mq = mqttAdapter
    this.mode = opts.transport
    this.url = opts.url
    this.random = opts.random || Math.random
    this.jitterMs = opts.transportChangeJitterMs ?? TRANSPORT_CHANGE_JITTER_MS
    this.emitter = mitt()
    this.seen = new Map() // dedup key -> expiry (ms)
    this.seenTtlMs = 60000
    this.loggedIn = false
    this.px =
      opts.phoenixAdapter ||
      new PhoenixAdapter(core, {
        url: opts.url,
        WebSocket: opts.WebSocket,
        allowInsecure: opts.allowInsecure,
        random: this.random,
        reconnectStepsMs: opts.reconnectStepsMs,
        heartbeatMs: opts.heartbeatMs,
        timeoutMs: opts.timeoutMs,
      })

    FORWARDED.forEach((name) => {
      this.mq.on(name, (data) => this._incoming('mqtt', name, data))
      this.px.on(name, (data) => this._incoming('phoenix', name, data))
    })
    ;['connected', 'reconnect', 'close', 'error'].forEach((name) => {
      this.mq.on(name, (data) => {
        if (this.mode !== 'phoenix') this.emit(name, data)
      })
      this.px.on(name, (data) => this.emit(name, data))
    })
    this.px.on('resync', ({ jitterMs }) => this._resync(jitterMs))
    this.px.on('transport-changed', (data) =>
      this._later(this.jitterMs, () => this.reloadConfig(data))
    )
    this.px.on('unavailable', () => this.reloadConfig())
  }

  get logger() {
    if (!this.core.debugMQTTMode) return () => {}
    return console.log.bind(console, 'QRealtime(router) ->')
  }

  // #region events
  emit(...args) {
    this.emitter.emit(...args)
  }
  on(...args) {
    this.emitter.on(...args)
  }
  off(...args) {
    this.emitter.off(...args)
  }

  _incoming(source, name, data) {
    if (this.mode === 'phoenix' && source === 'mqtt') return
    if (this.mode === 'mqtt' && source === 'phoenix') return
    if (this.mode === 'both') {
      const key = dedupKey(name, data)
      if (key != null && this._seenRecently(key)) return
    }
    this.emit(name, data)
  }

  _seenRecently(key) {
    const now = Date.now()
    if (this.seen.size > 5000) {
      this.seen.forEach((exp, k) => {
        if (exp <= now) this.seen.delete(k)
      })
      // still too big: drop the oldest half
      if (this.seen.size > 5000) {
        let n = 0
        for (const k of this.seen.keys()) {
          this.seen.delete(k)
          if (++n >= 2500) break
        }
      }
    }
    const exp = this.seen.get(key)
    if (exp != null && exp > now) return true
    // typing repeats the same value on purpose: short window
    const ttl = key.startsWith('typing:') ? 1500 : this.seenTtlMs
    this.seen.set(key, now + ttl)
    return false
  }
  // #endregion

  get connected() {
    if (this.mode === 'phoenix') return this.px.connected
    return this.mq.connected || this.px.connected
  }

  // CustomEventAdapter listens on the MQTT client directly
  get mqtt() {
    return this.mq.mqtt
  }

  get shouldConnect() {
    return this.mq.shouldConnect
  }
  set shouldConnect(v) {
    this.mq.shouldConnect = v
  }

  setCredentials(credentials) {
    return this.mq.setCredentials(credentials)
  }

  // #region connection
  connect() {
    if (this.mode !== 'phoenix') this.mq.connect()
    if (this.loggedIn) this.px.start()
  }

  async openConnection() {
    if (this.mode !== 'phoenix') await this.mq.openConnection()
    if (this.loggedIn) this.px.start()
  }

  async closeConnection() {
    if (this.mq.mqtt != null) await this.mq.closeConnection()
    this.px.stop()
  }

  disconnect() {
    this.loggedIn = false
    this.px.stop()
    if (this.mode !== 'phoenix' && this.mq.mqtt != null) this.mq.disconnect()
  }

  getMqttNode() {
    return this.mq.getMqttNode()
  }
  // #endregion

  // #region user channel (login, token refresh)
  subscribeUserChannel() {
    this.mq.subscribeUserChannel()
    this.loggedIn = true
    if (this.mode !== 'mqtt') this.px.start()
  }

  subscribeUserChannelByToken(token) {
    this.mq.subscribeUserChannelByToken(token)
    // the gateway routes user events by the user token the socket token was
    // signed for: after a token refresh the socket needs a fresh token
    if (this.mode !== 'mqtt') this.px.reconnectNow()
  }

  unsubscribeUserChannel() {
    this.mq.unsubscribeUserChannel()
  }

  unsusbcribeUserChannelByToken(token) {
    this.mq.unsusbcribeUserChannelByToken(token)
  }
  // #endregion

  // #region generic topics (custom events, channels): MQTT only
  subscribe(...args) {
    this.mq.subscribe(...args)
  }
  unsubscribe(...args) {
    this.mq.unsubscribe(...args)
  }
  publish(...args) {
    if (this.mode !== 'phoenix') this.mq.publish(...args)
  }
  subscribeChannel(appId, uniqueId) {
    this.mq.subscribeChannel(appId, uniqueId)
  }
  // #endregion

  // #region rooms, typing
  subscribeRoom(roomId) {
    if (this.mode !== 'phoenix') this.mq.subscribeRoom(roomId)
    if (this.core.selected == null && roomId == null) return
    this.px.subscribeRoom(roomId || this.core.selected.id)
  }

  unsubscribeRoom(roomId) {
    if (this.mode !== 'phoenix') this.mq.unsubscribeRoom(roomId)
    if (this.core.selected == null && roomId == null) return
    this.px.unsubscribeRoom(roomId || this.core.selected.id)
  }

  get subscribeTyping() {
    return this.subscribeRoom.bind(this)
  }

  get unsubscribeTyping() {
    return this.unsubscribeRoom.bind(this)
  }

  // qiscus-ui-vue calls core.realtimeAdapter.publishTyping(1|0)
  publishTyping(status) {
    if (this.core.selected == null) return
    if (this.mode !== 'phoenix') this.mq.publishTyping(status)
    if (this.mode !== 'mqtt') this.px.publishTyping(this.core.selected.id, status)
  }
  // #endregion

  // #region presence: MQTT only, none on `phoenix` (the dot stays grey)
  publishPresence(userId, isOnline = true) {
    if (this.mode !== 'phoenix') this.mq.publishPresence(userId, isOnline)
  }
  subscribeUserPresence(userId) {
    if (this.mode !== 'phoenix') this.mq.subscribeUserPresence(userId)
  }
  unsubscribeUserPresence(userId) {
    if (this.mode !== 'phoenix') this.mq.unsubscribeUserPresence(userId)
  }
  get subscribeRoomPresence() {
    return this.subscribeUserPresence.bind(this)
  }
  get unsubscribeRoomPresence() {
    return this.unsubscribeUserPresence.bind(this)
  }
  // #endregion

  // #region transport changes
  _later(maxMs, fn) {
    const delay = maxMs > 0 ? Math.round(this.random() * maxMs) : 0
    setTimeout(fn, delay)
  }

  _resync(jitterMs) {
    this._later(jitterMs, () => {
      if (!this.loggedIn) return
      try {
        this.core.synchronize()
        this.core.synchronizeEvent()
      } catch (err) {
        this.logger('resync failed', err && err.message)
      }
    })
  }

  /**
   * Re-reads /sdk/config and moves to the transport it names. The event's
   * own fields are only a hint: the config is the source of truth (and the
   * only source of the MQTT broker URL when coming back from `phoenix`).
   */
  async reloadConfig(hint = {}) {
    let cfg = null
    try {
      const res = await this.core.HTTPAdapter.get(CONFIG_PATH)
      cfg = res && res.body && res.body.results
    } catch (err) {
      this.logger('config reload failed', err && err.message)
    }
    const transport = (cfg && cfg.realtime_transport) || hint.transport
    if (!TRANSPORTS.includes(transport)) return
    const url = (cfg && cfg.realtime_url) || hint.realtime_url || this.url
    this.applyTransport(transport, url, cfg)
  }

  applyTransport(next, url, cfg = null) {
    const prev = this.mode
    if (url && wantsGateway(next, url, this.px.allowInsecure)) {
      this.url = url
      this.px.url = url
    }
    if (next === prev) return
    this.logger(`transport ${prev} -> ${next}`)
    this.mode = next

    if (next === 'phoenix') {
      if (this.mq.mqtt != null) this.mq.closeConnection().catch(() => {})
    } else {
      // back on MQTT (both or mqtt): its broker URL may be the disabled one
      // the config gave while the app was on phoenix
      const broker = cfg && cfg.broker_url
      if (broker && !String(broker).includes(DISABLED_BROKER_HOST)) {
        this.core.mqttURL = String(broker).includes('wss://')
          ? broker
          : `wss://${broker}:1886/mqtt`
      }
      if (cfg && cfg.enable_realtime === false) {
        this.logger('config says realtime is off: MQTT stays closed')
      } else if (!this.mq.connected) {
        this.mq.openConnection()
        if (this.loggedIn) this.mq.subscribeUserChannel()
        if (this.core.selected != null) this.mq.subscribeRoom(this.core.selected.id)
      }
    }

    if (next === 'mqtt') this.px.stop()
    else if (this.loggedIn) this.px.start()

    // events may have fallen between the two transports
    this._resync(0)
  }
  // #endregion
}

function dedupKey(name, data) {
  if (data == null) return null
  switch (name) {
    case 'new-message':
    case 'message:updated': {
      const id = data.unique_temp_id || data.id || data.comment_id
      if (id == null) return null
      // an edit of the same message is a new event: include what changed
      const stamp = name === 'message:updated' ? `:${data.updated_at || data.message || ''}` : ''
      return `${name}:${id}${stamp}`
    }
    case 'message-delivered':
    case 'message-read':
      return `${name}:${data.commentId}:${data.commentUniqueId}:${data.userId}`
    case 'typing':
      return `typing:${data.roomId}:${data.userId}:${data.message}`
    case 'room-typing':
      return `typing:room:${data.room_id}:${data.sender_id}:${data.status}:${data.text || ''}`
    default:
      try {
        return `${name}:${JSON.stringify(data)}`
      } catch (_) {
        return null
      }
  }
}
