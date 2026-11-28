import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'

const origin = 'https://schultes-it.de'
const endpoint = 'https://support.example/v1/ads/conversions'
const event = {
  eventName: 'contact_phone_click',
  eventId: '4d2438f9-cbd2-4f7b-ac11-909befd6a5af',
  oppref: 'example_click_reference',
}

function request(body: BodyInit | null, headers: HeadersInit = {
  Origin: origin,
  'Content-Type': 'application/json',
}) {
  return new Request(endpoint, { method: 'POST', headers, body })
}

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const limit = vi.fn<RateLimit['limit']>().mockResolvedValue({ success: true })
  const env: Parameters<typeof worker.fetch>[1] = {
    SUPPORT_GUARD: {} as DurableObjectNamespace,
    OPENAI_API_KEY: 'test-support-key',
    TURNSTILE_SECRET_KEY: 'test-turnstile-key',
    OPENAI_ADS_CONVERSIONS_KEY: 'test-conversion-key',
    OPENAI_ADS_PIXEL_ID: 'test-pixel',
    HASH_SALT: 'test-salt',
    ADS_CONVERSION_RATE_LIMIT: { limit },
  }
  return { fetch, limit, env }
}

afterEach(() => vi.unstubAllGlobals())

describe('Ads conversion endpoint', () => {
  it.each(['contact_phone_click', 'contact_email_click'])('forwards a minimal %s event', async (eventName) => {
    const { env, fetch, limit } = setup()
    const response = await worker.fetch(request(JSON.stringify({ ...event, eventName }), {
      Origin: origin,
      'Content-Type': 'application/json; charset=utf-8',
      'CF-Connecting-IP': '192.0.2.1',
    }), env)
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin)
    expect(await response.text()).toBe('')
    expect(limit).toHaveBeenCalledTimes(2)
    expect(limit.mock.calls[0][0].key).toMatch(/^[a-f0-9]{32}$/)
    expect(limit.mock.calls[1][0].key).toMatch(/^[a-f0-9]{32}$/)
    expect(limit.mock.calls[0][0].key).not.toBe(limit.mock.calls[1][0].key)
    expect(fetch).toHaveBeenCalledOnce()
    const [destination, init] = fetch.mock.calls[0]
    expect(String(destination)).toBe('https://bzr.openai.com/v1/events?pid=test-pixel')
    expect(init?.headers).toEqual({ Authorization: 'Bearer test-conversion-key', 'Content-Type': 'application/json' })
    expect(init?.redirect).toBe('manual')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(String(init?.body))).toEqual({
      validate_only: false,
      events: [{
        id: event.eventId,
        type: 'custom',
        custom_event_name: eventName,
        timestamp_ms: expect.any(Number),
        action_source: 'web',
        source_url: `${origin}/`,
        oppref: event.oppref,
        opt_out: true,
        data: { type: 'custom' },
      }],
    })
  })

  it('can validate upstream without storing the event', async () => {
    const { env, fetch } = setup()
    const response = await worker.fetch(request(JSON.stringify(event)), { ...env, OPENAI_ADS_VALIDATE_ONLY: 'true' })
    expect(response.status).toBe(204)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).validate_only).toBe(true)
  })

  it('serves the existing preflight and rejects other origins, missing setup and rate-limited traffic', async () => {
    const { env, fetch, limit } = setup()
    const preflight = await worker.fetch(new Request(endpoint, { method: 'OPTIONS', headers: { Origin: origin } }), env)
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin)

    const crossOrigin = await worker.fetch(request(JSON.stringify(event), { Origin: 'https://other.example' }), env)
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.headers.has('Access-Control-Allow-Origin')).toBe(false)

    const missingKey = await worker.fetch(request(JSON.stringify(event)), { ...env, OPENAI_ADS_CONVERSIONS_KEY: undefined })
    expect(missingKey.status).toBe(503)

    limit.mockResolvedValueOnce({ success: false })
    expect((await worker.fetch(request(JSON.stringify(event)), env)).status).toBe(429)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('checks actual body size, exact event fields and media type before contacting OpenAI', async () => {
    const { env, fetch } = setup()
    const oversized = request(' '.repeat(4_097))
    expect(oversized.headers.has('Content-Length')).toBe(false)
    expect((await worker.fetch(oversized, env)).status).toBe(413)

    for (const invalid of [
      'not JSON',
      JSON.stringify({ ...event, eventName: 'lead_created' }),
      JSON.stringify({ ...event, eventId: 'not-uuid' }),
      JSON.stringify({ ...event, oppref: '   ' }),
      JSON.stringify({ ...event, email: 'example@example.invalid' }),
    ]) {
      expect((await worker.fetch(request(invalid), env)).status).toBe(400)
    }
    expect((await worker.fetch(request(JSON.stringify(event), {
      Origin: origin,
      'Content-Type': 'text/plain',
    }), env)).status).toBe(415)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns a generic error when the provider rejects the event', async () => {
    const { env, fetch } = setup()
    fetch.mockResolvedValueOnce(new Response('provider-only details', { status: 400 }))
    const response = await worker.fetch(request(JSON.stringify(event)), env)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'service_unavailable' })
  })
})
