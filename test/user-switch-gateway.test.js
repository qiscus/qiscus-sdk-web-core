import { expect } from 'chai'
import HttpAdapter from '../src/lib/adapters/http'
import MqttAdapter from '../src/lib/adapters/mqtt'
import CustomEventAdapter from '../src/lib/adapters/custom-event'
import { createRealtimeAdapter } from '../src/lib/adapters/realtime'
import QiscusSDK from '../src/index'

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

function fakeGateway() {
  const gw = { sockets: [], open: true }
  gw.WebSocket = class {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      gw.sockets.push(this)
      setTimeout(() => {
        if (!gw.open || this.readyState !== 0) return
        this.readyState = 1
        this.onopen && this.onopen()
      }, 0)
    }
    send(raw) {
      const msg = JSON.parse(raw)
      this.sent.push(msg)
      const reply = [msg[0], msg[1], msg[2], 'phx_reply', { status: 'ok', response: {} }]
      setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(reply) }), 0)
    }
    close(code) {
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code }), 0)
    }
  }
  gw.joins = (ws) => ws.sent.filter((m) => m[3] === 'phx_join').map((m) => m[2])
  gw.last = () => gw.sockets[gw.sockets.length - 1]
  return gw
}

;['phoenix', 'both'].forEach((mode) => {
  describe(`setUser over another user, without logout (${mode})`, () => {
    let sdk, router, gw, originalGet, tokenFails

    beforeEach(() => {
      gw = fakeGateway()
      tokenFails = false
      originalGet = HttpAdapter.prototype.get
      HttpAdapter.prototype.get = async function (path) {
        if (path.startsWith('api/v2/sdk/realtime_token')) {
          if (tokenFails) throw new Error('500')
          // the socket token names the user token it was asked with
          return { body: { results: { token: `sock-${this.token}` } } }
        }
        if (path.startsWith('api/v2/sdk/realtime_room_token')) {
          return { body: { results: { token: 'room' } } }
        }
        return { body: { results: {} } }
      }
      sdk = new QiscusSDK()
      sdk.AppId = 'app'
      sdk.mqttURL = DEAD_BROKER
      const mq = new MqttAdapter(DEAD_BROKER, sdk, false, {
        enableLb: false,
        getClientId: () => 'client',
        deferClient: mode === 'phoenix',
      })
      router = createRealtimeAdapter(sdk, mq, {
        transport: mode,
        url: 'wss://gw.example.com',
        WebSocket: gw.WebSocket,
        reconnectStepsMs: [200],
        random: () => 1,
        timeoutMs: 500,
      })
      sdk.realtimeAdapter = router
      sdk.customEventAdapter = CustomEventAdapter(router, sdk.user_id)
      sdk.setEventListeners()
    })

    afterEach(() => {
      HttpAdapter.prototype.get = originalGet
      clearInterval(sdk.presensePublisherId)
      router.px.stop()
      if (router.mq.mqtt != null) router.mq.mqtt.end(true)
    })

    const login = async (id, token = `token-${id}`) => {
      sdk.user_id = id
      sdk.events.emit('login-success', { user: { email: id, token } })
      await tick(30)
    }
    const openRoomA = () => {
      sdk.selected = { id: 1, participants: [], comments: [] }
      router.subscribeRoom(1)
      router.subscribeUserPresence('peer-a')
      sdk.customEventAdapter.subscribeEvent('2', () => {})
    }

    it('reconnects with the token of the new user and forgets the old state', async () => {
      await login('a')
      openRoomA()
      await tick(30)
      const socketA = gw.last()
      await login('b')
      expect(gw.sockets).to.have.length(2)
      expect(socketA.readyState).to.equal(3)
      expect(gw.last().url).to.contain('token=sock-token-b&')
      expect(gw.joins(gw.last())).to.deep.equal(['user:me'])
      expect(router.px.rooms.size).to.equal(0)
      expect(router.px.roomSources.size).to.equal(0)
      expect(router.px.watched.size).to.equal(0)
      expect(router.presenceWatch.size).to.equal(0)
      expect(router.customEventRooms.size).to.equal(0)
    })

    it('keeps the socket for the same user and token', async () => {
      await login('a')
      await login('a')
      expect(gw.sockets).to.have.length(1)
    })

    it('reconnects but keeps rooms when the same user has a new token', async () => {
      await login('a')
      openRoomA()
      await login('a', 'token-a2')
      expect(gw.last().url).to.contain('token=sock-token-a2&')
      expect(router.px.rooms.has('1')).to.equal(true)
    })

    it('replaces a socket that is still connecting', async () => {
      gw.open = false
      await login('a')
      gw.open = true
      await login('b')
      expect(gw.sockets[0].readyState).to.equal(3)
      expect(gw.last().url).to.contain('token=sock-token-b&')
      expect(router.connected).to.equal(true)
    })

    it('does not wait for the reconnect timer of the old user', async () => {
      tokenFails = true
      await login('a')
      expect(router.px.reconnectTimer).to.not.equal(null)
      tokenFails = false
      await login('b')
      expect(gw.sockets).to.have.length(1)
      expect(gw.last().url).to.contain('token=sock-token-b&')
    })

    it('a token refresh keeps rooms and presence', async () => {
      await login('a')
      openRoomA()
      sdk.userData.token = 'token-a2'
      sdk.HTTPAdapter.setToken('token-a2')
      router.userTokenRefreshed()
      await tick(30)
      expect(gw.last().url).to.contain('token=sock-token-a2&')
      expect(router.px.rooms.has('1')).to.equal(true)
      expect(router.presenceWatch.has('peer-a')).to.equal(true)
    })
  })
})
