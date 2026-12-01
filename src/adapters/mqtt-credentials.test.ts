import { describe, expect, it } from 'vitest'
import { fetchMqttCredentials, parseMqttCredentials } from './mqtt-credentials'

describe('parseMqttCredentials', () => {
  it('returns username and password', () => {
    expect(parseMqttCredentials({ url: 'tcp://internal:1883', username: 'u', password: 'p' })).toEqual({
      username: 'u',
      password: 'p',
    })
  })

  it('treats an empty or missing username as anonymous', () => {
    expect(parseMqttCredentials({ url: 'x', username: '', password: 'p' })).toBeNull()
    expect(parseMqttCredentials({ url: 'x' })).toBeNull()
    expect(parseMqttCredentials(null)).toBeNull()
    expect(parseMqttCredentials('nope')).toBeNull()
  })

  it('defaults a missing password to an empty string', () => {
    expect(parseMqttCredentials({ username: 'u' })).toEqual({ username: 'u', password: '' })
  })
})

describe('fetchMqttCredentials', () => {
  it('reads credentials from results', async () => {
    const r = await fetchMqttCredentials(async () => ({ status: 200, results: { username: 'u', password: 'p' } }))
    expect(r).toEqual({ ok: true, credentials: { username: 'u', password: 'p' } })
  })

  it('returns ok with null credentials for an empty username', async () => {
    const r = await fetchMqttCredentials(async () => ({ results: { url: 'x', username: '', password: '' } }))
    expect(r).toEqual({ ok: true, credentials: null })
  })

  it('never throws when the request fails', async () => {
    const r = await fetchMqttCredentials(async () => {
      throw new Error('404')
    })
    expect(r.ok).toBe(false)
  })

  it('never throws when the request throws synchronously', async () => {
    const r = await fetchMqttCredentials(() => {
      throw new Error('sync')
    })
    expect(r.ok).toBe(false)
  })

  it('fails when the body has no results', async () => {
    const r = await fetchMqttCredentials(async () => ({ status: 200 }))
    expect(r.ok).toBe(false)
  })

  it('gives up after the timeout', async () => {
    const started = Date.now()
    const r = await fetchMqttCredentials(() => new Promise(() => {}), { timeout: 50 })
    expect(r.ok).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
