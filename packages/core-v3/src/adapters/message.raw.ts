// @ts-ignore
import { Storage } from '../storage'
import * as Api from '../api'
import * as Provider from '../provider'
import * as model from '../v3/model'
import { nanoid } from 'nanoid/non-secure'

export const getMessageAdapterRaw = (s: Storage, api: Api.ApiRequester) => ({
  sendMessage(roomId: number, message: model.IQMessage): Promise<PostCommentResponse.RootObject> {
    const apiConfig = Api.postComment({
      ...Provider.withBaseUrl(s),
      ...Provider.withCredentials(s),
      roomId,
      type: message.type as model.IQMessage['type'],
      text: message.text,
      payload: message.payload as model.IQMessage['payload'],
      uniqueId: message.uniqueId ?? `javascript-${nanoid()}`,
      extras: message.extras as model.IQMessage['extras'],
    })
    return api.request<PostCommentResponse.RootObject>(apiConfig)
  },
  getMessages(
    roomId: number,
    // EXPERIMENT (uncommitted, per request): no `= 0` default, so a caller that
    // doesn't supply last_comment_id omits the query param entirely instead of
    // sending `last_comment_id=0`. This only affects v2, which calls this raw
    // adapter directly; v3 goes through the decoded adapter in
    // adapters/message.ts, which still defaults to 0 and keeps its wire as-is.
    lastMessageId?: number,
    limit: number = 20,
    after: boolean = false,
    timestamp?: string
  ): Promise<GetCommentsResponse.RootObject> {
    return api.request<GetCommentsResponse.RootObject>(
      Api.getComment({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        lastMessageId,
        roomId,
        after,
        limit,
        timestamp,
      })
    )
  },
  deleteMessage(
    uniqueIds: string[],
    isForEveryone?: boolean,
    isHard?: boolean
  ): Promise<DeleteCommentsResponse.RootObject> {
    return api.request<DeleteCommentsResponse.RootObject>(
      Api.deleteMessages({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        uniqueIds,
        isForEveryone,
        isHard,
      })
    )
  },
  markAsRead(roomId: number, messageId: number): Promise<UpdateCommentStatusResponse.RootObject> {
    return api.request<UpdateCommentStatusResponse.RootObject>(
      Api.updateCommentStatus({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        lastReadId: messageId,
        lastReceivedId: undefined,
        roomId,
      })
    )
  },
  markAsDelivered(roomId: number, messageId: number): Promise<UpdateCommentStatusResponse.RootObject> {
    return api.request<UpdateCommentStatusResponse.RootObject>(
      Api.updateCommentStatus({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        roomId,
        lastReceivedId: messageId,
        lastReadId: undefined,
      })
    )
  },
  async searchMessages({
    query,
    roomIds = [],
    userId,
    type,
    roomType,
    page,
    limit,
  }: {
    query: string
    roomIds: number[]
    userId?: string
    type?: string
    roomType?: string
    page?: number
    limit?: number
  }): Promise<SearchMessagesV2Response.RootObject> {
    return api.request<SearchMessagesV2Response.RootObject>(
      Api.searchMessagesV2({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        query: query,
        roomIds: roomIds,
        userId: userId,
        type: type,
        roomType: roomType,
        page: page,
        limit: limit,
      })
    )
  },
  async getFileList({
    roomIds = [],
    fileType,
    page,
    limit,
    userId,
    includeExtensions,
    excludeExtensions,
  }: {
    roomIds?: number[]
    fileType?: string
    page?: number
    limit?: number
    userId?: string
    includeExtensions?: string[]
    excludeExtensions?: string[]
  }): Promise<SearchMessagesV2Response.RootObject> {
    if (userId === undefined) {
      userId = s.getCurrentUser().id
    }

    return api.request<SearchMessagesV2Response.RootObject>(
      Api.getFileList({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        roomIds,
        fileType,
        page,
        limit,
        sender: userId,
        includeExtensions,
        excludeExtensions,
      })
    )
  },
  async updateMessage(message: model.IQMessage): Promise<PostCommentResponse.RootObject> {
    return api.request<PostCommentResponse.RootObject>(
      Api.updateMessage({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        token: s.getToken(),
        uniqueId: message.uniqueId,
        comment: message.text,
        extras: message.extras,
        payload: message.payload,
      })
    )
  },
  synchronize(lastMessageId?: number): Promise<SyncResponse.RootObject> {
    return api.request<SyncResponse.RootObject>(
      Api.synchronize({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        lastMessageId,
      })
    )
  },
  synchronizeEvent(lastEventId?: string | number): Promise<SyncEventResponse.RootObject> {
    return api.request<SyncEventResponse.RootObject>(
      Api.synchronizeEvent({
        ...Provider.withBaseUrl(s),
        ...Provider.withCredentials(s),
        lastEventId,
      })
    )
  },
})
export default getMessageAdapterRaw
export type MessageAdapterRaw = ReturnType<typeof getMessageAdapterRaw>

// region Response type
export declare module PostCommentResponse {
  export interface Avatar {
    url: string
  }

  export interface UserAvatar {
    avatar: Avatar
  }

  export interface Comment {
    comment_before_id: number
    comment_before_id_str: string
    disable_link_preview: boolean
    email: string
    extras: object
    id: number
    id_str: string
    is_deleted: boolean
    is_public_channel: boolean
    message: string
    payload: object
    room_avatar: string
    room_id: number
    room_id_str: string
    room_name: string
    room_type: string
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

  export interface Results {
    comment: Comment
  }

  export interface RootObject {
    results: Results
    status: number
  }
}
export declare module GetCommentsResponse {
  export interface Extras {}

  export interface Payload {}

  export interface Avatar {
    url: string
  }

  export interface UserAvatar {
    avatar: Avatar
  }

  export interface Comment {
    comment_before_id: number
    comment_before_id_str: string
    disable_link_preview: boolean
    email: string
    extras: Extras | null
    id: number
    id_str: string
    is_deleted: boolean
    is_public_channel: boolean
    message: string
    payload: Payload | null
    room_avatar: string
    room_id: number
    room_id_str: string
    room_name: string
    room_type: string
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

  export interface Results {
    comments: Comment[]
  }

  export interface RootObject {
    results: Results
    status: number
  }
}
export declare module DeleteCommentsResponse {
  export interface Extras {}

  export interface Payload {}

  export interface Avatar {
    url: string
  }

  export interface UserAvatar {
    avatar: Avatar
  }

  export interface Comment {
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
    room_type: string
    status: string
    timestamp: string
    topic_id: number
    topic_id_str: string
    type: string
    unique_temp_id: string
    unix_nano_timestamp: any
    unix_timestamp: number
    user_avatar: UserAvatar
    user_avatar_url: string
    user_id: number
    user_id_str: string
    username: string
  }

  export interface Results {
    comments: Comment[]
  }

  export interface RootObject {
    results: Results
    status: number
  }
}
export declare module UpdateCommentStatusResponse {
  export interface Results {
    changed: boolean
    last_comment_read_id: number
    last_comment_read_id_str: string
    last_comment_received_id: number
    last_comment_received_id_str: string
    user_id: number
    user_id_str: string
  }

  export interface RootObject {
    results: Results
    status: number
  }
}
export declare module SearchMessagesV2Response {
  export interface Extras {}

  export interface Payload {}

  export interface Avatar {
    url: string
  }

  export interface UserAvatar {
    avatar: Avatar
  }

  export interface Comment {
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
    room_type: string
    status: string
    timestamp: Date
    topic_id: number
    topic_id_str: string
    type: string
    unique_temp_id: string
    unix_nano_timestamp: any
    unix_timestamp: number
    user_avatar: UserAvatar
    user_avatar_url: string
    user_id: number
    user_id_str: string
    username: string
  }

  export interface Results {
    comments: Comment[]
    limit: number
    page: number
    total: string
  }

  export interface RootObject {
    results: Results
    status: number
  }
}
export declare module SyncResponse {
  export interface Meta {
    last_received_comment_id: number
  }

  export interface Results {
    comments: any[]
    meta: Meta
  }

  export interface RootObject {
    status: number
    results: Results
  }
}
export declare module SyncEventResponse {
  export interface RootObject {
    events: any[]
  }
}

// endregion
