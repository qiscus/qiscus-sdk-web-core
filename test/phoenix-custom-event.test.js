import { expect } from 'chai'
import mitt from 'mitt'
import PhoenixAdapter, { parseCustomEventPayload } from '../src/lib/adapters/phoenix'
import { RealtimeRouter } from '../src/lib/adapters/realtime'

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 1500) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await tick(2)
  }
  throw new Error('condition not met')
}

function fakeGateway({ customEventReply = () => ({ status: 'ok', response: {} }) } = {}) {
  const gw = { sockets: [], frames: [] }
  class FakeWS {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      gw.sockets.push(this)
      setTimeout(() => {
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
        setTimeout(() => this.serve([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]), 0)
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
  }
  gw.WebSocket = FakeWS
  gw.last = () => gw.sockets[gw.sockets.length - 1]
  gw.customFrames = () => gw.frames.filter((f) => f[3] === 'custom_event')
  gw.leaveFrames = () => gw.frames.filter((f) => f[3] === 'phx_leave')
  return gw
}

function fakeHttp() {
  const http = { calls: [], n: 0 }
  http.get = async (path) => {
    http.calls.push(path)
    if (path.startsWith('api/v2/sdk/realtime_token')) {
      http.n += 1
      return { body: { results: { token: 't' + http.n, url: 'wss://gw.example.com' } } }
    }
    if (path.startsWith('api/v2/sdk/realtime_room_token')) {
      const room = path.split('room_id=')[1]
      return { body: { results: { token: 'rt-' + room, room_id: Number(room) } } }
    }
    throw new Error('unexpected ' + path)
  }
  return http
}

function fakeCore(http, opts = {}) {
  return {
    user_id: 'agent@example.com',
    userData: { token: 'user-token' },
    debugMQTTMode: opts.debug === true,
    selected: { id: 42, participants: [{ email: 'agent@example.com', username: 'Agent' }] },
    HTTPAdapter: http,
    synchronize() {},
    synchronizeEvent() {},
  }
}

function fakeMqtt() {
  const em = mitt()
  const calls = []
  const rec = (name) => (...args) => calls.push([name, ...args])
  return {
    calls,
    connected: true,
    mqtt: { fake: true, on() {} },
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

describe('phoenix custom events: PhoenixAdapter', () => {
  let px
  afterEach(() => px && px.stop())

  it('parses string, map and double-encoded payloads; rejects junk', () => {
    const want = { sender: 'a@x', data: { k: 1 } }
    expect(parseCustomEventPayload(JSON.stringify(want))).to.deep.equal(want)
    expect(parseCustomEventPayload(want)).to.deep.equal(want)
    expect(parseCustomEventPayload(JSON.stringify(JSON.stringify(want)))).to.deep.equal(want)
    expect(parseCustomEventPayload('not json')).to.equal(null)
    expect(parseCustomEventPayload(null)).to.equal(null)
    expect(parseCustomEventPayload(42)).to.equal(null)
  })

  it('publishCustomEvent pushes {data} on the joined room channel', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(42)
    await until(() => px.socket.isJoined('room:42'))
    px.publishCustomEvent(42, { playing: true })
    await tick(10)
    expect(gw.customFrames().map((f) => [f[2], f[4]])).to.deep.equal([['room:42', { data: { playing: true } }]])
  })

  it('publishCustomEvent before join: joins first, queues, flushes, then leaves', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.publishCustomEvent(7, { hello: 'world' })
    await until(() => gw.customFrames().length === 1)
    expect(gw.customFrames()[0][2]).to.equal('room:7')
    expect(gw.customFrames()[0][4]).to.deep.equal({ data: { hello: 'world' } })
    // nothing else wants room 7: the publish join is released again
    await until(() => px.socket.isJoined('room:7') === false)
    expect(gw.leaveFrames().some((f) => f[2] === 'room:7')).to.equal(true)
  })

  it('queued publish does not leave a room that chat is using', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(7)
    await until(() => px.socket.isJoined('room:7'))
    px.publishCustomEvent(7, { a: 1 })
    await tick(10)
    expect(gw.customFrames().length).to.equal(1)
    expect(px.socket.isJoined('room:7')).to.equal(true)
    expect(gw.leaveFrames().some((f) => f[2] === 'room:7')).to.equal(false)
  })

  it('refcount: event and chat sources keep the room until both leave', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.start()
    await until(() => px.connected)
    px.subscribeRoom(42)
    px.subscribeCustomEvent(42)
    await until(() => px.socket.isJoined('room:42'))
    const leaves = () => gw.leaveFrames().filter((f) => f[2] === 'room:42').length
    px.unsubscribeRoom(42)
    await tick(10)
    expect(px.socket.isJoined('room:42')).to.equal(true)
    expect(leaves()).to.equal(0)
    px.subscribeRoom(42)
    px.unsubscribeCustomEvent(42)
    await tick(10)
    expect(px.socket.isJoined('room:42')).to.equal(true)
    expect(leaves()).to.equal(0)
    px.unsubscribeRoom(42)
    await until(() => px.socket.isJoined('room:42') === false)
    expect(leaves()).to.equal(1)
  })

  it('incoming custom_event (string and map payloads) emits custom-event with sender/data', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    const got = []
    px.on('custom-event', (d) => got.push(d))
    px.start()
    await until(() => px.connected)
    px.subscribeCustomEvent(42)
    await until(() => px.socket.isJoined('room:42'))
    gw.last().push('room:42', 'custom_event', {
      room_id: 42,
      payload: JSON.stringify({ sender: 'cust@example.com', data: { track: 'a' } }),
      ts: 1,
    })
    gw.last().push('room:42', 'custom_event', {
      room_id: 42,
      payload: { sender: 'bot@example.com', data: { track: 'b' } },
      ts: 2,
    })
    gw.last().push('room:42', 'custom_event', { room_id: 42, payload: 'garbage', ts: 3 })
    await tick(10)
    expect(got).to.deep.equal([
      { roomId: '42', sender: 'cust@example.com', data: { track: 'a' } },
      { roomId: '42', sender: 'bot@example.com', data: { track: 'b' } },
    ])
  })

  it('gateway error replies (rate_limited) are logged, not swallowed silently', async () => {
    const gw = fakeGateway({
      customEventReply: () => ({ status: 'error', response: { reason: 'rate_limited' } }),
    })
    const core = fakeCore(fakeHttp(), { debug: true })
    px = new PhoenixAdapter(core, fastOpts(gw))
    const logged = []
    const origLog = console.log
    console.log = (...args) => logged.push(args.join(' '))
    try {
      px.start()
      await until(() => px.connected)
      px.subscribeRoom(42)
      await until(() => px.socket.isJoined('room:42'))
      px.publishCustomEvent(42, { too: 'fast' })
      await until(() => logged.some((l) => l.includes('rate_limited')))
    } finally {
      console.log = origLog
    }
    expect(logged.some((l) => l.includes('custom_event rejected'))).to.equal(true)
  })
})

describe('phoenix custom events: RealtimeRouter', () => {
  let router
  afterEach(() => router && router.px.stop())

  const make = (transport) => {
    const gw = fakeGateway()
    const mq = fakeMqtt()
    const core = fakeCore(fakeHttp())
    router = new RealtimeRouter(core, mq, { transport, ...fastOpts(gw), transportChangeJitterMs: 0 })
    return { gw, mq, core }
  }

  it('both: publishCustomEvent goes to MQTT verbatim and to the gateway as {data}', async () => {
    const { gw, mq } = make('both')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.px.subscribeRoom(42)
    await until(() => router.px.socket.isJoined('room:42'))
    router.publishCustomEvent('42', { sender: 'agent@example.com', data: { playing: true } })
    await tick(10)
    expect(mq.calls.find((c) => c[0] === 'publish')).to.deep.equal([
      'publish',
      'r/42/42/e',
      JSON.stringify({ sender: 'agent@example.com', data: { playing: true } }),
    ])
    expect(gw.customFrames().map((f) => f[4])).to.deep.equal([{ data: { playing: true } }])
  })

  it('both: subscribeCustomEvent subscribes the MQTT topic and joins the gateway room', async () => {
    const { gw, mq } = make('both')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeCustomEvent('42')
    await until(() => router.px.socket.isJoined('room:42'))
    expect(mq.calls.filter((c) => c[0] === 'subscribe')).to.deep.equal([['subscribe', 'r/42/42/e']])
    router.unsubscribeCustomEvent('42')
    await until(() => router.px.socket.isJoined('room:42') === false)
    expect(mq.calls.filter((c) => c[0] === 'unsubscribe')).to.deep.equal([['unsubscribe', 'r/42/42/e']])
  })

  it('phoenix: publish/subscribe stay off MQTT entirely', async () => {
    const { gw, mq } = make('phoenix')
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeCustomEvent('42')
    await until(() => router.px.socket.isJoined('room:42'))
    router.publishCustomEvent('42', { sender: 'agent@example.com', data: { x: 1 } })
    await tick(10)
    const names = mq.calls.map((c) => c[0])
    expect(names).to.not.include('publish')
    expect(names).to.not.include('subscribe')
    expect(gw.customFrames().map((f) => f[4])).to.deep.equal([{ data: { x: 1 } }])
  })

  it('gateway custom_event is forwarded on the router as custom-event', async () => {
    const { gw } = make('phoenix')
    const got = []
    router.on('custom-event', (d) => got.push(d))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeCustomEvent('42')
    await until(() => router.px.socket.isJoined('room:42'))
    gw.last().push('room:42', 'custom_event', {
      room_id: 42,
      payload: JSON.stringify({ sender: 'cust@example.com', data: { track: 'a' } }),
      ts: 1,
    })
    await tick(10)
    expect(got).to.deep.equal([{ roomId: '42', sender: 'cust@example.com', data: { track: 'a' } }])
  })
})

describe('phoenix custom events: review fixes', () => {
  let px
  let router
  afterEach(() => {
    if (px) px.stop()
    if (router) router.px.stop()
    px = null
    router = null
  })

  it('queued item past its TTL is dropped (and logged), not sent', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp(), { debug: true }), fastOpts(gw))
    px.customEventTtlMs = -1
    const logged = []
    const origLog = console.log
    console.log = (...args) => logged.push(args.join(' '))
    try {
      px.start()
      await until(() => px.connected)
      px.publishCustomEvent(7, { old: true })
      await until(() => px.socket.isJoined('room:7') === false && px.customEventQueue.size === 0 && gw.frames.some((f) => f[2] === 'room:7'))
    } finally {
      console.log = origLog
    }
    expect(gw.customFrames()).to.have.length(0)
    expect(logged.some((l) => l.includes('custom_event expired'))).to.equal(true)
  })

  it('queue is capped at 10 per room (oldest dropped)', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.customEventGapMs = 1
    px.start()
    await until(() => px.connected)
    for (let i = 0; i < 15; i += 1) px.publishCustomEvent(7, { n: i })
    expect(px.customEventQueue.get('7')).to.have.length(10)
    await until(() => gw.customFrames().length === 10)
    await tick(30)
    expect(gw.customFrames().map((f) => f[4].data.n)).to.deep.equal([5, 6, 7, 8, 9, 10, 11, 12, 13, 14])
  })

  it('queued items are flushed with a gap, not in one burst', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.customEventGapMs = 80
    px.start()
    await until(() => px.connected)
    for (let i = 0; i < 3; i += 1) px.publishCustomEvent(7, { n: i })
    await until(() => gw.customFrames().length >= 1)
    await tick(20)
    expect(gw.customFrames()).to.have.length(1)
    await until(() => gw.customFrames().length === 3, 1000)
  })

  it('stop() clears the queue and lets go of every publish hold', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    px.subscribeRoom(8)
    px.publishCustomEvent(7, { a: 1 }) // not started: queued
    px.publishCustomEvent(8, { b: 1 })
    expect(px.customEventQueue.size).to.equal(2)
    px.stop()
    expect(px.customEventQueue.size).to.equal(0)
    expect(px.customEventTimers.size).to.equal(0)
    expect(px.rooms.has('7')).to.equal(false) // only wanted by the publish
    expect(px.rooms.has('8')).to.equal(true) // chat still wants it
    expect(Array.from(px.roomSources.get('8'))).to.deep.equal(['room'])
    expect(px.roomSources.has('7')).to.equal(false)
  })

  it('room_left forgets the event source and a later subscribe joins again', async () => {
    const gw = fakeGateway()
    px = new PhoenixAdapter(fakeCore(fakeHttp()), fastOpts(gw))
    const lost = []
    px.on('custom-event-room-lost', (e) => lost.push(e))
    px.start()
    await until(() => px.connected)
    px.subscribeCustomEvent(42)
    await until(() => px.socket.isJoined('room:42'))
    const joins = () => gw.frames.filter((f) => f[2] === 'room:42' && f[3] === 'phx_join').length
    expect(joins()).to.equal(1)
    gw.last().push('room:42', 'room_left', { room_id: 42 })
    await until(() => lost.length === 1)
    expect(lost[0]).to.deep.equal({ roomId: '42' })
    expect(px.roomSources.has('42')).to.equal(false)
    // the server closes the channel after room_left
    gw.last().push('room:42', 'phx_close', {})
    await until(() => px.socket.isJoined('room:42') === false)
    px.subscribeCustomEvent(42)
    await until(() => joins() === 2)
  })

  it('both: publish on a room that is not joined is not queued (MQTT already sent it)', async () => {
    const gw = fakeGateway()
    const mq = fakeMqtt()
    router = new RealtimeRouter(fakeCore(fakeHttp()), mq, { transport: 'both', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.publishCustomEvent('55', { sender: 'a', data: { x: 1 } })
    await tick(30)
    expect(mq.calls.some((c) => c[0] === 'publish')).to.equal(true)
    expect(router.px.customEventQueue.size).to.equal(0)
    expect(router.px.roomSources.has('55')).to.equal(false)
    expect(gw.customFrames()).to.have.length(0)
  })

  it('phoenix: publish on a room that is not joined is queued and flushed', async () => {
    const gw = fakeGateway()
    router = new RealtimeRouter(fakeCore(fakeHttp()), fakeMqtt(), { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.publishCustomEvent('55', { sender: 'a', data: { x: 1 } })
    await until(() => gw.customFrames().length === 1)
  })

  it('non-participant room: gateway side is skipped, MQTT unchanged', async () => {
    const gw = fakeGateway()
    const mq = fakeMqtt()
    const core = fakeCore(fakeHttp())
    core.selected = { id: 99, is_participant: false }
    router = new RealtimeRouter(core, mq, { transport: 'both', ...fastOpts(gw), transportChangeJitterMs: 0 })
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeCustomEvent('99')
    router.publishCustomEvent('99', { sender: 'a', data: { x: 1 } })
    await tick(30)
    expect(mq.calls.filter((c) => c[0] === 'subscribe')).to.deep.equal([['subscribe', 'r/99/99/e']])
    expect(mq.calls.some((c) => c[0] === 'publish')).to.equal(true)
    expect(router.px.roomSources.has('99')).to.equal(false)
    expect(gw.frames.some((f) => f[2] === 'room:99')).to.equal(false)
  })

  it('router forwards custom-event-room-lost and drops the room from its set', async () => {
    const gw = fakeGateway()
    router = new RealtimeRouter(fakeCore(fakeHttp()), fakeMqtt(), { transport: 'phoenix', ...fastOpts(gw), transportChangeJitterMs: 0 })
    const lost = []
    router.on('custom-event-room-lost', (e) => lost.push(e))
    router.subscribeUserChannel()
    await until(() => router.px.connected)
    router.subscribeCustomEvent('42')
    await until(() => router.px.socket.isJoined('room:42'))
    gw.last().push('room:42', 'room_left', { room_id: 42 })
    await until(() => lost.length === 1)
    expect(router.customEventRooms.has('42')).to.equal(false)
  })
})
