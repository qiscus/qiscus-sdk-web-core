import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { rest } from 'msw'
import { setupServer } from 'msw/node'
import { storageFactory } from '../storage'
import getMqttAdapter, { MqttAdapter } from './mqtt'

type FakeClient = {
  url: string
  opts: Record<string, any>
  subscribed: string[]
  unsubscribed: string[]
  ended: boolean
  connected: boolean
  _resubscribeTopics: Record<string, unknown>
  [key: string]: any
}

const clients: FakeClient[] = []

vi.mock('mqtt', () => ({
  connect: (url: string, opts: Record<string, any>) => {
    const client: FakeClient = {
      url,
      opts,
      subscribed: [],
      unsubscribed: [],
      ended: false,
      connected: false,
      _resubscribeTopics: {},
      addListener() {
        return client
      },
      removeAllListeners() {
        return client
      },
      end() {
        client.ended = true
        return client
      },
      subscribe(topic: string) {
        client.subscribed.push(topic)
        return client
      },
      unsubscribe(topic: string) {
        client.unsubscribed.push(topic)
        return client
      },
      publish() {
        return client
      },
    }
    clients.push(client)
    return client
  },
}))

const MQTT_CONFIG_URL = 'https://api.qiscus.com/api/v2/sdk/mqtt_config'

let mqttConfigResponse: (req: any, res: any, ctx: any) => any
const requests: { token: string | null; userId: string | null }[] = []
const server = setupServer(
  rest.get(MQTT_CONFIG_URL, (req, res, ctx) => {
    requests.push({
      token: req.headers.get('qiscus-sdk-token'),
      userId: req.headers.get('qiscus-sdk-user-id'),
    })
    return mqttConfigResponse(req, res, ctx)
  })
)

const withCredentials = (username: string, password: string) => (_: any, res: any, ctx: any) =>
  res(ctx.status(200), ctx.json({ status: 200, results: { url: 'tcp://internal:1883', username, password } }))

let adapter: MqttAdapter
let storage: ReturnType<typeof storageFactory>

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }))
afterAll(() => server.close())
beforeEach(() => {
  clients.length = 0
  requests.length = 0
  storage = storageFactory()
  storage.setAppId('app-id')
  storage.setVersion('javascript-test')
  storage.setToken('user-token')
  storage.setCurrentUser({ id: 'user-1' } as any)
  storage.setBrokerLbEnabled(false)
  adapter = getMqttAdapter(storage)
  mqttConfigResponse = withCredentials('broker-user', 'broker-pass')
})
afterEach(() => {
  adapter.clear()
  server.resetHandlers()
})

describe('connectAfterLogin', () => {
  it('waits for mqtt_config, then connects once with the credentials', async () => {
    const done = adapter.connectAfterLogin()
    adapter.subscribeUser('user-token')
    expect(clients).toHaveLength(0)

    await done
    expect(clients).toHaveLength(1)
    expect(clients[0].url).toBe('wss://mqtt.qiscus.com:1886/mqtt')
    expect(clients[0].opts.username).toBe('broker-user')
    expect(clients[0].opts.password).toBe('broker-pass')
    expect(clients[0].subscribed).toEqual(['user-token/c', 'user-token/n', 'user-token/update'])
    expect(requests).toEqual([{ token: 'user-token', userId: 'user-1' }])
  })

  it('connects anonymously when mqtt_config returns an empty username', async () => {
    mqttConfigResponse = withCredentials('', '')
    const done = adapter.connectAfterLogin()
    adapter.subscribeUser('user-token')
    await done

    expect(clients).toHaveLength(1)
    expect('username' in clients[0].opts).toBe(false)
    expect('password' in clients[0].opts).toBe(false)
    expect(clients[0].subscribed).toEqual(['user-token/c', 'user-token/n', 'user-token/update'])
  })

  it('connects anonymously when mqtt_config fails', async () => {
    mqttConfigResponse = (_, res, ctx) => res(ctx.status(404), ctx.json({ status: 404 }))
    await adapter.connectAfterLogin()

    expect(clients).toHaveLength(1)
    expect('username' in clients[0].opts).toBe(false)
  })

  it('connects synchronously without a request when mqtt auth is disabled', async () => {
    storage.setMqttAuthEnabled(false)
    const done = adapter.connectAfterLogin()
    expect(clients).toHaveLength(1)
    adapter.subscribeUser('user-token')
    await done

    expect('username' in clients[0].opts).toBe(false)
    expect(clients[0].subscribed).toEqual(['user-token/c', 'user-token/n', 'user-token/update'])
    expect(requests).toHaveLength(0)
  })

  it('queues room, presence, channel and custom event subscriptions made while waiting', async () => {
    const done = adapter.connectAfterLogin()
    adapter.subscribeRoom(10)
    adapter.subscribeUserPresence('user-2')
    adapter.subscribeChannel('app-id', 'channel-1')
    adapter.subscribeCustomEvent(10, () => {})
    adapter.subscribeUserPresence('user-3')
    adapter.unsubscribeUserPresence('user-3')
    await done

    expect(clients[0].subscribed).toEqual([
      'r/10/10/+/t',
      'r/10/10/+/d',
      'r/10/10/+/r',
      'u/user-2/s',
      'app-id/channel-1/c',
      'r/10/10/e',
    ])
    expect(clients[0].unsubscribed).toEqual([])
  })

  it('does not connect when the user is cleared while waiting', async () => {
    const done = adapter.connectAfterLogin()
    adapter.clear()
    await done
    await settle()

    expect(clients).toHaveLength(0)
  })

  it('does not connect when closeMqtt() is called while waiting', async () => {
    const done = adapter.connectAfterLogin()
    await adapter.close()
    await done

    expect(clients).toHaveLength(0)
  })

  it('ignores a late response from an older login', async () => {
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve))
    mqttConfigResponse = async (_, res, ctx) => {
      await firstGate
      return res(ctx.status(200), ctx.json({ results: { username: 'old-user', password: 'old' } }))
    }
    const first = adapter.connectAfterLogin()
    await settle()

    mqttConfigResponse = withCredentials('new-user', 'new')
    await adapter.connectAfterLogin()
    releaseFirst()
    await first

    expect(clients).toHaveLength(1)
    expect(clients[0].opts.username).toBe('new-user')
  })

  it('reuses the credentials on later reconnects', async () => {
    await adapter.connectAfterLogin()
    adapter.conneck()

    expect(clients).toHaveLength(2)
    expect(clients[1].opts.username).toBe('broker-user')
    expect(clients[1].opts.password).toBe('broker-pass')
  })

  it('forgets the credentials on clear()', async () => {
    await adapter.connectAfterLogin()
    expect(adapter.credentials).toEqual({ username: 'broker-user', password: 'broker-pass' })

    adapter.clear()
    expect(adapter.credentials).toBeNull()
  })
})

describe('subscriptions outside the login wait', () => {
  it('go straight to the client like before', async () => {
    storage.setMqttAuthEnabled(false)
    await adapter.connectAfterLogin()
    adapter.subscribeRoom(5)
    adapter.unsubscribeRoom(5)

    expect(clients[0].subscribed).toEqual(['r/5/5/+/t', 'r/5/5/+/d', 'r/5/5/+/r'])
    expect(clients[0].unsubscribed).toEqual(['r/5/5/+/t', 'r/5/5/+/d', 'r/5/5/+/r'])
  })
})
