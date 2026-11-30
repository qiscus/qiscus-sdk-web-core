// Interop e2e: the SDK's Phoenix adapter + router against REAL qismo-realtime
// nodes and Redis (the gateway's e2e harness: nodes on :4101/:4102, Redis on
// :6390, SOCKET_MAX_AGE_SECONDS=20). sdk-api is replaced by a fake HTTP
// adapter that signs tokens exactly like sdk-api (AES-256-GCM, v2).
//
//   REALTIME_TOKEN_SECRET=... REALTIME_TOKEN_AUDIENCE=qismo-e2e \
//     node -r esbuild-register test-e2e/gateway.e2e.js
import crypto from 'crypto'
import net from 'net'
import PhoenixAdapter from '../src/lib/adapters/phoenix'
import { RealtimeRouter } from '../src/lib/adapters/realtime'

const SECRET = process.env.REALTIME_TOKEN_SECRET
const AUD = process.env.REALTIME_TOKEN_AUDIENCE || ''
const REDIS_PORT = Number(process.env.REDIS_PORT || 6390)
const APP = 'e2e-sdkcore'
const results = []
const check = (name, ok) => {
  results.push(!!ok)
  console.log((ok ? 'PASS ' : 'FAIL ') + name)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(10)
  }
  return false
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
function sign(claims) {
  const key = crypto.createHmac('sha256', SECRET).update('qismo-realtime/token/v2').digest()
  const body = JSON.stringify({ v: 2, iat: Date.now(), exp: Math.floor(Date.now() / 1000) + 300, aud: AUD, ...claims })
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from('qismo-realtime:v2'))
  const ct = Buffer.concat([c.update(body), c.final()])
  return 'v2.' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')
}

function redis(...args) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(REDIS_PORT, '127.0.0.1')
    let buf = ''
    s.on('data', (d) => {
      buf += d.toString()
      if (buf.endsWith('\r\n')) {
        s.end()
        resolve(buf.trim())
      }
    })
    s.on('error', reject)
    s.write(`*${args.length}\r\n` + args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join(''))
  })
}
const publish = (topic, payload) =>
  redis('PUBLISH', 'rt:' + APP, JSON.stringify({ v: 1, app: APP, topic, payload, ts: Date.now() }))

function user(uid, port) {
  const email = `u${uid}@e2e.test`
  const userToken = `user-token-${uid}-${crypto.randomBytes(4).toString('hex')}`
  const http = {
    tokens: [],
    async get(path) {
      if (path.startsWith('api/v2/sdk/realtime_token')) {
        const t = sign({ k: 'socket', app: APP, uid, sub: email, th: sha(http.userToken) })
        http.tokens.push(t)
        return { body: { results: { token: t, url: `ws://127.0.0.1:${http.port}` } } }
      }
      if (path.startsWith('api/v2/sdk/realtime_room_token')) {
        const room = Number(path.split('room_id=')[1])
        return { body: { results: { token: sign({ k: 'room', app: APP, uid, sub: email, room }), room_id: room } } }
      }
      if (path === 'api/v2/sdk/config') return { body: { results: http.config || {} } }
      throw Object.assign(new Error('not found'), { status: 404 })
    },
  }
  http.userToken = userToken
  http.port = port
  const core = {
    user_id: email,
    userData: { token: userToken },
    debugMQTTMode: false,
    selected: { id: 777, participants: [] },
    HTTPAdapter: http,
    synced: 0,
    synchronize() {
      this.synced += 1
    },
    synchronizeEvent() {},
  }
  return { uid, email, http, core, th: () => sha(http.userToken) }
}

// a stand-in MqttAdapter (no broker in this harness)
function noMqtt() {
  const handlers = {}
  const noop = () => {}
  return new Proxy(
    {
      connected: false,
      mqtt: null,
      on: (n, f) => ((handlers[n] = handlers[n] || []).push(f)),
      off: noop,
      closeConnection: async () => {},
      openConnection: async () => {},
    },
    { get: (t, k) => (k in t ? t[k] : noop) }
  )
}

;(async () => {
  const a = user(901, 4101) // agent on node1
  const b = user(902, 4102) // customer on node2
  const routerA = new RealtimeRouter(a.core, noMqtt(), {
    transport: 'phoenix',
    url: 'ws://127.0.0.1:4101',
    allowInsecure: true,
    reconnectStepsMs: [200, 400, 800],
    transportChangeJitterMs: 0,
  })
  const pxB = new PhoenixAdapter(b.core, { url: 'ws://127.0.0.1:4102', allowInsecure: true, reconnectStepsMs: [200, 400, 800] })
  const gotA = []
  ;['new-message', 'message-delivered', 'message-read', 'typing', 'message:updated'].forEach((n) => routerA.on(n, (d) => gotA.push([n, d])))
  const gotB = []
  pxB.on('typing', (d) => gotB.push(['typing', d]))

  routerA.subscribeUserChannel()
  pxB.start()
  check('agent (node1) and customer (node2) connect through the real gateway', await until(() => routerA.connected && pxB.connected))
  check('a join triggers a sync', await until(() => a.core.synced >= 1))

  await publish(`tok:${a.th()}/c`, JSON.stringify({ id: 1, unique_temp_id: 'm1', message: 'hello', room_id: 777 }))
  check('a message published by sdk-api reaches the SDK as new-message', await until(() => gotA.some(([n, d]) => n === 'new-message' && d.unique_temp_id === 'm1')))

  routerA.subscribeTyping()
  pxB.subscribeRoom(777)
  check('both join room:777 with room tokens', await until(() => routerA.px.socket.isJoined('room:777') && pxB.socket.isJoined('room:777')))

  await publish(`r/777/777/${b.email}/d`, '1:m1')
  await publish(`r/777/777/${b.email}/r`, '1:m1')
  check(
    'delivered and read ticks arrive as message-delivered / message-read',
    await until(
      () =>
        gotA.some(([n, d]) => n === 'message-delivered' && d.commentId === 1 && d.userId === b.email) &&
        gotA.some(([n, d]) => n === 'message-read' && d.commentUniqueId === 'm1')
    )
  )

  routerA.publishTyping(1)
  check('agent typing (node1) reaches the customer on node2', await until(() => gotB.some(([, d]) => d.userId === a.email && d.message === '1' && d.roomId === '777')))
  pxB.publishTyping(777, 1)
  check('customer typing (node2) reaches the agent on node1', await until(() => gotA.some(([n, d]) => n === 'typing' && d.userId === b.email)))

  // revoke: deny key + control event, as sdk-api does on a token reset
  const before = a.http.tokens.length
  const closedAt = []
  routerA.px.on('close', () => closedAt.push(Date.now()))
  await redis('SET', `rtdeny:u:${APP}:901`, String(Date.now()), 'EX', '900')
  await publish('ctl/user_revoked', JSON.stringify({ user_id: 901, at: Date.now() }))
  check('a revoke closes the agent socket', await until(() => closedAt.length >= 1))
  check(
    'the SDK reconnects with a FRESH token (issued after the revoke) and is live again',
    await until(() => routerA.connected && a.http.tokens.length > before, 8000)
  )
  check('no socket token was ever used twice', new Set(a.http.tokens).size === a.http.tokens.length)
  check('the room is rejoined after the reconnect', await until(() => routerA.px.socket.isJoined('room:777')))
  await publish(`tok:${a.th()}/c`, JSON.stringify({ id: 2, unique_temp_id: 'm2', message: 'after revoke', room_id: 777 }))
  check('messages flow again after the reconnect', await until(() => gotA.some(([n, d]) => n === 'new-message' && d.unique_temp_id === 'm2')))

  // token refresh: the gateway routes by the user token; the SDK must reconnect
  a.http.userToken = a.http.userToken + '-refreshed'
  a.core.userData.token = a.http.userToken
  routerA.unsusbcribeUserChannelByToken('old')
  routerA.subscribeUserChannelByToken(a.http.userToken)
  await sleep(300)
  check('after a token refresh the socket is live on the new token', await until(() => routerA.connected))
  await publish(`tok:${a.th()}/c`, JSON.stringify({ id: 3, unique_temp_id: 'm3', message: 'new token', room_id: 777 }))
  check('messages for the refreshed token arrive', await until(() => gotA.some(([n, d]) => n === 'new-message' && d.unique_temp_id === 'm3')))

  // resync control event from sdk-api
  const synced = a.core.synced
  await publish('ctl/resync', JSON.stringify({ reason: 'dropped', jitter_ms: 300 }))
  check('ctl/resync makes the SDK sync (within jitter_ms)', await until(() => a.core.synced > synced, 3000))

  // socket max age (20 s in the harness): the SDK comes back by itself
  const tokensBefore = a.http.tokens.length
  check(
    'after the gateway max-age close the SDK reconnects with a fresh token',
    await until(() => a.http.tokens.length > tokensBefore && routerA.connected, 30000)
  )

  // transport_changed -> mqtt: the SDK reads the config and leaves the gateway
  a.http.config = { realtime_transport: 'mqtt', realtime_url: '', broker_url: 'wss://broker.e2e.test:1886/mqtt', enable_realtime: true }
  await publish('ctl/transport', JSON.stringify({ transport: 'mqtt', previous: 'phoenix', realtime_url: '' }))
  check('ctl/transport to mqtt moves the SDK off the gateway', await until(() => routerA.mode === 'mqtt' && !routerA.px.connected, 8000))

  pxB.stop()
  routerA.disconnect()
  console.log(`${results.filter(Boolean).length}/${results.length} passed`)
  process.exit(results.every(Boolean) ? 0 : 1)
})().catch((err) => {
  console.error('e2e crashed', err && err.message)
  process.exit(1)
})
