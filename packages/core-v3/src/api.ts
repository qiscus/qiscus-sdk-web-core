import axios from 'axios'
import { IQUser, IQChatRoom, IQMessage } from './v3/model'
import * as Encode from './encoder'
import { tryCatch } from './utils/try-catch'
import type { Storage } from './storage'

export const makeApiRequest = (storage: Storage) => ({ request: request(storage) })
export type ApiRequester = ReturnType<typeof makeApiRequest>

const request =
  (storage: Storage) =>
  <Resp extends unknown>(api: Partial<Api>): Promise<Resp> => {
    const headers = {
      ...storage.getCustomHeaders(),
      ...api.headers,
    }
    return axios({
      method: api.method,
      baseURL: api.baseUrl,
      url: api.url,
      data: api.body,
      params: api.params,
      headers,
    }).then((resp) => resp.data)
  }

type ApiRequest<O> = (o: O) => Partial<Api>

export type Api = {
  baseUrl?: string
  method: 'get' | 'post' | 'put' | 'patch' | 'delete'
  url: string
  params?: Record<string, string>
  headers?: Record<string, string>
  body?: Record<string, unknown>
}
export type withHeaders = {
  headers: {
    'qiscus-sdk-app-id': string
    'qiscus-sdk-version': string
  }
}
export type withCredentials = {
  headers: {
    'qiscus-sdk-token': string
    'qiscus-sdk-user-id': string
  }
} & withHeaders

type FnHeaders = <O extends withHeaders>() => ApiRequest<O>
const useCredentials: FnHeaders = () => (o) => ({
  headers: o.headers,
})
const useHeaders: FnHeaders = () => (o) => ({
  headers: o.headers,
})

type FnParams = <O>(fn: (o: O) => Json<any>) => ApiRequest<O>
const useParams: FnParams = (fn) => (o) => ({ params: fn(o) })

type FnUrl = (method: Api['method']) => <O extends Partial<Api>>(url: Api['url']) => ApiRequest<O>
const useUrl: FnUrl = (method) => (url) => (o) => ({
  method,
  url,
  baseUrl: o.baseUrl,
})
const useGetUrl = useUrl('get')
const usePostUrl = useUrl('post')
const usePatchUrl = useUrl('patch')
const useDeleteUrl = useUrl('delete')

type Json<O = unknown> = Record<string, O>

type useBody = <O>(fn: (o: O) => Json<unknown>) => ApiRequest<O>
const useBody: useBody = (mapper) => (o) => ({
  body: mapper(o),
})

type compose = <O>(...fns: Array<ApiRequest<O>>) => (o: O) => Api
const compose: compose =
  (...fns) =>
  (o) => {
    const { method, url, headers, params, body, baseUrl } = fns.reduce(
      (acc, fn) => ({ ...acc, ...fn(o) }),
      o
    ) as unknown as Api

    return { method, url, headers, params, body, baseUrl }
  }

export type loginOrRegisterParams = {
  userId: string
  userKey: string
  username?: string
  avatarUrl?: string
  deviceToken?: string
  extras?: Record<string, unknown>
}
export const loginOrRegister: ApiRequest<loginOrRegisterParams & withHeaders> = compose(
  usePostUrl('/login_or_register'),
  useHeaders(),
  useBody(Encode.loginOrRegister)
)

export const getNonce: ApiRequest<withHeaders> = compose(usePostUrl('/auth/nonce'), useHeaders())

export const verifyIdentityToken: ApiRequest<
  {
    identityToken: string
  } & withHeaders
> = compose(usePostUrl('/auth/verify_identity_token'), useHeaders(), useBody(Encode.verifyIdentityToken))

export const refreshToken: ApiRequest<
  {
    userId: string
    refreshToken: string
  } & withCredentials
> = compose(
  usePostUrl('/refresh_user_token'),
  useCredentials(),
  useBody((o) => ({
    user_id: o.userId,
    refresh_token: o.refreshToken,
  }))
)

export const logout: ApiRequest<
  {
    userId: string
    token: string
  } & withCredentials
> = compose(
  usePostUrl('/logout'),
  useCredentials(),
  useBody((o) => ({
    user_id: o.userId,
    token: o.token,
  }))
)

export const getProfile: ApiRequest<withCredentials> = compose(useGetUrl('/my_profile'), useHeaders())
export const patchProfile: ApiRequest<Partial<IQUser> & withCredentials> = compose(
  usePatchUrl('/my_profile'),
  useCredentials(),
  useBody((o) => Encode.patchProfile(o))
)

export const getUserList: ApiRequest<
  {
    page?: number
    limit?: number
    query?: string
  } & withCredentials
> = compose(
  useGetUrl('get_user_list'),
  useCredentials(),
  useParams((o) => ({
    page: o.page,
    limit: o.limit,
    query: o.query,
  }))
)

export const getUserPresences: ApiRequest<
  {
    userIds: IQUser['id'][]
  } & withCredentials
> = compose(
  usePostUrl('/users/status'),
  useCredentials(),
  useBody((o) => ({
    user_ids: o.userIds,
  }))
)

export const blockUser: ApiRequest<
  {
    userId: IQUser['id']
  } & withCredentials
> = compose(
  usePostUrl('/block_user'),
  useCredentials(),
  useBody((o) => ({
    user_email: o.userId,
  }))
)

export const unblockUser: ApiRequest<
  {
    userId: IQUser['id']
  } & withCredentials
> = compose(
  usePostUrl('/unblock_user'),
  useCredentials(),
  useBody((o) => ({
    user_email: o.userId,
  }))
)

export const getBlockedUsers: ApiRequest<
  {
    page?: number
    limit?: number
  } & withCredentials
> = compose(
  useGetUrl('/get_blocked_users'),
  useCredentials(),
  useParams((o) => ({
    page: String(o.page),
    limit: String(o.limit),
  }))
)

export const getTotalUnreadCount: ApiRequest<{} & withCredentials> = compose(
  useGetUrl('/total_unread_count'),
  useCredentials()
)
export const getRoomUnreadCount: ApiRequest<withCredentials> = compose(
  useGetUrl('/get_room_unread_count'),
  useCredentials()
)

export const createRoom: ApiRequest<
  {
    name: string
    userIds: IQUser['id'][]
    avatarUrl?: IQChatRoom['avatarUrl']
    extras?: IQChatRoom['extras']
  } & withCredentials
> = compose(
  usePostUrl('/create_room'),
  useCredentials(),
  useBody((it) => ({
    name: it.name,
    participants: it.userIds,
    avatar_url: it.avatarUrl,
    options: tryCatch(() => JSON.stringify(it.extras), ''),
  }))
)

export const getOrCreateRoomWithTarget: ApiRequest<
  {
    userIds: IQUser['id'][]
    extras?: IQChatRoom['extras']
  } & withCredentials
> = compose(
  usePostUrl('/get_or_create_room_with_target'),
  useCredentials(),
  useBody((o) => ({
    emails: o.userIds,
    options: JSON.stringify(o.extras),
  }))
)

export const getOrCreateRoomWithUniqueId: ApiRequest<
  {
    uniqueId: string
    name?: string
    avatarUrl?: string
    options?: Record<string, any>
  } & withCredentials
> = compose(
  usePostUrl('/get_or_create_room_with_unique_id'),
  useCredentials(),
  useBody((o) => ({
    unique_id: o.uniqueId,
    // `name`/`avatar_url` were declared on this request's params but never
    // emitted in the body — a latent miss. The v3 shell's `getChannel` only
    // ever passes `uniqueId` (so for v3 these stay `undefined` and are dropped,
    // leaving its wire request unchanged), but v2's `getOrCreateRoomByUniqueId`
    // sets a channel name/avatar on create and needs them sent — matching the
    // old `lib/adapters/room.js` body `{unique_id, name, avatar_url}`.
    name: o.name,
    avatar_url: o.avatarUrl,
  }))
)

export const getRoomById: ApiRequest<
  {
    id: IQChatRoom['id']
  } & withCredentials
> = compose(
  useGetUrl('/get_room_by_id'),
  useCredentials(),
  useParams((o) => ({ id: o.id }))
)

export const updateRoom: ApiRequest<
  {
    id: IQChatRoom['id']
    name?: IQChatRoom['name']
    avatarUrl?: IQChatRoom['avatarUrl']
    extras?: IQChatRoom['extras']
  } & withCredentials
> = compose(
  usePostUrl('/update_room'),
  useCredentials(),
  useBody((o) => ({
    id: String(o.id),
    room_name: o.name,
    avatar_url: o.avatarUrl,
    options: tryCatch(() => JSON.stringify(o.extras), null),
  }))
)

export const getUserRooms: ApiRequest<
  {
    page?: number
    limit?: number
    type?: IQChatRoom['type']
    showParticipants?: boolean
    showRemoved?: boolean
    showEmpty?: boolean
  } & withCredentials
> = compose(
  useGetUrl('/user_rooms'),
  useCredentials(),
  useParams((o) => ({
    page: o.page,
    limit: o.limit,
    show_participants: o.showParticipants ?? false,
    show_removed: o.showRemoved ?? false,
    room_type: o.type ?? 'all',
    show_empty: o.showEmpty ?? false,
  }))
)

export const getRoomInfo: ApiRequest<
  {
    roomIds?: IQChatRoom['id'][]
    roomUniqueIds?: IQChatRoom['uniqueId'][]
    showParticipants?: boolean
    showRemoved?: boolean
    page?: number
  } & withCredentials
> = compose(
  usePostUrl('/rooms_info'),
  useCredentials(),
  useBody((o) => ({
    room_id: o.roomIds?.map((it) => it.toString()),
    room_unique_id: o.roomUniqueIds,
    show_participants: o.showParticipants,
    show_removed: o.showRemoved,
  }))
)

export const getRoomParticipants: ApiRequest<
  {
    uniqueId: IQChatRoom['uniqueId']
    page?: number
    limit?: number
    sorting?: 'asc' | 'desc'
    // P5 (docs/v2-full-shell-plan.md): v2's deprecated `getRoomParticipants`
    // used old-style offset pagination (`offset`, not `page`/`limit`) — added
    // so its request can be built with this encoder instead of a bespoke one.
    // Undefined for every other caller, so it drops out of the query — v3 and
    // v2's `getParticipants` wire are both unaffected.
    offset?: number
  } & withCredentials
> = compose(
  useGetUrl('/room_participants'),
  useCredentials(),
  useParams((o) => ({
    room_unique_id: o.uniqueId,
    // `page`/`limit` were declared-but-unemitted (a latent miss). v2's
    // getParticipants paginates with them; the v3 shell's getParticipants
    // passes neither, so they stay undefined and drop out — v3 wire unchanged.
    page: o.page,
    limit: o.limit,
    sorting: o.sorting ?? 'asc',
    offset: o.offset,
  }))
)

export const addRoomParticipants: ApiRequest<
  {
    id: IQChatRoom['id']
    userIds: IQUser['id'][]
  } & withCredentials
> = compose(
  usePostUrl('/add_room_participants'),
  useCredentials(),
  useBody((o) => ({
    room_id: o.id.toString(),
    emails: o.userIds,
  }))
)

export const removeRoomParticipants: ApiRequest<
  {
    id: IQChatRoom['id']
    userIds: IQUser['id'][]
  } & withCredentials
> = compose(
  usePostUrl('/remove_room_participants'),
  useCredentials(),
  useBody((o) => ({
    room_id: o.id.toString(),
    emails: o.userIds,
  }))
)

export const postComment: ApiRequest<
  {
    roomId: IQChatRoom['id']
    text: IQMessage['text']
    uniqueId: IQMessage['uniqueId']
    type: IQMessage['type']
    payload?: IQMessage['payload']
    extras?: IQMessage['extras']
  } & withCredentials
> = compose(
  usePostUrl('/post_comment'),
  useCredentials(),
  useBody((o) => ({
    topic_id: String(o.roomId),
    comment: o.text,
    unique_temp_id: o.uniqueId,
    type: o.type,
    payload: o.payload,
    extras: o.extras,
  }))
)
export const getComment: ApiRequest<
  {
    roomId: IQChatRoom['id']
    // Optional: when omitted the `last_comment_id` query param is dropped
    // entirely (axios skips undefined params) rather than sent as 0.
    lastMessageId?: IQMessage['id']
    after?: boolean
    limit?: number
    timestamp?: string
  } & withCredentials
> = compose(
  useGetUrl('/load_comments'),
  useCredentials(),
  useParams((o) => ({
    topic_id: o.roomId,
    last_comment_id: o.lastMessageId,
    after: o.after,
    limit: o.limit,
    // `timestamp` was declared-but-unemitted (a latent miss). v2's
    // loadComments sends it; the v3 shell's getMessages never passes it, so it
    // stays undefined and drops out of the query — v3 wire unchanged.
    timestamp: o.timestamp,
  }))
)
export const updateCommentStatus: ApiRequest<
  {
    roomId: IQChatRoom['id']
    lastReadId?: IQMessage['id']
    lastReceivedId?: IQMessage['id']
  } & withCredentials
> = compose(
  usePostUrl('/update_comment_status'),
  useCredentials(),
  useBody((o) => ({
    room_id: o.roomId.toString(),
    last_comment_read_id: o.lastReadId?.toString(),
    last_comment_received_id: o.lastReceivedId?.toString(),
  }))
)
export const searchMessages: ApiRequest<
  {
    query: string
    roomId?: IQChatRoom['id']
    page?: number
    // P5 (docs/v2-full-shell-plan.md): v2's deprecated `searchMessages` sends
    // `last_comment_id` (no `page`) — added so its request can be built with
    // this encoder. Undefined for every other caller, so it drops out of the
    // body — v3 wire unaffected.
    lastCommentId?: number
  } & withCredentials
> = compose(
  usePostUrl('/search_messages'),
  useCredentials(),
  useBody((o) => ({
    query: o.query,
    room_id: o.roomId,
    page: o.page,
    last_comment_id: o.lastCommentId,
  }))
)

export const deleteMessages: ApiRequest<
  {
    uniqueIds: IQMessage['uniqueId'][]
    isForEveryone?: boolean
    isHard?: boolean
  } & withCredentials
> = compose(
  useDeleteUrl('/delete_messages'),
  useCredentials(),
  useParams((o) => ({
    unique_ids: o.uniqueIds,
    // Parameterized (default true) so v2's deleteComment(isForEveryone, isHard)
    // can pass its flags; v3 callers pass neither, so the defaults keep v3's
    // wire (is_delete_for_everyone/is_hard_delete = true) unchanged.
    is_delete_for_everyone: o.isForEveryone ?? true,
    is_hard_delete: o.isHard ?? true,
  }))
)

export const clearRooms: ApiRequest<
  {
    uniqueIds: IQChatRoom['uniqueId'][]
  } & withCredentials
> = compose(
  useDeleteUrl('/clear_room_messages'),
  useCredentials(),
  useParams((o) => ({
    room_channel_ids: o.uniqueIds,
  }))
)

export const setDeviceToken: ApiRequest<
  {
    deviceToken: string
    isDevelopment?: boolean
  } & withCredentials
> = compose(
  usePostUrl('/set_user_device_token'),
  useCredentials(),
  useBody((o) => ({
    device_token: o.deviceToken,
    device_platform: 'rn',
    is_development: o.isDevelopment ?? false,
  }))
)
export const removeDeviceToken: ApiRequest<
  {
    deviceToken: string
    isDevelopment?: boolean
  } & withCredentials
> = compose(
  usePostUrl('/remove_user_device_token'),
  useCredentials(),
  useBody((o) => ({
    device_token: o.deviceToken,
    device_platform: 'rn',
    is_development: o.isDevelopment ?? false,
  }))
)

export const synchronize: ApiRequest<
  {
    lastMessageId?: IQMessage['id']
    limit?: number
  } & withCredentials
> = compose(
  useGetUrl('/sync'),
  useCredentials(),
  useParams((o) => ({
    last_received_comment_id: o.lastMessageId ?? 0,
    limit: o.limit,
  }))
)

export const synchronizeEvent: ApiRequest<
  {
    lastEventId?: string | number
  } & withCredentials
> = compose(
  useGetUrl('/sync_event'),
  useCredentials(),
  useParams((o) => ({
    start_event_id: o.lastEventId ?? 0,
  }))
)

export const appConfig: ApiRequest<withHeaders> = compose(useGetUrl('/config'), useHeaders())

export const realtimeToken: ApiRequest<withCredentials> = compose(
  useGetUrl('/realtime_token'),
  useCredentials()
)

export const realtimeRoomToken: ApiRequest<
  { roomId: string } & withCredentials
> = compose(
  useGetUrl('/realtime_room_token'),
  useCredentials(),
  useParams((o) => ({ room_id: o.roomId }))
)

export const searchMessagesV2: ApiRequest<
  {
    query: string
    roomIds: number[]
    userId?: string
    type?: string
    roomType?: string
    page?: number
    limit?: number
  } & withCredentials
> = compose(
  usePostUrl('/search'),
  useCredentials(),
  useBody(function (o) {
    const room = ((roomType) => {
      const rType = roomType == null ? undefined : roomType === 'single' ? 'single' : 'group'
      const isPublic = roomType == null ? undefined : roomType === 'channel' ? true : false

      return {
        type: rType,
        isPublic: isPublic,
      }
    })(o.roomType)
    return {
      query: o.query,
      sender: o.userId,
      type: o.type,
      room_ids: o.roomIds.map((it) => String(it)),
      room_type: room.type,
      is_public: room.isPublic,
      page: o.page,
      limit: o.limit,
    }
  })
)

export const getFileList: ApiRequest<
  {
    roomIds?: number[]
    fileType?: string
    page?: number
    limit?: number
    sender: string
    includeExtensions?: string[]
    excludeExtensions?: string[]
  } & withCredentials
> = compose(
  usePostUrl('file_list'),
  useCredentials(),
  useBody((o) => ({
    room_ids: o.roomIds?.map((it) => String(it)),
    sender: o.sender,
    file_type: o.fileType,
    page: o.page,
    limit: o.limit,
    include_extensions: o.includeExtensions,
    exclude_extensions: o.excludeExtensions,
  }))
)

export const updateMessage: ApiRequest<
  {
    token: string
    uniqueId: string
    comment: string
    extras?: Record<string, any>
    payload?: Record<string, any>
  } & withCredentials
> = compose(
  usePostUrl('update_message'),
  useCredentials(),
  useBody((o) => {
    const body: Record<string, any> = {}
    body.token = o.token
    body.comment = o.comment
    body.unique_id = o.uniqueId
    if (o.extras != null) body.extras = o.extras
    if (o.payload != null) body.payload = o.payload
    return body
  })
)

// Deliberately sends NO `qiscus-sdk-*` headers.
//
// The broker-LB endpoint is unauthenticated node discovery, and v2 called it as a
// bare `superagent.get(brokerLbUrl)` for years. Attaching credentials turns it
// into a CORS-preflighted request, and realtime-lb.qiscus.com's
// `access-control-allow-headers` does NOT list the `qiscus-sdk-*` headers — so a
// browser blocks it and axios rejects with `Error: Network Error`, breaking LB
// failover (the client can no longer find a new broker node after a drop).
// Verified against the live endpoint on 2026-08-03 — keep this request bare.
export const getMqttNode = (s: Storage): ApiRequest<{}> => compose(useGetUrl(s.getBrokerLbUrl()))
