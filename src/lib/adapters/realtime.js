import mitt from 'mitt'
import PhoenixAdapter, { buildSocketUrl, withTimeout } from './phoenix'

export const TRANSPORTS = ['mqtt', 'both', 'phoenix']
export const DISABLED_BROKER_HOST = 'realtime-disabled.invalid'
export const CONFIG_PATH = 'api/v2/sdk/config'
// a transport change reaches every socket of the app at the same moment:
// each client waits a random 0..this before it acts on it
export const TRANSPORT_CHANGE_JITTER_MS = 5000
// /sdk/config re-read after a transport change: retried on failure, and
// nothing changes until it answers (a gateway event alone never moves a tab)
export const CONFIG_RETRY_MS = [2000, 5000, 10000, 30000, 60000]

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
 * - `phoenix`: gateway only. MQTT stays closed; the online dot comes from
 *   the gateway's presence:<email> channel (mqtt/both keep MQTT u/<id>/s).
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
    this.presenceWatch = new Set() // emails the app watches (the online dot)
    this.seenTtlMs = 60000
    this.customEventRooms = new Set() // rooms with a custom-event subscription
    this.loggedIn = false
    this.session = 0 // bumped on logout: late answers of an old session are dropped
    this.timers = new Set()
    this.configRetry = opts.configRetryMs || CONFIG_RETRY_MS
    this.reloadAttempt = 0
    this.reloadTimer = null
    this.timeoutMs = opts.timeoutMs || 10000
    // the app called closeConnection(): no timer may reopen a transport
    this.userClosed = false
    this.reloading = false // a /sdk/config read is in flight
    this.px =
      opts.phoenixAdapter ||
      new PhoenixAdapter(core, {
        url: opts.url,
        WebSocket: opts.WebSocket,
        allowInsecure: opts.allowInsecure,
        random: this.random,
        reconnectStepsMs: opts.reconnectStepsMs,
        stableMs: opts.stableMs,
        firstReconnectSpreadMs: opts.firstReconnectSpreadMs,
        reconnectSyncJitterMs: opts.reconnectSyncJitterMs,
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
    // on `phoenix` MQTT must stay closed: an MQTT LB reconnect that was
    // already in flight when the tab moved to phoenix can still bring it back
    this.mq.on('connected', () => {
      if (this.mode === 'phoenix' && this.mq.mqtt != null) {
        this.logger('MQTT came back while on phoenix: closing it')
        this.mq.closeConnection().catch(() => {})
      }
    })
    this.px.on('custom-event-room-lost', (evt) => {
      if (evt != null && evt.roomId != null) this.customEventRooms.delete(String(evt.roomId))
      this.emit('custom-event-room-lost', evt)
    })
    this.px.on('resync', ({ jitterMs }) => this._resync(jitterMs))
    // custom events are delivered by CustomEventAdapter, which also hears
    // the MQTT copies and dedups across the two transports
    this.px.on('custom-event', (data) => {
      if (this.mode !== 'mqtt') this.emit('custom-event', data)
    })
    // the event's own fields are NOT used: only /sdk/config decides
    this.px.on('transport-changed', () =>
      this._later(this.jitterMs, () => {
        this.reloadAttempt = 0 // a new change gets the full retry budget
        this.reloadConfig()
      })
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
    // typing repeats values on purpose (1, 0, 1): only collapse the copy the
    // other transport brings a moment later
    const ttl = key.startsWith('typing:') ? 300 : this.seenTtlMs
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
    this.userClosed = false
    if (this.mode !== 'phoenix') this.mq.connect()
    if (this.loggedIn) this.px.start()
  }

  async openConnection() {
    this.userClosed = false
    if (this.mode !== 'phoenix') await this.mq.openConnection()
    if (this.loggedIn) this.px.start()
    // a transport change may have come while closed: let the config decide
    if (this.loggedIn) this.reloadConfig()
  }

  async closeConnection() {
    // stays closed: pending transport moves / config retries must not reopen
    this.userClosed = true
    this.timers.forEach((t) => clearTimeout(t))
    this.timers.clear()
    if (this.reloadTimer != null) clearTimeout(this.reloadTimer)
    this.reloadTimer = null
    if (this.mq.mqtt != null) await this.mq.closeConnection()
    this.px.stop()
  }

  // forget everything that belongs to the logged in user
  _dropSession() {
    this.userClosed = false // a closed connection does not outlive the session
    this.reloading = false
    this.session += 1
    this.timers.forEach((t) => clearTimeout(t))
    this.timers.clear()
    if (this.reloadTimer != null) clearTimeout(this.reloadTimer)
    this.reloadTimer = null
    this.reloadAttempt = 0
    this.seen.clear()
    this.presenceWatch.clear()
    this.customEventRooms.clear()
    this.px.reset()
  }

  // a login over a live session; startUserSession() follows
  switchSession(userChanged) {
    if (userChanged) {
      this._dropSession()
      this.mq.switchSession(true)
    } else if (this.mode !== 'mqtt') {
      // same user, new token: keep the rooms, the socket needs a new token
      this.px.reconnectNow()
    }
  }

  disconnect() {
    this.loggedIn = false
    this._dropSession()
    if (this.mode !== 'phoenix' && this.mq.mqtt != null) this.mq.disconnect()
    // no MQTT client (phoenix): what this user subscribed waits in the
    // buffers; it must not reach a client built for the next login
    else if (this.mq.mqtt == null && typeof this.mq.clearBuffers === 'function') {
      this.mq.clearBuffers()
    }
  }

  getMqttNode() {
    return this.mq.getMqttNode()
  }
  // #endregion

  // #region user channel (login, token refresh)
  subscribeUserChannel() {
    this.mq.subscribeUserChannel()
    this.startUserSession()
  }

  // login: the gateway starts now; with mqtt auth the MQTT user topics follow
  // later, once mqtt_config is settled
  startUserSession() {
    this.userClosed = false // a login means: be connected
    this.loggedIn = true
    if (this.mode !== 'mqtt') this.px.start()
  }

  userTokenRefreshed() {
    // phoenix does not read mqtt_config: what MQTT had belongs to the old
    // token, so drop it; it is fetched again when the app leaves phoenix
    if (this.mode === 'phoenix' && this.core.enableMqttAuth === true) {
      this.mq.forgetUserIdentity()
    }
    // the gateway routes user events by the user token the socket token was
    // signed for: the socket needs a fresh one
    if (this.mode !== 'mqtt') this._later(0, () => this.px.reconnectNow())
  }

  setRealtimeId(realtimeId) {
    return this.mq.setRealtimeId(realtimeId)
  }

  clearRealtimeId() {
    this.mq.clearRealtimeId()
  }

  resubscribeUserChannel() {
    // phoenix: MQTT is closed, its user topics wait for the move back
    if (this.mode === 'phoenix' && this.core.enableMqttAuth === true) return
    this.mq.resubscribeUserChannel()
  }

  subscribeUserChannelByToken(token) {
    this.mq.subscribeUserChannelByToken(token)
    // the gateway routes user events by the user token the socket token was
    // signed for: after a token refresh the socket needs a fresh token
    // deferred: the token-refresh callback runs before the HTTP adapter has
    // the new user token, and the socket token must be asked with the new one
    if (this.mode !== 'mqtt') this._later(0, () => this.px.reconnectNow())
  }

  unsubscribeUserChannel() {
    this.mq.unsubscribeUserChannel()
  }

  unsusbcribeUserChannelByToken(token) {
    this.mq.unsusbcribeUserChannelByToken(token)
  }
  // #endregion

  // #region generic topics (channels): MQTT only; custom events below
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
  // Custom events: the MQTT topic for MQTT/both listeners, the room
  // channel for gateway ones. CustomEventAdapter calls these; on 'both'
  // both transports are used (they cannot see each other) and the
  // adapter dedups the copies each one brings back.
  subscribeCustomEvent(roomId) {
    if (roomId == null) return
    const room = String(roomId)
    this.customEventRooms.add(room)
    if (this.mode !== 'phoenix') this.mq.subscribe(customEventTopic(room))
    if (this.mode !== 'mqtt' && !this._customEventBlocked(room)) this.px.subscribeCustomEvent(room)
  }

  // same participant check as subscribeRoom: sdk-api would answer 400 to
  // the room token of a room the user is not in (gateway side only; MQTT
  // behaves as before)
  _customEventBlocked(room) {
    if (!this._knownNonParticipant(room)) return false
    this.logger('custom event not joined on the gateway: not a participant', room)
    return true
  }

  unsubscribeCustomEvent(roomId) {
    if (roomId == null) return
    const room = String(roomId)
    this.customEventRooms.delete(room)
    if (this.mode !== 'phoenix') this.mq.unsubscribe(customEventTopic(room))
    if (this.mode !== 'mqtt') this.px.unsubscribeCustomEvent(room)
  }

  // msg is the MQTT-shaped { sender, data }: MQTT gets it verbatim, the
  // gateway gets only data (it stamps the sender itself)
  publishCustomEvent(roomId, msg) {
    if (roomId == null) return
    const room = String(roomId)
    if (this.mode !== 'phoenix') {
      this.mq.publish(customEventTopic(room), JSON.stringify(msg))
    }
    if (this.mode !== 'mqtt') {
      if (!this._customEventBlocked(room)) {
        // on 'both' MQTT already carried it: do not queue for the join
        this.px.publishCustomEvent(room, msg != null ? msg.data : undefined, {
          queue: this.mode !== 'both',
        })
      }
    }
  }
  // #endregion generic topics

  // #region rooms, typing
  subscribeRoom(roomId) {
    if (this.mode !== 'phoenix') this.mq.subscribeRoom(roomId)
    if (this.core.selected == null && roomId == null) return
    const room = roomId || this.core.selected.id
    // sdk-api signs a room token for participants only: a room the user is
    // not in (resolved, transferred, a supervisor's view) would only get a 400
    if (this._knownNonParticipant(room)) {
      this.logger('room not joined on the gateway: not a participant', room)
      return
    }
    this.px.subscribeRoom(room)
  }

  /**
   * True only when sdk-api's `is_participant` (get_room_by_id) says false for
   * the opened room. Anything else is unknown (another room object, no
   * answer, a missing flag) and the gateway join goes ahead (spec §2.4:
   * unknown = join). The participant list is not used: it may be partial or
   * differ in case from the user id.
   */
  _knownNonParticipant(roomId) {
    const room = this.core.selected
    if (room == null || String(room.id) !== String(roomId)) return false
    return room.is_participant === false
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

  // #region presence: MQTT u/<id>/s on mqtt and both (unchanged), the
  // gateway's presence:<email> on phoenix (it tracks online users itself:
  // nothing is published there)
  publishPresence(userId, isOnline = true) {
    if (this.mode !== 'phoenix') this.mq.publishPresence(userId, isOnline)
  }
  subscribeUserPresence(userId) {
    if (userId == null || userId === '') return
    this.presenceWatch.add(String(userId))
    if (this.mode === 'phoenix') this.px.subscribeUserPresence(userId)
    else this.mq.subscribeUserPresence(userId)
  }
  unsubscribeUserPresence(userId) {
    if (userId == null || userId === '') return
    this.presenceWatch.delete(String(userId))
    if (this.mode === 'phoenix') this.px.unsubscribeUserPresence(userId)
    else this.mq.unsubscribeUserPresence(userId)
  }
  _movePresence(prev, next) {
    const toPx = next === 'phoenix'
    const fromPx = prev === 'phoenix'
    if (toPx === fromPx) return
    this.presenceWatch.forEach((user) => {
      if (toPx) {
        this.mq.unsubscribeUserPresence(user)
        this.px.subscribeUserPresence(user)
      } else {
        this.px.unsubscribeUserPresence(user)
        this.mq.subscribeUserPresence(user)
      }
    })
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
    const t = setTimeout(() => {
      this.timers.delete(t)
      if (this.loggedIn) fn()
    }, delay)
    this.timers.add(t)
  }

  _resync(jitterMs) {
    this._later(jitterMs, () => {
      try {
        this.core.synchronize()
        this.core.synchronizeEvent()
      } catch (err) {
        this.logger('resync failed', err && err.message)
      }
    })
  }

  /**
   * Re-reads /sdk/config and moves to the transport it names. Only the
   * config decides (it carries sdk-api's allow-listed realtime_url and the
   * MQTT broker URL); when it cannot be read, nothing changes and the read
   * is retried with backoff.
   */
  async reloadConfig() {
    if (!this.loggedIn || this.reloadTimer != null || this.reloading) return
    const session = this.session
    this.reloading = true
    let cfg = null
    try {
      const res = await withTimeout(this.core.HTTPAdapter.get(CONFIG_PATH), this.timeoutMs)
      cfg = res && res.body && res.body.results
    } catch (err) {
      this.logger('config reload failed', err && err.message)
    }
    if (session !== this.session || !this.loggedIn) return
    this.reloading = false
    const transport = cfg && cfg.realtime_transport
    if (!TRANSPORTS.includes(transport)) {
      if (this.reloadAttempt < this.configRetry.length && this.loggedIn) {
        const step = this.configRetry[this.reloadAttempt]
        this.reloadAttempt += 1
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null
          this.reloadConfig()
        }, Math.round(step * (0.5 + 0.5 * this.random())))
      }
      return
    }
    this.reloadAttempt = 0
    this.applyTransport(transport, cfg.realtime_url, cfg)
  }

  applyTransport(next, url, cfg = null) {
    if (!this.loggedIn || this.userClosed) return
    const prev = this.mode
    if (url && wantsGateway(next, url, this.px.allowInsecure)) {
      this.url = url
      this.px.url = url
    }
    if (next === prev) return
    this.logger(`transport ${prev} -> ${next}`)
    this.mode = next
    this._movePresence(prev, next)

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
        const open = () => {
          if (this.mode === 'phoenix' || !this.loggedIn || this.userClosed) return
          if (this.mq.connected) return
          this.mq.openConnection()
          if (this.loggedIn) this.mq.subscribeUserChannel()
          if (this.core.selected != null) this.mq.subscribeRoom(this.core.selected.id)
        }
        // leaving phoenix: mqtt_config is never read on phoenix, so fetch the
        // broker credentials and realtime_id before the first CONNECT. If that
        // fetch fails, MQTT opens with what it has (anonymously after login).
        // A request still in flight is waited for too: no user topic is
        // subscribed before realtime_id is known.
        const core = this.core
        const pending = core._mqttConfigSettledSeq !== core._mqttConfigSeq
        if (
          (prev === 'phoenix' || pending) &&
          core.enableMqttAuth === true &&
          typeof core._loadMqttCredentials === 'function'
        ) {
          const session = this.session
          const load =
            prev === 'phoenix'
              ? core._loadMqttCredentials(core._loginGeneration)
              : core._mqttLatestLoad
          load.then(
            (r) => {
              if (session === this.session && !(r && r.stale)) open()
            },
            () => {
              if (session === this.session) open()
            }
          )
        } else {
          open()
        }
      }
    }

    if (next === 'mqtt') this.px.stop()
    else if (this.loggedIn) this.px.start()

    // custom-event subscriptions follow the transports: the ones the new
    // mode no longer hears are dropped there, the others are taken up
    this.customEventRooms.forEach((room) => {
      const topic = customEventTopic(room)
      if (next === 'phoenix') this.mq.unsubscribe(topic)
      else this.mq.subscribe(topic)
      if (next === 'mqtt') this.px.unsubscribeCustomEvent(room)
      else if (!this._customEventBlocked(room)) this.px.subscribeCustomEvent(room)
    })
    // events may have fallen between the two transports
    this._resync(0)
  }
  // #endregion
}

function customEventTopic(roomId) {
  return 'r/' + roomId + '/' + roomId + '/e'
}

function dedupKey(name, data) {
  if (data == null) return null
  switch (name) {
    case 'new-message': {
      // the server id, per room: a caller-chosen unique id may repeat
      const id = data.id != null ? data.id : data.comment_id
      if (id == null) return null
      return `${name}:${data.room_id}:${id}`
    }
    case 'message:updated':
      // every edit is its own event: key on the whole payload
      try {
        return `${name}:${JSON.stringify(data)}`
      } catch (_) {
        return null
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
