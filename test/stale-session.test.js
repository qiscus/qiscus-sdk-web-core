import { expect } from 'chai'
import HttpAdapter from '../src/lib/adapters/http'
import SyncAdapter from '../src/lib/adapters/sync'
import { ExpiredTokenAdapter } from '../src/lib/adapters/expired-token'
import QiscusSDK from '../src/index'
import { Hooks } from '../src/lib/adapters/hook'

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const deferred = () => {
  const d = {}
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }))
  return d
}
// settled state without hanging the test on a promise that never settles
const outcome = (promise) =>
  Promise.race([
    promise.then(
      (value) => ({ value }),
      (error) => ({ error })
    ),
    tick(200).then(() => ({ pending: true })),
  ])
const STALE = 'QISCUS_STALE_SESSION'

describe('logout / user change: nothing of the old session carries over', () => {
  let sdk, originals, config, syncGet

  beforeEach(async () => {
    originals = { get: HttpAdapter.prototype.get, post: HttpAdapter.prototype.post }
    config = {
      a: { url: 'h', realtime_id: 'rt-a', username: 'ua', password: 'pa' },
      b: { url: 'h', realtime_id: 'rt-b', username: 'ub', password: 'pb' },
    }
    syncGet = null
    HttpAdapter.prototype.get = async function (path) {
      if (path.startsWith('api/v2/sdk/sync')) return syncGet.promise
      const results = config[this.userId]
      if (results == null) throw new Error('mqtt_config 500')
      return { body: { results: await results } }
    }
    HttpAdapter.prototype.post = async () => ({ body: { status: 200, results: {} } })

    sdk = new QiscusSDK()
    await sdk.init({ AppId: 'app', withConfig: false, mqttURL: DEAD_BROKER })
    sdk._forceEnableSync = false // no background polling
    sdk.isInit = true
  })

  afterEach(() => {
    Object.assign(HttpAdapter.prototype, originals)
    clearInterval(sdk.presensePublisherId)
    sdk.expiredTokenAdapter?._setTimer(null)
    sdk.realtimeAdapter.mqtt?.end(true)
  })

  const response = (id, extra = {}) => ({
    user: { email: id, token: `token-${id}`, ...extra },
  })
  // what setUser does once login_or_register answered
  const login = async (id, extra) => {
    sdk.user_id = id
    sdk.events.emit('login-success', response(id, extra))
    sdk._connectRealtimeAfterLogin()
    await sdk._mqttCredentialsReady
    await tick()
  }
  const identityLogin = async (id) => {
    sdk.setUserWithIdentityToken({ ...response(id), identity_token: 'i' })
    await tick(320)
    await sdk._mqttCredentialsReady
    await tick()
  }
  const mq = () => sdk.realtimeAdapter
  const topics = () => Object.keys(mq().mqtt._resubscribeTopics)
  const room = (id = 1) => ({
    id,
    room_type: 'group',
    participants: [],
    comments: [],
  })
  const rawRoom = (id = 1) => ({
    id,
    room_name: 'r',
    unique_id: 'u1',
    last_comment_id: 500,
    participants: [],
    comments: [],
  })

  describe('closeRealtimeConnection()', () => {
    it('subscribes the user topics again on the next login of the same user', async () => {
      await login('a')
      await sdk.closeRealtimeConnection()
      await login('a')
      expect(topics()).to.include.members(['rt-a/c', 'rt-a/n', 'rt-a/update'])
    })

    it('does the same without mqtt auth', async () => {
      sdk.enableMqttAuth = false
      await login('a')
      await sdk.closeRealtimeConnection()
      await login('a')
      expect(topics()).to.include.members(['token-a/c', 'token-a/n'])
    })

    it('keeps the last of subscribe / unsubscribe made while closed', async () => {
      await login('a')
      await sdk.closeRealtimeConnection()
      mq().subscribe('x/1')
      mq().unsubscribe('x/1')
      mq().subscribe('x/1')
      mq().subscribe('x/2')
      mq().unsubscribe('x/2')
      mq().connect()
      expect(topics()).to.include('x/1')
      expect(topics()).to.not.include('x/2')
    })

    it('can be called twice, and logout() still cleans up afterwards', async () => {
      await login('a')
      await sdk.closeRealtimeConnection()
      await sdk.closeRealtimeConnection()
      await sdk.logout()
      expect(sdk.userData).to.deep.equal({})
      expect(mq().realtimeId).to.equal(null)
      expect(mq().publishBuffer).to.have.length(0)
    })
  })

  it('logout then identity token login replaces the connection of the old user', async () => {
    config.b = { url: 'h', realtime_id: 'rt-b' } // no username
    await login('a')
    const client = mq().mqtt
    await sdk.logout()
    await identityLogin('b')
    expect(mq().mqtt).to.not.equal(client)
    expect(mq().mqtt.options.username).to.equal(undefined)
    expect(mq().mqtt.options.will.topic).to.equal('u/b/s')
    expect(mq().mqtt.options.clientId).to.match(/^app_b_/)
  })

  describe('pending comments', () => {
    const offline = () => Promise.reject(Object.assign(new Error('x'), { status: 500 }))
    const failOne = async () => {
      sdk.selected = room()
      sdk.userAdapter.postComment = offline
      await sdk.sendComment(1, 'private by a', 'u-a').catch(() => {})
      expect(sdk._pendingComments).to.have.length(1)
      sdk._pendingCommentsCount['u-a'] = 3
    }
    const expectEmpty = () => {
      expect(sdk._pendingComments).to.deep.equal([])
      expect(sdk._pendingCommentsCount).to.deep.equal({})
    }

    it('are dropped on user change', async () => {
      await login('a')
      await failOne()
      await login('b')
      expectEmpty()
    })

    it('are dropped on logout', async () => {
      await login('a')
      await failOne()
      await sdk.logout()
      expectEmpty()
    })

    it('a send failing after the change is not queued', async () => {
      await login('a')
      sdk.selected = room()
      const post = deferred()
      sdk.userAdapter.postComment = () => post.promise
      const sending = outcome(sdk.sendComment(1, 'private by a', 'u-a'))
      await tick()
      await login('b')
      post.reject(Object.assign(new Error('x'), { status: 500 }))
      expect((await sending).error.status).to.equal(500)
      expectEmpty()
    })

    it('is not posted when the user changes before the request is made', async () => {
      await login('a')
      sdk.selected = room()
      const hook = deferred()
      sdk._hookAdapter.intercept(Hooks.MESSAGE_BEFORE_SENT, async (m) => {
        await hook.promise
        return m
      })
      const sending = outcome(sdk.sendComment(1, 'private by a', 'u-a'))
      await login('b')
      let posted = 0
      sdk.userAdapter.postComment = () => {
        posted += 1
        return offline()
      }
      sdk.selected = room(2)
      hook.resolve()
      expect((await sending).error.code).to.equal(STALE)
      expect(posted).to.equal(0)
      expect(sdk.selected.comments).to.have.length(0)
      expectEmpty()
    })

    it('a send succeeding after the change resolves without firing callbacks', async () => {
      await login('a')
      sdk.selected = room()
      const post = deferred()
      sdk.userAdapter.postComment = () => post.promise
      let sent = 0
      sdk.options.commentSentCallback = () => (sent += 1)
      const sending = outcome(sdk.sendComment(1, 'hi', 'u-a'))
      await tick()
      await login('b')
      sdk.selected = room(2)
      post.resolve({ id: 9, unique_temp_id: 'u-a' })
      expect((await sending).value.id).to.equal(9)
      expect(sent).to.equal(0)
    })

    it('a retry answered after the change fires no callbacks', async () => {
      await login('a')
      await failOne()
      const post = deferred()
      sdk.userAdapter.postComment = () => post.promise
      let sent = 0
      sdk.options.commentSentCallback = () => (sent += 1)
      const retry = outcome(sdk._retrySendComment(sdk._pendingComments[0]))
      await login('b')
      sdk.selected = room()
      post.resolve({ id: 9 })
      await retry
      expect(sent).to.equal(0)
      expect(sdk.selected.comments).to.have.length(0)
    })
  })

  describe('late responses of the old user', () => {
    const roomCalls = {
      getRoomById: [
        () => sdk.getRoomById(1),
        (d) => (sdk.roomAdapter.getRoomById = () => d.promise),
        { results: { room: rawRoom(), comments: [] } },
      ],
      chatTarget: [
        () => sdk.chatTarget('peer'),
        (d) => (sdk.roomAdapter.getOrCreateRoom = () => d.promise),
        rawRoom(),
      ],
      getOrCreateRoomByUniqueId: [
        () => sdk.getOrCreateRoomByUniqueId('u1'),
        (d) => (sdk.roomAdapter.getOrCreateRoomByUniqueId = () => d.promise),
        rawRoom(),
      ],
    }
    Object.entries(roomCalls).forEach(([name, [call, stub, answer]]) => {
      it(`${name} does not open a room for the next user`, async () => {
        await login('a')
        const d = deferred()
        stub(d)
        sdk.userData.length = null
        const result = outcome(call())
        await login('b')
        const before = sdk.last_received_comment_id
        d.resolve(JSON.parse(JSON.stringify(answer)))
        expect((await result).error?.code).to.equal(STALE)
        expect(sdk.selected).to.equal(null)
        expect(sdk.last_received_comment_id).to.equal(before)
        expect(sdk.isLoading).to.equal(false)
      })
    })

    it('loadComments does not add to the room of the next user', async () => {
      await login('a')
      const d = deferred()
      sdk.userAdapter.loadComments = () => d.promise
      const result = outcome(sdk.loadComments(1))
      await login('b')
      sdk.selected = sdk.selected || room(2)
      let received = 0
      sdk.selected.receiveComments = () => (received += 1)
      d.resolve([{ id: 1 }])
      expect((await result).error?.code).to.equal(STALE)
      expect(received).to.equal(0)
    })

    it('updateProfile leaves the next user alone and still resolves', async () => {
      await login('a')
      const d = deferred()
      sdk.userAdapter.updateProfile = () => d.promise
      const result = outcome(sdk.updateProfile({ name: 'A new' }))
      await login('b')
      d.resolve({ email: 'a', token: 'token-a' })
      expect(await result).to.deep.equal({ value: undefined })
      expect(sdk.userData.email).to.equal('b')
      expect(sdk.username).to.not.equal('A new')
    })

    it('sync poll of the old user is dropped', async () => {
      await login('a')
      syncGet = deferred()
      const seen = []
      sdk.options.newMessagesCallback = (c) => seen.push(...c)
      const sync = sdk.synchronize()
      await login('b')
      sdk.last_received_comment_id = 5
      syncGet.resolve({
        body: {
          results: {
            comments: [{ id: 900, room_id: 1 }],
            meta: { last_received_comment_id: 900 },
          },
        },
      })
      await sync
      await tick()
      expect(seen).to.deep.equal([])
      expect(sdk.last_received_comment_id).to.equal(5)
    })

    for (const source of ['syncAdapter', 'realtimeAdapter']) {
      it(`a message still in the receive hook is dropped (${source})`, async () => {
        await login('a')
        const hook = deferred()
        sdk._hookAdapter.intercept(Hooks.MESSAGE_BEFORE_RECEIVED, async (m) => {
          await hook.promise
          return m
        })
        const seen = []
        sdk.options.newMessagesCallback = (c) => seen.push(...c)
        const event = source === 'syncAdapter' ? 'message.new' : 'new-message'
        if (source === 'syncAdapter') {
          syncGet = deferred()
          syncGet.resolve({
            body: {
              results: {
                comments: [{ id: 900, room_id: 1 }],
                meta: { last_received_comment_id: 900 },
              },
            },
          })
          await sdk.synchronize()
        } else {
          mq().emit(event, { id: 900, room_id: 1 })
        }
        await login('b')
        hook.resolve()
        await tick()
        expect(seen).to.deep.equal([])
      })
    }

    it('sync_event answered after the change is not applied', async () => {
      let epoch = 0
      const d = deferred()
      let calls = 0
      const events = []
      const adapter = SyncAdapter(
        () => ({
          get: () => {
            calls += 1
            return d.promise
          },
        }),
        {
          getEpoch: () => epoch,
          syncInterval: () => 100,
          syncOnConnect: () => 100,
          getShouldSync: () => calls === 0,
          lastCommentId: () => 0,
          statusLogin: () => true,
          enableSync: () => false,
          enableSyncEvent: () => true,
        }
      )
      adapter.on('message.delivered', (e) => events.push(e))
      await tick(250)
      expect(calls).to.equal(1)
      epoch += 1
      d.resolve({
        body: { events: [{ id: 9, action_topic: 'delivered', payload: { data: {} } }] },
      })
      await tick(150)
      expect(events).to.deep.equal([])
    })

    it('an mqtt message of the old client does not reach the next user', async () => {
      await login('a')
      const oldClient = mq().mqtt
      const slow = deferred()
      config.b = slow.promise
      sdk.user_id = 'b'
      sdk.events.emit('login-success', response('b'))
      sdk._connectRealtimeAfterLogin()
      mq().subscribe('r/7/typing') // made by B before the new client exists
      const seen = []
      sdk.options.newMessagesCallback = (c) => seen.push(...c)
      oldClient.emit('message', 'rt-a/c', Buffer.from('{"id":1,"room_id":1}'))
      await tick()
      expect(seen).to.deep.equal([])
      slow.resolve({ url: 'h', realtime_id: 'rt-b' })
      await sdk._mqttCredentialsReady
      await tick()
      expect(topics()).to.include.members(['r/7/typing', 'rt-b/c'])
      mq().mqtt.emit('message', 'rt-b/c', Buffer.from('{"id":2,"room_id":1}'))
      await tick()
      expect(seen.map((c) => c.id)).to.deep.equal([2])
    })
  })

  describe('concurrent logins', () => {
    let answers
    beforeEach(() => {
      sdk.isConfigLoaded = true
      answers = {}
      sdk.authAdapter.loginOrRegister = ({ email }) => {
        const d = deferred()
        ;(answers[email] = answers[email] || []).push(d)
        return d.promise
      }
    })

    it('the last setUser wins when the first one answers late', async () => {
      const a = sdk.setUser('a', 'k')
      a.catch(() => {})
      const b = sdk.setUser('b', 'k')
      await tick(320)
      answers.b[0].resolve(response('b'))
      await b
      answers.a[0].resolve(response('a'))
      expect((await outcome(a)).error?.code).to.equal(STALE)
      expect(sdk.userData.email).to.equal('b')
      expect(sdk.HTTPAdapter.token).to.equal('token-b')
    })

    it('setUser twice for the same user resolves both', async () => {
      const first = sdk.setUser('a', 'k')
      const second = sdk.setUser('a', 'k')
      await tick(320)
      answers.a.forEach((d) => d.resolve(response('a')))
      await Promise.all([first, second])
      expect(sdk.userData.email).to.equal('a')
    })

    it('a later identity token login supersedes setUser', async () => {
      const a = sdk.setUser('a', 'k')
      a.catch(() => {})
      await identityLogin('b')
      answers.a[0].resolve(response('a'))
      expect((await outcome(a)).error?.code).to.equal(STALE)
      expect(sdk.userData.email).to.equal('b')
    })
  })

  describe('token refresh of an old session', () => {
    const withExpiry = () => ({
      refresh_token: 'rf',
      token_expires_at: new Date(Date.now() + 3600e3).toISOString(),
    })

    it('stops the timer of the replaced session', async () => {
      await login('a', withExpiry())
      const old = sdk.expiredTokenAdapter
      expect(old._timerId).to.not.equal(null)
      await login('b')
      expect(old._timerId).to.equal(null)
    })

    it('stops the timer on logout', async () => {
      await login('a', withExpiry())
      const old = sdk.expiredTokenAdapter
      await sdk.logout()
      expect(old._timerId).to.equal(null)
    })

    it('ignores the callback of a replaced session', async () => {
      await login('a')
      const old = sdk.expiredTokenAdapter
      await login('b')
      old._onTokenRefreshed('late', 'rf', null, 'token-a')
      expect(sdk.userData.token).to.equal('token-b')
    })

    it('ignores the callback after logout', async () => {
      await login('a')
      const old = sdk.expiredTokenAdapter
      await sdk.logout()
      old._onTokenRefreshed('late', 'rf', null, 'token-a')
      expect(sdk.userData).to.deep.equal({})
    })

    it('a refresh in flight at dispose() does nothing', async () => {
      const d = deferred()
      const used = []
      const adapter = new ExpiredTokenAdapter({
        httpAdapter: { post: () => d.promise, setToken: (t) => used.push(t) },
        refreshToken: 'rf',
        expiredAt: new Date(Date.now() + 3600e3).toISOString(),
        userId: 'a',
        onTokenRefreshed: (t) => used.push(t),
        getAuthenticationStatus: () => true,
      })
      const refreshing = adapter.refreshAuthToken()
      adapter.dispose()
      d.resolve({
        body: {
          results: {
            token: 'late',
            refresh_token: 'rf2',
            token_expires_at: new Date(Date.now() + 7200e3).toISOString(),
          },
        },
      })
      await refreshing
      expect(used).to.deep.equal([])
      expect(adapter._timerId).to.equal(null)
    })
  })

  describe('custom events', () => {
    it('can be subscribed again after logout', async () => {
      await login('a')
      sdk.subscribeEvent('1', () => {})
      await sdk.logout()
      await login('b')
      sdk.subscribeEvent('1', () => {})
      expect(topics()).to.include('r/1/1/e')
    })

    const EVENT_TOPIC = 'r/1/1/e'
    const push = (client, n) =>
      client.emit('message', EVENT_TOPIC, Buffer.from(JSON.stringify({ n })))
    // the broker is unreachable here, so play the CONNACK of the current client
    const connected = () => mq().mqtt.emit('connect')
    const listen = () => {
      const got = []
      sdk.subscribeEvent('1', (e) => got.push(e.n))
      return got
    }

    it('are received exactly once on the first login', async () => {
      await login('a')
      const got = listen()
      connected()
      connected() // an automatic reconnect of the same client
      push(mq().mqtt, 1)
      expect(got).to.deep.equal([1])
    })

    it('are received exactly once after setUser replaced the client', async () => {
      await login('a')
      listen()
      const oldClient = mq().mqtt
      await login('b')
      expect(mq().mqtt).to.not.equal(oldClient)
      const got = listen()
      connected()
      connected()
      push(oldClient, 1)
      push(mq().mqtt, 2)
      expect(got).to.deep.equal([2])
    })

    it('are received exactly once after logout and identity token login', async () => {
      await login('a')
      listen()
      const oldClient = mq().mqtt
      await sdk.logout()
      // subscribed on login-success, while the old client is still in place
      let got
      const onLogin = () => (got = listen())
      sdk.events.on('login-success', onLogin)
      await identityLogin('b')
      sdk.events.off('login-success', onLogin)
      expect(mq().mqtt).to.not.equal(oldClient)
      connected()
      push(oldClient, 1)
      push(mq().mqtt, 2)
      expect(got).to.deep.equal([2])
    })

    it('of the old client do not reach the next user before it is replaced', async () => {
      await login('a')
      const oldClient = mq().mqtt
      const slow = deferred()
      config.b = slow.promise
      sdk.user_id = 'b'
      sdk.events.emit('login-success', response('b'))
      sdk._connectRealtimeAfterLogin()
      const got = listen()
      expect(mq().mqtt).to.equal(oldClient)
      push(oldClient, 1)
      expect(got).to.deep.equal([])
      slow.resolve({ url: 'h', realtime_id: 'rt-b' })
      await sdk._mqttCredentialsReady
      await tick()
      connected()
      push(mq().mqtt, 2)
      expect(got).to.deep.equal([2])
    })

    it('are published with the current user as sender', async () => {
      await login('b')
      const published = []
      mq().publish = (topic, payload) => published.push(JSON.parse(payload))
      sdk.publishEvent('1', { x: 1 })
      expect(published[0].sender).to.equal('b')
    })
  })

  it('debug logs hide topics of the previous user too', async () => {
    await login('a')
    await login('b')
    sdk.debugMQTTMode = true
    mq().emit = () => {}
    const lines = []
    const log = console.log
    console.log = (...args) => lines.push(JSON.stringify(args))
    try {
      mq().messageUpdatedHandler('rt-a/update', '{}')
      mq().channelMessageHandler('rt-a/x/c', '{}')
      mq().matcher('rt-a/zzz')
    } finally {
      console.log = log
    }
    expect(lines.join()).to.not.contain('rt-a')
    expect(lines.join()).to.contain('***')
  })
})
