import { expect } from 'chai'
import HttpAdapter from '../src/lib/adapters/http'
import MqttAdapter from '../src/lib/adapters/mqtt'
import CustomEventAdapter from '../src/lib/adapters/custom-event'
import { createRealtimeAdapter } from '../src/lib/adapters/realtime'
import QiscusSDK from '../src/index'

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

describe('custom events of the old mqtt client behind the router (both)', () => {
  let sdk, router, originalGet

  beforeEach(() => {
    originalGet = HttpAdapter.prototype.get
    HttpAdapter.prototype.get = async () => ({ body: { results: {} } })
    sdk = new QiscusSDK()
    sdk.AppId = 'app'
    sdk.mqttURL = DEAD_BROKER
    const mq = new MqttAdapter(DEAD_BROKER, sdk, false, {
      enableLb: false,
      getClientId: () => 'client',
    })
    router = createRealtimeAdapter(sdk, mq, {
      transport: 'both',
      url: 'wss://gw.example.com',
      WebSocket: class {
        send() {}
        close() {}
      },
    })
    sdk.realtimeAdapter = router
    sdk.customEventAdapter = CustomEventAdapter(router, () => sdk.user_id)
    sdk.setEventListeners()
  })

  afterEach(() => {
    HttpAdapter.prototype.get = originalGet
    clearInterval(sdk.presensePublisherId)
    router.px.stop()
    router.mq.mqtt?.end(true)
  })

  const login = async (id) => {
    sdk.user_id = id
    sdk.events.emit('login-success', { user: { email: id, token: 'token-' + id } })
    await tick()
  }
  const push = (client, n) =>
    client.emit('message', 'r/1/1/e', Buffer.from(JSON.stringify({ data: { n } })))

  it('are dropped, and the next client delivers each event once', async () => {
    await login('a')
    const oldClient = router.mq.mqtt
    await login('b')
    const got = []
    sdk.subscribeEvent('1', (e) => got.push(e.data.n))
    expect(router.mq.mqtt).to.equal(oldClient)
    push(oldClient, 1)
    expect(got).to.deep.equal([])
    // the dropped copy must not hide the gateway's one of the same event
    router.px.emit('custom-event', { roomId: '1', sender: 'x', data: { n: 1 } })
    expect(got).to.deep.equal([1])
    router.mq.connect()
    router.mq.mqtt.emit('connect')
    push(oldClient, 2)
    push(router.mq.mqtt, 3)
    router.px.emit('custom-event', { roomId: '1', sender: 'x', data: { n: 3 } })
    expect(got).to.deep.equal([1, 3])
  })
})
