import { expect } from 'chai'
import HttpAdapter from '../src/lib/adapters/http'
import MqttAdapter from '../src/lib/adapters/mqtt'
import CustomEventAdapter from '../src/lib/adapters/custom-event'
import QiscusSDK from '../src/index'

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

describe('setUser over another user, without logout (mqtt)', () => {
  let sdk, mq, originalGet, config

  beforeEach(() => {
    originalGet = HttpAdapter.prototype.get
    config = {}
    HttpAdapter.prototype.get = async function () {
      const results = config[this.userId]
      if (results == null) throw new Error('mqtt_config 500')
      return { body: { results } }
    }
    config.a = { url: 'h', realtime_id: 'rt-a', username: 'ua', password: 'pa' }
    config.b = { url: 'h', realtime_id: 'rt-b', username: 'ub', password: 'pb' }

    sdk = new QiscusSDK()
    sdk.AppId = 'app'
    sdk.isConfigLoaded = true
    sdk.mqttURL = DEAD_BROKER
    mq = new MqttAdapter(DEAD_BROKER, sdk, false, {
      enableLb: false,
      getClientId: () => `${sdk.user_id}-client`,
    })
    sdk.realtimeAdapter = mq
    sdk.customEventAdapter = CustomEventAdapter(mq, sdk.user_id)
    sdk.setEventListeners()
  })

  afterEach(() => {
    HttpAdapter.prototype.get = originalGet
    clearInterval(sdk.presensePublisherId)
    if (mq.mqtt != null) mq.mqtt.end(true)
  })

  const response = (id, token = `token-${id}`) => ({
    user: { email: id, token },
  })
  // what setUser does once login_or_register answered
  const login = async (id, token) => {
    sdk.user_id = id
    sdk.events.emit('login-success', response(id, token))
    sdk._connectRealtimeAfterLogin()
    await sdk._mqttCredentialsReady
    await tick()
  }
  const topics = () => Object.keys(mq.mqtt._resubscribeTopics)
  const roomA = () => ({
    id: 1,
    room_type: 'single',
    participants: [{ email: 'a' }, { email: 'peer-a' }],
    comments: [],
  })
  const openRoomA = () => {
    sdk.selected = roomA()
    mq.subscribeRoom(1)
    mq.subscribeUserPresence('peer-a')
    mq.subscribeChannel('app', 'channel-a')
    sdk.customEventAdapter.subscribeEvent('1', () => {})
  }

  it('drops the previous user topics and selected room', async () => {
    await login('a')
    openRoomA()
    await login('b')
    expect(topics().sort()).to.deep.equal(['rt-b/c', 'rt-b/n', 'rt-b/update'])
    expect(sdk.selected).to.equal(null)
    expect(mq.mqtt.options.username).to.equal('ub')
  })

  it('keeps what the next user subscribes right after login', async () => {
    await login('a')
    openRoomA()
    sdk.options.loginSuccessCallback = () => mq.subscribeUserPresence('peer-b')
    await login('b')
    expect(topics()).to.include('u/peer-b/s')
  })

  it('lets the next user subscribe the same custom event room again', async () => {
    await login('a')
    openRoomA()
    await login('b')
    const subscribed = []
    const subscribe = mq.subscribe.bind(mq)
    mq.subscribe = (topic) => {
      subscribed.push(topic)
      subscribe(topic)
    }
    sdk.customEventAdapter.subscribeEvent('1', () => {})
    expect(subscribed).to.deep.equal(['r/1/1/e'])
  })

  it('never uses the previous realtime_id and credentials when mqtt_config fails', async () => {
    await login('a')
    delete config.b
    await login('b')
    expect(mq.realtimeId).to.equal(null)
    expect(mq.credentials).to.equal(null)
    expect(mq.mqtt.options.username).to.equal(undefined)
    expect(topics().sort()).to.deep.equal([
      'token-b/c',
      'token-b/n',
      'token-b/update',
    ])
  })

  it('keeps room and topics when the same user logs in again', async () => {
    await login('a')
    openRoomA()
    await login('a')
    expect(sdk.selected.id).to.equal(1)
    expect(topics()).to.include.members(['r/1/typing', 'u/peer-a/s'])
  })

  it('does not subscribe late for a room of the previous user', async function () {
    this.timeout(6000)
    await login('a')
    sdk.setActiveRoom(roomA())
    await login('b')
    await tick(3100)
    expect(topics().filter((t) => !t.startsWith('rt-b/'))).to.deep.equal([])
  })

  it('leaves session A alone when login of B fails', async () => {
    await login('a')
    openRoomA()
    sdk.authAdapter = { loginOrRegister: () => Promise.reject(new Error('no')) }
    await sdk.setUser('b', 'key').catch(() => {})
    expect(sdk.selected.id).to.equal(1)
    expect(topics()).to.include.members(['rt-a/c', 'r/1/typing'])
  })

  describe('setUserWithIdentityToken', () => {
    const identityLogin = async (id) => {
      sdk.setUserWithIdentityToken({ ...response(id), identity_token: 'i' })
      await tick(320)
      await sdk._mqttCredentialsReady
      await tick()
    }

    it('first login without credentials keeps the client opened by init', async () => {
      delete config.a
      const client = mq.mqtt
      await identityLogin('a')
      expect(mq.mqtt).to.equal(client)
    })

    it('reconnects as the new user even when credentials did not change', async () => {
      delete config.a
      delete config.b
      await identityLogin('a')
      const client = mq.mqtt
      await identityLogin('b')
      expect(mq.mqtt).to.not.equal(client)
      expect(mq.mqtt.options.clientId).to.equal('b-client')
      expect(mq.mqtt.options.will.topic).to.equal('u/b/s')
    })
  })
})

describe('presence payload', () => {
  let sdk, seen
  beforeEach(() => {
    sdk = new QiscusSDK()
    sdk.HTTPAdapter = {}
    seen = []
    sdk.options.presenceCallback = (...args) => seen.push(args)
    sdk.setEventListeners()
  })

  const cases = [
    ['1', /^Online$/],
    ['1:1700000000000', /^Online$/],
    ['1:abc', /^Online$/],
    ['0:1700000000000', /^Last seen (?!.*NaN).+/],
    ['0', /^Offline$/],
    ['0:', /^Offline$/],
    ['0:abc', /^Offline$/],
    ['', /^Offline$/],
  ]
  cases.forEach(([message, status]) => {
    it(`handles ${JSON.stringify(message)}`, () => {
      sdk.events.emit('presence', { message, userId: 'peer' })
      expect(sdk.chatmateStatus).to.match(status)
      expect(seen).to.deep.equal([[message, 'peer']])
    })
  })
})
