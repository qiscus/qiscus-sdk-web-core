import { expect } from 'chai'
import MqttAdapter from '../src/lib/adapters/mqtt'
import CustomEventAdapter from '../src/lib/adapters/custom-event'
import QiscusSDK from '../src/index'

// phoenix.4: an app on phoenix opens no MQTT websocket and asks no mqtt_config
// (the browser logged both as errors). mqtt and both apps are unchanged.

// Port that nothing listens on: a created client never connects.
const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const core = () => ({
  AppId: 'app',
  user_id: 'user@example.com',
  userData: {},
  isLogin: false,
  debugMQTTMode: false,
  mqttURL: DEAD_BROKER,
})

describe('phoenix.4: MqttAdapter deferClient', () => {
  let adapter
  afterEach(() => {
    if (adapter && adapter.mqtt) adapter.mqtt.end(true)
    adapter = null
  })

  it('builds no MQTT client (no websocket) until asked to connect', () => {
    adapter = new MqttAdapter(DEAD_BROKER, core(), false, { shouldConnect: false, deferClient: true })
    expect(adapter.mqtt).to.equal(null)
    expect(adapter.connected).to.equal(false)
  })

  it('without deferClient it still builds (and ends) a client exactly as before', () => {
    adapter = new MqttAdapter(DEAD_BROKER, core(), false, { shouldConnect: false })
    expect(adapter.mqtt).to.not.equal(null)
  })

  it('closeConnection() without a client does not throw', async () => {
    adapter = new MqttAdapter(DEAD_BROKER, core(), false, { shouldConnect: false, deferClient: true })
    await adapter.closeConnection()
    expect(adapter.mqtt).to.equal(null)
  })

  it('subscriptions made meanwhile go out on the first client', async () => {
    adapter = new MqttAdapter(DEAD_BROKER, core(), false, { shouldConnect: false, deferClient: true })
    adapter.subscribe('token/c')
    adapter.subscribe('r/1/1/+/t')
    adapter.unsubscribe('r/1/1/+/t')
    expect(adapter.mqtt).to.equal(null)
    await adapter.openConnection()
    expect(adapter.mqtt).to.not.equal(null)
    const topics = Object.keys(adapter.mqtt._resubscribeTopics)
    expect(topics).to.include('token/c')
    expect(topics).to.not.include('r/1/1/+/t')
    expect(adapter.subscribtionBuffer).to.have.length(0)
    expect(adapter.unsubscribtionBuffer).to.have.length(0)
  })
})

describe('phoenix.4: logout without an MQTT client drops the buffers (review finding 2)', () => {
  it('a deferred adapter forgets the old user\'s topics on clearBuffers()', async () => {
    const adapter = new MqttAdapter(DEAD_BROKER, core(), false, { shouldConnect: false, deferClient: true })
    adapter.subscribe('userA-token/c')
    adapter.publish('u/a/s', 1)
    adapter.clearBuffers()
    adapter.subscribe('userB-token/c')
    await adapter.openConnection()
    const topics = Object.keys(adapter.mqtt._resubscribeTopics)
    expect(topics).to.include('userB-token/c')
    expect(topics).to.not.include('userA-token/c')
    adapter.mqtt.end(true)
  })
})

describe('phoenix.4: CustomEventAdapter without an MQTT client', () => {
  it('does not throw when the adapter has no client (phoenix)', () => {
    const fake = { mqtt: null, publish() {}, subscribe() {}, unsubscribe() {} }
    expect(() => CustomEventAdapter(fake, 'user@example.com')).to.not.throw()
  })
})

describe('phoenix.4: mqtt_config only when MQTT is used', () => {
  const setup = (mode) => {
    const sdk = new QiscusSDK()
    sdk.isLogin = true
    const gets = []
    sdk.HTTPAdapter = {
      get: (path) => {
        gets.push(path)
        return Promise.resolve({ body: { results: { username: 'u', password: 'p' } } })
      },
    }
    sdk.realtimeAdapter = {
      mode,
      credentials: null,
      setCredentials(c) {
        this.credentials = c
        return true
      },
      setRealtimeId() {},
      resubscribeUserChannel() {},
    }
    return { sdk, gets }
  }

  it('phoenix: no mqtt_config request', async () => {
    const { sdk, gets } = setup('phoenix')
    sdk._loginGeneration = 1
    const r = await sdk._loadMqttCredentials(1)
    expect(gets).to.deep.equal([])
    expect(r).to.deep.equal({ stale: false, changed: false })
  })

  for (const mode of ['both', 'mqtt', undefined]) {
    it(`${mode || 'plain MqttAdapter'}: mqtt_config is read as before`, async () => {
      const { sdk, gets } = setup(mode)
      sdk._loginGeneration = 1
      await sdk._loadMqttCredentials(1)
      expect(gets).to.deep.equal(['api/v2/sdk/mqtt_config'])
    })
  }
})

describe('phoenix.4: the core builds no MQTT client for a phoenix app', () => {
  const made = []
  afterEach(() => {
    while (made.length) {
      const ra = made.pop()
      const client = ra.mq ? ra.mq.mqtt : ra.mqtt
      if (client) client.end(true)
    }
  })

  // what init does once /sdk/config is read
  const build = (transport, { gateway = true, url = 'wss://gw.example.com' } = {}) => {
    const sdk = new QiscusSDK()
    sdk.AppId = 'app'
    sdk.mqttURL = DEAD_BROKER
    sdk.enableRealtime = transport !== 'phoenix'
    sdk.enableLb = false
    sdk.enableRealtimeGateway = gateway
    sdk.realtimeTransport = transport
    sdk.realtimeURL = url
    sdk._getMqttClientId = () => 'client-id'
    const ra = sdk._createRealtimeAdapter()
    made.push(ra)
    return ra
  }

  it('phoenix: router with no MQTT client behind it', () => {
    const ra = build('phoenix')
    expect(ra.mode).to.equal('phoenix')
    expect(ra.mq.mqtt).to.equal(null)
  })

  it('both: router with the MQTT client as before', () => {
    const ra = build('both')
    expect(ra.mode).to.equal('both')
    expect(ra.mq.mqtt).to.not.equal(null)
  })

  it('mqtt: the plain MqttAdapter with its client as before', () => {
    const ra = build('mqtt')
    expect(ra.mq).to.equal(undefined)
    expect(ra.mqtt).to.not.equal(null)
  })

  it('phoenix without a usable gateway URL: plain MqttAdapter as before (no deferral)', () => {
    const ra = build('phoenix', { url: '' })
    expect(ra.mq).to.equal(undefined)
    expect(ra.mqtt).to.not.equal(null)
  })

  it('enableRealtimeGateway=false: plain MqttAdapter as before', () => {
    const ra = build('phoenix', { gateway: false })
    expect(ra.mq).to.equal(undefined)
    expect(ra.mqtt).to.not.equal(null)
  })
})
