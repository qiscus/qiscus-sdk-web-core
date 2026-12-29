import { expect } from 'chai'
import HttpAdapter from '../src/lib/adapters/http'
import MqttAdapter from '../src/lib/adapters/mqtt'
import { RealtimeRouter } from '../src/lib/adapters/realtime'
import QiscusSDK from '../src/index'

// mqtt_config realtime_id together with the gateway: the real SDK login and
// token refresh handlers, RealtimeRouter, MqttAdapter and PhoenixAdapter.
// Fake transports only: a fake WebSocket, a stubbed HTTP get, and an MQTT
// broker URL nothing listens on.

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const GATEWAY = 'wss://gw.example.com'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 1000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await tick(2)
  }
  throw new Error('condition not met')
}

function fakeGateway() {
  const gw = { sockets: [] }
  gw.WebSocket = class {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.joined = []
      gw.sockets.push(this)
      setTimeout(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.onopen && this.onopen()
      }, 0)
    }
    send(raw) {
      const [joinRef, ref, topic, event] = JSON.parse(raw)
      if (event === 'phx_join') this.joined.push(topic)
      const reply = [joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]
      setTimeout(() => {
        if (this.readyState === 1) this.onmessage({ data: JSON.stringify(reply) })
      }, 0)
    }
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code }), 0)
    }
  }
  return gw
}

const cfg = (n) => ({ realtime_id: `rt-${n}`, username: `u${n}`, password: 'p' })
const userTopics = (prefix) => [`${prefix}/c`, `${prefix}/n`, `${prefix}/update`]
const USER_TOPIC = /^(rt|tok)-[^/]+\/(c|n|update)$/

describe('mqtt_config realtime_id with the gateway', () => {
  const originalGet = HttpAdapter.prototype.get
  let sdk, mq, gw, configs, requests, subscribed, socketTokens, reconnects

  beforeEach(() => {
    configs = [] // unanswered mqtt_config requests
    requests = []
    subscribed = []
    socketTokens = []
    reconnects = 0
    gw = fakeGateway()
    HttpAdapter.prototype.get = function (path) {
      requests.push(path)
      if (path === 'api/v2/sdk/mqtt_config') {
        return new Promise((resolve, reject) => {
          configs.push({
            ok: (c) => resolve({ body: { results: c } }),
            fail: () => reject(new Error('404')),
          })
        })
      }
      if (path === 'api/v2/sdk/realtime_token') {
        socketTokens.push(this.token)
        return Promise.resolve({ body: { results: { token: 's', url: GATEWAY } } })
      }
      return Promise.reject(new Error(`unexpected ${path}`))
    }
  })

  afterEach(() => {
    HttpAdapter.prototype.get = originalGet
    clearInterval(sdk.presensePublisherId)
    sdk.isLogin = false
    if (sdk.realtimeAdapter !== mq) sdk.realtimeAdapter.disconnect()
    if (mq.mqtt != null) mq.mqtt.end(true)
  })

  function start(transport) {
    sdk = new QiscusSDK()
    sdk.AppId = 'app'
    sdk.mqttURL = DEAD_BROKER
    sdk.syncAdapter = { synchronize() {}, synchronizeEvent() {} }
    mq = new MqttAdapter(DEAD_BROKER, sdk, false, {
      shouldConnect: transport !== 'phoenix',
      enableLb: false,
      getClientId: () => 'client-id',
      deferClient: transport === 'phoenix',
    })
    const subscribe = mq.subscribe.bind(mq)
    mq.subscribe = (...args) => {
      subscribed.push(args[0])
      subscribe(...args)
    }
    sdk.realtimeAdapter =
      transport === 'mqtt'
        ? mq
        : new RealtimeRouter(sdk, mq, {
            transport,
            url: GATEWAY,
            WebSocket: gw.WebSocket,
            random: () => 0,
            reconnectStepsMs: [5],
            transportChangeJitterMs: 0,
          })
    if (transport !== 'mqtt') {
      const px = sdk.realtimeAdapter.px
      const reconnectNow = px.reconnectNow.bind(px)
      px.reconnectNow = () => {
        reconnects += 1
        reconnectNow()
      }
    }
    sdk.setEventListeners()
    login('tok-1')
  }

  function login(token) {
    sdk.user_id = 'user@example.com'
    sdk.events.emit('login-success', {
      user: { token, email: 'user@example.com', last_comment_id: 0 },
    })
  }

  const refresh = (token) =>
    sdk.expiredTokenAdapter._onTokenRefreshed(token, 'r', new Date(), sdk.userData.token)

  const move = (next) => sdk.realtimeAdapter.applyTransport(next, GATEWAY)

  const request = async (i) => {
    await until(() => configs[i] != null)
    return configs[i]
  }

  const answer = async (i, n) => {
    ;(await request(i)).ok(cfg(n))
    await tick(5)
  }

  const gatewayJoined = () =>
    until(() => gw.sockets.some((s) => s.joined.includes('user:me')))

  // what the MQTT client holds or will be sent
  const liveUserTopics = () =>
    [
      ...(mq.mqtt != null ? Object.keys(mq.mqtt._resubscribeTopics) : []),
      ...mq.subscribtionBuffer.map(([t]) => t),
    ].filter((t) => USER_TOPIC.test(t))

  const userSubscribes = () => subscribed.filter((t) => USER_TOPIC.test(t))

  async function logout() {
    sdk.expiredTokenAdapter.logout = () => Promise.resolve()
    await sdk.logout()
  }

  function expectNoIdentity() {
    expect(mq.realtimeId).to.be.null
    expect(mq.credentials).to.be.null
    expect(mq._userTopicPrefix).to.be.null
    expect(liveUserTopics()).to.deep.equal([])
  }

  for (const transport of ['mqtt', 'both']) {
    describe(transport, () => {
      it('subscribes user topics only once realtime_id is known', async () => {
        start(transport)
        if (transport === 'both') await gatewayJoined()
        expect(userSubscribes()).to.deep.equal([])
        await answer(0, 1)
        expect(liveUserTopics()).to.deep.equal(userTopics('rt-1'))
        expect(mq.credentials.username).to.equal('u1')
      })

      for (const outcome of ['succeeds', 'fails']) {
        it(`token refresh when mqtt_config ${outcome}`, async () => {
          start(transport)
          await answer(0, 1)
          if (transport === 'both') await gatewayJoined()
          refresh('tok-2')
          if (outcome === 'succeeds') await answer(1, 2)
          else (await request(1)).fail()
          await tick(20)
          expect(liveUserTopics()).to.deep.equal(
            userTopics(outcome === 'succeeds' ? 'rt-2' : 'rt-1')
          )
          expect(reconnects).to.equal(transport === 'both' ? 1 : 0)
          if (transport === 'both') {
            expect(socketTokens).to.deep.equal(['tok-1', 'tok-2'])
          }
        })
      }

      it('logout leaves nothing for the next user', async () => {
        start(transport)
        await answer(0, 1)
        await logout()
        expectNoIdentity()
        subscribed.length = 0
        login('tok-b')
        await answer(1, 9)
        expect(liveUserTopics()).to.deep.equal(userTopics('rt-9'))
        expect(userSubscribes().every((t) => t.startsWith('rt-9/'))).to.equal(true)
      })

      it('logout while mqtt_config is pending ignores the late answer', async () => {
        start(transport)
        await logout()
        await answer(0, 1)
        expectNoIdentity()
      })
    })
  }

  describe('phoenix', () => {
    it('starts the gateway at login without mqtt_config', async () => {
      start('phoenix')
      await gatewayJoined()
      expect(configs).to.have.length(0)
      expect(userSubscribes()).to.deep.equal([])
      expect(mq.mqtt).to.equal(null)
    })

    it('reconnects the gateway once per token refresh, with the new token', async () => {
      start('phoenix')
      await gatewayJoined()
      refresh('tok-2')
      await until(() => socketTokens.length === 2)
      await tick(20)
      refresh('tok-3')
      await until(() => socketTokens.length === 3)
      await tick(20)
      expect(reconnects).to.equal(2)
      expect(socketTokens).to.deep.equal(['tok-1', 'tok-2', 'tok-3'])
      expect(configs).to.have.length(0)
    })

    for (const next of ['both', 'mqtt']) {
      it(`login on phoenix then ${next}: no user topic before realtime_id`, async () => {
        start('phoenix')
        move(next)
        await tick(5)
        expect(userSubscribes()).to.deep.equal([])
        expect(mq.mqtt).to.equal(null)
        await answer(0, 1)
        expect(liveUserTopics()).to.deep.equal(userTopics('rt-1'))
        expect(mq.credentials.username).to.equal('u1')
      })

      it(`both, phoenix, token refresh, ${next}: nothing stale is reused`, async () => {
        start('both')
        await answer(0, 1)
        move('phoenix')
        refresh('tok-2')
        await tick(5)
        expect(configs).to.have.length(1)
        expectNoIdentity()
        subscribed.length = 0
        move(next)
        await tick(5)
        expect(userSubscribes()).to.deep.equal([])
        await answer(1, 2)
        expect(liveUserTopics()).to.deep.equal(userTopics('rt-2'))
        expect(mq.credentials.username).to.equal('u2')
        expect(userSubscribes().every((t) => t.startsWith('rt-2/'))).to.equal(true)
      })
    }

    it('a second move while mqtt_config is pending still waits for it', async () => {
      start('phoenix')
      move('both')
      move('mqtt')
      await tick(5)
      expect(userSubscribes()).to.deep.equal([])
      expect(mq.mqtt).to.equal(null)
      await answer(0, 1)
      expect(liveUserTopics()).to.deep.equal(userTopics('rt-1'))
    })

    it('a refresh during the move back waits for the newest mqtt_config', async () => {
      start('phoenix')
      move('both')
      refresh('tok-2')
      await answer(0, 1)
      expect(userSubscribes()).to.deep.equal([])
      expect(mq.mqtt).to.equal(null)
      await answer(1, 2)
      expect(liveUserTopics()).to.deep.equal(userTopics('rt-2'))
      expect(userSubscribes().every((t) => t.startsWith('rt-2/'))).to.equal(true)
    })

    it('logout drops credentials, realtime_id and buffered topics', async () => {
      start('both')
      await answer(0, 1)
      move('phoenix')
      await logout()
      expectNoIdentity()
      expect(mq.subscribtionBuffer).to.have.length(0)
      expect(mq.unsubscribtionBuffer).to.have.length(0)
      expect(mq.publishBuffer).to.have.length(0)
    })
  })
})
