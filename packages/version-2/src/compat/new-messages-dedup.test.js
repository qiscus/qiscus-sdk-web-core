import { expect } from 'chai'
import mitt from 'mitt'
import QiscusSDK from '../index'
import Room from '../lib/Room'

/**
 * Pins the gate that decides whether a comment is reported to the consumer via
 * `newmessages` (-> `options.newMessagesCallback`).
 *
 * The gate used to be "is this comment already in `this.selected.comments`?",
 * which conflated two different questions. That array is also filled by the
 * RETURN-VALUE paths (`loadComments()`, `getRoomById()`, `chatTarget()`) and by
 * the handlers themselves, so a comment that had never been reported through the
 * callback could still be suppressed — and modern integrations use only the
 * callback (the room array is the legacy Vue UI's channel).
 *
 * It is now "have we already handed this comment to the consumer, by any
 * channel?" (`_reportedComments`), which keeps the anti-double-render behavior
 * while no longer muting the callback.
 */

const ROOM_ID = 3143607

function comment(id, uniqueId = `javascript-${id}`) {
  return {
    id,
    comment_before_id: id - 1,
    message: `m${id}`,
    email: 'guest-1001',
    username: 'guest-1001',
    room_id: ROOM_ID,
    topic_id: ROOM_ID,
    unique_temp_id: uniqueId,
    timestamp: '2026-08-05T01:23:36Z',
    type: 'text',
    chat_type: 'single',
    payload: {},
    extras: {},
  }
}

/**
 * A bare shell: only what these handlers touch. `setEventListeners` is what
 * registers the real handlers, but it needs adapters we don't want here — so we
 * exercise the gate through the same public pieces the handlers use
 * (`_wasCommentReported`/`_markCommentReported`) plus the real `newmessages`
 * listener chain via `events`.
 */
function makeShell({ newMessagesCallback }) {
  const q = Object.create(QiscusSDK.prototype)
  q.events = mitt()
  q.options = { newMessagesCallback }
  q.lastReceiveMessages = []
  q._reportedComments = new Set()
  q._reportedCommentsOrder = []
  q.selected = null
  q.logging = () => {}
  // The single hop the real listener makes to reach the consumer.
  q.events.on('newmessages', (comments) => q._callNewMessagesCallback(comments))
  return q
}

describe('newmessages dedup gate', () => {
  it('reports a comment that sits in selected.comments but was never reported', () => {
    const reported = []
    const q = makeShell({ newMessagesCallback: (c) => reported.push(c[0].message) })

    const c = comment(4473418480)
    // Exactly the situation that used to mute the callback: the comment is in
    // the room array (e.g. it arrived there via getRoomById's return value being
    // discarded by the caller) but was never handed to the consumer.
    q.selected = new Room({ id: ROOM_ID, name: 'g', comments: [c] })

    expect(q._wasCommentReported(c)).to.equal(false)
    q._markCommentReported(c)
    q.events.emit('newmessages', [c])

    expect(reported).to.deep.equal(['m4473418480'])
  })

  it('does not report the same comment twice (anti double-render)', () => {
    const reported = []
    const q = makeShell({ newMessagesCallback: (c) => reported.push(c[0].message) })

    const c = comment(4473418481)
    q._markCommentReported(c)
    q.events.emit('newmessages', [c])
    // Second delivery — e.g. the MQTT echo after sync already delivered it.
    expect(q._wasCommentReported(c)).to.equal(true)

    expect(reported).to.deep.equal(['m4473418481'])
  })

  it('matches a pending comment to its server echo by unique id', () => {
    const q = makeShell({ newMessagesCallback: () => {} })

    // Pending comment: no server id yet, only the unique id.
    q._markCommentReported({ id: null, unique_temp_id: 'bq-123' })
    // The echo carries a real id AND the same unique id.
    expect(q._wasCommentReported({ id: 999, unique_temp_id: 'bq-123' })).to.equal(true)
  })

  it('does not match two different pending comments on empty ids', () => {
    const q = makeShell({ newMessagesCallback: () => {} })

    q._markCommentReported({ id: null, unique_temp_id: 'bq-1' })
    expect(q._wasCommentReported({ id: null, unique_temp_id: 'bq-2' })).to.equal(false)
    // id 0 must not be treated as a real id either.
    q._markCommentReported({ id: 0, unique_temp_id: '' })
    expect(q._wasCommentReported({ id: 0, unique_temp_id: '' })).to.equal(false)
  })

  it('marks everything handed over as a return value', () => {
    const q = makeShell({ newMessagesCallback: () => {} })

    q._markCommentsReported([comment(1), comment(2)])
    expect(q._wasCommentReported(comment(1))).to.equal(true)
    expect(q._wasCommentReported(comment(2))).to.equal(true)
    expect(q._wasCommentReported(comment(3))).to.equal(false)
    // Non-arrays are ignored rather than throwing.
    expect(() => q._markCommentsReported(undefined)).to.not.throw()
  })

  it('bounds the tracker so a long session cannot grow it forever', () => {
    const q = makeShell({ newMessagesCallback: () => {} })

    for (let i = 1; i <= 1200; i++) q._markCommentReported(comment(i, `u${i}`))

    // Two keys per comment (id + unique id), capped at 1000 total.
    expect(q._reportedCommentsOrder.length).to.equal(1000)
    expect(q._reportedComments.size).to.equal(1000)
    // Newest survive, oldest are evicted.
    expect(q._wasCommentReported(comment(1200, 'u1200'))).to.equal(true)
    expect(q._wasCommentReported(comment(1, 'u1'))).to.equal(false)
  })
})
