import { match, when } from '../match'
import mitt from 'mitt'
import connect from 'mqtt/lib/connect'
import request from 'superagent'
import debounce from 'lodash.debounce'
import { sleep, wrapP } from '../util'
import {
  DEFAULT_RECONNECT_BACKOFF,
  reconnectDelay,
} from '../reconnect-backoff'

export default class MqttAdapter {
  /**
   * @typedef {Function} GetClientId
   * @return {string}
   */
  /**
   * @typedef {Object} MqttAdapterParams
   * @property {boolean} shouldConnect
   * @property {string} brokerLbUrl
   * @property {boolean} enableLb
   * @property {GetClientId} getClientId
   * @property {Partial<import('../reconnect-backoff').ReconnectBackoff>} [reconnectBackoff]
   *   retry rhythm after a failed connection; internal, meant for tests
   */
  /**
   * @param {string} url
   * @param {QiscusSDK} core
   * @param {boolean} login
   * @param {MqttAdapterParams} obj
   */
  constructor(
    url,
    core,
    login,
    {
      shouldConnect = true,
      brokerLbUrl,
      enableLb,
      getClientId,
      deferClient = false,
      reconnectBackoff,
    }
  ) {
    this.emitter = mitt()
    this.core = core
    this.mqtt = null
    this.reconnectBackoff = { ...DEFAULT_RECONNECT_BACKOFF, ...reconnectBackoff }
    // Retries started since the connection was last up. Read by
    // `__mqtt_conneck`, so it has to exist before the first client is created.
    this._reconnectAttempts = 0
    this.brokerLbUrl = brokerLbUrl
    this.getClientId = getClientId
    this.enableLb = enableLb
    this.shouldConnect = shouldConnect
    // null = connect anonymously (behavior before mqtt_config support)
    /** @type {{ username: string, password: string } | null} */
    this.credentials = null
    // Per-user topic prefix from mqtt_config (null = use the token).
    /** @type {string | null} */
    this.realtimeId = null
    // Prefix the user topics are currently subscribed with, so unsubscribe
    // always targets what was actually subscribed.
    /** @type {string | null} */
    this._userTopicPrefix = null
    // every realtime_id / user prefix seen, so logs keep hiding old ones
    this._pastSecrets = new Set()
    this.matcher = match({
      [when(this.reNewMessage)]: (topic) =>
        this.newMessageHandler.bind(this, topic),
      [when(this.reNotification)]: (topic) =>
        this.notificationHandler.bind(this, topic),
      [when(this.reTyping)]: (topic) => this.typingHandler.bind(this, topic),
      [when(this.reRoomTyping)]: (topic) => this.roomTypingHandler.bind(this, topic),
      [when(this.reDelivery)]: (topic) =>
        this.deliveryReceiptHandler.bind(this, topic),
      [when(this.reRead)]: (topic) => this.readReceiptHandler.bind(this, topic),
      [when(this.reOnlineStatus)]: (topic) =>
        this.onlinePresenceHandler.bind(this, topic),
      [when(this.reChannelMessage)]: (topic) =>
        this.channelMessageHandler.bind(this, topic),
      [when(this.reMessageUpdated)]: (topic) =>
        this.messageUpdatedHandler.bind(this, topic),
      [when()]: (topic) =>
        this.logger('topic not handled', this._redactTopics(topic)),
    })

    // deferClient (an app on phoenix): no MQTT client at all until
    // connect()/openConnection(). Building one would open a websocket to the
    // disabled broker host the config names and the browser logs it as a
    // failed connection. Subscriptions made meanwhile wait in the buffers and
    // go out on the first client.
    this._drainBuffersOnConnect = deferClient === true
    if (deferClient !== true) {
      let mqtt = this.__mqtt_conneck(url)
      this.mqtt = mqtt

      // if appConfig set realtimeEnabled to false,
      // we intentionally end mqtt connection here.
      // TODO: Make a better way to not connect
      //       to broker, but still having mqtt client initiated.
      if (!shouldConnect) mqtt.end(true)
    }

    this.willConnectToRealtime = false

    // handle load balencer
    this.emitter.on('close', this._on_close_handler)
    // this.emitter.on('connected', () => {
    //   this.willConnectToRealtime = false
    // })
  }

  _getClientId = () => {
    if (this.getClientId == null)
      return `${this.core.AppId}_${this.core.user_id}_${Date.now()}`
    return this.getClientId()
  }

  /**
   * Period mqtt.js waits before its next retry. It reads
   * `options.reconnectPeriod` each time it arms the retry timer, which happens
   * after every failed attempt, so changing the option is enough to back off.
   *
   * Never 0: mqtt.js records a subscription for resubscribing only while
   * `reconnectPeriod > 0`, and `__mqtt_conneck` carries those topics over to
   * the next client.
   */
  _currentReconnectPeriod() {
    if (this._reconnectAttempts === 0) return this.reconnectBackoff.baseMs
    return reconnectDelay(this._reconnectAttempts, this.reconnectBackoff)
  }

  __mqtt_connected_handler = () => {
    // The connection is up: the next drop starts again from the base period.
    this._reconnectAttempts = 0
    if (this.mqtt != null) {
      this.mqtt.options.reconnectPeriod = this._currentReconnectPeriod()
    }
    this.emitter.emit('connected')
  }
  __mqtt_reconnect_handler = () => {
    // A retry is starting. If it fails too, the timer is armed again with the
    // period set here, so each failed retry waits longer than the one before.
    this._reconnectAttempts += 1
    if (this.mqtt != null) {
      this.mqtt.options.reconnectPeriod = this._currentReconnectPeriod()
    }
    this.emitter.emit('reconnect')
  }
  __mqtt_closed_handler = (...args) => {
    this.emitter.emit('close', args)
  }
  __mqtt_message_handler = (t, m) => {
    const message = m.toString()
    const func = this.matcher(t)
    this.logger('message', this._redactTopics(t), m)
    if (func != null) func(message)
  }
  __mqtt_error_handler = (err) => {
    if (err && err.message === 'client disconnecting') return
    this.emitter.emit('error', err.message)
    this.logger('error', err.message)
  }
  __mqtt_conneck = (brokerUrl) => {
    const topics = []
    const opts = {
      will: {
        topic: `u/${this.core.user_id}/s`,
        payload: 0,
        retain: true,
      },
      clientId: this._getClientId(),
      // A client created while the connection keeps failing (load balancer
      // failover, credentials reconnect) continues the backoff instead of
      // starting over at the base period.
      reconnectPeriod: this._currentReconnectPeriod(),
      // connectTimeout: 1 * 1000,
    }
    // Only send credentials when we actually have them, so an anonymous
    // CONNECT stays byte-for-byte what it was before.
    if (this.credentials != null) {
      opts.username = this.credentials.username
      opts.password = this.credentials.password
    }

    if (brokerUrl == null) brokerUrl = this.cacheRealtimeURL
    if (this.mqtt != null) {
      const _topics = Object.keys(this.mqtt._resubscribeTopics)
      topics.push(..._topics)

      this.mqtt.removeAllListeners()
      this.mqtt.end(true)
      delete this.mqtt
      this.mqtt = null
    }

    const mqtt = connect(brokerUrl, opts)

    // #region Mqtt Listener
    mqtt.addListener('connect', this.__mqtt_connected_handler)
    mqtt.addListener('reconnect', this.__mqtt_reconnect_handler)
    mqtt.addListener('close', this.__mqtt_closed_handler)
    mqtt.addListener('error', this.__mqtt_error_handler)
    mqtt.addListener('message', this.__mqtt_message_handler)
    // #endregion

    this.logger(`resubscribe to old topics ${this._redactTopics(topics)}`)
    topics.forEach((topic) => mqtt.subscribe(topic))

    if (this._drainBuffersOnConnect) {
      this._drainBuffersOnConnect = false
      this._drainBuffersTo(mqtt)
    }

    return mqtt
  }

  // drop what waits for a client (logout while there is none)
  clearBuffers() {
    this.subscribtionBuffer.length = 0
    this.unsubscribtionBuffer.length = 0
    this.publishBuffer.length = 0
  }

  // the first client of a deferred adapter takes what was buffered while
  // there was none, in the order the buffers keep
  _drainBuffersTo(mqtt) {
    while (this.subscribtionBuffer.length > 0) {
      const subs = this.subscribtionBuffer.shift()
      if (subs != null) mqtt.subscribe(...subs)
    }
    while (this.unsubscribtionBuffer.length > 0) {
      const subs = this.unsubscribtionBuffer.shift()
      if (subs != null) mqtt.unsubscribe(...subs)
    }
    while (this.publishBuffer.length > 0) {
      const data = this.publishBuffer.shift()
      if (data != null) {
        mqtt.publish(data.topic, data.payload.toString(), data.options)
      }
    }
  }

  /**
   * Whether a closed connection should be replaced by one to a node the load
   * balancer hands out.
   */
  _shouldFailover() {
    return (
      this.enableLb === true && // appConfig enabling realtime lb
      this.core.isLogin === true && // is logged in
      this.shouldConnect === true // should reconnect?
    )
  }

  _on_close_handler = debounce(async () => {
    const shouldReconnect =
      this._shouldFailover() &&
      !this.willConnectToRealtime // is there still reconnect process in progress?

    if (this.logEnabled) {
      console.group('@mqtt.closed')
      console.log(`this.enableLb(${this.enableLb})`)
      console.log(`this.core.isLogin(${this.core.isLogin})`)
      console.log(`this.shouldConnect(${this.shouldConnect})`)
      console.log(`this.willConnectToRealtime(${this.willConnectToRealtime})`)
      console.log(`shouldReconnect(${shouldReconnect})`)
      console.groupEnd()
    }

    if (!shouldReconnect) return
    this.willConnectToRealtime = true

    // The first failover after a drop is immediate. When the connection keeps
    // failing, each further failover waits longer, so a broker that refuses us
    // is not asked for a new node (and hit with a new CONNECT) every second.
    if (this._reconnectAttempts > 0) {
      const wait = reconnectDelay(this._reconnectAttempts, this.reconnectBackoff)
      this.logger(`waiting ${wait}ms before asking for a new broker node`)
      await sleep(wait)
      // The world moved on while we waited: the old client's own retry got
      // through, or the user logged out / closed the connection.
      if (!this._shouldFailover() || this.connected) {
        this.willConnectToRealtime = false
        return
      }
    }
    this._reconnectAttempts += 1

    const [url, err] = await wrapP(this.getMqttNode())
    if (err) {
      this.logger(
        `cannot get new brokerURL, using old url instead (${this.cacheRealtimeURL})`
      )
      this.mqtt = this.__mqtt_conneck(this.cacheRealtimeURL)
    } else {
      this.cacheRealtimeURL = url
      this.logger('trying to reconnect to', url)
      this.mqtt = this.__mqtt_conneck(url)
    }

    this.willConnectToRealtime = false
  }, 1000)

  get cacheRealtimeURL() {
    return this.core.mqttURL
  }
  set cacheRealtimeURL(url) {
    this.core.mqttURL = url
  }

  connect() {
    this.mqtt = this.__mqtt_conneck()
  }

  /**
   * Set the credentials used by every subsequent (re)connect, including the
   * LB failover in `_on_close_handler` and `openConnection()`.
   *
   * @param {{ username: string, password: string } | null} credentials
   * @return {boolean} true when the value changed (caller should reconnect)
   */
  setCredentials(credentials) {
    const next =
      credentials == null
        ? null
        : { username: credentials.username, password: credentials.password }
    const prev = this.credentials
    const same =
      (prev == null && next == null) ||
      (prev != null &&
        next != null &&
        prev.username === next.username &&
        prev.password === next.password)
    this.credentials = next
    return !same
  }

  /**
   * @return {Promise<boolean>}
   */
  async openConnection() {
    this.shouldConnect = true
    // Asked for explicitly: start from the base period.
    this._reconnectAttempts = 0
    this.mqtt = this.__mqtt_conneck()
  }

  /**
   * @return {Promise<boolean>}
   */
  async closeConnection() {
    this.shouldConnect = false
    if (this.mqtt == null) return
    this.mqtt.end(true, (err) => {
      if (err) {
        this.logger('error when close connection', err.message)
      }
    })
    this.mqtt = null
    // the subscriptions went with the client: the next login must make them
    // again, and they wait for the next client
    this._userTopicPrefix = null
    this._drainBuffersOnConnect = true
  }

  async getMqttNode() {
    const res = await request.get(this.brokerLbUrl)
    const url = res.body.data.url
    const port = res.body.data.wss_port
    return `wss://${url}:${port}/mqtt`
  }

  get connected() {
    if (this.mqtt == null) return false
    return this.mqtt.connected
  }

  /**
   * Hide the token / realtime_id part of user topics before logging.
   * @param {string | string[] | any[]} value
   */
  _redactTopics(value) {
    const secrets = [
      this.realtimeId,
      this._userTopicPrefix,
      this.core.userData?.token,
      ...this._pastSecrets,
    ].filter((s) => typeof s === 'string' && s.length > 0)
    const redact = (v) => {
      if (Array.isArray(v)) return v.map(redact)
      if (typeof v !== 'string') return v
      return secrets.reduce((acc, s) => acc.split(s).join('***'), v)
    }
    return redact(value)
  }

  subscribtionBuffer = []
  subscribe(...args) {
    this.subscribtionBuffer.push(args)
    while (this.mqtt != null && this.subscribtionBuffer.length > 0) {
      const subs = this.subscribtionBuffer.shift()
      if (subs != null) {
        this.logger('subscribe topic', this._redactTopics(subs))
        this.mqtt.subscribe(...subs)
      }
    }
  }

  unsubscribtionBuffer = []
  unsubscribe(...args) {
    // no client, so nothing is subscribed: cancel the waiting subscribe instead
    // of queueing an unsubscribe that would later hit a newer subscribe
    if (this.mqtt == null) {
      const topics = [].concat(args[0])
      this.subscribtionBuffer = this.subscribtionBuffer.filter(
        ([topic]) => !topics.includes(topic)
      )
      return
    }
    this.unsubscribtionBuffer.push(args)
    while (this.mqtt != null && this.unsubscribtionBuffer.length > 0) {
      const subs = this.unsubscribtionBuffer.shift()
      if (subs != null) {
        this.logger('unsubscribe topic', this._redactTopics(subs))
        this.mqtt.unsubscribe(...subs)
      }
    }
  }

  publishBuffer = []
  publish(topic, payload, options = {}) {
    this.publishBuffer.push({ topic, payload, options })
    while (this.mqtt != null && this.publishBuffer.length > 0) {
      const data = this.publishBuffer.shift()
      if (data != null) {
        this.logger('publish to', data.topic, data.payload, data.options)
        this.mqtt.publish(
          data.topic,
          data.payload.toString(),
          data.options
        )
      }
    }
  }

  emit(...args) {
    this.emitter.emit(...args)
  }

  on(...args) {
    this.emitter.on(...args)
  }
  off(...args) {
    this.emitter.off(...args)
  }

  get logEnabled() {
    return this.core.debugMQTTMode
  }
  get logger() {
    if (!this.core.debugMQTTMode) return this.noop
    return console.log.bind(console, 'QRealtime ->')
  }

  // #region regexp
  get reNewMessage() {
    return /^(.+)\/c$/i
  }
  get reNotification() {
    return /^(.+)\/n$/i
  }
  get reTyping() {
    return /^r\/([\d]+)\/([\d]+)\/(.+)\/t$/i
  }
  get reRoomTyping() {
    return /^r\/(.+)\/typing$/i
  }
  get reDelivery() {
    return /^r\/([\d]+)\/([\d]+)\/(.+)\/d$/i
  }
  get reRead() {
    return /^r\/([\d]+)\/([\d]+)\/(.+)\/r$/i
  }
  get reOnlineStatus() {
    return /^u\/(.+)\/s$/i
  }
  get reChannelMessage() {
    return /^(.+)\/(.+)\/c$/i
  }
  get reMessageUpdated() {
    return /^(.+)\/update$/i
  }
  // #endregion

  noop() { }

  newMessageHandler(topic, message) {
    message = JSON.parse(message)
    this.logger('on:new-message', message)
    this.emit('new-message', message)
  }

  notificationHandler(topic, message) {
    this.logger('on:notification', message)
    message = JSON.parse(message)
    const data = message.payload.data
    if ('deleted_messages' in data) {
      data.deleted_messages.forEach((message) => {
        this.emit('comment-deleted', {
          roomId: message.room_id,
          commentUniqueIds: message.message_unique_ids,
          isForEveryone: true,
          isHard: true,
        })
      })
    }

    if ('deleted_rooms' in data) {
      data.deleted_rooms.forEach((room) => {
        this.emit('room-cleared', room)
      })
    }
  }

  /**
   * @param {string} t
   * @param {string} message
   */
  roomTypingHandler(t, message) {
    this.logger('on:room-typing', t)
    // topic: r/{roomId}/typing

    let roomId = t.match(this.reRoomTyping)?.[1]

    /**
     * {
     *   "room_id": "12333",
     *   "status": "typing_on",// or "typing_off"
     *   "sender_id": "user-987",
     *   "sender_name": "Botku AI",
     *   "text": "Analyzing your request..."   // optional, max 50 chars
     * }
     * @typedef {Object} RoomTypingPayload
     * @property {number} room_id
     * @property {('typing_on'|'typing_off')} status
     * @property {string} sender_id
     * @property {string} text
     */

    /**
     * @type {RoomTypingPayload}
     */
    let parsedMessage = JSON.parse(message)
    this.emit('room-typing', {...parsedMessage, room_id: roomId})
  }
  typingHandler(t, message) {
    this.logger('on:typing', t)
    // r/{roomId}/{roomId}/{userId}/t
    const topic = t.match(this.reTyping)
    if (topic[3] === this.core.user_id) return

    const userId = topic[3]
    const roomId = topic[1]

    this.emit('typing', {
      message,
      userId,
      roomId,
    })

    // TODO: Don't allow side-effect
    // it should be handled in the UI not core
    if (this.core.selected == null) return
    if (message === '1' && roomId === this.core.selected.id) {
      const actor = this.core.selected.participants.find(
        (it) => it.email === userId
      )
      if (actor == null) return
      const displayName = actor.username
      this.core.isTypingStatus = `${displayName} is typing ...`
    } else {
      this.core.isTypingStatus = null
    }
  }

  deliveryReceiptHandler(t, message) {
    this.logger('on:delivered', t, message)
    // r/{roomId}/{roomId}/{userId}/d
    const topic = t.match(this.reDelivery)
    const data = message.split(':')
    const commentId = Number(data[0])
    const commentUniqueId = data[1]
    const userId = topic[3]

    this.emit('message-delivered', {
      commentId,
      commentUniqueId,
      userId,
    })
  }

  readReceiptHandler(t, message) {
    this.logger('on:read', t, message)
    // r/{roomId}/{roomId}/{userId}/r
    const topic = t.match(this.reRead)
    const data = message.split(':')
    const commentId = Number(data[0])
    const commentUniqueId = data[1]
    const userId = topic[3]

    this.emit('message-read', {
      commentId,
      commentUniqueId,
      userId,
    })
  }

  onlinePresenceHandler(topic, message) {
    this.logger('on:online-presence', topic, message)
    // u/guest-1002/s
    const topicData = this.reOnlineStatus.exec(topic)
    const userId = topicData[1]

    this.emit('presence', { message, userId })
  }

  channelMessageHandler(topic, message) {
    this.logger('on:channel-message', this._redactTopics(topic), message)
    this.emit('new-message', JSON.parse(message))
  }

  messageUpdatedHandler(topic, message) {
    message = JSON.parse(message)
    // also borrowed by PhoenixAdapter, which has no topic to hide
    this.logger(
      'on:message-updated',
      this._redactTopics?.(topic) ?? topic,
      message
    )
    this.emit('message:updated', message)
  }

  // #region old-methods
  subscribeChannel(appId, uniqueId) {
    this.subscribe(`${appId}/${uniqueId}/c`)
  }

  subscribeRoom(roomId) {
    if (this.core.selected == null) return
    roomId = roomId || this.core.selected.id
    this.subscribe(`r/${roomId}/typing`)
    this.subscribe(`r/${roomId}/${roomId}/+/t`)
    this.subscribe(`r/${roomId}/${roomId}/+/d`)
    this.subscribe(`r/${roomId}/${roomId}/+/r`)
  }

  unsubscribeRoom(roomId) {
    if (this.core.selected == null) return
    roomId = roomId || this.core.selected.id
    this.unsubscribe(`r/${roomId}/typing`)
    this.unsubscribe(`r/${roomId}/${roomId}/+/t`)
    this.unsubscribe(`r/${roomId}/${roomId}/+/d`)
    this.unsubscribe(`r/${roomId}/${roomId}/+/r`)
  }

  get subscribeTyping() {
    return this.subscribeRoom.bind(this)
  }

  get unsubscribeTyping() {
    return this.unsubscribeRoom.bind(this)
  }

  /**
   * Prefix of the user topics: realtime_id when mqtt_config gave one,
   * otherwise the auth token (backward compatible).
   */
  _currentUserPrefix(token = this.core.userData?.token) {
    return this.realtimeId != null ? this.realtimeId : token
  }

  /**
   * @param {string | null} realtimeId
   * @return {boolean} true when the value changed
   */
  setRealtimeId(realtimeId) {
    const next =
      typeof realtimeId === 'string' && realtimeId.length > 0
        ? realtimeId
        : null
    const changed = next !== this.realtimeId
    this.realtimeId = next
    if (next != null) this._pastSecrets.add(next)
    return changed
  }

  _subscribeUserPrefix(prefix) {
    if (prefix == null) return
    this._userTopicPrefix = prefix
    this._pastSecrets.add(prefix)
    this.subscribe(`${prefix}/c`)
    this.subscribe(`${prefix}/n`)
    this.subscribe(`${prefix}/update`)
  }
  _unsubscribeUserPrefix(prefix) {
    if (prefix == null) return
    this.unsubscribe(`${prefix}/c`)
    this.unsubscribe(`${prefix}/n`)
    this.unsubscribe(`${prefix}/update`)
    if (this._userTopicPrefix === prefix) this._userTopicPrefix = null
  }

  subscribeUserChannel() {
    this._subscribeUserPrefix(this._currentUserPrefix())
  }
  subscribeUserChannelByToken(token) {
    this._subscribeUserPrefix(this._currentUserPrefix(token))
  }
  unsubscribeUserChannel() {
    this._unsubscribeUserPrefix(
      this._userTopicPrefix ?? this._currentUserPrefix()
    )
  }
  unsusbcribeUserChannelByToken(token) {
    this._unsubscribeUserPrefix(this._userTopicPrefix ?? token)
  }

  /** Forget the per-user realtime_id (logout). */
  clearRealtimeId() {
    this.realtimeId = null
  }

  /**
   * Drop the user topics, realtime_id and credentials of the old token. Without
   * a client, waiting subscribes are removed rather than unsubscribes queued:
   * a queued one could later hit the same topic subscribed again.
   */
  forgetUserIdentity() {
    const prefix = this._userTopicPrefix
    if (this.mqtt != null) this._unsubscribeUserPrefix(prefix)
    else if (prefix != null) {
      const topics = [`${prefix}/c`, `${prefix}/n`, `${prefix}/update`]
      this.subscribtionBuffer = this.subscribtionBuffer.filter(
        ([topic]) => !topics.includes(topic)
      )
      this._userTopicPrefix = null
    }
    this.realtimeId = null
    this.credentials = null
  }

  /**
   * Move the user topics to the prefix that is current now (after realtime_id
   * or token changed). No-op when already subscribed with it.
   */
  resubscribeUserChannel() {
    const next = this._currentUserPrefix()
    const prev = this._userTopicPrefix
    if (prev === next) return
    this._unsubscribeUserPrefix(prev)
    this._subscribeUserPrefix(next)
  }

  /**
   * A login over a live session. For another user: unsubscribe everything the
   * previous one had (so a new client does not resubscribe it) and forget its
   * realtime_id and credentials. Same user, new token: nothing to do here,
   * mqtt_config moves the user topics.
   *
   * @param {boolean} userChanged
   */
  switchSession(userChanged) {
    if (!userChanged) return
    this.clearBuffers()
    // messages already on their way to this client are the previous user's.
    // It keeps recording subscriptions for the next client to take over.
    this.mqtt?.removeListener?.('message', this.__mqtt_message_handler)
    const topics =
      this.mqtt == null ? [] : Object.keys(this.mqtt._resubscribeTopics)
    if (topics.length > 0) this.unsubscribe(topics)
    this._userTopicPrefix = null
    this.realtimeId = null
    this.credentials = null
  }

  publishPresence(userId, isOnline = true) {
    isOnline
      ? this.publish(`u/${userId}/s`, 1, { retain: true })
      : this.publish(`u/${userId}/s`, 0, { retain: true })
  }

  disconnect() {
    this.mqtt?.removeListener?.('message', this.__mqtt_message_handler)
    if (this.mqtt == null) {
      this.clearBuffers()
    } else {
      this.publishPresence(this.core.userData.email, false)
      this.unsubscribe(Object.keys(this.mqtt._resubscribeTopics))
    }
    this._userTopicPrefix = null
    this.realtimeId = null
  }

  subscribeUserPresence(userId) {
    this.subscribe(`u/${userId}/s`)
  }

  unsubscribeUserPresence(userId) {
    this.unsubscribe(`u/${userId}/s`)
  }

  get subscribeRoomPresence() {
    return this.subscribeUserPresence.bind(this)
  }

  get unsubscribeRoomPresence() {
    return this.unsubscribeUserPresence.bind(this)
  }

  publishTyping(status) {
    if (this.core.selected == null) return
    const roomId = this.core.selected.id
    const userId = this.core.user_id
    this.publish(`r/${roomId}/${roomId}/${userId}/t`, status)
  }

  // #endregion
}
