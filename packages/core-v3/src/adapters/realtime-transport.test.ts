import { EventEmitter as NodeEventEmitter } from 'events'
import { describe, expect, test, vi, afterEach } from 'vitest'
import { storageFactory } from '../storage'
import { getUnifiedRealtimeAdapter, wantsGateway } from './realtime-transport'

class FakeWS {
  static instances: FakeWS[] = []
  url: string
  readyState = 0
  sent: any[] = []
  onopen: any = null
  onclose: any = null
  onmessage: any = null
  onerror: any = null
  joinRefs: Record<string, string> = {}
  constructor(url: string) {
    this.url = url
    FakeWS.instances.push(this)
    setTimeout(() => {
      if (this.readyState === 3) return
      this.readyState = 1
      if (this.onopen) this.onopen()
    }, 0)
  }
  send(data: string) {
    const msg = JSON.parse(data)
    this.sent.push(msg)
    const joinRef = msg[0]
    const ref = msg[1]
    const topic = msg[2]
    const event = msg[3]
    if (event === 'phx_join') this.joinRefs[topic] = joinRef
    if (ref != null) {
      const reply = [joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]
      setTimeout(() => {
        if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(reply) })
      }, 0)
    }
  }
  close(code?: number, reason?: string) {
    const was = this.readyState
    this.readyState = 3
    if (was !== 3 && this.onclose) this.onclose({ code: code || 1000, reason: reason || '' })
  }
  push(topic: string, event: string, payload: any) {
    const msg = [this.joinRefs[topic] || null, null, topic, event, payload]
    if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) })
  }
}

function createFakeMqttClient() {
  const emitter = new NodeEventEmitter()
  const client: any = {
    connected: false,
    _resubscribeTopics: {},
    addListener: (event: string, cb: (...a: any[]) => void) => { emitter.on(event, cb); return client },
    removeAllListeners: () => { emitter.removeAllListeners(); return client },
    emitEvent: (event: string, ...args: any[]) => emitter.emit(event, ...args),
    end: vi.fn(() => client),
    subscribe: vi.fn(() => client),
    unsubscribe: vi.fn(() => client),
    publish: vi.fn(() => client),
  }
  return client
}

function flush(times = 12): Promise<void> {
  let p: Promise<void> = Promise.resolve()
  for (let i = 0; i < times; i++) p = p.then(() => new Promise<void>((r) => setTimeout(r, 0)))
  return p
}

function makeStorage(transport?: string, url?: string | null) {
  const s: any = storageFactory()
  s.setAppId('app1')
  s.setToken('user-token')
  s.setVersion('1.0.0')
  s.setCurrentUser({ id: 'user1', name: 'U', avatarUrl: '', extras: {}, lastMessageId: 1, lastSyncEventId: '1' })
  if (transport != null) s.setRealtimeTransport(transport)
  if (url !== undefined) s.setRealtimeUrl(url)
  return s
}

function makeRequester() {
  let n = 0
  const calls: any[] = []
  const request = vi.fn(async (descriptor: any) => {
    calls.push(descriptor)
    const u = descriptor && descriptor.url ? descriptor.url : ''
    if (u.indexOf('realtime_room_token') >= 0) return { status: 200, results: { token: 'room-token-1' } }
    if (u.indexOf('config') >= 0) return { status: 200, results: {} }
    n += 1
    return { status: 200, results: { token: 'socket-token-' + n, url: 'wss://gw.example.com' } }
  })
  return { request, calls }
}

const cleanups: any[] = []
afterEach(() => {
  cleanups.forEach((a) => { try { a.clear() } catch (_) {} })
  cleanups.length = 0
  FakeWS.instances = []
})

test('wantsGateway helper', () => {
  expect(wantsGateway('phoenix', 'wss://gw.example.com')).toBe(true)
  expect(wantsGateway('both', 'wss://gw.example.com')).toBe(true)
  expect(wantsGateway('mqtt', 'wss://gw.example.com')).toBe(false)
  expect(wantsGateway('phoenix', 'ws://gw.example.com')).toBe(false)
  expect(wantsGateway('phoenix', null)).toBe(false)
})

describe('unified realtime transport', () => {
  test('phoenix mode: no mqtt client, opens phoenix, room + typing via phoenix', async () => {
    const s = makeStorage('phoenix', 'wss://gw.example.com')
    const { request } = makeRequester()
    const connect = vi.fn((_u: string, _o: any) => createFakeMqttClient())
    const unified: any = getUnifiedRealtimeAdapter(s, { WebSocket: FakeWS, request, connect: connect as any, enableHeartbeat: false })
    cleanups.push(unified)
    unified.conneck()
    unified.subscribeUser('tok123')
    await flush()
    expect(connect).not.toHaveBeenCalled()
    expect(FakeWS.instances.length).toBe(1)
    expect(unified.connected).toBe(true)
    unified.subscribeRoom(7)
    await flush()
    const ws = FakeWS.instances[0]
    expect(ws.sent.some((m: any) => m[2] === 'room:7' && m[3] === 'phx_join')).toBe(true)
    unified.sendTyping(7, 'user1', true)
    await flush(3)
    expect(ws.sent.some((m: any) => m[2] === 'room:7' && m[3] === 'typing' && m[4] && m[4].status === 1)).toBe(true)
    expect(connect).not.toHaveBeenCalled()
  })

  test('both mode: same message via both transports delivered once', async () => {
    const s = makeStorage('both', 'wss://gw.example.com')
    const { request } = makeRequester()
    let lastClient: any = null
    const connect = vi.fn((_u: string, _o: any) => { lastClient = createFakeMqttClient(); return lastClient })
    const unified: any = getUnifiedRealtimeAdapter(s, { WebSocket: FakeWS, request, connect: connect as any, enableHeartbeat: false })
    cleanups.push(unified)
    const msgs: any[] = []
    unified.onNewMessage((m: any) => msgs.push(m))
    unified.conneck()
    unified.subscribeUser('tok123')
    await flush()
    expect(connect).toHaveBeenCalled()
    expect(FakeWS.instances.length).toBe(1)
    const comment = { id: 5, room_id: 7, unique_temp_id: 'u5', message: 'hello', email: 'a@b.c', username: 'A', unix_nano_timestamp: 1700000000000000 }
    const payloadStr = JSON.stringify(comment)
    lastClient.emitEvent('message', 'tok123/c', payloadStr)
    FakeWS.instances[0].push('user:me', 'message', { payload: payloadStr, ts: 1 })
    await flush(3)
    expect(msgs.length).toBe(1)
  })

  test('default mqtt mode: no WebSocket constructed, no token request', async () => {
    const s = makeStorage()
    const { request, calls } = makeRequester()
    const connect = vi.fn((_u: string, _o: any) => createFakeMqttClient())
    const unified: any = getUnifiedRealtimeAdapter(s, { WebSocket: FakeWS, request, connect: connect as any, enableHeartbeat: false })
    cleanups.push(unified)
    unified.conneck()
    unified.subscribeUser('tok123')
    await flush()
    expect(connect).toHaveBeenCalled()
    expect(FakeWS.instances.length).toBe(0)
    expect(calls.filter((c: any) => String(c.url).indexOf('realtime') >= 0).length).toBe(0)
  })
})
