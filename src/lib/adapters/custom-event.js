import is from '../is'
import mitt from 'mitt'

export default function CustomEventAdapter (mqttAdapter, userId) {
  const events = mitt()
  // a getter follows user changes; a plain id is taken as is
  const currentUserId = () =>
    typeof userId === 'function' ? userId() : userId
  const subscribedTopics = {}

  const reTopic = /^r\/[\w]+\/[\w]+\/e$/i
  // MqttAdapter replaces its client on user change and LB failover, so the
  // listener has to follow the current one
  let listenedClient = null
  const ensureMqttListener = () => {
    const client = mqttAdapter.mqtt
    if (client == null || client === listenedClient) return
    listenedClient = client
    client.on('message', (topic, payload) => {
      // after logout / user change the adapter takes its own handler off the
      // old client: whatever still arrives there is the previous user's
      const handler = mqttAdapter.__mqtt_message_handler
      if (handler != null && !client.listeners('message').includes(handler)) return
      if (reTopic.test(topic)) events.emit(topic, payload)
    })
  }
  ensureMqttListener()
  // a new client announces itself before its first message
  mqttAdapter.on?.('connected', ensureMqttListener)

  const getTopic = (roomId) => `r/${roomId}/${roomId}/e`

  return {
    // user change: drop every subscription
    reset () {
      Object.keys(subscribedTopics).forEach((topic) =>
        this.unsubscribeEvent(topic.split('/')[1])
      )
    },
    publishEvent (roomId, payload) {
      if (is.undefined(roomId)) throw new Error('`roomId` required')
      if (is.not.string(roomId)) throw new TypeError('`roomId` must have type of string')
      if (is.undefined(payload)) throw new Error('`payload` required')
      if (is.not.object(payload)) throw new TypeError('`payload` must have type of object')

      const _payload = JSON.stringify({
        sender: currentUserId(),
        data: payload
      })
      mqttAdapter.publish(getTopic(roomId), _payload)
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
      mqttAdapter.subscribe(topic)

      const cb = (payload) => {
        const parsedPayload = JSON.parse(payload)
        callback(parsedPayload)
      }
      events.on(topic, cb)
      subscribedTopics[topic] = cb
    },
    unsubscribeEvent (roomId) {
      if (is.undefined(roomId)) throw new Error('`roomId` required')
      if (is.not.string(roomId)) throw new TypeError('`roomId` must have type of string')

      const topic = getTopic(roomId)
      if (!subscribedTopics[topic]) return
      mqttAdapter.unsubscribe(topic)
      events.off(topic, subscribedTopics[topic])
      subscribedTopics[topic] = null
      delete subscribedTopics[topic]
    }
  }
}
