import mitt from 'mitt'
import { getSyncAdapter as CoreGetSyncAdapter } from '@qiscus/core-v3'

/**
 * Sync-loop unification (docs/v2-full-shell-plan.md "Sync poll loop"): v2's
 * `SyncAdapter` used to own its own HTTP-poll generators
 * (`synchronizeFactory`/`synchronizeEventFactory`, deleted here). Now it
 * DELEGATES the poll loop + gating entirely to core-v3's `getSyncAdapter`
 * (`@qiscus/core-v3`), which already owns: the interval producer, the
 * MQTT-connected/disconnected interval switch, the enable/force-disable
 * gates, and the sync/sync_event HTTP calls. This facade's only job is to
 * (a) build a storage facade that maps core-v3's gate/interval getters onto
 * v2's live option getters, and (b) re-shape core-v3's RAW firehose
 * (`onRawMessages`/`onRawEvents`/`onSynchronized`) back into v2's exact mitt
 * event names/payloads/ordering/guards, so `index.js`'s `.on(...)` handlers
 * (unchanged) keep observing the same behavior as before.
 *
 * Public interface (`on`/`off`/`interval`/`enabled`/`synchronize`/
 * `synchronizeEvent`) and every emitted event shape are preserved
 * byte-for-byte; see `compat/sync-delegation.test.js`.
 */
export default function SyncAdapter(
  getDeps,
  {
    syncInterval,
    getShouldSync,
    syncOnConnect,
    lastCommentId,
    statusLogin,
    enableSync,
    enableSyncEvent,
    isMqttConnected,
    // Test seam: inject a fake `getSyncAdapter` so the facade (guard/order/
    // event-shape behavior) can be characterized without a real HTTP poll
    // loop. Defaults to core-v3's real `getSyncAdapter`.
    _getSyncAdapter,
  }
) {
  const emitter = mitt()

  // Event-side cursors. (The MESSAGE side needs none — it guards against the
  // shell's live `last_received_comment_id`; see `onRawMessages` below.)
  //
  // `emittedEventId` backs the storage facade's getLastEventId/setLastEventId
  // (core-v3's OWN cursor, which it reads to compute the next poll's id and
  // writes via its DECODED 'last-event-id.new' handler — BEFORE the raw
  // firehose fires). `lastEmittedEventId` is a SEPARATE var used only for
  // v2's own "already emitted?" guard below: if it shared `emittedEventId`,
  // core's decoded handler would advance it to the new id first, making the
  // raw-firehose guard compare the id to itself (always false) and v2 would
  // never emit. Keep them distinct.
  let emittedEventId = 0
  let lastEmittedEventId = 0

  // Delegate to the SAME storage core-v3's adapters already use
  // (`deps.storage`), overriding only the sync-specific getters below.
  //
  // This must NOT be a fresh `storageFactory()`: that one carries no appId,
  // baseUrl or token, so `Provider.withCredentials` produced a request with an
  // empty `qiscus-sdk-app-id` and the backend answered 401. Prototype
  // delegation also keeps it live — `index.js`'s `deps` getter re-syncs token
  // and currentUser on the underlying object on every access.
  const storage = Object.create(getDeps().storage)

  // Deliberately NOT overriding `getCurrentUser`: the real one is both the auth
  // gate core-v3's `shouldSync` needs AND the source of the
  // `qiscus-sdk-user-id` header. A stand-in value would break the header.

  // `getShouldSync` is v2's own "should we sync at all" decision
  // (`_forceEnableSync && isLogin`), mapped onto core-v3's inverse flag.
  storage.getForceDisableSync = () => getShouldSync() !== true
  storage.getIsSyncEnabled = () => enableSync()
  storage.getIsSyncEventEnabled = () => enableSyncEvent()

  storage.getSyncInterval = () => syncInterval()
  storage.getSyncIntervalWhenConnected = () => syncOnConnect()

  // Message poll cursor = v2's live `last_received_comment_id`; core-v3's
  // `setLastMessageId` is a no-op here because `index.js`'s
  // `last-message-id.new` handler owns that field (assigns it back onto
  // `this.last_received_comment_id`).
  storage.getLastMessageId = () => lastCommentId()
  storage.setLastMessageId = () => {}

  // Event cursor is v2-owned here (no equivalent live field on the shell).
  storage.getLastEventId = () => emittedEventId
  storage.setLastEventId = (id) => {
    emittedEventId = id
  }

  const core = (_getSyncAdapter || CoreGetSyncAdapter)({
    s: storage,
    api: getDeps().apiAdapter,
    isMqttConnected,
    logger: () => {},
  })

  core.onRawMessages(({ lastMessageId, comments }) => {
    // Compare against the LIVE cursor (`lastCommentId()` ->
    // `index.js`'s `last_received_comment_id`), which is what upstream v2 did
    // (`if (messageId > getId())`). Two reasons this must not be a local
    // "last emitted" variable:
    //
    //   1. `index.js`'s `last-message-id.new` handler assigns the cursor
    //      UNCONDITIONALLY (no `<` guard, unlike `updateLastReceivedComment`),
    //      so emitting a smaller id — notably the 0 that core-v3 substitutes
    //      when `results.meta.last_received_comment_id` is absent — RESETS the
    //      cursor to 0. The next poll then asks from 0 again, which is why
    //      `last_received_comment_id` appeared to alternate between 0 and a
    //      real id.
    //   2. Core does not advance the cursor itself here: our storage facade's
    //      `setLastMessageId` is a no-op because the shell owns that field, so
    //      the live getter is the only truth.
    if (lastMessageId > lastCommentId()) {
      comments
        .slice()
        .sort((a, b) => a.id - b.id)
        .forEach((c) => emitter.emit('message.new', c))
      emitter.emit('last-message-id.new', lastMessageId)
    }
  })

  core.onSynchronized(() => emitter.emit('synchronize', Date.now()))

  core.onRawEvents(({ lastId, delivered, read, deleted, cleared }) => {
    if (lastId > lastEmittedEventId) {
      emitter.emit('last-event-id.new', lastId)
      delivered.forEach((it) => emitter.emit('message.delivered', it))
      deleted.forEach((it) => emitter.emit('message.deleted', it))
      read.forEach((it) => emitter.emit('message.read', it))
      cleared.forEach((it) => emitter.emit('room.cleared', it))
      lastEmittedEventId = lastId
    }
  })

  return {
    get on() {
      return emitter.on
    },
    get off() {
      return emitter.off
    },
    get interval() {
      if (!statusLogin()) return 0
      // Mirrors the rule core-v3's sync adapter actually polls on
      // (`getInterval()` in adapters/sync.ts): slower while realtime is up,
      // faster while it is down. v2's original formula keyed off
      // `getShouldSync()`, which used to double as "is mqtt disconnected" — now
      // that the gate no longer carries that condition (see index.js), keying
      // off it here would always report the 5s value and misreport reality.
      return isMqttConnected() ? syncOnConnect() : syncInterval()
    },
    get enabled() {
      return enableSync()
    },
    async synchronize() {
      core.synchronize(lastCommentId())
    },
    async synchronizeEvent() {
      core.synchronizeEvent(lastEmittedEventId)
    },
  }
}
