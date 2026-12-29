import { expect } from 'chai'
import {
  fetchMqttCredentials,
  parseRealtimeId,
} from '../src/lib/mqtt-credentials'
import MqttAdapter from '../src/lib/adapters/mqtt'
import QiscusSDK from '../src/index'

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'

const makeAdapter = (token = 'tok-1') => {
  const core = {
    AppId: 'app',
    user_id: 'user@example.com',
    userData: { token, email: 'user@example.com' },
    isLogin: false,
    debugMQTTMode: false,
    mqttURL: DEAD_BROKER,
  }
  const adapter = new MqttAdapter(DEAD_BROKER, core, false, {
    shouldConnect: true,
    enableLb: false,
    getClientId: () => 'client-id',
  })
  // record topics instead of talking to a broker
  adapter.subs = []
  adapter.unsubs = []
  adapter.subscribe = (t) => adapter.subs.push(t)
  adapter.unsubscribe = (t) => adapter.unsubs.push(t)
  return adapter
}

describe('mqtt_config realtime_id', () => {
  describe('parseRealtimeId', () => {
    it('reads realtime_id', () => {
      expect(parseRealtimeId({ realtime_id: 'rt-1' })).to.equal('rt-1')
    })
    it('is null when absent, empty or not a string', () => {
      expect(parseRealtimeId({ username: 'u' })).to.be.null
      expect(parseRealtimeId({ realtime_id: '' })).to.be.null
      expect(parseRealtimeId({ realtime_id: 12 })).to.be.null
      expect(parseRealtimeId(null)).to.be.null
    })
    it('is returned by fetchMqttCredentials', async () => {
      const res = await fetchMqttCredentials(() =>
        Promise.resolve({
          body: {
            results: { url: 'h', realtime_id: 'rt-1', username: 'u', password: 'p' },
          },
        })
      )
      expect(res.ok).to.equal(true)
      expect(res.realtimeId).to.equal('rt-1')
      expect(res.credentials).to.deep.equal({ username: 'u', password: 'p' })
    })
    it('is null for old mode (shared credentials, no realtime_id)', async () => {
      const res = await fetchMqttCredentials(() =>
        Promise.resolve({
          body: { results: { url: 'h', username: 'u', password: 'p' } },
        })
      )
      expect(res.realtimeId).to.be.null
    })
  })

  describe('MqttAdapter user topics', () => {
    it('uses the token without realtime_id', () => {
      const a = makeAdapter('tok-1')
      a.subscribeUserChannel()
      expect(a.subs).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
    })
    it('uses realtime_id when set', () => {
      const a = makeAdapter('tok-1')
      expect(a.setRealtimeId('rt-1')).to.equal(true)
      a.subscribeUserChannel()
      expect(a.subs).to.deep.equal(['rt-1/c', 'rt-1/n', 'rt-1/update'])
    })
    it('moves from token topics to realtime_id topics', () => {
      const a = makeAdapter('tok-1')
      a.subscribeUserChannel()
      a.setRealtimeId('rt-1')
      a.resubscribeUserChannel()
      expect(a.unsubs).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
      expect(a.subs.slice(3)).to.deep.equal(['rt-1/c', 'rt-1/n', 'rt-1/update'])
    })
    it('does nothing when the prefix is unchanged', () => {
      const a = makeAdapter('tok-1')
      a.setRealtimeId('rt-1')
      a.subscribeUserChannel()
      a.resubscribeUserChannel()
      expect(a.subs).to.have.length(3)
      expect(a.unsubs).to.have.length(0)
    })
    it('unsubscribes the topics actually subscribed (old realtime_id)', () => {
      const a = makeAdapter('tok-1')
      a.setRealtimeId('rt-old')
      a.subscribeUserChannel()
      a.setRealtimeId('rt-new')
      a.unsubscribeUserChannel()
      expect(a.unsubs).to.deep.equal(['rt-old/c', 'rt-old/n', 'rt-old/update'])
    })
    it('falls back to token topics when realtime_id disappears', () => {
      const a = makeAdapter('tok-1')
      a.setRealtimeId('rt-1')
      a.subscribeUserChannel()
      a.setRealtimeId(null)
      a.resubscribeUserChannel()
      expect(a.subs.slice(3)).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
    })
    it('follows a refreshed token when there is no realtime_id', () => {
      const a = makeAdapter('tok-1')
      a.subscribeUserChannel()
      a.core.userData.token = 'tok-2'
      a.resubscribeUserChannel()
      expect(a.unsubs).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
      expect(a.subs.slice(3)).to.deep.equal(['tok-2/c', 'tok-2/n', 'tok-2/update'])
    })
    it('does not leak token or realtime_id in debug logs', () => {
      const a = makeAdapter('tok-secret')
      a.setRealtimeId('rt-secret')
      a.subscribeUserChannel()
      const red = JSON.stringify(
        a._redactTopics(['tok-secret/c', 'rt-secret/n', 'r/1/typing'])
      )
      expect(red).to.not.contain('secret')
      expect(red).to.contain('r/1/typing')
    })
  })

  describe('QiscusSDK refetch / logout', () => {
    const setup = (results) => {
      const sdk = new QiscusSDK()
      sdk.isLogin = true
      sdk._loginGeneration = 1
      sdk.userData = { token: 'tok-1', email: 'user@example.com' }
      const gets = []
      sdk.HTTPAdapter = {
        get: (path) => {
          gets.push(path)
          return Promise.resolve({ body: { results: results.shift() } })
        },
        setToken() {},
      }
      const adapter = makeAdapter('tok-1')
      adapter.core.userData = sdk.userData
      adapter.connect = function () {
        this.connects = (this.connects ?? 0) + 1
      }
      adapter.disconnect = function () {
        MqttAdapter.prototype.disconnect.call({
          ...this,
          publishPresence() {},
          unsubscribe() {},
          mqtt: { _resubscribeTopics: {} },
          core: this.core,
        })
      }
      adapter.publishPresence = () => {}
      sdk.realtimeAdapter = adapter
      return { sdk, adapter, gets }
    }
    const cfg = (id, u = 'u') => ({
      url: 'h',
      realtime_id: id,
      username: u,
      password: 'p',
    })

    it('stores realtime_id and subscribes realtime topics after login fetch', async () => {
      const { sdk, adapter } = setup([cfg('rt-1')])
      await sdk._loadMqttCredentials(1)
      expect(adapter.realtimeId).to.equal('rt-1')
      expect(adapter.subs).to.deep.equal(['rt-1/c', 'rt-1/n', 'rt-1/update'])
    })
    it('subscribes token topics when mqtt_config has no realtime_id', async () => {
      const { sdk, adapter } = setup([
        { url: 'h', username: 'u', password: 'p' },
      ])
      await sdk._loadMqttCredentials(1)
      expect(adapter.subs).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
    })
    it('falls back to token topics when mqtt_config fails', async () => {
      const { sdk, adapter } = setup([])
      sdk.HTTPAdapter.get = () => Promise.reject(new Error('404'))
      await sdk._loadMqttCredentials(1)
      expect(adapter.subs).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
    })
    it('refetches mqtt_config on token change, swaps topics and reconnects', async () => {
      const { sdk, adapter, gets } = setup([cfg('rt-1', 'u1'), cfg('rt-2', 'u2')])
      await sdk._loadMqttCredentials(1)
      sdk.userData.token = 'tok-2'
      await sdk._reloadMqttConfig()
      expect(gets).to.have.length(2)
      expect(adapter.realtimeId).to.equal('rt-2')
      expect(adapter.unsubs).to.deep.equal(['rt-1/c', 'rt-1/n', 'rt-1/update'])
      expect(adapter.subs.slice(3)).to.deep.equal(['rt-2/c', 'rt-2/n', 'rt-2/update'])
      expect(adapter.credentials.username).to.equal('u2')
      expect(adapter.connects).to.equal(1)
    })
    it('ignores a late answer from an older mqtt_config request', async () => {
      const { sdk, adapter } = setup([])
      const pending = []
      sdk.HTTPAdapter.get = () => new Promise((r) => pending.push(r))
      const answer = (i, c) => pending[i]({ body: { results: c } })
      let olderSettled = false
      const older = sdk._loadMqttCredentials(1).then((r) => {
        olderSettled = true
        return r
      })
      const newer = sdk._loadMqttCredentials(1)
      await new Promise((r) => setTimeout(r, 0))

      answer(0, cfg('rt-old', 'u-old'))
      await new Promise((r) => setTimeout(r, 0))
      // waits for the newer request: the login connect depends on it
      expect(olderSettled).to.equal(false)
      expect(adapter.realtimeId).to.be.null
      answer(1, cfg('rt-new', 'u-new'))
      expect(await newer).to.deep.equal({ stale: false, changed: true })
      expect(await older).to.deep.equal({ stale: false, changed: false })

      // and the other order: the older answer arrives last
      const first = sdk._loadMqttCredentials(1)
      const second = sdk._loadMqttCredentials(1)
      await new Promise((r) => setTimeout(r, 0))
      answer(3, cfg('rt-3', 'u3'))
      await second
      answer(2, cfg('rt-2', 'u2'))
      await first
      expect(adapter.realtimeId).to.equal('rt-3')
      expect(adapter.credentials.username).to.equal('u3')
      expect(adapter.subs.slice(-3)).to.deep.equal(['rt-3/c', 'rt-3/n', 'rt-3/update'])
    })
    it('does not reconnect when the refetched config is identical', async () => {
      const { sdk, adapter } = setup([cfg('rt-1'), cfg('rt-1')])
      await sdk._loadMqttCredentials(1)
      await sdk._reloadMqttConfig()
      expect(adapter.connects).to.equal(undefined)
      expect(adapter.unsubs).to.have.length(0)
    })
    it('without mqtt auth a token change just moves token topics', async () => {
      const { sdk, adapter, gets } = setup([])
      sdk.enableMqttAuth = false
      adapter.subscribeUserChannel()
      sdk.userData.token = 'tok-2'
      await sdk._reloadMqttConfig()
      expect(gets).to.have.length(0)
      expect(adapter.unsubs).to.deep.equal(['tok-1/c', 'tok-1/n', 'tok-1/update'])
    })
    it('logout unsubscribes the realtime_id topics and clears stored state', async () => {
      const { sdk, adapter } = setup([cfg('rt-1')])
      await sdk._loadMqttCredentials(1)
      sdk.expiredTokenAdapter = { logout: () => Promise.resolve() }
      await sdk.logout()
      expect(adapter.unsubs).to.deep.equal(['rt-1/c', 'rt-1/n', 'rt-1/update'])
      expect(adapter.realtimeId).to.be.null
      expect(adapter.credentials).to.be.null
      expect(adapter._userTopicPrefix).to.be.null
    })
  })
})
