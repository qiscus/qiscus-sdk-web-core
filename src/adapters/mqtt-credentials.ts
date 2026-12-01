import { wrapP } from '../utils/try-catch'

export const MQTT_CONFIG_TIMEOUT = 3000

export type MqttCredentials = { username: string; password: string }

export type MqttCredentialsResult = { ok: true; credentials: MqttCredentials | null } | { ok: false; error: unknown }

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`mqtt_config timeout after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Normalize the `results` of `GET api/v2/sdk/mqtt_config` into broker credentials.
 *
 * Only `username` / `password` are used. The `url` field is ignored on purpose:
 * it is the broker sdk-api publishes to (it may be an internal host or a plain
 * TCP listener), while the browser keeps connecting to the broker it resolves
 * today (`brokerUrl` / app config `broker_url` / broker LB).
 *
 * `null` means "connect anonymously", which is the behavior before this feature.
 */
export function parseMqttCredentials(results: unknown): MqttCredentials | null {
  if (results == null || typeof results !== 'object') return null
  const { username, password } = results as Record<string, unknown>
  if (typeof username !== 'string' || username.length === 0) return null
  return { username, password: typeof password === 'string' ? password : '' }
}

/**
 * Fetch broker credentials. Never throws: any failure (endpoint not deployed,
 * network error, timeout, malformed body) resolves to `{ ok: false }`, and the
 * caller connects anonymously like before.
 *
 * @param request performs the authenticated GET and resolves to the response body
 */
export async function fetchMqttCredentials(
  request: () => Promise<any>,
  { timeout = MQTT_CONFIG_TIMEOUT }: { timeout?: number } = {}
): Promise<MqttCredentialsResult> {
  const [res, err] = await wrapP(withTimeout(Promise.resolve().then(request), timeout))
  if (err != null) return { ok: false, error: err }
  const results = res?.results
  if (results == null) return { ok: false, error: new Error('mqtt_config has no results') }
  return { ok: true, credentials: parseMqttCredentials(results) }
}
