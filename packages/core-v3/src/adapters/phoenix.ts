import { EventEmitter } from 'pietile-eventemitter'
import * as Api from '../api'
import * as Provider from '../provider'
import type { Storage } from '../storage'
import * as Decoder from '../v3/decoder'
import * as m from '../v3/model'
import { Subscription } from '../defs'
import { adaptCanonicalToV3, MqttMessageDelivery, MqttUserPresence, MqttUserTyping } from './mqtt'
import { parseRealtimeEvent } from './realtime-parser'
import { getLogger } from './logger'
import { PhoenixSocket } from './phoenix-socket'

export const REALTIME_TOKEN_PATH = '/realtime_token'
export const REALTIME_ROOM_TOKEN_PATH = '/realtime_room_token'
export const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10000, 30000]
export const STABLE_MS = 30000
export const FIRST_RECONNECT_SPREAD_MS = 5000
export const RECONNECT_SYNC_JITTER_MS = 3000
const ROOM_REFUSED = [400]

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let t: any = null
  const timeout = new Promise<T>((_, reject) => {
    t = setTimeout(() => reject(new Error('timeout after ' + ms + 'ms')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t))
}

function retryAfterMs(err: any): number {
  const h = err && err.response && err.response.headers
  const v = h && (h['retry-after'] || h['Retry-After'])
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.min(n, 300) * 1000 : 0
}

export function errStatus(err: any): number | undefined {
  if (err == null) return undefined
  const s = (err.response && err.response.status) != null ? err.response.status : err.status
  return s != null ? Number(s) : undefined
}

export function buildSocketUrl(base: any, token: any, allowInsecure = false): string | null {
  if (typeof base !== 'string' || base.length === 0) return null
  if (typeof token !== 'string' || token.length === 0) return null
  let u: URL
  try {
    u = new URL(base)
  } catch (_) {
    return null
  }
  const okScheme = u.protocol === 'wss:' || (allowInsecure && u.protocol === 'ws:')
  if (!okScheme || u.username || u.password || u.search || u.hash) return null
  let path = u.pathname
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  if (path === '/') path = ''
  if (!path.endsWith('/socket/websocket')) {
    path = path.endsWith('/socket') ? path + '/websocket' : path + '/socket/websocket'
  }
  u.pathname = path
  u.search = '?token=' + encodeURIComponent(token) + '&vsn=2.0.0'
  return u.toString()
}

function parseInner(payload: any): any {
  const raw = payload && payload.payload
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  try {
    const v = JSON.parse(raw)
    return v != null && typeof v === 'object' ? v : {}
  } catch (_) {
    return {}
  }
}

function payloadString(v: any): string {
  if (v == null) return ''
  return typeof v === 'string' ? v : JSON.stringify(v)
}

export type PhoenixAdapterOpts = {
  url?: string | null
  WebSocket?: any
  allowInsecure?: boolean
  random?: () => number
  reconnectStepsMs?: number[]
  stableMs?: number
  firstReconnectSpreadMs?: number
  timeoutMs?: number
  heartbeatMs?: number
  request?: (descriptor: any) => Promise<any>
  onResync?: (jitterMs: number) => void
  onTransportChanged?: (inner?: any) => void
  onUnavailable?: () => void
}

type PxEvents = {
  'message::received': (message: m.IQMessage) => void
  'message::delivered': (message: MqttMessageDelivery) => void
  'message::read': (message: MqttMessageDelivery) => void
  'message::deleted': (data: { roomId: number; uniqueId: string }) => void
  'message::updated': (data: m.IQMessage) => void
  'room::cleared': (roomId: number) => void
  'user::typing': (data: MqttUserTyping) => void
  'user::presence': (data: MqttUserPresence) => void
  'custom-event': (payload: any) => void
  'mqtt::connected': () => void
  'mqtt::disconnected': () => void
  'mqtt::reconnecting': () => void
  'mqtt::error': (err: string) => void
  'mqtt::close': () => void
  'mqtt::message': (data: { topic: string; payload: string }) => void
}

export type PhoenixAdapter = ReturnType<typeof getPhoenixAdapter>

export function getPhoenixAdapter(s: Storage, opts: PhoenixAdapterOpts = {}) {
  const allowInsecure = opts.allowInsecure === true
  const random = opts.random || Math.random
  const steps = opts.reconnectStepsMs && opts.reconnectStepsMs.length > 0 ? opts.reconnectStepsMs : RECONNECT_STEPS_MS
  const stableMs = opts.stableMs != null ? opts.stableMs : STABLE_MS
  const firstSpreadMs = opts.firstReconnectSpreadMs != null ? opts.firstReconnectSpreadMs : FIRST_RECONNECT_SPREAD_MS
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 10000
  const requester: (d: any) => Promise<any> = opts.request || ((d: any) => Api.makeApiRequest(s).request(d))
  const logger = getLogger(s) as any

  let url: string | null | undefined = opts.url != null ? opts.url : (typeof s.getRealtimeUrl === 'function' ? s.getRealtimeUrl() : null)
  let wanted = false
  let connecting = false
  let gen = 0
  let attempt = 0
  let everConnected = false
  let live = false
  let stableTimer: any = null
  let reconnectTimer: any = null
  let userToken: string | null = null
  const rooms = new Set<string>()
  const roomQueue = new Set<string>()
  let pumping = false
  let pumpGen = 0
  const roomRetry = new Map<string, { timer: any; attempt: number; okAt: any }>()

  const emitter = new EventEmitter<PxEvents>() as any

  const socket = new PhoenixSocket({
    WebSocket: opts.WebSocket,
    heartbeatMs: opts.heartbeatMs,
    timeoutMs: timeoutMs,
    onMessage: (topic: string, event: string, payload: any) => dispatch(topic, event, payload),
    onClose: (info: any) => onSocketClose(info),
    logger: (...a: any[]) => { try { logger.log(...a) } catch (_) {} },
  })

  function clearStable() {
    if (stableTimer != null) clearTimeout(stableTimer)
    stableTimer = null
  }
  function clearReconnect() {
    if (reconnectTimer != null) clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function scheduleReconnect(afterLive = false) {
    if (!wanted || reconnectTimer != null) return
    let delay: number
    if (afterLive && attempt === 0) {
      const lo = Math.min(200, firstSpreadMs)
      delay = Math.round(lo + random() * Math.max(0, firstSpreadMs - lo))
    } else {
      const step = steps[Math.min(attempt, steps.length - 1)]
      delay = Math.round(step * (0.5 + 0.5 * random()))
    }
    attempt += 1
    emitter.emit('mqtt::reconnecting')
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
  }

  function onSocketClose(_info: any) {
    const wasLive = live
    live = false
    clearStable()
    emitter.emit('mqtt::close')
    if (!wanted) return
    if (connecting) return
    scheduleReconnect(wasLive)
  }

  async function fetchSocketToken(): Promise<{ token: string; url?: string }> {
    const descriptor: any = storageHas(s) ? Api.realtimeToken({ ...(Provider.withBaseUrl(s) as any), ...(Provider.withCredentials(s) as any) }) : Api.realtimeToken({} as any)
    const res: any = await withTimeout(requester(descriptor), timeoutMs)
    const results = res && res.results != null ? res.results : res
    if (results == null || typeof results.token !== 'string') throw new Error('realtime token missing in response')
    return { token: results.token, url: results.url }
  }

  function storageHas(st: any): boolean {
    return st != null && typeof st.getAppId === 'function' && typeof st.getBaseUrl === 'function'
  }

  async function connect(): Promise<void> {
    if (!wanted || connecting || socket.isJoined('user:me')) return
    connecting = true
    const myGen = ++gen
    try {
      const fetched = await fetchSocketToken()
      if (!wanted || myGen !== gen) return
      const wsUrl = buildSocketUrl(fetched.url || url, fetched.token, allowInsecure)
      if (wsUrl == null) throw new Error('realtime_url is not a wss gateway URL')
      await socket.connect(wsUrl)
      if (!wanted || myGen !== gen) {
        socket.close(1000, 'stale')
        return
      }
      await socket.join('user:me', {})
      if (!wanted || myGen !== gen) return
      live = true
      clearStable()
      stableTimer = setTimeout(() => {
        stableTimer = null
        attempt = 0
      }, stableMs)
      const wasConnected = everConnected
      everConnected = true
      if (wasConnected) emitter.emit('mqtt::reconnecting')
      emitter.emit('mqtt::connected')
      const jitterMs = wasConnected ? RECONNECT_SYNC_JITTER_MS : 0
      if (opts.onResync) opts.onResync(jitterMs)
      rooms.forEach((room) => queueRoom(room))
    } catch (err: any) {
      if (myGen !== gen) return
      emitter.emit('mqtt::error', err && err.message ? err.message : String(err))
      if (errStatus(err) === 404) {
        if (opts.onUnavailable) opts.onUnavailable()
      }
      try { socket.close(1000, 'connect failed') } catch (_) {}
      scheduleReconnect(false)
    } finally {
      if (myGen === gen) connecting = false
    }
  }

  function start() {
    wanted = true
    if (socket.isJoined('user:me') || connecting || reconnectTimer != null) return
    connect()
  }

  function stop() {
    wanted = false
    gen += 1
    connecting = false
    clearReconnect()
    clearStable()
    roomRetry.forEach((r) => { if (r.timer != null) clearTimeout(r.timer) })
    roomRetry.clear()
    roomQueue.clear()
    pumpGen += 1
    pumping = false
    socket.close(1000, 'stop')
  }

  function reset() {
    stop()
    rooms.clear()
    everConnected = false
    attempt = 0
    live = false
    userToken = null
  }

  function reconnectNow() {
    if (!wanted) return
    const savedAttempt = attempt
    gen += 1
    socket.close(1000, 'reconnect')
    clearReconnect()
    attempt = savedAttempt
    connecting = false
    connect()
  }

  function forgetRoom(room: string) {
    rooms.delete(room)
    roomQueue.delete(room)
    const r = roomRetry.get(room)
    if (r && r.timer != null) clearTimeout(r.timer)
    roomRetry.delete(room)
  }

  function retryRoom(room: string, minDelayMs = 0) {
    if (!wanted || !rooms.has(room)) return
    const prev = roomRetry.get(room)
    if (prev && prev.timer != null) return
    const stable = prev && prev.okAt != null && Date.now() - prev.okAt >= stableMs
    const att = prev && !stable ? prev.attempt : 0
    const step = steps[Math.min(att, steps.length - 1)]
    const delay = Math.max(minDelayMs, Math.round(step * (0.5 + 0.5 * random())))
    const entry: { timer: any; attempt: number; okAt: any } = { attempt: att + 1, timer: null, okAt: null }
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (socket.isJoined('user:me')) queueRoom(room)
    }, delay)
    roomRetry.set(room, entry)
  }

  function queueRoom(room: string) {
    roomQueue.add(room)
    pumpRooms()
  }

  async function pumpRooms() {
    if (pumping) return
    pumping = true
    const myPumpGen = pumpGen
    try {
      while (roomQueue.size > 0 && myPumpGen === pumpGen) {
        const room = roomQueue.values().next().value as string
        roomQueue.delete(room)
        const pauseMs = await joinRoom(room)
        if (pauseMs > 0 && myPumpGen === pumpGen) {
          await new Promise((r) => setTimeout(r, pauseMs))
        }
      }
    } finally {
      if (myPumpGen === pumpGen) pumping = false
    }
  }

  async function joinRoom(room: string): Promise<number> {
    const topic = 'room:' + room
    if (!rooms.has(room) || socket.isJoined(topic)) return 0
    const myGen = gen
    try {
      const descriptor: any = storageHas(s)
        ? Api.realtimeRoomToken({ ...(Provider.withBaseUrl(s) as any), ...(Provider.withCredentials(s) as any), roomId: room } as any)
        : Api.realtimeRoomToken({ roomId: room } as any)
      const res: any = await withTimeout(requester(descriptor), timeoutMs)
      const results = res && res.results != null ? res.results : res
      const token = results && results.token
      if (typeof token !== 'string') throw new Error('room token missing')
      if (myGen !== gen || !rooms.has(room) || !socket.isJoined('user:me')) return 0
      await socket.join(topic, { token })
      const prev = roomRetry.get(room)
      roomRetry.set(room, { attempt: prev ? prev.attempt : 0, timer: null, okAt: Date.now() })
      return 0
    } catch (err: any) {
      if (!wanted || myGen !== gen) return 0
      const status = errStatus(err)
      const refused = (status != null && ROOM_REFUSED.indexOf(status) >= 0) || err.joinRefused === true
      if (refused) {
        forgetRoom(room)
        return 0
      }
      if (status === 404 && opts.onUnavailable) opts.onUnavailable()
      if (status === 429) {
        const step = steps[Math.min(1, steps.length - 1)]
        const pause = Math.max(retryAfterMs(err), Math.round(step * (0.5 + 0.5 * random())))
        const rest = Array.from(roomQueue)
        roomQueue.clear()
        roomQueue.add(room)
        rest.forEach((r) => roomQueue.add(r))
        return pause
      }
      retryRoom(room, retryAfterMs(err))
      return 0
    }
  }

  function emitRaw(topic: string, payload: string) {
    emitter.emit('mqtt::message', { topic, payload })
    try {
      const event = parseRealtimeEvent(topic, payload)
      if (event != null) adaptCanonicalToV3(event, emitter)
    } catch (_) {}
  }

  function dispatch(topic: string, event: string, payload: any) {
    try {
      if (topic === 'user:me') return userEvent(event, payload)
      if (topic.indexOf('room:') === 0) return roomEvent(topic.slice(5), event, payload)
    } catch (_) {}
  }

  function userEvent(event: string, payload: any) {
    const prefix = userToken != null && userToken !== '' ? userToken : 'x'
    const inner = payload != null && payload.payload !== undefined ? payload.payload : ''
    switch (event) {
      case 'message':
        return emitRaw(prefix + '/c', payloadString(inner))
      case 'message_updated':
        return emitRaw(prefix + '/update', payloadString(inner))
      case 'notification':
        return emitRaw(prefix + '/n', payloadString(inner))
      case 'transport_changed': {
        const parsed = parseInner(payload)
        if (opts.onTransportChanged) opts.onTransportChanged(parsed)
        return
      }
      case 'resync': {
        const parsed = parseInner(payload)
        const jm = Number(parsed.jitter_ms) > 0 ? Number(parsed.jitter_ms) : 0
        const jitterMs = Math.max(1000, jm)
        if (opts.onResync) opts.onResync(jitterMs)
        return
      }
      case 'phx_error':
      case 'phx_close':
        socket.close(4002, 'user channel closed')
        return
      default:
        return
    }
  }

  function roomEvent(room: string, event: string, payload: any) {
    const user = payload && payload.user
    const body = payload && payload.payload
    switch (event) {
      case 'delivered':
        return emitRaw('r/' + room + '/' + room + '/' + user + '/d', String(body))
      case 'read':
        return emitRaw('r/' + room + '/' + room + '/' + user + '/r', String(body))
      case 'typing':
        return emitRaw('r/' + room + '/' + room + '/' + user + '/t', String(body))
      case 'room_typing':
        return emitRaw('r/' + room + '/typing', typeof body === 'string' ? body : JSON.stringify(body))
      case 'room_left':
        forgetRoom(room)
        return
      case 'phx_error':
      case 'phx_close':
        if (rooms.has(room)) retryRoom(room)
        return
      default:
        return
    }
  }

  const adapter = {
    get mqtt() { return null as any },
    get connected(): boolean { return socket.isJoined('user:me') },
    get wanted(): boolean { return wanted },
    get allowInsecure(): boolean { return allowInsecure },
    setUrl(u: string | null | undefined) { url = u },
    getUrl() { return url },
    start,
    stop,
    reset,
    reconnectNow,
    conneck() { start() },
    async open() { start() },
    async close() { stop() },
    clear() { reset() },
    subscribeUser(token: string): Subscription {
      userToken = token
      return () => {
        if (userToken === token) userToken = null
      }
    },
    subscribeRoom(roomId: any): void {
      if (roomId == null) return
      const room = String(roomId)
      rooms.add(room)
      if (socket.isJoined('user:me')) queueRoom(room)
    },
    unsubscribeRoom(roomId: any): void {
      if (roomId == null) return
      const room = String(roomId)
      rooms.delete(room)
      const r = roomRetry.get(room)
      if (r && r.timer != null) clearTimeout(r.timer)
      roomRetry.delete(room)
      roomQueue.delete(room)
      socket.leave('room:' + room)
    },
    sendTyping(roomId: any, userIdOrStatus: any, maybeIsTyping?: any): void {
      if (roomId == null) return
      let statusVal: any
      if (maybeIsTyping === undefined && (typeof userIdOrStatus === 'boolean' || typeof userIdOrStatus === 'number')) {
        statusVal = userIdOrStatus
      } else {
        statusVal = maybeIsTyping
      }
      const topic = 'room:' + roomId
      if (!socket.isJoined(topic)) return
      socket.push(topic, 'typing', { status: Number(statusVal) === 1 || statusVal === true ? 1 : 0 }).catch(() => {})
    },
    sendPresence(_userId: string, _isOnline: boolean): void {},
    subscribeUserPresence(_userId: string): void {},
    unsubscribeUserPresence(_userId: string): void {},
    subscribeChannel(_a: string, _b: string): void {},
    unsubscribeChannel(_a: string, _b: string): void {},
    publishCustomEvent(_r: number, _u: string, _d: any): void {},
    subscribeCustomEvent(_r: number, _cb: any): void {},
    unsubscribeCustomEvent(_r: number): void {},
    subscribe(_t: string): void {},
    unsubscribe(_t: string): void {},
    publish(_t: string, _p: string, _o?: object): void {},
    onMessage(callback: (topic: string, payload: string) => void): () => void {
      const handler = (data: { topic: string; payload: string }) => callback(data.topic, data.payload)
      emitter.on('mqtt::message', handler)
      return () => emitter.off('mqtt::message', handler)
    },
    onMqttConnected(callback: () => void): () => void {
      emitter.on('mqtt::connected', callback)
      return () => emitter.off('mqtt::connected', callback)
    },
    onMqttReconnecting(callback: () => void): Subscription {
      emitter.on('mqtt::reconnecting', callback)
      return () => emitter.off('mqtt::reconnecting', callback)
    },
    onMqttDisconnected(callback: () => void): Subscription {
      emitter.on('mqtt::disconnected', callback)
      return () => emitter.off('mqtt::disconnected', callback)
    },
    onMqttClose(callback: () => void): () => void {
      emitter.on('mqtt::close', callback)
      return () => emitter.off('mqtt::close', callback)
    },
    onMqttError(callback: (err: string) => void): () => void {
      emitter.on('mqtt::error', callback)
      return () => emitter.off('mqtt::error', callback)
    },
    onMessageDeleted(callback: (data: m.IQMessage) => void): () => void {
      const handler = (msg: { roomId: number; uniqueId: string }) => {
        const message = Decoder.message({ room_id: msg.roomId, unique_temp_id: msg.uniqueId } as any)
        callback(message)
      }
      emitter.on('message::deleted', handler)
      return () => emitter.off('message::deleted', handler)
    },
    onMessageDelivered(callback: (data: m.IQMessage) => void): () => void {
      const handler = (data: MqttMessageDelivery) => {
        const message = Decoder.message({
          unique_temp_id: data.messageUniqueId,
          id: parseInt(data.messageId),
          email: data.userId,
          room_id: data.roomId,
        } as any)
        callback(message)
      }
      emitter.on('message::delivered', handler)
      return () => emitter.off('message::delivered', handler)
    },
    onMessageRead(callback: (msg: m.IQMessage) => void): () => void {
      const handler = (data: MqttMessageDelivery) => {
        const message = Decoder.message({
          unique_temp_id: data.messageUniqueId,
          id: parseInt(data.messageId),
          email: data.userId,
          room_id: data.roomId,
        } as any)
        callback(message)
      }
      emitter.on('message::read', handler)
      return () => emitter.off('message::read', handler)
    },
    onNewMessage(callback: (data: m.IQMessage) => void): () => void {
      emitter.on('message::received', callback)
      return () => emitter.off('message::received', callback)
    },
    onMessageUpdated(callback: (data: m.IQMessage) => void): () => void {
      emitter.on('message::updated', callback)
      return () => emitter.off('message::updated', callback)
    },
    onRoomDeleted(callback: (data: number) => void): () => void {
      emitter.on('room::cleared', callback)
      return () => emitter.off('room::cleared', callback)
    },
    onUserPresence(callback: (userId: string, isOnline: boolean, lastSeen: Date) => void): () => void {
      const handler = (data: MqttUserPresence) => callback(data.userId, data.isOnline, data.lastSeen)
      emitter.on('user::presence', handler)
      return () => emitter.off('user::presence', handler)
    },
    onUserTyping(callback: (userId: string, roomId: number, isTyping: boolean) => void): () => void {
      const handler = (data: MqttUserTyping) => callback(data.userId, data.roomId, data.isTyping)
      emitter.on('user::typing', handler)
      return () => emitter.off('user::typing', handler)
    },
  }
  return adapter
}

export default getPhoenixAdapter
