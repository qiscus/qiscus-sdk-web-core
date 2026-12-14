import { describe, expect, test, vi, afterEach } from 'vitest'
import { storageFactory } from '../storage'
import { getPhoenixAdapter, buildSocketUrl } from './phoenix'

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

function flush(times = 12): Promise<void> {
  let p: Promise<void> = Promise.resolve()
  for (let i = 0; i < times; i++) {
    p = p.then(() => new Promise<void>((r) => setTimeout(r, 0)))
  }
  return p
}

function makeStorage() {
  const s: any = storageFactory()
  s.setAppId('app1')
  s.setToken('user-token')
  s.setVersion('1.0.0')
  s.setCurrentUser({ id: 'user1', name: 'U', avatarUrl: '', extras: {}, lastMessageId: 1, lastSyncEventId: '1' })
  return s
}

function makeRequester(roomStatus?: number) {
  let socketCounter = 0
  const calls: any[] = []
  const request = vi.fn(async (descriptor: any) => {
    calls.push(descriptor)
    const url = descriptor && descriptor.url ? descriptor.url : ''
    if (url.indexOf('realtime_room_token') >= 0) {
      if (roomStatus != null) {
        const err: any = new Error('room refused')
        err.status = roomStatus
        err.response = { status: roomStatus, headers: {} }
        throw err
      }
      return { status: 200, results: { token: 'room-token-1' } }
    }
    socketCounter += 1
    return { status: 200, results: { token: 'socket-token-' + socketCounter, url: 'wss://gw.example.com' } }
  })
  return { request, calls }
}

const adapters: any[] = []
afterEach(() => {
  adapters.forEach((a) => { try { a.clear() } catch (_) {} })
  adapters.length = 0
  FakeWS.instances = []
})

describe('buildSocketUrl', () => {
  test('builds wss socket url', () => {
    expect(buildSocketUrl('wss://gw.example.com', 'tok')).toBe('wss://gw.example.com/socket/websocket?token=tok&vsn=2.0.0')
    expect(buildSocketUrl('wss://gw.example.com/socket/websocket', 'tok')).toBe('wss://gw.example.com/socket/websocket?token=tok&vsn=2.0.0')
    expect(buildSocketUrl('wss://gw.example.com/base/', 'a b')).toContain('/base/socket/websocket?token=a%20b')
  })
  test('rejects ws unless allowInsecure, bad scheme, search, empty token', () => {
    expect(buildSocketUrl('ws://gw.example.com', 'tok')).toBeNull()
    expect(buildSocketUrl('ws://gw.example.com', 'tok', true)).toContain('ws://gw.example.com/socket/websocket')
    expect(buildSocketUrl('https://gw.example.com', 'tok')).toBeNull()
    expect(buildSocketUrl('wss://gw.example.com?x=1', 'tok')).toBeNull()
    expect(buildSocketUrl('wss://gw.example.com', '')).toBeNull()
    expect(buildSocketUrl(null, 'tok')).toBeNull()
  })
})

describe('phoenix adapter', () => {
  test('connect joins user:me with fresh token from requester', async () => {
    const s = makeStorage()
    const { request, calls } = makeRequester()
    const px: any = getPhoenixAdapter(s, { WebSocket: FakeWS, request, url: 'wss://gw.example.com' })
    adapters.push(px)
    px.subscribeUser('tok123')
    px.conneck()
    await flush()
    expect(calls.some((c: any) => c.url === '/realtime_token')).toBe(true)
    expect(FakeWS.instances.length).toBe(1)
    expect(FakeWS.instances[0].url).toContain('token=socket-token-1')
    expect(FakeWS.instances[0].url).toContain('vsn=2.0.0')
    expect(px.connected).toBe(true)
    const joins = FakeWS.instances[0].sent.filter((m: any) => m[3] === 'phx_join' && m[2] === 'user:me')
    expect(joins.length).toBe(1)
  })

  test('message event dispatches decoded onNewMessage and raw onMessage with token/c topic', async () => {
    const s = makeStorage()
    const { request } = makeRequester()
    const px: any = getPhoenixAdapter(s, { WebSocket: FakeWS, request, url: 'wss://gw.example.com' })
    adapters.push(px)
    const raw: any[] = []
    const msgs: any[] = []
    px.onMessage((t: string, p: string) => raw.push([t, p]))
    px.onNewMessage((m: any) => msgs.push(m))
    px.subscribeUser('tok123')
    px.conneck()
    await flush()
    const comment = { id: 5, room_id: 7, unique_temp_id: 'u5', message: 'hello', email: 'a@b.c', username: 'A', unix_nano_timestamp: 1700000000000000 }
    const payloadStr = JSON.stringify(comment)
    FakeWS.instances[0].push('user:me', 'message', { payload: payloadStr, ts: 1 })
    await flush(3)
    expect(msgs.length).toBe(1)
    expect(raw.length).toBe(1)
    expect(raw[0][0]).toBe('tok123/c')
    expect(raw[0][1]).toBe(payloadStr)
  })

  test('delivered, typing and room_typing dispatch', async () => {
    const s = makeStorage()
    const { request } = makeRequester()
    const px: any = getPhoenixAdapter(s, { WebSocket: FakeWS, request, url: 'wss://gw.example.com' })
    adapters.push(px)
    const delivered: any[] = []
    const typing: any[] = []
    px.onMessageDelivered((m: any) => delivered.push(m))
    px.onUserTyping((u: string, r: number, t: boolean) => typing.push([u, r, t]))
    px.subscribeUser('tok123')
    px.subscribeRoom(7)
    px.conneck()
    await flush()
    const ws = FakeWS.instances[0]
    ws.push('room:7', 'delivered', { room_id: 7, user: 'other', payload: '42:uniq42', ts: 1 })
    ws.push('room:7', 'typing', { room_id: 7, user: 'other', payload: 1, ts: 1 })
    ws.push('room:7', 'room_typing', { room_id: 7, payload: { status: 'typing_on' }, ts: 1 })
    await flush(3)
    expect(delivered.length).toBe(1)
    expect(typing).toEqual([['other', 7, true]])
  })

  test('subscribeRoom fetches room token with room_id param and joins room:<id>; sendTyping pushes', async () => {
    const s = makeStorage()
    const { request, calls } = makeRequester()
    const px: any = getPhoenixAdapter(s, { WebSocket: FakeWS, request, url: 'wss://gw.example.com' })
    adapters.push(px)
    px.subscribeUser('tok123')
    px.conneck()
    await flush()
    px.subscribeRoom(7)
    await flush()
    const roomCalls = calls.filter((c: any) => c.url === '/realtime_room_token')
    expect(roomCalls.length).toBe(1)
    expect(roomCalls[0].params).toEqual({ room_id: '7' })
    const ws = FakeWS.instances[0]
    expect(ws.sent.some((m: any) => m[2] === 'room:7' && m[3] === 'phx_join' && m[4] && m[4].token === 'room-token-1')).toBe(true)
    px.sendTyping(7, 'user1', true)
    await flush(3)
    expect(ws.sent.some((m: any) => m[2] === 'room:7' && m[3] === 'typing' && m[4] && m[4].status === 1)).toBe(true)
  })

  test('400 room token is final (no retry loop)', async () => {
    const s = makeStorage()
    const { request, calls } = makeRequester(400)
    const px: any = getPhoenixAdapter(s, { WebSocket: FakeWS, request, url: 'wss://gw.example.com' })
    adapters.push(px)
    px.subscribeUser('tok123')
    px.conneck()
    await flush()
    px.subscribeRoom(9)
    await flush()
    await new Promise((r) => setTimeout(r, 60))
    const roomCalls = calls.filter((c: any) => c.url === '/realtime_room_token')
    expect(roomCalls.length).toBe(1)
  })
})
