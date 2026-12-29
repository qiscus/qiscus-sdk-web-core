import { expect } from 'chai'
import request from 'superagent'
import HttpAdapter from '../src/lib/adapters/http'
import QiscusSDK from '../src/index'

const DEAD_BROKER = 'ws://127.0.0.1:9/mqtt'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const deferred = () => {
  const d = {}
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }))
  return d
}
// settled state without hanging the test on a promise that never settles; the
// time limit starts when the result is awaited, not when the call is made
const outcome = (promise) => {
  const settled = Promise.resolve(promise).then(
    (value) => ({ value }),
    (error) => ({ error })
  )
  return {
    then: (resolve, reject) =>
      Promise.race([settled, tick(200).then(() => ({ pending: true }))]).then(
        resolve,
        reject
      ),
  }
}
const STALE = 'QISCUS_STALE_SESSION'

describe('session follow-up: late work of a previous session', () => {
  let sdk, originals, answers, logoutAnswer, logoutTokens

  beforeEach(async () => {
    originals = {
      get: HttpAdapter.prototype.get,
      post: HttpAdapter.prototype.post,
      request: request.post,
      xhr: global.XMLHttpRequest,
    }
    answers = {}
    logoutAnswer = null
    logoutTokens = []
    HttpAdapter.prototype.get = async function () {
      const id = this.userId
      return { body: { results: { url: 'h', realtime_id: 'rt-' + id, username: id, password: 'p' } } }
    }
    HttpAdapter.prototype.post = async function (path, params) {
      if (path === 'api/v2/sdk/logout') {
        logoutTokens.push(this.token)
        if (logoutAnswer != null) await logoutAnswer.promise
        return { body: {} }
      }
      if (path === 'api/v2/sdk/login_or_register') {
        const d = deferred()
        answers[params.email] = d
        return d.promise
      }
      return { body: { status: 200, results: {} } }
    }
    sdk = new QiscusSDK()
    await sdk.init({ AppId: 'app', withConfig: false, mqttURL: DEAD_BROKER })
    sdk._forceEnableSync = false
  })

  afterEach(() => {
    HttpAdapter.prototype.get = originals.get
    HttpAdapter.prototype.post = originals.post
    request.post = originals.request
    global.XMLHttpRequest = originals.xhr
    clearInterval(sdk.presensePublisherId)
    sdk.expiredTokenAdapter?._setTimer(null)
    sdk.realtimeAdapter.mqtt?.end(true)
  })

  const body = (id, email = id) => ({
    body: {
      status: 200,
      results: { user: { email, token: 'token-' + id, refresh_token: 'rf-' + id } },
    },
  })
  const startLogin = async (id) => {
    const promise = sdk.setUser(id, 'key')
    promise.catch(() => {})
    await tick(320)
    return { promise }
  }
  const login = async (id, email) => {
    const { promise } = await startLogin(id)
    answers[id].resolve(body(id, email))
    await promise
    await sdk._mqttCredentialsReady
    await tick()
  }
  const identity = (id) =>
    sdk.setUserWithIdentityToken({ user: { email: id, token: 'token-' + id }, identity_token: 'i' })
  const mq = () => sdk.realtimeAdapter
  const expectLoggedOut = () => {
    expect(sdk.isLogin).to.equal(false)
    expect(sdk.userData).to.deep.equal({})
  }

  describe('logout() while a login is in flight', () => {
    it('cancels the setUser and settles its promise', async () => {
      await login('a')
      const b = await startLogin('b')
      await sdk.logout()
      answers.b.resolve(body('b'))
      expect((await outcome(b.promise)).error?.code).to.equal(STALE)
      expectLoggedOut()
    })

    it('cancels a setUser answered while logout is still waiting', async () => {
      await login('a')
      const b = await startLogin('b')
      logoutAnswer = deferred()
      const out = sdk.logout()
      answers.b.resolve(body('b'))
      expect((await outcome(b.promise)).error?.code).to.equal(STALE)
      logoutAnswer.resolve()
      await out
      expectLoggedOut()
    })

    it('cancels a pending identity token login', async () => {
      await login('a')
      sdk.isConfigLoaded = false
      identity('b')
      await sdk.logout()
      sdk.isConfigLoaded = true
      await tick(320)
      expectLoggedOut()
    })
  })

  describe('logout answered after the next login', () => {
    it('leaves the next session alone', async () => {
      await login('a')
      logoutAnswer = deferred()
      const out = sdk.disconnect()
      await login('b')
      const adapter = sdk.expiredTokenAdapter
      logoutAnswer.resolve()
      await out
      await tick()
      expect(sdk.isLogin).to.equal(true)
      expect(sdk.userData.email).to.equal('b')
      expect(adapter._disposed).to.equal(false)
      expect(logoutTokens).to.deep.equal(['token-a'])
      expect(Object.keys(mq().mqtt._resubscribeTopics).filter((t) => t.startsWith('rt-a'))).to.deep.equal([])
    })

    it('disconnect() returns the logout promise', async () => {
      await login('a')
      const out = sdk.disconnect()
      expect(out).to.be.instanceOf(Promise)
      await out
      expectLoggedOut()
    })

    it('keeps isInit of an identity token login started meanwhile', async () => {
      await login('a')
      logoutAnswer = deferred()
      const out = sdk.logout()
      sdk.isConfigLoaded = false
      identity('b')
      logoutAnswer.resolve()
      await out
      expect(sdk.isInit).to.equal(true)
      sdk.isConfigLoaded = true
      await tick(320)
      expect(sdk.userData.email).to.equal('b')
    })
  })

  describe('uploads', () => {
    const fakeXhr = () => {
      const made = []
      global.XMLHttpRequest = class {
        constructor() { made.push(this) }
        open() {}
        setRequestHeader() {}
        send() {}
      }
      return made
    }
    const done = (xhr) => {
      xhr.status = 200
      xhr.response = JSON.stringify({ results: { file: { url: 'http://f' } } })
      xhr.onload()
    }
    const countSends = () => {
      const sends = []
      sdk.sendComment = async (...args) => sends.push(args)
      return sends
    }

    it('uploadFile posts the file for the same session', async () => {
      await login('a')
      const made = fakeXhr()
      const sends = countSends()
      sdk.uploadFile(1, 'x')
      done(made[0])
      expect(sends).to.have.length(1)
    })

    it('uploadFile of the previous user is not sent as the next one', async () => {
      await login('a')
      const made = fakeXhr()
      const sends = countSends()
      sdk.uploadFile(1, 'x')
      await login('b')
      done(made[0])
      expect(sends).to.deep.equal([])
    })

    it('upload() of the previous user does not hand out the url', async () => {
      await login('a')
      const d = deferred()
      const req = { set: () => req, attach: () => req, on: () => req, then: (a, b) => d.promise.then(a, b) }
      request.post = () => req
      const urls = []
      const result = outcome(sdk.upload('x', (err, progress, url) => url && urls.push(url)))
      await login('b')
      d.resolve({ body: { results: { file: { url: 'http://f' } } } })
      expect((await result).error?.code).to.equal(STALE)
      expect(urls).to.deep.equal([])
    })
  })

  describe('late answers of the previous user', () => {
    const calls = {
      createGroupRoom: ['roomAdapter', 'createRoom', () => sdk.createGroupRoom('g', ['x'], {}), 'groupRoomCreatedCallback'],
      addParticipantsToGroup: ['roomAdapter', 'addParticipantsToGroup', () => sdk.addParticipantsToGroup(1, ['x'])],
      removeParticipantsFromGroup: ['roomAdapter', 'removeParticipantsFromGroup', () => sdk.removeParticipantsFromGroup(1, ['x'])],
      blockUser: ['userAdapter', 'blockUser', () => sdk.blockUser('x'), 'blockUserCallback'],
      unblockUser: ['userAdapter', 'unblockUser', () => sdk.unblockUser('x'), 'unblockUserCallback'],
      deleteComment: ['userAdapter', 'deleteComment', () => sdk.deleteComment(1, ['u']), 'commentDeletedCallback'],
      resendComment: ['userAdapter', 'postComment', () => sdk.resendComment({ id: 5 })],
    }
    Object.entries(calls).forEach(([name, [adapter, method, call, callback]]) => {
      const prepare = async () => {
        await login('a')
        sdk.selected = {
          id: 1,
          participants: [{ email: 'x' }],
          comments: [{ id: 5, markAsSent() {}, markAsFailed() {} }],
        }
        const d = deferred()
        sdk[adapter][method] = () => d.promise
        return d
      }

      it(name + ' still resolves in the same session', async () => {
        const d = await prepare()
        const result = outcome(call())
        d.resolve([])
        expect(await result).to.have.property('value')
      })

      it(name + ' rejects and changes nothing for the next user', async () => {
        const d = await prepare()
        const fired = []
        if (callback) sdk.options[callback] = () => fired.push(callback)
        const result = outcome(call())
        await login('b')
        sdk.selected = { id: 1, participants: [{ email: 'x' }], comments: [] }
        d.resolve([{ email: 'x' }])
        expect((await result).error?.code).to.equal(STALE)
        expect(fired).to.deep.equal([])
        expect(sdk.selected.participants).to.deep.equal([{ email: 'x' }])
      })
    })
  })

  describe('custom event sender', () => {
    const sender = () => {
      const sent = []
      mq().publish = (topic, payload) => sent.push(JSON.parse(payload).sender)
      sdk.publishEvent('1', { n: 1 })
      return sent[0]
    }

    it('stays the logged in user until the next login succeeds', async () => {
      await login('a')
      await startLogin('b')
      expect(sender()).to.equal('a')
      answers.b.resolve(body('b'))
      await tick()
      expect(sender()).to.equal('b')
    })

    it('stays the id given to setUser when the account email differs', async () => {
      await login('a', 'A@x.com')
      expect(sender()).to.equal('a')
    })
  })

  describe('delayed offline presence after logout', () => {
    const spy = () => {
      const seen = []
      const publish = mq().publish.bind(mq())
      mq().publish = (topic, payload, options) => {
        seen.push(topic + ' ' + payload)
        publish(topic, payload, options)
      }
      return seen
    }

    it('is not buffered for the next client after closeRealtimeConnection()', async function () {
      this.timeout(8000)
      await login('a')
      await sdk.closeRealtimeConnection()
      await sdk.logout()
      await tick(3600)
      expect(mq().publishBuffer.map((p) => p.topic)).to.not.include('u/a/s')
    })

    it('is not sent through the client of the next user', async function () {
      this.timeout(8000)
      await login('a')
      await sdk.logout()
      await login('b')
      const seen = spy()
      await tick(3600)
      expect(seen.filter((s) => s.endsWith(' 0'))).to.deep.equal([])
    })

    it('is still sent when nobody logs in again', async function () {
      this.timeout(8000)
      await login('a')
      await sdk.logout()
      const seen = spy()
      await tick(3600)
      expect(seen).to.include('u/a/s 0')
    })
  })

  describe('guards of a superseded login', () => {
    it('emits login-success only for the latest identity token login', async () => {
      const seen = []
      sdk.events.on('login-success', (r) => seen.push(r.user.email))
      sdk.isConfigLoaded = false
      identity('a')
      identity('b')
      sdk.isConfigLoaded = true
      await tick(320)
      expect(seen).to.deep.equal(['b'])
    })

    it('restores the auth adapter refresh token of the live session', async () => {
      const a = await startLogin('a')
      await login('b')
      answers.a.resolve(body('a'))
      expect((await outcome(a.promise)).error?.code).to.equal(STALE)
      expect(sdk.authAdapter.userId).to.equal('b')
      expect(sdk.authAdapter.refreshToken).to.equal('rf-b')
    })
  })

  describe('logout request fails', () => {
    const failLogout = () => {
      logoutAnswer = deferred()
      const out = outcome(sdk.logout())
      return { out, fail: () => logoutAnswer.reject(Object.assign(new Error('down'), { status: 500 })) }
    }

    it('still cleans up locally and rejects', async () => {
      await login('a')
      const adapter = sdk.expiredTokenAdapter
      const client = mq().mqtt
      const { out, fail } = failLogout()
      fail()
      expect((await out).error?.status).to.equal(500)
      expectLoggedOut()
      expect(adapter._disposed).to.equal(true)
      expect(client.listeners('message')).to.not.include(mq().__mqtt_message_handler)
    })

    it('leaves the next session alone when it fails late', async () => {
      await login('a')
      const { fail } = failLogout()
      const out = sdk.logout()
      out.catch(() => {})
      await login('b')
      fail()
      expect((await outcome(out)).error?.status).to.equal(500)
      expect(sdk.userData.email).to.equal('b')
      expect(sdk.isLogin).to.equal(true)
    })
  })

  describe('setUserWithIdentityToken followed by logout()', () => {
    it('does not log in, logged in before', async () => {
      await login('a')
      identity('b')
      await sdk.logout()
      await tick(320)
      expectLoggedOut()
    })

    it('does not log in, never logged in', async () => {
      identity('a')
      await sdk.logout().catch(() => {})
      await tick(320)
      expectLoggedOut()
    })
  })

  describe('requests made after logout, answered after the next login', () => {
    const rawRoom = () => ({ id: 1, room_type: 'group', participants: [], comments: [] })

    it('chatTarget does not become the room of the next user', async () => {
      await login('a')
      await sdk.logout()
      const d = deferred()
      sdk.roomAdapter.getOrCreateRoom = () => d.promise
      sdk.userData.length = null
      const result = outcome(sdk.chatTarget('peer'))
      await login('b')
      d.resolve(rawRoom())
      expect((await result).error?.code).to.equal(STALE)
      expect(sdk.selected).to.equal(null)
      expect(sdk.userData.email).to.equal('b')
    })

    it('a room opened while logged out is not kept', async () => {
      await login('a')
      await sdk.logout()
      sdk.setActiveRoom(rawRoom())
      await login('b')
      expect(sdk.selected).to.equal(null)
    })

    it('unsent comments written while logged out are dropped', async () => {
      await login('a')
      await sdk.logout()
      sdk.userAdapter.postComment = () => Promise.reject(Object.assign(new Error('x'), { status: 500 }))
      await sdk.sendComment(1, 'by a', 'u-a').catch(() => {})
      await login('b')
      expect(sdk._pendingComments).to.deep.equal([])
    })

    it('a request made before the first login is not dropped', async () => {
      const epoch = sdk._userEpoch
      await login('a')
      expect(sdk._userEpoch).to.equal(epoch)
    })
  })

  it('custom events of the old client are dropped before it is replaced', async () => {
    await login('a')
    const oldClient = mq().mqtt
    sdk.user_id = 'b'
    sdk.events.emit('login-success', { user: { email: 'b', token: 'token-b' } })
    const got = []
    sdk.subscribeEvent('1', (e) => got.push(e.n))
    expect(mq().mqtt).to.equal(oldClient)
    oldClient.emit('message', 'r/1/1/e', Buffer.from('{"data":{},"n":1}'))
    expect(got).to.deep.equal([])
  })
})
