import * as Api from '../api'
import * as Provider from '../provider'
import type { Storage } from '../storage'
import getMqttAdapter from './mqtt'
import { getPhoenixAdapter, buildSocketUrl, withTimeout } from './phoenix'

export const TRANSPORTS = ['mqtt', 'both', 'phoenix']
export const DISABLED_BROKER_HOST = 'realtime-disabled.invalid'
export const CONFIG_RETRY_MS = [2000, 5000, 10000, 30000, 60000]
export const TRANSPORT_CHANGE_JITTER_MS = 5000

export function wantsGateway(transport: any, url: any, allowInsecure = false): boolean {
  if (transport !== 'both' && transport !== 'phoenix') return false
  return buildSocketUrl(url, 'x', allowInsecure) != null
}

export type UnifiedRealtimeOpts = {
  enableHeartbeat?: boolean
  getClientId?: () => string
  connect?: any
  WebSocket?: any
  allowInsecure?: boolean
  random?: () => number
  reconnectStepsMs?: number[]
  stableMs?: number
  firstReconnectSpreadMs?: number
  timeoutMs?: number
  heartbeatMs?: number
  request?: (descriptor: any) => Promise<any>
  transport?: string
  url?: string | null
  configRetryMs?: number[]
  transportChangeJitterMs?: number
}

export type UnifiedRealtimeAdapter = ReturnType<typeof getUnifiedRealtimeAdapter>

export function getUnifiedRealtimeAdapter(s: Storage, opts: UnifiedRealtimeOpts = {}) {
  const random = opts.random || Math.random
  const allowInsecure = opts.allowInsecure === true
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 10000
  const configRetry = opts.configRetryMs && opts.configRetryMs.length > 0 ? opts.configRetryMs : CONFIG_RETRY_MS
  const changeJitter = opts.transportChangeJitterMs != null ? opts.transportChangeJitterMs : TRANSPORT_CHANGE_JITTER_MS
  const requester: (d: any) => Promise<any> = opts.request || ((d: any) => Api.makeApiRequest(s).request(d))

  function storageTransport(): string {
    if (opts.transport != null) return opts.transport
    const t = typeof (s as any).getRealtimeTransport === 'function' ? (s as any).getRealtimeTransport() : null
    return t != null ? t : 'mqtt'
  }
  function storageUrl(): any {
    if (opts.url != null) return opts.url
    return typeof (s as any).getRealtimeUrl === 'function' ? (s as any).getRealtimeUrl() : null
  }
  function gatewayEnabled(): boolean {
    if (typeof (s as any).getRealtimeGatewayEnabled === 'function') {
      return (s as any).getRealtimeGatewayEnabled() !== false
    }
    return true
  }
  function computeMode(): string {
    if (!gatewayEnabled()) return 'mqtt'
    const t = storageTransport()
    if (!wantsGateway(t, storageUrl(), allowInsecure)) return 'mqtt'
    return t
  }

  let mode: string = computeMode()
  let loggedIn = false
  let userClosed = false
  let session = 0
  let storedToken: string | null = null
  const rooms = new Set<string>()
  const timers = new Set<any>()
  let reloadTimer: any = null
  let reloadAttempt = 0
  let reloading = false
  const resyncCbs = new Set<(jitterMs: number) => void>()
  const seen = new Map<string, number>()

  function emitResync(jitterMs: number) {
    resyncCbs.forEach((cb) => { try { cb(jitterMs) } catch (_) {} })
  }

  const mqtt: any = getMqttAdapter(s, {
    enableHeartbeat: opts.enableHeartbeat,
    getClientId: opts.getClientId,
    connect: opts.connect,
  } as any)

  const px: any = getPhoenixAdapter(s, {
    url: storageUrl(),
    WebSocket: opts.WebSocket,
    allowInsecure: allowInsecure,
    random: random,
    reconnectStepsMs: opts.reconnectStepsMs,
    stableMs: opts.stableMs,
    firstReconnectSpreadMs: opts.firstReconnectSpreadMs,
    timeoutMs: timeoutMs,
    heartbeatMs: opts.heartbeatMs,
    request: requester,
    onResync: (jitterMs: number) => emitResync(jitterMs),
    onTransportChanged: () => {
      later(changeJitter, () => {
        reloadAttempt = 0
        reloadConfig()
      })
    },
    onUnavailable: () => reloadConfig(),
  })

  function later(maxMs: number, fn: () => void) {
    const delay = maxMs > 0 ? Math.round(random() * maxMs) : 0
    const t = setTimeout(() => {
      timers.delete(t)
      fn()
    }, delay)
    timers.add(t)
    return t
  }

  function clearTimers() {
    timers.forEach((t) => clearTimeout(t))
    timers.clear()
    if (reloadTimer != null) clearTimeout(reloadTimer)
    reloadTimer = null
  }

  function seenRecently(key: string, ttlMs: number): boolean {
    const now = Date.now()
    if (seen.size > 5000) {
      seen.forEach((exp, k) => { if (exp <= now) seen.delete(k) })
      if (seen.size > 5000) {
        let n = 0
        for (const k of seen.keys()) {
          seen.delete(k)
          n += 1
          if (n >= 2500) break
        }
      }
    }
    const exp = seen.get(key)
    if (exp != null && exp > now) return true
    seen.set(key, now + ttlMs)
    return false
  }

  function allowSource(source: string): boolean {
    if (mode === 'phoenix' && source === 'mqtt') return false
    if (mode === 'mqtt' && source === 'phoenix') return false
    return true
  }

  // Decoded listener registries
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  function addListener(name: string, cb: (...args: any[]) => void): () => void {
    let set = listeners.get(name)
    if (set == null) { set = new Set(); listeners.set(name, set) }
    set.add(cb)
    return () => { const st = listeners.get(name); if (st) st.delete(cb) }
  }
  function fire(name: string, args: any[]) {
    const set = listeners.get(name)
    if (set == null) return
    set.forEach((cb) => { try { cb(...args) } catch (_) {} })
  }

  function decodedHandler(source: string, name: string) {
    return (...args: any[]) => {
      mode = refreshMode()
      if (!allowSource(source)) return
      if (mode === 'both') {
        let key: string | null = null
        try { key = name + ':' + JSON.stringify(args) } catch (_) { key = null }
        if (key != null) {
          const ttl = name === 'typing' ? 300 : 60000
          if (seenRecently(key, ttl)) return
        }
      }
      fire(name, args)
    }
  }

  function registerDecoded(sourceAdapter: any, source: string) {
    sourceAdapter.onNewMessage(decodedHandler(source, 'newMessage'))
    sourceAdapter.onMessageUpdated(decodedHandler(source, 'messageUpdated'))
    sourceAdapter.onMessageDelivered(decodedHandler(source, 'messageDelivered'))
    sourceAdapter.onMessageRead(decodedHandler(source, 'messageRead'))
    sourceAdapter.onMessageDeleted(decodedHandler(source, 'messageDeleted'))
    sourceAdapter.onRoomDeleted(decodedHandler(source, 'roomDeleted'))
    sourceAdapter.onUserPresence(decodedHandler(source, 'userPresence'))
    sourceAdapter.onUserTyping(decodedHandler(source, 'typing'))
    sourceAdapter.onMessage((topic: string, payload: string) => {
      mode = refreshMode()
      if (!allowSource(source)) return
      if (mode === 'both') {
        const isTyping = topic.endsWith('/t')
        const key = 'raw:' + topic + ':' + payload
        if (seenRecently(key, isTyping ? 300 : 60000)) return
      }
      fire('rawMessage', [topic, payload])
    })
  }
  registerDecoded(mqtt, 'mqtt')
  registerDecoded(px, 'phoenix')

  function forwardConn(source: string, name: string) {
    return (...args: any[]) => {
      mode = refreshMode()
      if (source === 'mqtt' && mode === 'phoenix') return
      if (source === 'phoenix' && mode === 'mqtt') return
      fire(name, args)
    }
  }
  function registerConn(adapter: any, source: string) {
    adapter.onMqttConnected(forwardConn(source, 'connected'))
    adapter.onMqttReconnecting(forwardConn(source, 'reconnecting'))
    adapter.onMqttClose(forwardConn(source, 'close'))
    adapter.onMqttError(forwardConn(source, 'error'))
    if (typeof adapter.onMqttDisconnected === 'function') adapter.onMqttDisconnected(forwardConn(source, 'disconnected'))
  }
  registerConn(mqtt, 'mqtt')
  registerConn(px, 'phoenix')

  function refreshMode(): string {
    // Recompute from storage at call time so setup() running after adapter
    // construction (v3) or live v2 overrides are picked up. applyTransport
    // updates storage, so this stays consistent there too. Explicit opts
    // transport/url win in computeMode.
    const next = computeMode()
    mode = next
    return mode
  }

  function effectiveConnected(): boolean {
    if (mode === 'phoenix') return px.connected === true
    if ((mqtt as any).mqtt != null && (mqtt as any).mqtt.connected === true) return true
    return px.connected === true
  }

  async function reloadConfig(): Promise<void> {
    mode = refreshMode()
    // Byte-parity for plain-MQTT apps (reference router only exists when the
    // gateway is wanted): no config re-reads, hence no extra requests/timers.
    if (mode === 'mqtt') return
    if (!loggedIn || reloading || reloadTimer != null || userClosed) return
    const mySession = session
    reloading = true
    let cfg: any = null
    try {
      let descriptor: any
      try {
        descriptor = Api.appConfig({ ...(Provider.withBaseUrl(s) as any), ...(Provider.withCredentials(s) as any) } as any)
      } catch (_) {
        descriptor = Api.appConfig({} as any)
      }
      const res: any = await withTimeout(requester(descriptor), timeoutMs)
      cfg = res && res.results != null ? res.results : res
    } catch (_) {
      cfg = null
    }
    if (mySession !== session || !loggedIn) { reloading = false; return }
    reloading = false
    const transport = cfg && (cfg.realtime_transport != null ? cfg.realtime_transport : cfg.realtimeTransport)
    if (TRANSPORTS.indexOf(transport) < 0) {
      if (reloadAttempt < configRetry.length && loggedIn && !userClosed) {
        const step = configRetry[reloadAttempt]
        reloadAttempt += 1
        reloadTimer = setTimeout(() => {
          reloadTimer = null
          if (mySession === session) reloadConfig()
        }, Math.round(step * (0.5 + 0.5 * random())))
      }
      return
    }
    reloadAttempt = 0
    const urlVal = cfg.realtime_url != null ? cfg.realtime_url : cfg.realtimeUrl
    applyTransport(transport, urlVal, cfg)
  }

  function applyTransport(next: string, urlVal: any, cfg: any) {
    if (!loggedIn || userClosed) return
    const prev = mode
    if (typeof (s as any).setRealtimeTransport === 'function') (s as any).setRealtimeTransport(next)
    if (urlVal != null && typeof (s as any).setRealtimeUrl === 'function') (s as any).setRealtimeUrl(urlVal)
    let effective = 'mqtt'
    if (!gatewayEnabled()) {
      effective = 'mqtt'
    } else if (wantsGateway(next, urlVal != null ? urlVal : storageUrl(), allowInsecure)) {
      effective = next
      if (urlVal != null && wantsGateway(next, urlVal, allowInsecure)) px.setUrl(urlVal)
    }
    mode = effective

    if (effective === 'phoenix') {
      if ((mqtt as any).mqtt != null) {
        try { const p = mqtt.close(); if (p && p.catch) p.catch(() => {}) } catch (_) {}
      }
    } else {
      const broker = cfg && (cfg.broker_url != null ? cfg.broker_url : cfg.brokerUrl)
      if (broker && String(broker).indexOf(DISABLED_BROKER_HOST) < 0) {
        const brokerVal = String(broker).indexOf('wss://') >= 0 ? String(broker) : 'wss://' + String(broker) + ':1886/mqtt'
        if (typeof (s as any).setBrokerUrl === 'function') (s as any).setBrokerUrl(brokerVal)
      }
      const enableRealtime = cfg ? (cfg.enable_realtime != null ? cfg.enable_realtime : cfg.enableRealtime) : undefined
      if (enableRealtime === false) {
        // stay closed
      } else if (!((mqtt as any).mqtt && (mqtt as any).mqtt.connected === true)) {
        try {
          const p = mqtt.open()
          if (p && p.catch) p.catch(() => {})
        } catch (_) {}
        if (storedToken != null) {
          try { mqtt.subscribeUser(storedToken) } catch (_) {}
        }
        rooms.forEach((r) => { try { mqtt.subscribeRoom(r as any) } catch (_) {} })
      }
    }

    if (effective === 'mqtt') px.stop()
    else if (loggedIn) px.start()

    void prev
    emitResync(0)
  }

  const unified: any = {
    get mqtt() { return (mqtt as any).mqtt },
    get connected(): boolean { return refreshMode(), effectiveConnected() },
    get mode() { return mode },
    // exposed for tests / internal wiring
    _mqtt: mqtt,
    _phoenix: px,
    onResync(cb: (jitterMs: number) => void): () => void {
      resyncCbs.add(cb)
      return () => { resyncCbs.delete(cb) }
    },
    conneck(): void {
      userClosed = false
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.conneck()
      if (mode !== 'mqtt' && loggedIn) px.start()
    },
    async open(): Promise<void> {
      userClosed = false
      mode = refreshMode()
      if (mode !== 'phoenix') await mqtt.open()
      if (mode !== 'mqtt' && loggedIn) px.start()
      if (loggedIn) reloadConfig()
    },
    async close(): Promise<void> {
      userClosed = true
      clearTimers()
      try { await mqtt.close() } catch (_) {}
      px.stop()
    },
    clear(): void {
      loggedIn = false
      session += 1
      clearTimers()
      reloading = false
      reloadAttempt = 0
      seen.clear()
      rooms.clear()
      px.reset()
      mqtt.clear()
    },
    subscribeUser(token: string): () => void {
      storedToken = token
      loggedIn = true
      userClosed = false
      mode = refreshMode()
      let unsubMqtt: any = null
      if (mode !== 'phoenix') {
        unsubMqtt = mqtt.subscribeUser(token)
      }
      if (mode !== 'mqtt') {
        px.subscribeUser(token)
        if (px.wanted === true || px.connected === true) {
          later(0, () => { if (loggedIn && mode !== 'mqtt') px.reconnectNow() })
        } else {
          px.start()
        }
      }
      return () => {
        if (unsubMqtt) { try { unsubMqtt() } catch (_) {} }
      }
    },
    subscribeRoom(roomId: any): void {
      if (roomId == null) return
      mode = refreshMode()
      rooms.add(String(roomId))
      if (mode !== 'phoenix') mqtt.subscribeRoom(roomId)
      if (mode !== 'mqtt') px.subscribeRoom(roomId)
    },
    unsubscribeRoom(roomId: any): void {
      if (roomId == null) return
      mode = refreshMode()
      rooms.delete(String(roomId))
      if (mode !== 'phoenix') mqtt.unsubscribeRoom(roomId)
      if (mode !== 'mqtt') px.unsubscribeRoom(roomId)
    },
    sendTyping(roomId: any, userId: any, isTyping?: any): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.sendTyping(roomId, userId, isTyping)
      if (mode !== 'mqtt') px.sendTyping(roomId, userId, isTyping)
    },
    sendPresence(userId: string, isOnline: boolean): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.sendPresence(userId, isOnline)
    },
    subscribeUserPresence(userId: string): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.subscribeUserPresence(userId)
    },
    unsubscribeUserPresence(userId: string): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.unsubscribeUserPresence(userId)
    },
    subscribeChannel(appId: string, uniqueId: string): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.subscribeChannel(appId, uniqueId)
    },
    unsubscribeChannel(appId: string, uniqueId: string): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.unsubscribeChannel(appId, uniqueId)
    },
    publishCustomEvent(roomId: number, userId: string, data: any): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.publishCustomEvent(roomId, userId, data)
    },
    subscribeCustomEvent(roomId: number, cb: any): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.subscribeCustomEvent(roomId, cb)
    },
    unsubscribeCustomEvent(roomId: number): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.unsubscribeCustomEvent(roomId)
    },
    subscribe(topic: string): void { mqtt.subscribe(topic) },
    unsubscribe(topic: string): void { mqtt.unsubscribe(topic) },
    publish(topic: string, payload: string, options?: object): void {
      mode = refreshMode()
      if (mode !== 'phoenix') mqtt.publish(topic, payload, options)
    },
    onNewMessage(cb: any): () => void { return addListener('newMessage', cb) },
    onMessageUpdated(cb: any): () => void { return addListener('messageUpdated', cb) },
    onMessageDelivered(cb: any): () => void { return addListener('messageDelivered', cb) },
    onMessageRead(cb: any): () => void { return addListener('messageRead', cb) },
    onMessageDeleted(cb: any): () => void { return addListener('messageDeleted', cb) },
    onRoomDeleted(cb: any): () => void { return addListener('roomDeleted', cb) },
    onUserPresence(cb: any): () => void { return addListener('userPresence', cb) },
    onUserTyping(cb: any): () => void { return addListener('typing', cb) },
    onMessage(cb: (topic: string, payload: string) => void): () => void {
      return addListener('rawMessage', (t: string, p: string) => cb(t, p))
    },
    onMqttConnected(cb: any): () => void { return addListener('connected', cb) },
    onMqttReconnecting(cb: any): () => void { return addListener('reconnecting', cb) },
    onMqttClose(cb: any): () => void { return addListener('close', cb) },
    onMqttError(cb: any): () => void { return addListener('error', cb) },
    onMqttDisconnected(cb: any): () => void { return addListener('disconnected', cb) },
    reloadConfig,
  }
  return unified
}

export default getUnifiedRealtimeAdapter
