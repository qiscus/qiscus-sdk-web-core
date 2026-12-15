import chai, { expect } from 'chai'
import spy from 'chai-spies'
import CustomEvent from '../src/lib/adapters/custom-event'

chai.use(spy)

describe('CustomEvent', function () {
  let customEvent = null
  let mqttAdapter = null
  beforeEach(() => {
    const mockedEvents = {}
    mqttAdapter = {
      mqtt: {
        _resubscribeTopics: [],
        on (type, callback) {
          mockedEvents[type] = callback
        },
        sendEvent (roomId, payload) {
          mockedEvents['message'](`r/${roomId}/${roomId}/e`, payload)
        },
        publish (topic, payload) {
          if (mockedEvents['message'] && mockedEvents[topic]) {
            mockedEvents['message'](topic, payload)
          }
        },
        subscribe (topic) {
          mockedEvents[topic] = true
        },
        unsubscribe (topic) {
          mockedEvents[topic] = null
          delete mockedEvents[topic]
        }
      }
    }

    customEvent = CustomEvent(mqttAdapter, '1234')
  })

  describe('#publishEvent', () => {
    it('should throw error when roomId are not provided', () => {
      const fn = () => customEvent.publishEvent()
      expect(fn).to.throw('`roomId` required')
    })
    it('should throw error when payload are not provided', () => {
      const fn = () => customEvent.publishEvent('123')
      expect(fn).to.throw('`payload` required')
    })
    it('should throw error when roomID are not string', () => {
      const fn = () => customEvent.publishEvent(123)
      expect(fn).to.throw(TypeError)
    })
    it('should throw error when payload are not an object', () => {
      const fn = () => customEvent.publishEvent('12345', 'payload-here')
      expect(fn).to.throw(TypeError)
    })
  })

  describe('#subscribeEvent', () => {
    it('should throw error when roomId are not provided', () => {
      const fn = () => customEvent.subscribeEvent()
      expect(fn).to.throw(Error, '`roomId` required')
    })
    it('should throw error when callback are not provided', () => {
      const fn = () => customEvent.subscribeEvent('123')
      expect(fn).to.throw(Error, '`callback` required')
    })
    it('should throw error when roomId are not string', () => {
      const fn = () => customEvent.subscribeEvent(123)
      expect(fn).to.throw(TypeError, '`roomId` must have type of string')
    })
    it('should throw error when callback are not function', () => {
      const fn = () => customEvent.subscribeEvent('123', {})
      expect(fn).to.throw(TypeError, '`callback` must have type of function')
    })

    it('should receive data from with the correct data', () => {
      const userId = 'user123'
      const roomId = '12345'
      const realPayload = { event: 'playing music', active: true }
      const payload = { sender: userId, data: realPayload }
      const cb = chai.spy(() => {})

      customEvent.subscribeEvent(roomId, cb)
      mqttAdapter.mqtt.sendEvent(roomId, JSON.stringify({
        sender: userId,
        data: realPayload
      }))

      expect(cb).to.be.called.once
      expect(cb).to.be.called.with(payload)
    })
  })

  describe('#unsubscribeEvent', () => {
    it('should throw error when roomId are not provided', () => {
      const fn = () => customEvent.unsubscribeEvent()
      expect(fn).to.throw(Error, '`roomId` required')
    })
    it('should throw error when roomId are not string', () => {
      const fn = () => customEvent.unsubscribeEvent(123)
      expect(fn).to.throw(TypeError, '`roomId` must have type of string')
    })
    it('should not calling callback after unsubscribe', () => {
      const roomId = '12345'
      const callback = chai.spy(() => {})
      customEvent.subscribeEvent(roomId, callback)
      customEvent.unsubscribeEvent(roomId)
      mqttAdapter.mqtt.sendEvent(roomId, { s: 'something' })
      expect(callback).to.not.be.called()
    })
  })

  describe('gateway (phoenix/both) transport', () => {
    let gwAdapter = null

    beforeEach(() => {
      const handlers = {}
      const em = {
        handlers: {},
        on (name, cb) { this.handlers[name] = cb },
        emit (name, data) { if (this.handlers[name]) this.handlers[name](data) }
      }
      gwAdapter = {
        calls: [],
        emitter: em,
        mqtt: {
          on (type, callback) { handlers[type] = callback },
          sendEvent (roomId, payload) {
            handlers['message']('r/' + roomId + '/' + roomId + '/e', payload)
          }
        },
        on: (...a) => em.on(...a),
        publishCustomEvent (roomId, msg) { this.calls.push(['publishCustomEvent', roomId, msg]) },
        subscribeCustomEvent (roomId) { this.calls.push(['subscribeCustomEvent', roomId]) },
        unsubscribeCustomEvent (roomId) { this.calls.push(['unsubscribeCustomEvent', roomId]) },
        publish (topic, payload) { this.calls.push(['publish', topic, payload]) },
        subscribe (topic) { this.calls.push(['subscribe', topic]) },
        unsubscribe (topic) { this.calls.push(['unsubscribe', topic]) }
      }
      customEvent = CustomEvent(gwAdapter, 'agent@example.com')
    })

    it('publishEvent delegates to the gateway API with {sender, data}, not the MQTT topic', () => {
      customEvent.publishEvent('99', { playing: true })
      expect(gwAdapter.calls).to.deep.equal([
        ['publishCustomEvent', '99', { sender: 'agent@example.com', data: { playing: true } }]
      ])
    })

    it('subscribeEvent delegates and delivers gateway events as {sender, data}', () => {
      const cb = chai.spy(() => {})
      customEvent.subscribeEvent('99', cb)
      expect(gwAdapter.calls).to.deep.equal([['subscribeCustomEvent', '99']])
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 'cust@example.com', data: { track: 'a' } })
      expect(cb).to.be.called.once
      expect(cb).to.be.called.with({ sender: 'cust@example.com', data: { track: 'a' } })
      customEvent.unsubscribeEvent('99')
      expect(gwAdapter.calls).to.deep.equal([
        ['subscribeCustomEvent', '99'],
        ['unsubscribeCustomEvent', '99']
      ])
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 'cust@example.com', data: { track: 'b' } })
      expect(cb).to.be.called.once
    })

    it('both: the same event on the other transport is deduped (both orders)', () => {
      const cb = chai.spy(() => {})
      const payload = JSON.stringify({ sender: 'cust@example.com', data: { track: 'a' } })
      customEvent.subscribeEvent('99', cb)
      gwAdapter.mqtt.sendEvent('99', payload)
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 'cust@example.com', data: { track: 'a' } })
      expect(cb).to.be.called.once
      // reverse order for a different payload
      const payload2 = JSON.stringify({ sender: 'cust@example.com', data: { track: 'b' } })
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 'cust@example.com', data: { track: 'b' } })
      gwAdapter.mqtt.sendEvent('99', payload2)
      expect(cb).to.be.called.twice
    })

    it('both: dedups across different key order and sender case', () => {
      const cb = chai.spy(() => {})
      customEvent.subscribeEvent('99', cb)
      gwAdapter.mqtt.sendEvent('99', '{"sender":"Agent@Example.com","data":{"b":1,"a":{"y":1,"x":[{"q":1,"p":2}]}}}')
      gwAdapter.emitter.emit('custom-event', {
        roomId: '99',
        sender: 'agent@example.com',
        data: { a: { x: [{ p: 2, q: 1 }], y: 1 }, b: 1 }
      })
      expect(cb).to.be.called.once
    })

    it('both: dedup does not depend on sender (user_id may differ from token email)', () => {
      const cb = chai.spy(() => {})
      customEvent.subscribeEvent('99', cb)
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 'agent@example.com', data: { k: 1 } })
      gwAdapter.mqtt.sendEvent('99', JSON.stringify({ sender: 'some-user-id', data: { k: 1 } }))
      expect(cb).to.be.called.once
      // different data is still delivered
      gwAdapter.mqtt.sendEvent('99', JSON.stringify({ sender: 'some-user-id', data: { k: 2 } }))
      expect(cb).to.be.called.twice
    })

    it('re-attaches the MQTT listener when the client is replaced', () => {
      const cb = chai.spy(() => {})
      customEvent.subscribeEvent('99', cb)
      const handlers = {}
      gwAdapter.mqtt = { on (type, f) { handlers[type] = f } }
      // new client: nothing heard until it announces itself
      gwAdapter.emitter.emit('connected')
      expect(handlers.message).to.be.a('function')
      handlers.message('r/99/99/e', JSON.stringify({ sender: 'x', data: { n: 1 } }))
      expect(cb).to.be.called.once
      // same client again: no second listener
      const first = handlers.message
      gwAdapter.emitter.emit('reconnect')
      expect(handlers.message).to.equal(first)
    })

    it('after the gateway drops the room, the next subscribeEvent joins again', () => {
      const cb = chai.spy(() => {})
      customEvent.subscribeEvent('99', cb)
      gwAdapter.emitter.emit('custom-event-room-lost', { roomId: '99' })
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 's', data: { n: 1 } })
      expect(cb).to.not.be.called()
      customEvent.subscribeEvent('99', cb)
      expect(gwAdapter.calls.filter((x) => x[0] === 'subscribeCustomEvent')).to.have.length(2)
      gwAdapter.emitter.emit('custom-event', { roomId: '99', sender: 's', data: { n: 2 } })
      expect(cb).to.be.called.once
    })

    it('both: a repeat on the SAME transport is a new event, not a copy', () => {
      const cb = chai.spy(() => {})
      const payload = JSON.stringify({ sender: 'cust@example.com', data: { track: 'a' } })
      customEvent.subscribeEvent('99', cb)
      gwAdapter.mqtt.sendEvent('99', payload)
      gwAdapter.mqtt.sendEvent('99', payload)
      expect(cb).to.be.called.twice
    })
  })
})
