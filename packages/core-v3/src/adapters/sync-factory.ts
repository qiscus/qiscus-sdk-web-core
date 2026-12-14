import { EventEmitter } from 'pietile-eventemitter'
import xs from 'xstream'
import * as Api from '../api'
import * as Decoder from '../v3/decoder'
import * as m from '../v3/model'
import * as Provider from '../provider'
import type { Storage } from '../storage'
import { IntervalProducer, tap } from '../utils/stream'

interface SynchronizeData {
  'last-message-id.new': (messageId: m.IQAccount['lastMessageId']) => void
  'message.new': (message: m.IQMessage) => void
  synchronized: () => void
  // Raw firehose (see `mqtt.ts`'s `onMessage`): the RAW (un-decoded) comments
  // from a synchronize response, emitted alongside the decoded `message.new`
  // events above. Consumers that need the raw API shape (e.g. v2's own
  // `Comment` builder) subscribe here instead of re-decoding.
  'raw-sync': (data: { lastMessageId: m.IQAccount['lastMessageId']; comments: SyncResponse.Comment[] }) => void
}

export function synchronizeFactory(
  getInterval: () => number,
  getEnableSync: () => boolean,
  getId: () => m.IQAccount['lastMessageId'],
  // @ts-ignore
  logger: (...arg: string[]) => void,
  s: Storage,
  api: Api.ApiRequester
) {
  const emitter = new EventEmitter<SynchronizeData>()
  const synchronize = (
    messageId: m.IQAccount['lastMessageId']
  ): Promise<{
    lastMessageId: m.IQAccount['lastMessageId']
    messages: m.IQMessage[]
    interval: number
    rawComments: SyncResponse.Comment[]
  }> => {
    return api
      .request<SyncResponse.RootObject>(
        Api.synchronize({
          ...Provider.withBaseUrl(s),
          ...Provider.withCredentials(s),
          lastMessageId: messageId,
          limit: 20,
        })
      )
      .then((resp) => {
        const messages = resp.results.comments.map((it) =>
          Decoder.message({
            ...it,
            room_type: it.chat_type,
          })
        )
        const lastMessageId = resp.results.meta.last_received_comment_id ?? 0
        logger(`lastMessageId:${JSON.stringify(resp.results.meta, null, 2)}`)
        return { lastMessageId, messages, interval: getInterval(), rawComments: resp.results.comments }
      })
  }

  async function processResult(result: ReturnType<typeof synchronize>) {
    let res = await result
    const messageId = res.lastMessageId
    const messages = res.messages
    if (messageId > 0) {
      emitter.emit('last-message-id.new', messageId)
    }
    messages
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
      .forEach((m) => {
        emitter.emit('message.new', m)
      })
    // Raw firehose, emitted UNSORTED after the decoded emits above — consumers
    // that need raw ordering apply their own sort rule.
    emitter.emit('raw-sync', { lastMessageId: res.lastMessageId, comments: res.rawComments })

    return result
  }

  return {
    get synchronize(): typeof synchronize {
      return (eventId) => processResult(synchronize(eventId))
    },
    get on() {
      return emitter.on.bind(emitter)
    },
    get off() {
      return emitter.off.bind(emitter)
    },
    stream() {
      return xs
        .create(new IntervalProducer(s.getAccSyncInterval, getInterval))
        .map((_) => getId())
        .filter((_) => getEnableSync())
        // A rejected request must NOT reach the stream: an error notification
        // TERMINATES an xstream stream, so one failed poll (401, offline, 5xx…)
        // would kill the sync loop permanently — no further polling, ever.
        // Swallow per-tick failures and skip that tick, which is what v2's own
        // loop did with `.catch(noop)`.
        .map((id) =>
          xs.fromPromise(
            synchronize(id).catch((err) => {
              logger(`synchronize failed, skipping this tick: ${err?.message ?? err}`)
              return null
            })
          )
        )
        .flatten()
        .filter((v): v is Exclude<typeof v, null> => v != null)
        .compose(tap((_) => emitter.emit('synchronized')))
        .compose(tap((v) => logger(`synchronize returned id: ${v.lastMessageId}`)))
        .map((v) => xs.fromPromise(processResult(Promise.resolve(v))))
        .flatten()
    },
  }
}

export declare module SyncResponse {
  export interface Extras {}

  export interface Payload {}

  export interface Avatar {
    url: string
  }

  export interface UserAvatar {
    avatar: Avatar
  }

  export interface Comment {
    chat_type: string
    comment_before_id: number
    comment_before_id_str: string
    disable_link_preview: boolean
    email: string
    extras: Extras
    id: number
    id_str: string
    is_deleted: boolean
    is_public_channel: boolean
    message: string
    payload: Payload
    room_avatar: string
    room_id: number
    room_id_str: string
    room_name: string
    status: string
    timestamp: string
    topic_id: number
    topic_id_str: string
    type: string
    unique_temp_id: string
    unix_nano_timestamp: number
    unix_timestamp: number
    user_avatar: UserAvatar
    user_avatar_url: string
    user_id: number
    user_id_str: string
    username: string
  }

  export interface Meta {
    last_received_comment_id: number
    need_clear: boolean
  }

  export interface Results {
    comments: Comment[]
    meta: Meta
  }

  export interface RootObject {
    results: Results
    status: number
  }
}
