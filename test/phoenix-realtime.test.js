import { expect } from 'chai'
import mitt from 'mitt'
import PhoenixAdapter, { buildSocketUrl } from '../src/lib/adapters/phoenix'
import {
  createRealtimeAdapter,
  RealtimeRouter,
  wantsGateway,
} from '../src/lib/adapters/realtime'

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 1000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await tick(2)
  }
  throw new Error('condition not met')
}

// ---------------------------------------------------------------- fakes

/** A fake gateway: every WebSocket created goes into `sockets`. */
function fakeGateway({
  refuse = () => false,
  joinReply = () => ({ status: 'ok', response: {} }),
  customEventReply = () => ({ status: 'ok', response: {} }),
} = {}) {
  const gw = { sockets: [], frames: [] }
  class FakeWS {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      gw.sockets.push(this)
      setTimeout(() => {
        if (refuse(url)) {
          this.readyState = 3
          this.onclose && this.onclose({ code: 1006 })
          return
        }
        this.readyState = 1
        this.onopen && this.onopen()
      }, 0)
    }
    send(raw) {
      const msg = JSON.parse(raw)
      this.sent.push(msg)
      gw.frames.push(msg)
      const [joinRef, ref, topic, event, payload] = msg
      if (event === 'phx_join') {
        const reply = joinReply(topic, payload)
        if (reply) setTimeout(() => this.serve([joinRef, ref, topic, 'phx_reply', reply]), 0)
      } else if (event === 'custom_event') {
        const reply = customEventReply(topic, payload)
        if (reply) setTimeout(() => this.serve([joinRef, ref, topic, 'phx_reply', reply]), 0)
      } else if (event === 'heartbeat' || event === 'phx_leave' || event === 'typing') {
        setTimeout(() => this.serve([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]), 0)
      }
    }
    serve(msg) {
      if (this.readyState !== 1) return
      this.onmessage && this.onmessage({ data: JSON.stringify(msg) })
    }
    push(topic, event, payload) {
      const join = [...this.sent].reverse().find((m) => m[2] === topic && m[3] === 'phx_join')
      this.serve([join ? join[0] : null, null, topic, event, payload])
    }
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code }), 0)
    }
    serverClose(code = 1000) {
      this.close(code)
    }
  }
  gw.WebSocket = FakeWS
  gw.last = () => gw.sockets[gw.sockets.length - 1]
  return gw
}

/** Fake HTTPAdapter: socket tokens t1, t2, ...; room tokens rt-<room>. */
function fakeHttp({ tokenStatus = () => 200, roomStatus = () => 200, config = {} } = {}) {
  const http = { calls: [], n: 0 }
  http.token = 'user-token'
  http.tokensSeen = []
  http.get = async (path) => {
    http.calls.push(path)
    http.tokensSeen.push(http.token)
    if (path.startsWith('api/v2/sdk/realtime_token')) {
      const status = tokenStatus()
      if (status !== 200) throw Object.assign(new Error(`HTTP ${status}`), { status })
      http.n += 1
      return { body: { results: { token: `t${http.n}`, url: 'wss://gw.example.com', expires_at: '' } } }
    }
    if (path.startsWith('api/v2/sdk/realtime_room_token')) {
      const room = path.split('room_id=')[1]
      const status = roomStatus(room)
      if (status !== 200) {
        const headers = status === 429 ? { 'retry-after': '0' } : {}
        throw Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } })
      }
      return { body: { results: { token: `rt-${room}`, room_id: Number(room) } } }
    }
    if (path === 'api/v2/sdk/config') {
      const c = typeof config === 'function' ? config() : config
      if (c instanceof Error) throw c
      return { body: { results: c } }
    }
    throw new Error(`unexpected ${path}`)
  }
  return http
}

function fakeCore(http) {
  return {
    user_id: 'agent@example.com',
    userData: { token: 'user-token' },
    debugMQTTMode: false,
    // the agent is a participant of the open room (a room they are not in is
    // not joined on the gateway: see the participant tests)
    selected: {
      id: 42,
      participants: [
        { email: 'cust@example.com', username: 'Cust' },
        { email: 'agent@example.com', username: 'Agent' },
      ],
    },
    HTTPAdapter: http,
    synced: 0,
    synchronize() {
      this.synced += 1
    },
    synchronizeEvent() {},
  }
}

/** Fake MqttAdapter: records calls, emits on demand. */
function fakeMqtt() {
  const em = mitt()
  const calls = []
  const rec = (name) => (...args) => calls.push([name, ...args])
  return {
    calls,
    connected: true,
    mqtt: { fake: true },
    shouldConnect: true,
    on: (...a) => em.on(...a),
    off: (...a) => em.off(...a),
    emit: (...a) => em.emit(...a),
    connect: rec('connect'),
    openConnection: async (...a) => calls.push(['openConnection', ...a]),
    closeConnection: async (...a) => calls.push(['closeConnection', ...a]),
    disconnect: rec('disconnect'),
    setCredentials: rec('setCredentials'),
    subscribe: rec('subscribe'),
    unsubscribe: rec('unsubscribe'),
    publish: rec('publish'),
    subscribeChannel: rec('subscribeChannel'),
    subscribeUserChannel: rec('subscribeUserChannel'),
    subscribeUserChannelByToken: rec('subscribeUserChannelByToken'),
    unsubscribeUserChannel: rec('unsubscribeUserChannel'),
    unsusbcribeUserChannelByToken: rec('unsusbcribeUserChannelByToken'),
    subscribeRoom: rec('subscribeRoom'),
    unsubscribeRoom: rec('unsubscribeRoom'),
    publishTyping: rec('publishTyping'),
    publishPresence: rec('publishPresence'),
    subscribeUserPresence: rec('subscribeUserPresence'),
    unsubscribeUserPresence: rec('unsubscribeUserPresence'),
  }
}

const fastOpts = (gw) => ({
  url: 'wss://gw.example.com',
  WebSocket: gw.WebSocket,
  reconnectStepsMs: [5, 5, 5],
  firstReconnectSpreadMs: 5,
  reconnectSyncJitterMs: 0,
  random: () => 0,
  heartbeatMs: 60000,
  timeoutMs: 500,
})

// ---------------------------------------------------------------- tests

describe('phoenix realtime: URL and selection', () => {
  it('builds the gateway socket URL from realtime_url', () => {
    expect(buildSocketUrl('wss://gw.example.com', 'tok')).to.equal(
      'wss://gw.example.com/socket/websocket?token=tok&vsn=2.0.0'
    )
    expect(buildSocketUrl('wss://gw.example.com/rt/', 'a b')).to.equal(
      'wss://gw.example.com/rt/socket/websocket?token=a%20b&vsn=2.0.0'
    )
    expect(buildSocketUrl('wss://gw.example.com/socket', 't')).to.equal(
      'wss://gw.example.com/socket/websocket?token=t&vsn=2.0.0'
    )
  })

  it('never sends a token anywhere but a clean wss:// URL', () => {
    expect(buildSocketUrl('ws://gw.example.com', 't')).to.be.null
    expect(buildSocketUrl('https://gw.example.com', 't')).to.be.null
    expect(buildSocketUrl('wss://u:p@gw.example.com', 't')).to.be.null
    expect(buildSocketUrl('wss://gw.example.com/?x=1', 't')).to.be.null
    expect(buildSocketUrl('', 't')).to.be.null
    expect(buildSocketUrl('wss://gw.example.com', '')).to.be.null
    expect(buildSocketUrl('ws://127.0.0.1:4000', 't', true)).to.equal(
      'ws://127.0.0.1:4000/socket/websocket?token=t&vsn=2.0.0'
    )
  })

  it('keeps the plain MqttAdapter for mqtt, unknown and old sdk-api configs', () => {
    const mq = fakeMqtt()
    const core = fakeCore(fakeHttp())
    expect(createRealtimeAdapter(core, mq, { transport: 'mqtt', url: '' })).to.equal(mq)
    expect(createRealtimeAdapter(core, mq, { transport: 'unknown', url: '' })).to.equal(mq)
    expect(createRealtimeAdapter(core, mq, {})).to.equal(mq)
    // both/phoenix without a usable URL: stay on MQTT
    expect(createRealtimeAdapter(core, mq, { transport: 'both', url: '' })).to.equal(mq)
    expect(createRealtimeAdapter(core, mq, { transport: 'phoenix', url: 'http://x' })).to.equal(mq)
    expect(wantsGateway('both', 'wss://gw.example.com')).to.equal(true)
    expect(createRealtimeAdapter(core, mq, { transport: 'phoenix', url: 'wss://gw.example.com' })).to.be.instanceOf(RealtimeRouter)
  })
})

describe('phoenix realtime: PhoenixAdapter', () => {
  let px
  afterEach(() => px && px.stop())

  it('connects with a fresh one-time token, joins user:me and asks for a sync', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    const seen = []
    px.on('connected', () => seen.push('connected'))
    px.on('resync', (d) => seen.push(['resync', d.reason]))
    px.start()
    await until(() => px.connected)
    expect(gw.last().url).to.equal('wss://gw.example.com/socket/websocket?token=t1&vsn=2.0.0')
    expect(gw.frames.some((f) => f[2] === 'user:me' && f[3] === 'phx_join')).to.equal(true)
    expect(seen).to.deep.equal(['connected', ['resync', 'join']])
  })

  it('reconnects with a NEW token after the server closes the socket', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    let reconnects = 0
    px.on('reconnect', () => (reconnects += 1))
    px.start()
    await until(() => px.connected)
    gw.last().serverClose(1000)
    await until(() => gw.sockets.length === 2 && px.connected)
    expect(gw.sockets.map((s) => new URL(s.url).searchParams.get('token'))).to.deep.equal(['t1', 't2'])
    expect(reconnects).to.equal(1)
  })

  it('keeps retrying (fresh token each time) while the gateway refuses', async () => {
    let refusals = 2
    const gw = fakeGateway({ refuse: () => refusals-- > 0 })
    const http = fakeHttp()
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    const tokens = gw.sockets.map((s) => new URL(s.url).searchParams.get('token'))
    expect(tokens).to.deep.equal(['t1', 't2', 't3'])
  })

  it('reports `unavailable` when sdk-api says the app is not on the gateway', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ tokenStatus: () => 404 })
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    let unavailable = 0
    px.on('unavailable', () => (unavailable += 1))
    px.start()
    await until(() => unavailable >= 1)
    expect(gw.sockets.length).to.equal(0)
  })

  it('emits the same events as MqttAdapter for gateway pushes', async () => {
    const gw = fakeGateway()
    const core = fakeCore(fakeHttp())
    // MqttAdapter's typing side effect compares ids with ===; same here
    core.selected.id = '42'
    px = new PhoenixAdapter(core, fastOpts(gw))
    const got = []
    ;['new-message', 'message:updated', 'message-delivered', 'message-read', 'typing', 'room-typing', 'comment-deleted'].forEach((n) =>
      px.on(n, (d) => got.push([n, d]))
    )
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'))
    const join = gw.frames.find((f) => f[2] === 'room:42' && f[3] === 'phx_join')
    expect(join[4]).to.deep.equal({ token: 'rt-42' })

    const ws = gw.last()
    ws.push('user:me', 'message', { payload: JSON.stringify({ id: 7, unique_temp_id: 'u7', message: 'hi' }), ts: 1 })
    ws.push('user:me', 'message_updated', { payload: JSON.stringify({ id: 7, message: 'hi!' }) })
    ws.push('user:me', 'notification', {
      payload: JSON.stringify({ payload: { data: { deleted_messages: [{ room_id: 42, message_unique_ids: ['u7'] }] } } }),
    })
    ws.push('room:42', 'delivered', { room_id: 42, user: 'cust@example.com', payload: '7:u7' })
    ws.push('room:42', 'read', { room_id: 42, user: 'cust@example.com', payload: '7:u7' })
    ws.push('room:42', 'typing', { room_id: 42, user: 'cust@example.com', payload: '1' })
    ws.push('room:42', 'typing', { room_id: 42, user: 'agent@example.com', payload: '1' }) // own: ignored
    ws.push('room:42', 'room_typing', { room_id: 42, payload: JSON.stringify({ status: 'typing_on', sender_id: 'bot', text: 'x' }) })
    await tick(5)

    expect(got).to.deep.equal([
      ['new-message', { id: 7, unique_temp_id: 'u7', message: 'hi' }],
      ['message:updated', { id: 7, message: 'hi!' }],
      ['comment-deleted', { roomId: 42, commentUniqueIds: ['u7'], isForEveryone: true, isHard: true }],
      ['message-delivered', { commentId: 7, commentUniqueId: 'u7', userId: 'cust@example.com' }],
      ['message-read', { commentId: 7, commentUniqueId: 'u7', userId: 'cust@example.com' }],
      ['typing', { message: '1', userId: 'cust@example.com', roomId: '42' }],
      ['room-typing', { status: 'typing_on', sender_id: 'bot', text: 'x', room_id: '42' }],
    ])
    expect(core.isTypingStatus).to.equal('Cust is typing ...')
  })

  it('does not retry a room the user may not join, and stops on room_left', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ roomStatus: (room) => (room === '9' ? 400 : 200) })
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(9)
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'))
    await tick(30)
    expect(http.calls.filter((c) => c.includes('room_id=9')).length).to.equal(1)
    expect(px.rooms.has('9')).to.equal(false)

    gw.last().push('room:42', 'room_left', { room_id: 42 })
    gw.last().push('room:42', 'phx_close', {})
    await tick(30)
    expect(px.rooms.has('42')).to.equal(false)
    expect(http.calls.filter((c) => c.includes('room_id=42')).length).to.equal(1)
  })

  it('rejoins its rooms with fresh room tokens after a reconnect', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'))
    gw.last().serverClose()
    await until(() => gw.sockets.length === 2 && px.socket.isJoined('room:42'))
    expect(http.calls.filter((c) => c.includes('room_id=42')).length).to.equal(2)
  })

  it('publishes typing on the room channel', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.publishTyping(42, 1) // not joined yet: dropped
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'))
    px.publishTyping(42, 1)
    px.publishTyping(42, 0)
    await tick(5)
    const typing = gw.frames.filter((f) => f[3] === 'typing').map((f) => [f[2], f[4]])
    expect(typing).to.deep.equal([
      ['room:42', { status: 1 }],
      ['room:42', { status: 0 }],
    ])
  })

  it('closes a socket whose heartbeat gets no reply', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), { ...fastOpts(gw), heartbeatMs: 10 })
    px.start()
    await until(() => px.connected)
    const first = gw.last()
    first.send = function (raw) {
      this.sent.push(JSON.parse(raw)) // swallow: no replies at all
    }
    await until(() => gw.sockets.length >= 2, 2000)
    expect(first.readyState).to.equal(3)
  })

  it('stays stopped after stop()', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.stop()
    await tick(30)
    expect(gw.sockets.length).to.equal(1)
    expect(px.connected).to.equal(false)
  })
})

describe('phoenix realtime: RealtimeRouter', () => {
  let router
  afterEach(() => router && router.px.stop())

  const make = (transport, http = fakeHttp()) => {
    const gw = fakeGateway()
    const mq = fakeMqtt()
    const core = fakeCore(http)
    router = new RealtimeRouter(core, mq, { transport, ...fastOpts(gw), transportChangeJitterMs: 0 })
    return { gw, mq, core, http }
  }

  it('both: MQTT as today, gateway beside it, each event delivered once', async () => {
    const { gw, mq } = make('both')
    const got = []
    router.on('new-message', (m) => got.push(m.id))
    router.on('message-read', (m) => got.push(`read:${m.commentId}`))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    expect(mq.calls.map((c) => c[0])).to.include('subscribeUserChannel')

    mq.emit('new-message', { id: 1, unique_temp_id: 'a' })
    gw.last().push('user:me', 'message', { payload: JSON.stringify({ id: 1, unique_temp_id: 'a' }) })
    gw.last().push('user:me', 'message', { payload: JSON.stringify({ id: 2, unique_temp_id: 'b' }) })
    mq.emit('new-message', { id: 2, unique_temp_id: 'b' })
    mq.emit('message-read', { commentId: 1, commentUniqueId: 'a', userId: 'c' })
    router.subscribeRoom(42)
    await until(() => router.px.socket.isJoined('room:42'))
    gw.last().push('room:42', 'read', { room_id: 42, user: 'c', payload: '1:a' })
    await tick(5)
    expect(got).to.deep.equal([1, 2, 'read:1'])
  })

  it('both: typing goes out on both transports; presence stays on MQTT', async () => {
    const { gw, mq } = make('both')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeTyping()
    await until(() => router.px.socket.isJoined('room:42'))
    router.publishTyping(1)
    router.publishPresence('agent@example.com', true)
    await tick(5)
    expect(mq.calls.find((c) => c[0] === 'publishTyping')).to.deep.equal(['publishTyping', 1])
    expect(gw.frames.filter((f) => f[3] === 'typing').map((f) => f[4])).to.deep.equal([{ status: 1 }])
    expect(mq.calls.find((c) => c[0] === 'publishPresence')).to.deep.equal(['publishPresence', 'agent@example.com', true])
  })

  it('phoenix: MQTT events are ignored, presence is a no-op, connected follows the gateway', async () => {
    const { gw, mq } = make('phoenix')
    mq.connected = true
    expect(router.connected).to.equal(false)
    const got = []
    router.on('new-message', (m) => got.push(m.id))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    expect(router.connected).to.equal(true)
    mq.emit('new-message', { id: 1 })
    gw.last().push('user:me', 'message', { payload: JSON.stringify({ id: 2 }) })
    router.publishPresence('agent@example.com', true)
    router.subscribeUserPresence('x')
    router.publishTyping(0)
    await tick(5)
    expect(got).to.deep.equal([2])
    const names = mq.calls.map((c) => c[0])
    expect(names).to.not.include('publishPresence')
    expect(names).to.not.include('subscribeUserPresence')
    expect(names).to.not.include('publishTyping')
  })

  it('a gateway (re)join triggers a sync', async () => {
    const { gw, core } = make('phoenix')
    router.subscribeUserChannel()
    await until(() => router.px.connected && core.synced === 1)
    gw.last().serverClose()
    await until(() => core.synced === 2)
  })

  it('resync from the gateway waits at most jitter_ms (at least 1 s), then syncs', async () => {
    const { gw, core } = make('phoenix')
    router.random = () => 1
    router.subscribeUserChannel()
    await until(() => core.synced === 1)
    gw.last().push('user:me', 'resync', { payload: JSON.stringify({ reason: 'feed_reconnect', jitter_ms: 20 }) })
    await tick(300)
    expect(core.synced).to.equal(1) // jitter_ms below 1 s is raised to 1 s
    await until(() => core.synced === 2, 2000)
  })

  it('token refresh reconnects the gateway with a fresh socket token', async () => {
    const { gw, mq } = make('both')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.unsusbcribeUserChannelByToken('old')
    router.subscribeUserChannelByToken('new')
    await until(() => gw.sockets.length === 2 && router.px.connected)
    expect(new URL(gw.last().url).searchParams.get('token')).to.equal('t2')
    expect(mq.calls.find((c) => c[0] === 'subscribeUserChannelByToken')).to.deep.equal(['subscribeUserChannelByToken', 'new'])
  })

  it('transport_changed to mqtt: re-reads the config, stops the gateway, MQTT carries on', async () => {
    const http = fakeHttp({ config: { realtime_transport: 'mqtt', realtime_url: '', broker_url: 'wss://broker.example.com:1886/mqtt', enable_realtime: true } })
    const { gw, mq } = make('both', http)
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'mqtt', previous: 'both', realtime_url: '' }) })
    await until(() => router.mode === 'mqtt')
    await tick(10)
    expect(router.px.connected).to.equal(false)
    expect(http.calls).to.include('api/v2/sdk/config')
    expect(mq.calls.map((c) => c[0])).to.not.include('closeConnection')
  })

  it('phoenix -> both: MQTT reconnects to the real broker from the config', async () => {
    const http = fakeHttp({ config: { realtime_transport: 'both', realtime_url: 'wss://gw.example.com', broker_url: 'broker.example.com', enable_realtime: true } })
    const { gw, mq, core } = make('phoenix', http)
    core.mqttURL = 'wss://realtime-disabled.invalid:1886/mqtt'
    mq.connected = false
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'both' }) })
    await until(() => router.mode === 'both')
    expect(core.mqttURL).to.equal('wss://broker.example.com:1886/mqtt')
    const names = mq.calls.map((c) => c[0])
    expect(names).to.include('openConnection')
    expect(names).to.include('subscribeUserChannel')
    expect(names).to.include('subscribeRoom')
    expect(router.px.connected).to.equal(true)
  })

  it('both -> phoenix: MQTT is closed, the gateway keeps going', async () => {
    const http = fakeHttp({ config: { realtime_transport: 'phoenix', realtime_url: 'wss://gw.example.com', broker_url: 'realtime-disabled.invalid', enable_realtime: false } })
    const { gw, mq } = make('both', http)
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'phoenix' }) })
    await until(() => router.mode === 'phoenix')
    await tick(5)
    expect(mq.calls.map((c) => c[0])).to.include('closeConnection')
    expect(router.px.connected).to.equal(true)
  })

  it('the token endpoint saying "not phoenix" moves the tab back to MQTT', async () => {
    let status = 200
    const http = fakeHttp({ tokenStatus: () => status, config: { realtime_transport: 'mqtt', broker_url: 'wss://broker.example.com:1886/mqtt', enable_realtime: true } })
    const { gw } = make('both', http)
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    status = 404
    gw.last().serverClose()
    await until(() => router.mode === 'mqtt')
    expect(router.px.wanted).to.equal(false)
  })

  it('logout stops the gateway', async () => {
    const { gw, mq } = make('both')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.disconnect()
    await tick(20)
    expect(router.px.connected).to.equal(false)
    expect(gw.sockets.length).to.equal(1)
    expect(mq.calls.map((c) => c[0])).to.include('disconnect')
  })

  it('custom events keep using the MQTT client', () => {
    const { mq } = make('both')
    expect(router.mqtt).to.equal(mq.mqtt)
    router.subscribe('r/1/1/e')
    expect(mq.calls.find((c) => c[0] === 'subscribe')).to.deep.equal(['subscribe', 'r/1/1/e'])
  })
})

describe('phoenix realtime: hardening (attacker pass findings)', () => {
  let px, router
  afterEach(() => {
    if (px) px.stop()
    if (router) router.px.stop()
    px = router = null
  })

  it('#1 a 429 / 403 / 5xx room token answer is retried, only a membership refusal (400) is final', async () => {
    const gw = fakeGateway()
    let busy = 2
    const http = fakeHttp({ roomStatus: (room) => (room === '9' ? 400 : room === '42' && busy-- > 0 ? 429 : 200) })
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(9)
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'), 2000)
    expect(px.rooms.has('42')).to.equal(true)
    expect(http.calls.filter((c) => c.includes('room_id=42')).length).to.equal(3)
    expect(px.rooms.has('9')).to.equal(false)
    expect(px.roomRetry.has('9')).to.equal(false) // #9: no entry left behind
  })

  it('#1 room tokens are fetched one at a time', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    let inFlight = 0
    let maxInFlight = 0
    const get = http.get
    http.get = async (path) => {
      if (!path.includes('room_id=')) return get(path)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await tick(3)
      try {
        return await get(path)
      } finally {
        inFlight -= 1
      }
    }
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    ;[1, 2, 3, 4, 5].forEach((r) => px.subscribeRoom(r))
    px.start()
    await until(() => [1, 2, 3, 4, 5].every((r) => px.socket.isJoined(`room:${r}`)), 2000)
    expect(maxInFlight).to.equal(1)
  })

  it('#2 a user channel that keeps crashing reconnects WITH backoff', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), { ...fastOpts(gw), stableMs: 60000 })
    px.start()
    await until(() => px.connected)
    for (let i = 1; i <= 3; i += 1) {
      gw.last().push('user:me', 'phx_error', {})
      await until(() => gw.sockets.length === i + 1 && px.connected)
    }
    // the backoff kept growing: it only resets after stableMs of health
    expect(px.attempt).to.equal(3)
  })

  it('#4 after a live socket closes, the first reconnect is spread', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), { ...fastOpts(gw), firstReconnectSpreadMs: 150, random: () => 1 })
    px.start()
    await until(() => px.connected)
    const t0 = Date.now()
    gw.last().serverClose()
    await until(() => gw.sockets.length === 2 && px.connected, 2000)
    expect(Date.now() - t0).to.be.at.least(140)
  })

  const makeRouter = (transport, http) => {
    const gw = fakeGateway()
    const mq = fakeMqtt()
    const core = fakeCore(http)
    router = new RealtimeRouter(core, mq, { transport, ...fastOpts(gw), transportChangeJitterMs: 0, configRetryMs: [5, 5, 5] })
    return { gw, mq, core }
  }

  it('#3 a transport_changed event cannot steer the URL or transport; only /sdk/config does', async () => {
    let cfg = new Error('config down')
    const http = fakeHttp({ config: () => cfg })
    const { gw, mq } = makeRouter('both', http)
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'phoenix', realtime_url: 'wss://evil.example.net' }) })
    await until(() => http.calls.filter((c) => c === 'api/v2/sdk/config').length >= 2)
    expect(router.mode).to.equal('both')
    expect(router.px.url).to.equal('wss://gw.example.com')
    expect(mq.calls.map((c) => c[0])).to.not.include('closeConnection')
    cfg = { realtime_transport: 'phoenix', realtime_url: 'wss://gw.example.com', enable_realtime: false }
    await until(() => router.mode === 'phoenix', 2000)
    expect(router.px.url).to.equal('wss://gw.example.com')
  })

  it('#6 dedup keys on the server id per room; edits and typing repeats are not dropped', async () => {
    const { gw, mq } = makeRouter('both', fakeHttp())
    const got = []
    router.on('new-message', (m) => got.push(`m:${m.room_id}:${m.id}`))
    router.on('message:updated', (m) => got.push(`u:${m.id}:${m.extras && m.extras.v}`))
    router.on('typing', (t) => got.push(`t:${t.message}`))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    mq.emit('new-message', { id: 1, room_id: 5, unique_temp_id: 'same' })
    mq.emit('new-message', { id: 2, room_id: 6, unique_temp_id: 'same' }) // other message, same caller id
    mq.emit('new-message', { id: 1, room_id: 5, unique_temp_id: 'same' }) // duplicate
    mq.emit('message:updated', { id: 1, message: 'x', extras: { v: 1 } })
    mq.emit('message:updated', { id: 1, message: 'x', extras: { v: 2 } }) // extras-only edit
    mq.emit('typing', { roomId: '42', userId: 'c', message: '1' })
    await tick(320)
    mq.emit('typing', { roomId: '42', userId: 'c', message: '0' })
    await tick(320)
    mq.emit('typing', { roomId: '42', userId: 'c', message: '1' })
    await tick(5)
    expect(got).to.deep.equal(['m:5:1', 'm:6:2', 'u:1:1', 'u:1:2', 't:1', 't:0', 't:1'])
  })

  it('#7 after a token refresh the socket token is asked with the NEW user token', async () => {
    const http = fakeHttp()
    const { gw } = makeRouter('both', http)
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    // what core does: onTokenRefreshed (this) runs before HTTPAdapter.setToken
    router.unsusbcribeUserChannelByToken('old')
    router.subscribeUserChannelByToken('new')
    http.token = 'new'
    await until(() => gw.sockets.length === 2 && router.px.connected)
    const idx = http.calls.lastIndexOf('api/v2/sdk/realtime_token')
    expect(http.tokensSeen[idx]).to.equal('new')
  })

  it('#8 logout cancels pending transport moves and forgets rooms', async () => {
    const http = fakeHttp({ config: { realtime_transport: 'mqtt', broker_url: 'wss://b.example.com:1886/mqtt', enable_realtime: true } })
    const gw = fakeGateway()
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(http), mq, { transport: 'phoenix', ...fastOpts(gw), random: () => 1, transportChangeJitterMs: 50 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeTyping()
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'mqtt' }) })
    await tick(5)
    router.disconnect()
    await tick(80)
    expect(router.mode).to.equal('phoenix')
    expect(mq.calls.map((c) => c[0])).to.not.include('openConnection')
    expect(router.px.rooms.size).to.equal(0)
    expect(router.px.everConnected).to.equal(false)
  })
})

describe('phoenix realtime: re-check follow-ups', () => {
  let px
  afterEach(() => px && px.stop())

  it('403 (user token mid-refresh) and 404 (route table lag) retry; 404 also asks for a config re-read', async () => {
    const gw = fakeGateway()
    const answers = { '7': [403, 200], '8': [404, 200] }
    const http = fakeHttp({ roomStatus: (room) => (answers[room] && answers[room].length > 1 ? answers[room].shift() : 200) })
    px = new PhoenixAdapter(fakeCore(http), fastOpts(gw))
    let unavailable = 0
    px.on('unavailable', () => (unavailable += 1))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(7)
    px.subscribeRoom(8)
    await until(() => px.socket.isJoined('room:7') && px.socket.isJoined('room:8'), 2000)
    expect(unavailable).to.equal(1)
  })

  it('a 429 pauses the whole room queue and keeps the room first', async () => {
    const gw = fakeGateway()
    let first = true
    const order = []
    const http = fakeHttp({
      roomStatus: (room) => {
        order.push([room, Date.now()])
        if (room === '1' && first) {
          first = false
          return 429
        }
        return 200
      },
    })
    px = new PhoenixAdapter(fakeCore(http), { ...fastOpts(gw), reconnectStepsMs: [5, 100, 100], random: () => 1 })
    ;[1, 2].forEach((r) => px.subscribeRoom(r))
    px.start()
    await until(() => px.socket.isJoined('room:1') && px.socket.isJoined('room:2'), 2000)
    expect(order.map((o) => o[0])).to.deep.equal(['1', '1', '2'])
    expect(order[1][1] - order[0][1]).to.be.at.least(90)
  })

  it('a hanging room-token request times out instead of stalling the queue', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    const get = http.get
    let hung = false
    http.get = (path) => {
      if (path.includes('room_id=1') && !hung) {
        hung = true
        return new Promise(() => {}) // never answers
      }
      return get(path)
    }
    px = new PhoenixAdapter(fakeCore(http), { ...fastOpts(gw), timeoutMs: 100 })
    ;[1, 2].forEach((r) => px.subscribeRoom(r))
    px.start()
    await until(() => px.socket.isJoined('room:1') && px.socket.isJoined('room:2'), 2000)
  })

  it('stop() abandons a pump stuck on a request; the next session pumps again', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    const get = http.get
    let hang = true
    http.get = (path) => (path.includes('room_id=') && hang ? new Promise(() => {}) : get(path))
    px = new PhoenixAdapter(fakeCore(http), { ...fastOpts(gw), timeoutMs: 60000 })
    px.subscribeRoom(1)
    px.start()
    await until(() => px.connected && px.pumping)
    px.stop()
    hang = false
    px.subscribeRoom(1)
    px.start()
    await until(() => px.socket.isJoined('room:1'), 2000)
  })

  it('a deliberate reconnect (token refresh) does not raise the backoff', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), { ...fastOpts(gw), stableMs: 60000 })
    px.start()
    await until(() => px.connected)
    const before = px.attempt
    px.reconnectNow()
    await until(() => gw.sockets.length === 2 && px.connected)
    expect(px.attempt).to.equal(before)
  })

  it('room_left forgets the room completely', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'))
    gw.last().push('room:42', 'room_left', { room_id: 42 })
    await tick(5)
    expect(px.rooms.has('42')).to.equal(false)
    expect(px.roomRetry.has('42')).to.equal(false)
  })
})

describe('phoenix realtime: backport review findings (also on 2.17)', () => {
  let px
  let router
  afterEach(() => {
    if (px) px.stop()
    if (router) router.px.stop()
    px = null
    router = null
  })

  it('a hanging socket-token request times out and the adapter reconnects', async () => {
    const gw = fakeGateway()
    const http = fakeHttp()
    const get = http.get
    let hung = false
    http.get = (path) => {
      if (path.startsWith('api/v2/sdk/realtime_token') && !hung) {
        hung = true
        return new Promise(() => {}) // never answers
      }
      return get(path)
    }
    px = new PhoenixAdapter(fakeCore(http), { ...fastOpts(gw), timeoutMs: 100 })
    px.start()
    expect(await until(() => px.connected, 2000)).to.not.equal(false)
    expect(px.connected).to.equal(true)
    expect(hung).to.equal(true)
  })

  it('a hanging /sdk/config read times out instead of blocking later reloads', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'mqtt', realtime_url: '' } })
    const get = http.get
    let hung = 0
    http.get = (path) => {
      if (path === 'api/v2/sdk/config' && hung === 0) {
        hung += 1
        return new Promise(() => {})
      }
      return get(path)
    }
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(http), mq, { transport: 'both', ...fastOpts(gw), timeoutMs: 100, configRetryMs: [10, 10], transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.reloadConfig()
    await until(() => router.mode === 'mqtt', 2000)
    expect(router.mode).to.equal('mqtt')
  })

  it('closeConnection() stays closed: a pending transport move does not reopen anything', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'both', realtime_url: 'wss://gw.example.com', broker_url: 'broker.example.com', enable_realtime: true } })
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(http), mq, { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 50, random: () => 1 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'both' }) })
    await tick(5)
    await router.closeConnection()
    await tick(120)
    expect(router.mode).to.equal('phoenix')
    expect(router.px.connected).to.equal(false)
    expect(mq.calls.map((c) => c[0])).to.not.include('openConnection')
    await router.openConnection()
    await until(() => router.px.connected)
    expect(router.px.connected).to.equal(true)
  })

  it('on phoenix, MQTT that comes back by itself (in-flight LB reconnect) is closed again', async () => {
    const gw = fakeGateway()
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(fakeHttp()), mq, { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    mq.emit('connected')
    await tick(5)
    expect(mq.calls.map((c) => c[0])).to.include('closeConnection')
  })
})

describe('phoenix realtime: re-check of the phoenix.2 fixes', () => {
  let router
  afterEach(() => {
    if (router) router.px.stop()
    router = null
  })

  it('closeConnection() does not outlive the session: after logout + login, transport changes apply again', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'mqtt', realtime_url: '' } })
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(http), mq, { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    await router.closeConnection()
    router.disconnect()
    router.subscribeUserChannel() // identity-token login: no connect() call
    await until(() => router.px.connected)
    expect(router.userClosed).to.equal(false)
    await router.reloadConfig()
    expect(router.mode).to.equal('mqtt')
  })

  it('openConnection() re-reads the config: a change made while closed is applied', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'phoenix', realtime_url: 'wss://gw.example.com', broker_url: 'realtime-disabled.invalid', enable_realtime: false } })
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(http), mq, { transport: 'both', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    await router.closeConnection()
    await router.openConnection()
    await until(() => router.mode === 'phoenix', 2000)
    expect(router.mode).to.equal('phoenix')
  })

  it('two reloads at once read the config once', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'both', realtime_url: 'wss://gw.example.com' } })
    router = new RealtimeRouter(fakeCore(http), fakeMqtt(), { transport: 'both', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    const before = http.calls.filter((c) => c === 'api/v2/sdk/config').length
    await Promise.all([router.reloadConfig(), router.reloadConfig()])
    expect(http.calls.filter((c) => c === 'api/v2/sdk/config').length - before).to.equal(1)
  })
})

describe('phoenix realtime: phoenix.4 (no room token for a room the user is not in)', () => {
  let router
  afterEach(() => router && router.px.stop())

  const make = (transport, room) => {
    const gw = fakeGateway()
    const http = fakeHttp()
    const mq = fakeMqtt()
    const core = fakeCore(http)
    core.selected = room
    router = new RealtimeRouter(core, mq, { transport, ...fastOpts(gw), transportChangeJitterMs: 0 })
    return { gw, mq, core, http }
  }
  const roomTokens = (http) => http.calls.filter((c) => c.startsWith('api/v2/sdk/realtime_room_token'))
  const me = { email: 'agent@example.com', username: 'Agent' }
  const cust = { email: 'cust@example.com', username: 'Cust' }

  for (const transport of ['both', 'phoenix']) {
    it(`${transport}: a participant (list) is joined on the gateway`, async () => {
      const { http } = make(transport, { id: 7, participants: [cust, me] })
      router.subscribeUserChannel()
      await until(() => router.px.connected)
      router.subscribeRoom(7)
      await until(() => router.px.socket.isJoined('room:7'))
      expect(roomTokens(http)).to.deep.equal(['api/v2/sdk/realtime_room_token?room_id=7'])
    })

    // spec §2.4: without is_participant the membership is unknown, so the
    // room is joined; the list may be partial or differ in case (review)
    it(`${transport}: without is_participant a list that misses the user still joins`, async () => {
      const { http, mq } = make(transport, { id: 7, participants: [cust, { email: 'other@example.com' }] })
      router.subscribeUserChannel()
      await until(() => router.px.connected)
      router.subscribeRoom(7)
      await until(() => router.px.socket.isJoined('room:7'))
      expect(roomTokens(http)).to.deep.equal(['api/v2/sdk/realtime_room_token?room_id=7'])
      // MQTT is unchanged: on both it still subscribes the room topics
      const mqRooms = mq.calls.filter((c) => c[0] === 'subscribeRoom')
      expect(mqRooms.length).to.equal(transport === 'both' ? 1 : 0)
    })

    it(`${transport}: is_participant=false skips the join (no room token)`, async () => {
      const { http } = make(transport, { id: 7, is_participant: false })
      router.subscribeUserChannel()
      await until(() => router.px.connected)
      router.subscribeRoom(7)
      await tick(20)
      expect(roomTokens(http)).to.deep.equal([])
    })

    it(`${transport}: is_participant=false from get_room_by_id wins over the list`, async () => {
      const { http } = make(transport, { id: 7, is_participant: false, participants: [cust, me] })
      router.subscribeUserChannel()
      await until(() => router.px.connected)
      router.subscribeRoom(7)
      await tick(20)
      expect(roomTokens(http)).to.deep.equal([])
    })

    it(`${transport}: is_participant=true joins even when the list misses the user`, async () => {
      const { http } = make(transport, { id: 7, is_participant: true, participants: [cust] })
      router.subscribeUserChannel()
      await until(() => router.px.connected)
      router.subscribeRoom(7)
      await until(() => router.px.socket.isJoined('room:7'))
      expect(roomTokens(http)).to.have.length(1)
    })

    it(`${transport}: unknown membership (no list, empty list, another room) joins as before`, async () => {
      const { http, core } = make(transport, { id: 7 })
      router.subscribeUserChannel()
      await until(() => router.px.connected)
      router.subscribeRoom(7)
      await until(() => router.px.socket.isJoined('room:7'))
      core.selected = { id: 8, participants: [] }
      router.subscribeRoom(8)
      await until(() => router.px.socket.isJoined('room:8'))
      core.selected = { id: 1, participants: [cust] } // the open room is another one
      router.subscribeRoom(9)
      await until(() => router.px.socket.isJoined('room:9'))
      expect(roomTokens(http)).to.have.length(3)
    })
  }

  it('removed mid-session: re-opening the room after removal asks no new token', async () => {
    const { http, core } = make('phoenix', { id: 7, is_participant: true, participants: [cust, me] })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeRoom(7)
    await until(() => router.px.socket.isJoined('room:7'))
    // resolved: the agent is removed; the UI leaves and re-opens the room
    router.unsubscribeRoom(7)
    core.selected = { id: 7, is_participant: false, participants: [cust] }
    router.subscribeRoom(7)
    await tick(20)
    expect(roomTokens(http)).to.have.length(1)
    expect(router.px.socket.isJoined('room:7')).to.equal(false)
  })
})

describe('phoenix realtime: phoenix.4 (logout on phoenix clears the MQTT buffers)', () => {
  it('disconnect() with no MQTT client calls clearBuffers; with a client it does not', () => {
    for (const [hasClient, want] of [[false, 1], [true, 0]]) {
      const gw = fakeGateway()
      const mq = fakeMqtt()
      mq.mqtt = hasClient ? { fake: true } : null
      let cleared = 0
      mq.clearBuffers = () => (cleared += 1)
      const r = new RealtimeRouter(fakeCore(fakeHttp()), mq, { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
      r.disconnect()
      expect(cleared).to.equal(want)
      r.px.stop()
    }
  })
})

describe('phoenix realtime: phoenix.4 (leaving phoenix loads broker credentials first)', () => {
  let router
  afterEach(() => router && router.px.stop())

  it('phoenix -> both: MQTT opens only after mqtt_config answered', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'both', realtime_url: 'wss://gw.example.com', broker_url: 'broker.example.com', enable_realtime: true } })
    const mq = fakeMqtt()
    mq.connected = false
    mq.credentials = null
    const core = fakeCore(http)
    core.enableMqttAuth = true
    core._loginGeneration = 1
    let answer
    core._loadMqttCredentials = () => new Promise((r) => (answer = r))
    router = new RealtimeRouter(core, mq, { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'both' }) })
    await until(() => router.mode === 'both')
    await tick(5)
    expect(mq.calls.map((c) => c[0])).to.not.include('openConnection')
    answer({ stale: false, changed: true })
    await tick(5)
    const names = mq.calls.map((c) => c[0])
    expect(names).to.include('openConnection')
    expect(names).to.include('subscribeUserChannel')
  })

  it('phoenix -> both: a stale answer (logged out / new login) opens nothing', async () => {
    const gw = fakeGateway()
    const http = fakeHttp({ config: { realtime_transport: 'both', realtime_url: 'wss://gw.example.com', broker_url: 'broker.example.com', enable_realtime: true } })
    const mq = fakeMqtt()
    mq.connected = false
    mq.credentials = null
    const core = fakeCore(http)
    core.enableMqttAuth = true
    core._loadMqttCredentials = async () => ({ stale: true, changed: false })
    router = new RealtimeRouter(core, mq, { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    gw.last().push('user:me', 'transport_changed', { payload: JSON.stringify({ transport: 'both' }) })
    await until(() => router.mode === 'both')
    await tick(10)
    expect(mq.calls.map((c) => c[0])).to.not.include('openConnection')
  })
})

describe('phoenix realtime: the online dot (presence:<email>, phoenix.5)', () => {
  let router
  afterEach(() => router && router.px.stop())

  const make = (transport, joinReply) => {
    const http = fakeHttp()
    const gw = fakeGateway(joinReply ? { joinReply } : {})
    const mq = fakeMqtt()
    const core = fakeCore(http)
    router = new RealtimeRouter(core, mq, { transport, ...fastOpts(gw), transportChangeJitterMs: 0 })
    return { gw, mq, core, http }
  }
  const presenceJoins = (gw) =>
    gw.frames.filter((f) => f[3] === 'phx_join' && String(f[2]).startsWith('presence:')).map((f) => f[2])

  it('phoenix: joins presence:<email> and maps it to the MQTT "x:<ms>" message', async () => {
    const { gw, mq } = make('phoenix')
    const got = []
    router.on('presence', (p) => got.push(p))
    router.subscribeUserPresence('cust@example.com') // before the socket: waits
    router.subscribeUserChannel()
    await until(() => router.px.socket.isJoined('presence:cust@example.com'))
    gw.last().push('presence:cust@example.com', 'presence', { user: 'cust@example.com', online: true, ts: 1764750000123 })
    gw.last().push('presence:cust@example.com', 'presence', { user: 'cust@example.com', online: false, ts: 1764750009000 })
    await tick(5)
    expect(got).to.deep.equal([
      { message: '1:1764750000123', userId: 'cust@example.com' },
      { message: '0:1764750009000', userId: 'cust@example.com' },
    ])
    // nothing is published for presence on the gateway, nothing on MQTT
    router.publishPresence('agent@example.com', true)
    await tick(5)
    expect(gw.frames.filter((f) => String(f[2]).startsWith('presence:') && f[3] !== 'phx_join')).to.deep.equal([])
    expect(mq.calls.map((c) => c[0])).to.not.include('subscribeUserPresence')
    expect(mq.calls.map((c) => c[0])).to.not.include('publishPresence')
  })

  it('the parsed message works with the core presence handler (split on ":")', async () => {
    const { gw } = make('phoenix')
    let seen
    router.on('presence', ({ message }) => (seen = message.split(':')))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeUserPresence('cust@example.com')
    await until(() => router.px.socket.isJoined('presence:cust@example.com'))
    gw.last().push('presence:cust@example.com', 'presence', { online: true, ts: 1764750000123 })
    await until(() => seen != null)
    expect(seen[0]).to.equal('1')
    expect(Number(seen[1].substring(0, 13))).to.equal(1764750000123)
  })

  it('an event for an email that is not watched (or after unsubscribe) is dropped', async () => {
    const { gw } = make('phoenix')
    const got = []
    router.on('presence', (p) => got.push(p))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeUserPresence('cust@example.com')
    await until(() => router.px.socket.isJoined('presence:cust@example.com'))
    router.unsubscribeUserPresence('cust@example.com')
    gw.last().push('presence:cust@example.com', 'presence', { online: true, ts: 1 })
    gw.last().push('presence:other@example.com', 'presence', { online: true, ts: 1 })
    await tick(5)
    expect(got).to.deep.equal([])
    expect(gw.frames.some((f) => f[2] === 'presence:cust@example.com' && f[3] === 'phx_leave')).to.equal(true)
  })

  it('joins go out one at a time and are joined again after a reconnect', async () => {
    const { gw } = make('phoenix')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    ;['a@x.test', 'b@x.test', 'c@x.test'].forEach((e) => router.subscribeUserPresence(e))
    await until(() => ['a@x.test', 'b@x.test', 'c@x.test'].every((e) => router.px.socket.isJoined(`presence:${e}`)))
    // one at a time: each join frame was sent after the previous reply
    const joins = gw.sockets[0].sent.filter((f) => f[3] === 'phx_join' && String(f[2]).startsWith('presence:'))
    expect(joins.map((f) => f[2])).to.deep.equal(['presence:a@x.test', 'presence:b@x.test', 'presence:c@x.test'])
    gw.last().serverClose()
    await until(() => gw.sockets.length === 2 && router.px.socket.isJoined('presence:c@x.test'))
    expect(presenceJoins(gw).length).to.equal(6)
  })

  it('presence_disabled (gateway phase 1): no retry on this socket, the dot stays grey', async () => {
    const { gw } = make('phoenix', (topic) =>
      String(topic).startsWith('presence:')
        ? { status: 'error', response: { reason: 'presence_disabled' } }
        : { status: 'ok', response: {} }
    )
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeUserPresence('a@x.test')
    router.subscribeUserPresence('b@x.test')
    await tick(40)
    // the first refusal stops the rest: one join, no retries
    expect(presenceJoins(gw)).to.deep.equal(['presence:a@x.test'])
    expect(router.px.watched.has('a@x.test')).to.equal(true) // kept for the next socket
  })

  it('bad_user is final for that email only', async () => {
    const { gw } = make('phoenix', (topic) =>
      topic === 'presence:bad'
        ? { status: 'error', response: { reason: 'bad_user' } }
        : { status: 'ok', response: {} }
    )
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeUserPresence('bad')
    router.subscribeUserPresence('ok@x.test')
    await until(() => router.px.socket.isJoined('presence:ok@x.test'))
    await tick(30)
    expect(presenceJoins(gw).filter((t) => t === 'presence:bad').length).to.equal(1)
    expect(router.px.watched.has('bad')).to.equal(false)
  })

  it('a failing presence join backs off along the step table per email, reset on success', async () => {
    make('phoenix')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    const px = router.px
    px.steps = [100, 200, 400, 800]
    px.random = () => 1 // delay = step
    px.watched.add('a@x.test')
    const delays = []
    const realSetTimeout = global.setTimeout
    global.setTimeout = (fn, ms) => {
      delays.push(ms)
      return 0
    }
    try {
      for (let i = 0; i < 5; i++) {
        px._retryPresence('a@x.test')
        px.presenceRetry.delete('a@x.test') // as if the timer had fired and the join failed again
      }
    } finally {
      global.setTimeout = realSetTimeout
    }
    expect(delays).to.deep.equal([200, 400, 800, 800, 800])
    // a successful join resets the count
    px.watched.delete('a@x.test')
    router.subscribeUserPresence('a@x.test')
    await until(() => px.socket.isJoined('presence:a@x.test'))
    expect(px.presenceAttempts.has('a@x.test')).to.equal(false)
  })

  it('mqtt and both: presence stays on MQTT u/<id>/s, the gateway is never asked', async () => {
    for (const mode of ['mqtt', 'both']) {
      const { gw, mq } = make(mode)
      router.subscribeUserChannel()
      if (mode === 'both') await until(() => router.px.connected)
      router.subscribeUserPresence('cust@example.com')
      router.unsubscribeUserPresence('cust@example.com')
      await tick(5)
      expect(mq.calls.filter((c) => /UserPresence$/.test(c[0]))).to.deep.equal([
        ['subscribeUserPresence', 'cust@example.com'],
        ['unsubscribeUserPresence', 'cust@example.com'],
      ])
      expect(presenceJoins(gw)).to.deep.equal([])
      router.px.stop()
    }
  })

  it('a move both -> phoenix takes the watched users along, and back', async () => {
    const { gw, mq, http } = make('both')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeUserPresence('cust@example.com')
    router.applyTransport('phoenix', 'wss://gw.example.com', { enable_realtime: false })
    await until(() => router.px.socket.isJoined('presence:cust@example.com'))
    expect(mq.calls.filter((c) => /UserPresence$/.test(c[0])).map((c) => c[0])).to.deep.equal([
      'subscribeUserPresence',
      'unsubscribeUserPresence',
    ])
    router.applyTransport('both', 'wss://gw.example.com', { enable_realtime: true, broker_url: 'b.example' })
    await tick(5)
    expect(router.px.watched.has('cust@example.com')).to.equal(false)
    expect(mq.calls.filter((c) => c[0] === 'subscribeUserPresence').length).to.equal(2)
    void http
  })

  it('logout forgets the watched users', async () => {
    make('phoenix')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeUserPresence('cust@example.com')
    router.disconnect()
    expect(router.presenceWatch.size).to.equal(0)
    expect(router.px.watched.size).to.equal(0)
  })
})
