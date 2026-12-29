import is from '../is'
import mitt from 'mitt'

export default function CustomEventAdapter (mqttAdapter, userId) {
  const events = mitt()
  const subscribedTopics = {}
  // a getter follows user changes; a plain id is taken as is
  const currentUserId = () =>
    typeof userId === 'function' ? userId() : userId

  // The realtime adapter is either the plain MqttAdapter (MQTT only,
  // behavior unchanged) or the RealtimeRouter, which also carries custom
  // events over the Phoenix gateway. Detect it by its custom-event API.
  const gateway =
    mqttAdapter != null &&
    typeof mqttAdapter.publishCustomEvent === 'function' &&
    typeof mqttAdapter.subscribeCustomEvent === 'function'

  const reTopic = /^r\/[\w]+\/[\w]+\/e$/i

  // 'both' hears the same logical event on both transports (the sender
  // publishes on both, and this client is subscribed on both). Drop a
  // copy that arrives on the OTHER transport shortly after one was
  // delivered; a repeat on the same transport is a new event and is
  // delivered. Mirrors the router's seen/ttl dedup for other events.
  //
  // The key is topic + canonical JSON of `data` only (object keys sorted
  // recursively: the gateway re-encodes the map with Jason, so key order
  // differs from what MQTT carried). `sender` is deliberately NOT part of
  // the key: MQTT carries the app's user_id, the gateway the token email,
  // and the two may differ (case, or setUser(id) vs account email).
  // Tradeoff: two different users sending identical data to a room within
  // 5s, one heard per transport, collapse into one; accepted.
  const seen = new Map() // key -> { source, expiry }
  const seenTtlMs = 5000
  const isCrossTransportCopy = (topic, parsed, source) => {
    let key
    try {
      key = topic + ':' + canonical(parsed.data)
    } catch (_) {
      return false
    }
    const now = Date.now()
    if (seen.size > 5000) {
      seen.forEach((entry, k) => {
        if (entry.expiry <= now) seen.delete(k)
      })
    }
    const prev = seen.get(key)
    if (prev != null && prev.expiry > now && prev.source !== source) return true
    seen.set(key, { source: source, expiry: now + seenTtlMs })
    return false
  }

  const tryParse = (payload) => {
    try {
      return JSON.parse(payload)
    } catch (_) {
      return null
    }
  }

  // Attach to the MQTT client when there is one. On 'phoenix' there is
  // none until the app moves back to 'both', so re-check on subscribe.
  let listenedClient = null
  const ensureMqttListener = () => {
    const client = mqttAdapter.mqtt
    if (client == null || client === listenedClient) return
    if (typeof client.on !== 'function') return
    listenedClient = client
    client.on('message', (topic, payload) => {
      // after logout / user change the adapter takes its own handler off the
      // old client: whatever still arrives there is the previous user's
      const handler = (mqttAdapter.mq ?? mqttAdapter).__mqtt_message_handler
      if (handler != null && !client.listeners('message').includes(handler)) return
      if (!reTopic.test(topic)) return
      const parsed = tryParse(payload)
      if (parsed == null || typeof parsed !== 'object') return
      if (isCrossTransportCopy(topic, parsed, 'mqtt')) return
      events.emit(topic, parsed)
    })
  }
  ensureMqttListener()
  // MqttAdapter replaces its client (removeAllListeners on the old one) on
  // LB failover / reconnect, and the router has none until it leaves
  // 'phoenix'. A new client always announces itself with 'connected', so
  // re-attach then (a no-op for a client already listened to).
  if (typeof mqttAdapter.on === 'function') {
    mqttAdapter.on('connected', ensureMqttListener)
    mqttAdapter.on('reconnect', ensureMqttListener)
  }

  if (gateway && typeof mqttAdapter.on === 'function') {
    mqttAdapter.on('custom-event', (evt) => {
      if (evt == null || evt.roomId == null) return
      const topic = getTopic(evt.roomId)
      const parsed = { sender: evt.sender, data: evt.data }
      if (isCrossTransportCopy(topic, parsed, 'phoenix')) return
      events.emit(topic, parsed)
    })
    // the gateway dropped the room (room_left): forget the subscription so
    // the next subscribeEvent joins again
    mqttAdapter.on('custom-event-room-lost', (evt) => {
      if (evt == null || evt.roomId == null) return
      const topic = getTopic(evt.roomId)
      const cb = subscribedTopics[topic]
      if (!cb) return
      events.off(topic, cb)
      delete subscribedTopics[topic]
    })
  }

  const getTopic = (roomId) => `r/${roomId}/${roomId}/e`

  return {
    // user change: drop every subscription and the dedup window
    reset () {
      Object.keys(subscribedTopics).forEach((topic) =>
        this.unsubscribeEvent(topic.split('/')[1])
      )
      seen.clear()
    },
    publishEvent (roomId, payload) {
      if (is.undefined(roomId)) throw new Error('`roomId` required')
      if (is.not.string(roomId)) throw new TypeError('`roomId` must have type of string')
      if (is.undefined(payload)) throw new Error('`payload` required')
      if (is.not.object(payload)) throw new TypeError('`payload` must have type of object')

      const msg = {
        sender: currentUserId(),
        data: payload
      }
      if (gateway) {
        // the router publishes on MQTT and/or the gateway per its mode
        mqttAdapter.publishCustomEvent(roomId, msg)
        return
      }
      mqttAdapter.publish(getTopic(roomId), JSON.stringify(msg))
    },
    subscribeEvent (roomId, callback) {
      if (is.undefined(roomId)) throw new Error('`roomId` required')
      if (is.not.string(roomId)) throw new TypeError('`roomId` must have type of string')
      if (is.undefined(callback)) throw new Error('`callback` required')
      if (is.not.function(callback)) throw new TypeError('`callback` must have type of function')

      const topic = getTopic(roomId)
      // Only allow 1 subcription for now
      if (subscribedTopics[topic]) return
      ensureMqttListener()
      if (gateway) mqttAdapter.subscribeCustomEvent(roomId)
      else mqttAdapter.subscribe(topic)

      const cb = (parsedPayload) => callback(parsedPayload)
      events.on(topic, cb)
      subscribedTopics[topic] = cb
    },
    unsubscribeEvent (roomId) {
      if (is.undefined(roomId)) throw new Error('`roomId` required')
      if (is.not.string(roomId)) throw new TypeError('`roomId` must have type of string')

      const topic = getTopic(roomId)
      if (!subscribedTopics[topic]) return
      if (gateway) mqttAdapter.unsubscribeCustomEvent(roomId)
      else mqttAdapter.unsubscribe(topic)
      events.off(topic, subscribedTopics[topic])
      subscribedTopics[topic] = null
      delete subscribedTopics[topic]
    }
  }
}

// JSON.stringify with object keys sorted recursively
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map((v) => canonical(v === undefined ? null : v)).join(',') + ']'
  if (value != null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
  }
  return JSON.stringify(value)
}
