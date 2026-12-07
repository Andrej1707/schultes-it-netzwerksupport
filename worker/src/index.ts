import {
  INPUT_BLOCKED_REPLY,
  BUSINESS_SYSTEM_PROMPT,
  SAFE_FALLBACK_REPLY,
} from './knowledge'
import {
  hourBucket,
  MAX_HISTORY_MESSAGES,
  MAX_OUTPUT_TOKENS,
  minuteBucket,
  normalizeMessage,
  parsePositiveLimit,
  reserveTokenUpperBound,
  SESSION_TTL_MS,
  utcDay,
} from './limits'
import {
  BASIC_SUPPORT_ADAPTER_PROMPT,
  BASIC_SUPPORT_CATEGORIES,
  BASIC_SUPPORT_STEP_IDS,
  classifySupportIntent,
  containsDisallowedOutput,
  getBasicSupportReply,
  isBasicSupportDialogueFollowUp,
  OUT_OF_SCOPE_REPLY,
  renderBasicSupportPlan,
} from './policy'
import {
  directContactSentence,
  resolveSupportLocation,
  supportContextInstructions,
  type SupportLocationContext,
} from './supportContext'
import {
  SUPPORT_CHAT_PROCESSING_TIMEOUT_MS,
  SUPPORT_MODEL_TIMEOUT_MS,
  SUPPORT_MODERATION_TIMEOUT_MS,
} from '../../src/support/timing'

type ChatMessage = {
  role: 'user' | 'assistant'
  content: string
}

type SessionRecord = {
  createdAt: number
  expiresAt: number
  ipHash: string
  minute: number
  minuteCount: number
  hour: number
  hourCount: number
  day: string
  dayTokens: number
  inFlight: boolean
  history: ChatMessage[]
  basicHelpGiven: boolean
}

type IpRecord = {
  minute: number
  minuteCount: number
  hour: number
  hourCount: number
  day: string
  dayCount: number
  expiresAt: number
}

type Env = {
  SUPPORT_GUARD: DurableObjectNamespace
  OPENAI_API_KEY: string
  TURNSTILE_SECRET_KEY: string
  HASH_SALT: string
  ALLOWED_ORIGINS?: string
  TURNSTILE_HOSTNAMES?: string
  OPENAI_MODEL?: string
  OPENAI_BASE_URL?: string
  OPENAI_ADS_CONVERSIONS_KEY?: string
  OPENAI_ADS_PIXEL_ID?: string
  OPENAI_ADS_VALIDATE_ONLY?: string
  ADS_CONVERSION_RATE_LIMIT?: RateLimit
  TURNSTILE_VERIFY_URL?: string
  DAILY_TOKEN_LIMIT?: string
  SESSION_DAILY_TOKEN_LIMIT?: string
  SESSION_RPM_LIMIT?: string
  SESSION_HOURLY_LIMIT?: string
  IP_RPM_LIMIT?: string
  IP_HOURLY_LIMIT?: string
  IP_DAILY_LIMIT?: string
}

type Reservation = {
  session: SessionRecord
  reservedTokens: number
  usageKey: string
  sessionKey: string
}

const DEFAULT_OPENAI_MODEL = 'gpt-5.6-terra'
const ADS_CONVERSION_SOURCE = 'https://schultes-it.de/'
const ADS_CONVERSION_BODY_LIMIT = 4_096
const ADS_CONVERSION_TIMEOUT_MS = 5_000
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
}

function json(data: unknown, status = 200, extraHeaders: HeadersInit = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  })
}

function allowedOrigins(env: Env) {
  return new Set(
    (env.ALLOWED_ORIGINS ?? 'https://schultes-it.de')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  )
}

function corsHeaders(origin: string) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  }
}

async function readJson(request: Request) {
  const contentLength = Number.parseInt(request.headers.get('content-length') ?? '0', 10)
  if (contentLength > 16_384) throw new Error('payload_too_large')
  return request.json() as Promise<Record<string, unknown>>
}

async function hmac(value: string, secret: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
  return [...new Uint8Array(signature)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

async function verifyTurnstile(token: string, ip: string, env: Env) {
  if (!env.TURNSTILE_SECRET_KEY) return false
  const form = new FormData()
  form.set('secret', env.TURNSTILE_SECRET_KEY)
  form.set('response', token)
  form.set('remoteip', ip)
  form.set('idempotency_key', crypto.randomUUID())

  const response = await fetch(
    env.TURNSTILE_VERIFY_URL ?? 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    { method: 'POST', body: form, signal: AbortSignal.timeout(10_000) },
  )
  if (!response.ok) return false
  const result = (await response.json()) as {
    success?: boolean
    hostname?: string
    action?: string
    metadata?: { result_with_testing_key?: boolean }
  }
  const usesTestingKey = result.metadata?.result_with_testing_key === true
  if (!result.success || (!usesTestingKey && result.action !== 'support_session')) return false

  const hostnames = (env.TURNSTILE_HOSTNAMES ?? '')
    .split(',')
    .map((hostname) => hostname.trim())
    .filter(Boolean)
  return usesTestingKey || hostnames.length === 0 || (result.hostname ? hostnames.includes(result.hostname) : false)
}

async function moderate(text: string, env: Env, deadline: AbortSignal) {
  const response = await fetch(`${env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'}/moderations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: 'omni-moderation-latest', input: text }),
    signal: AbortSignal.any([deadline, AbortSignal.timeout(SUPPORT_MODERATION_TIMEOUT_MS)]),
  })
  if (!response.ok) throw new Error(`moderation_${response.status}`)
  const payload = (await response.json()) as { results?: Array<{ flagged?: boolean }> }
  return payload.results?.[0]?.flagged === true
}

function extractOutputText(payload: Record<string, unknown>) {
  if (typeof payload.output_text === 'string') return payload.output_text.trim()
  const output = Array.isArray(payload.output) ? payload.output : []
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    const content = Array.isArray((item as { content?: unknown }).content)
      ? (item as { content: unknown[] }).content
      : []
    for (const part of content) {
      if (
        part &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'output_text' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        return (part as { text: string }).text.trim()
      }
    }
  }
  return ''
}

async function createModelResponse(
  session: SessionRecord,
  message: string,
  sessionId: string,
  location: SupportLocationContext | undefined,
  env: Env,
  deadline: AbortSignal,
) {
  const input = [...session.history, { role: 'user' as const, content: message }]
  const safetyId = await hmac(sessionId, env.HASH_SALT)
  const response = await fetch(`${env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
      // Preserve the previous non-reasoning behavior within the short reply budget.
      reasoning: { effort: 'none' },
      instructions: `${BUSINESS_SYSTEM_PROMPT}\n\n${supportContextInstructions(location)}`,
      input,
      tools: [],
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false,
      safety_identifier: `support_${safetyId}`,
    }),
    signal: AbortSignal.any([deadline, AbortSignal.timeout(SUPPORT_MODEL_TIMEOUT_MS)]),
  })

  if (!response.ok) throw new Error(`responses_${response.status}`)
  const payload = (await response.json()) as Record<string, unknown> & {
    usage?: { total_tokens?: number }
  }
  const text = extractOutputText(payload)
  if (!text) throw new Error('empty_response')
  return {
    text,
    totalTokens: Math.max(0, payload.usage?.total_tokens ?? 0),
  }
}

async function createBasicSupportResponse(
  session: SessionRecord,
  message: string,
  sessionId: string,
  location: SupportLocationContext | undefined,
  env: Env,
  deadline: AbortSignal,
) {
  const safetyId = await hmac(sessionId, env.HASH_SALT)
  const response = await fetch(`${env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
      reasoning: { effort: 'none' },
      instructions: `${BASIC_SUPPORT_ADAPTER_PROMPT}\n\n${supportContextInstructions(location)}`,
      input: [...session.history, { role: 'user', content: message }],
      tools: [],
      text: {
        format: {
          type: 'json_schema',
          name: 'basic_support_plan',
          strict: true,
          schema: {
            type: 'object',
            properties: {
              category: { type: 'string', enum: BASIC_SUPPORT_CATEGORIES },
              decision: { type: 'string', enum: ['assist', 'escalate'] },
              intro: { type: 'string', maxLength: 220 },
              step_ids: {
                type: 'array',
                items: { type: 'string', enum: BASIC_SUPPORT_STEP_IDS },
                minItems: 0,
                maxItems: 3,
              },
              question: { type: 'string', maxLength: 180 },
              closing: { type: 'string', maxLength: 220 },
            },
            required: ['category', 'decision', 'intro', 'step_ids', 'question', 'closing'],
            additionalProperties: false,
          },
        },
      },
      max_output_tokens: 250,
      store: false,
      safety_identifier: `support_${safetyId}`,
    }),
    signal: AbortSignal.any([deadline, AbortSignal.timeout(SUPPORT_MODEL_TIMEOUT_MS)]),
  })

  if (!response.ok) throw new Error(`basic_responses_${response.status}`)
  const payload = (await response.json()) as Record<string, unknown> & {
    usage?: { total_tokens?: number }
  }
  const output = extractOutputText(payload)
  if (!output) throw new Error('empty_basic_response')
  const result = renderBasicSupportPlan(
    JSON.parse(output),
    directContactSentence(location),
  )
  if (!result) throw new Error('invalid_basic_response')
  return { ...result, totalTokens: Math.max(0, payload.usage?.total_tokens ?? 0) }
}

export class SupportGuard {
  private state: DurableObjectState
  private env: Env

  constructor(state: DurableObjectState, env: Env) {
    this.state = state
    this.env = env
  }

  async fetch(request: Request) {
    const url = new URL(request.url)
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

    try {
      const body = await readJson(request)
      if (url.pathname === '/session') return this.createSession(body)
      if (url.pathname === '/chat') return this.chat(body)
      return json({ error: 'not_found' }, 404)
    } catch (error) {
      console.error('SupportGuard request failed', error instanceof Error ? error.message : 'unknown')
      return json({ error: 'service_unavailable' }, 503)
    }
  }

  private async createSession(body: Record<string, unknown>) {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const ipHash = typeof body.ipHash === 'string' ? body.ipHash : ''
    if (!sessionId || !ipHash) return json({ error: 'invalid_session' }, 400)

    const now = Date.now()
    const hour = hourBucket(now)
    const verificationKey = `verify:${ipHash}`
    const accepted = await this.state.storage.transaction(async (transaction) => {
      const verification = (await transaction.get<{ hour: number; count: number }>(verificationKey)) ?? {
        hour,
        count: 0,
      }
      const count = verification.hour === hour ? verification.count : 0
      if (count >= 10) return false
      await transaction.put(verificationKey, { hour, count: count + 1, expiresAt: now + SESSION_TTL_MS })
      const session: SessionRecord = {
        createdAt: now,
        expiresAt: now + SESSION_TTL_MS,
        ipHash,
        minute: minuteBucket(now),
        minuteCount: 0,
        hour,
        hourCount: 0,
        day: utcDay(now),
        dayTokens: 0,
        inFlight: false,
        history: [],
        basicHelpGiven: false,
      }
      await transaction.put(`session:${sessionId}`, session)
      return true
    })

    if (!accepted) return json({ error: 'verification_rate_limited' }, 429)
    if ((await this.state.storage.getAlarm()) === null) {
      await this.state.storage.setAlarm(now + 6 * 60 * 60 * 1_000)
    }
    return json({ ok: true, expiresAt: now + SESSION_TTL_MS })
  }

  private async chat(body: Record<string, unknown>) {
    const deadline = AbortSignal.timeout(SUPPORT_CHAT_PROCESSING_TIMEOUT_MS)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const message = normalizeMessage(body.message)
    const location = resolveSupportLocation(body.contextId ?? body.locationId)
    if (!sessionId || !message) return json({ error: 'invalid_message' }, 400)

    const reservation = await this.reserve(sessionId, message)
    if (reservation instanceof Response) return reservation

    let actualTokens = 0
    try {
      const intent = classifySupportIntent(message)
      const continuesSupportDialogue =
        reservation.session.basicHelpGiven && isBasicSupportDialogueFollowUp(message)

      if (intent === 'out-of-scope') {
        await this.finish(reservation, 0, { message, reply: OUT_OF_SCOPE_REPLY })
        return json({ reply: OUT_OF_SCOPE_REPLY, blocked: true, escalated: true })
      }

      if (await moderate(message, this.env, deadline)) {
        await this.finish(reservation, 0, {
          message,
          reply: INPUT_BLOCKED_REPLY,
        })
        return json({ reply: INPUT_BLOCKED_REPLY, blocked: true, escalated: true })
      }

      if (intent === 'basic-support' || continuesSupportDialogue) {
        let reply = getBasicSupportReply(message)
        let escalated = false
        try {
          const generated = await createBasicSupportResponse(
            reservation.session,
            message,
            sessionId,
            location,
            this.env,
            deadline,
          )
          actualTokens = generated.totalTokens > 0 ? generated.totalTokens : reservation.reservedTokens
          reply = generated.reply
          escalated = generated.escalated
        } catch (error) {
          console.error(
            'Basic support adaptation failed; using safe fallback',
            error instanceof Error ? error.message : 'unknown',
          )
        }
        await this.finish(reservation, actualTokens, { message, reply, basicHelpGiven: true })
        return json({ reply, blocked: false, escalated })
      }

      const generated = await createModelResponse(
        reservation.session,
        message,
        sessionId,
        location,
        this.env,
        deadline,
      )
      actualTokens = generated.totalTokens > 0 ? generated.totalTokens : reservation.reservedTokens
      const outputFlagged =
        containsDisallowedOutput(generated.text) || (await moderate(generated.text, this.env, deadline))
      const reply = outputFlagged ? SAFE_FALLBACK_REPLY : generated.text
      await this.finish(reservation, actualTokens, {
        message,
        reply,
        basicHelpGiven: false,
      })
      return json({ reply, blocked: outputFlagged, escalated: outputFlagged })
    } catch (error) {
      if (actualTokens > 0) await this.finish(reservation, actualTokens, null)
      else await this.release(reservation)
      console.error('AI support request failed', error instanceof Error ? error.message : 'unknown')
      if (deadline.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        return json({ error: 'assistant_timeout' }, 504)
      }
      return json({ error: 'assistant_unavailable' }, 503)
    }
  }

  private async reserve(sessionId: string, message: string): Promise<Reservation | Response> {
    const now = Date.now()
    const day = utcDay(now)
    const minute = minuteBucket(now)
    const hour = hourBucket(now)
    const sessionKey = `session:${sessionId}`
    const usageKey = `usage:${day}`
    const dailyLimit = parsePositiveLimit(this.env.DAILY_TOKEN_LIMIT, 1_000_000)
    const sessionDailyLimit = parsePositiveLimit(this.env.SESSION_DAILY_TOKEN_LIMIT, 40_000)
    const sessionRpm = parsePositiveLimit(this.env.SESSION_RPM_LIMIT, 5)
    const sessionHourly = parsePositiveLimit(this.env.SESSION_HOURLY_LIMIT, 30)
    const ipRpm = parsePositiveLimit(this.env.IP_RPM_LIMIT, 12)
    const ipHourly = parsePositiveLimit(this.env.IP_HOURLY_LIMIT, 100)
    const ipDaily = parsePositiveLimit(this.env.IP_DAILY_LIMIT, 150)

    return this.state.storage.transaction(async (transaction) => {
      const session = await transaction.get<SessionRecord>(sessionKey)
      if (!session || session.expiresAt <= now) return json({ error: 'session_expired' }, 401)
      if (session.inFlight) return json({ error: 'request_in_progress' }, 409)

      const minuteCount = session.minute === minute ? session.minuteCount : 0
      const hourCount = session.hour === hour ? session.hourCount : 0
      const sessionDayTokens = session.day === day ? session.dayTokens : 0
      if (minuteCount >= sessionRpm || hourCount >= sessionHourly) {
        return json({ error: 'rate_limited' }, 429)
      }

      const ipKey = `ip:${session.ipHash}`
      const currentIp = (await transaction.get<IpRecord>(ipKey)) ?? {
        minute,
        minuteCount: 0,
        hour,
        hourCount: 0,
        day,
        dayCount: 0,
        expiresAt: now + SESSION_TTL_MS,
      }
      const currentIpMinuteCount = currentIp.minute === minute ? currentIp.minuteCount : 0
      const currentIpHourCount = currentIp.hour === hour ? currentIp.hourCount : 0
      const currentIpDayCount = currentIp.day === day ? currentIp.dayCount : 0
      if (
        currentIpMinuteCount >= ipRpm ||
        currentIpHourCount >= ipHourly ||
        currentIpDayCount >= ipDaily
      ) {
        return json({ error: 'rate_limited' }, 429)
      }

      const reservedTokens = reserveTokenUpperBound(
        BUSINESS_SYSTEM_PROMPT,
        session.history,
        message,
      )
      const globalUsage = (await transaction.get<number>(usageKey)) ?? 0
      if (globalUsage + reservedTokens > dailyLimit) return json({ error: 'daily_limit_reached' }, 429)
      if (sessionDayTokens + reservedTokens > sessionDailyLimit) {
        return json({ error: 'session_limit_reached' }, 429)
      }

      const updatedSession: SessionRecord = {
        ...session,
        minute,
        minuteCount: minuteCount + 1,
        hour,
        hourCount: hourCount + 1,
        day,
        dayTokens: sessionDayTokens + reservedTokens,
        inFlight: true,
      }
      const updatedIp: IpRecord = {
        minute,
        minuteCount: currentIpMinuteCount + 1,
        hour,
        hourCount: currentIpHourCount + 1,
        day,
        dayCount: currentIpDayCount + 1,
        expiresAt: now + SESSION_TTL_MS,
      }
      await transaction.put(sessionKey, updatedSession)
      await transaction.put(ipKey, updatedIp)
      await transaction.put(usageKey, globalUsage + reservedTokens)

      return { session: updatedSession, reservedTokens, usageKey, sessionKey }
    })
  }

  private async finish(
    reservation: Reservation,
    actualTokens: number,
    exchange: { message: string; reply: string; basicHelpGiven?: boolean } | null,
  ) {
    await this.state.storage.transaction(async (transaction) => {
      const globalUsage = (await transaction.get<number>(reservation.usageKey)) ?? 0
      const session = await transaction.get<SessionRecord>(reservation.sessionKey)
      await transaction.put(
        reservation.usageKey,
        Math.max(0, globalUsage - reservation.reservedTokens + actualTokens),
      )
      if (!session) return
      const history = exchange
        ? [
            ...reservation.session.history,
            { role: 'user' as const, content: exchange.message },
            { role: 'assistant' as const, content: exchange.reply },
          ].slice(-MAX_HISTORY_MESSAGES)
        : session.history
      await transaction.put(reservation.sessionKey, {
        ...session,
        dayTokens: Math.max(0, session.dayTokens - reservation.reservedTokens + actualTokens),
        inFlight: false,
        history,
        basicHelpGiven: session.basicHelpGiven || exchange?.basicHelpGiven === true,
      } satisfies SessionRecord)
    })
  }

  private async release(reservation: Reservation) {
    await this.finish(reservation, 0, null)
  }

  async alarm() {
    const now = Date.now()
    const currentDay = utcDay(now)
    const entries = await this.state.storage.list<unknown>()
    const expired: string[] = []
    for (const [key, value] of entries) {
      if (key.startsWith('usage:') && key !== `usage:${currentDay}`) expired.push(key)
      if (
        (key.startsWith('session:') || key.startsWith('ip:') || key.startsWith('verify:')) &&
        value &&
        typeof value === 'object' &&
        'expiresAt' in value &&
        typeof value.expiresAt === 'number' &&
        value.expiresAt <= now
      ) {
        expired.push(key)
      }
    }
    if (expired.length > 0) await this.state.storage.delete(expired)
    await this.state.storage.setAlarm(now + 6 * 60 * 60 * 1_000)
  }
}

async function handleSession(request: Request, env: Env) {
  if (!env.OPENAI_API_KEY || !env.TURNSTILE_SECRET_KEY || !env.HASH_SALT) {
    return json({ error: 'service_unavailable' }, 503)
  }
  const body = await readJson(request)
  const turnstileToken = typeof body.turnstileToken === 'string' ? body.turnstileToken : ''
  if (!turnstileToken || turnstileToken.length > 4_096) return json({ error: 'invalid_verification' }, 400)
  const ip = request.headers.get('CF-Connecting-IP') ?? '127.0.0.1'
  if (!(await verifyTurnstile(turnstileToken, ip, env))) {
    return json({ error: 'verification_failed' }, 403)
  }

  const sessionId = `${crypto.randomUUID()}-${crypto.randomUUID()}`
  const ipHash = await hmac(ip, env.HASH_SALT)
  const guard = env.SUPPORT_GUARD.get(env.SUPPORT_GUARD.idFromName('global'))
  const response = await guard.fetch('https://support.internal/session', {
    method: 'POST',
    body: JSON.stringify({ sessionId, ipHash }),
  })
  if (!response.ok) return response
  const result = (await response.json()) as { expiresAt: number }
  return json({ sessionToken: sessionId, expiresAt: result.expiresAt })
}

async function handleChat(request: Request, env: Env) {
  const authorization = request.headers.get('Authorization') ?? ''
  const sessionId = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : ''
  if (!sessionId || sessionId.length > 128) return json({ error: 'session_required' }, 401)
  const body = await readJson(request)
  const guard = env.SUPPORT_GUARD.get(env.SUPPORT_GUARD.idFromName('global'))
  return guard.fetch('https://support.internal/chat', {
    method: 'POST',
    body: JSON.stringify({
      sessionId,
      message: body.message,
      contextId: body.contextId ?? body.locationId,
    }),
  })
}

async function readAdsConversion(request: Request): Promise<unknown> {
  const tooLarge = () => json({ error: 'payload_too_large' }, 413)
  if (Number(request.headers.get('Content-Length')) > ADS_CONVERSION_BODY_LIMIT) return tooLarge()

  const reader = request.body?.getReader()
  if (!reader) return null

  const buffer = new Uint8Array(ADS_CONVERSION_BODY_LIMIT)
  let received = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (received + chunk.value.byteLength > buffer.byteLength) {
        await reader.cancel().catch(() => {})
        return tooLarge()
      }
      buffer.set(chunk.value, received)
      received += chunk.value.byteLength
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buffer.subarray(0, received))
    return JSON.parse(text) as unknown
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

async function handleAdsConversion(request: Request, env: Env) {
  const apiKey = env.OPENAI_ADS_CONVERSIONS_KEY?.trim()
  const pixelId = env.OPENAI_ADS_PIXEL_ID?.trim()
  const rateLimit = env.ADS_CONVERSION_RATE_LIMIT
  if (!apiKey || !pixelId || !rateLimit || !env.HASH_SALT) {
    return json({ error: 'service_unavailable' }, 503)
  }
  const mediaType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (mediaType !== 'application/json') return json({ error: 'unsupported_media_type' }, 415)

  const body = await readAdsConversion(request)
  if (body instanceof Response) return body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ error: 'invalid_event' }, 400)
  }

  const { eventName, eventId, oppref } = body as Record<string, unknown>
  if (
    Object.keys(body).length !== 3 ||
    (eventName !== 'contact_phone_click' && eventName !== 'contact_email_click') ||
    typeof eventId !== 'string' || !UUID_V4.test(eventId) ||
    typeof oppref !== 'string' || !oppref || oppref.length > 1_024 || /[\s\p{Cc}]/u.test(oppref)
  ) {
    return json({ error: 'invalid_event' }, 400)
  }

  try {
    const network = request.headers.get('CF-Connecting-IP') ?? 'unknown'
    const [networkKey, referenceKey] = await Promise.all([
      hmac(`ads-network:${network}`, env.HASH_SALT),
      hmac(`ads-reference:${oppref}`, env.HASH_SALT),
    ])
    const [networkLimit, referenceLimit] = await Promise.all([
      rateLimit.limit({ key: networkKey }),
      rateLimit.limit({ key: referenceKey }),
    ])
    if (!networkLimit.success || !referenceLimit.success) return json({ error: 'rate_limited' }, 429)

    const endpoint = new URL('https://bzr.openai.com/v1/events')
    endpoint.searchParams.set('pid', pixelId)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        validate_only: env.OPENAI_ADS_VALIDATE_ONLY === 'true',
        events: [{
          id: eventId,
          type: 'custom',
          custom_event_name: eventName,
          timestamp_ms: Date.now(),
          source_url: ADS_CONVERSION_SOURCE,
          action_source: 'web',
          oppref,
          opt_out: true,
          data: { type: 'custom' },
        }],
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(ADS_CONVERSION_TIMEOUT_MS),
    })
    await response.body?.cancel().catch(() => {})
    if (response.ok) return new Response(null, { status: 204, headers: JSON_HEADERS })
  } catch {
    // Keep visitor identifiers and provider details out of logs and responses.
  }
  return json({ error: 'service_unavailable' }, 503)
}

export default {
  async fetch(request: Request, env: Env) {
    const origin = request.headers.get('Origin') ?? ''
    const originAllowed = allowedOrigins(env).has(origin)
    if (!originAllowed) return json({ error: 'origin_not_allowed' }, 403)
    const cors = corsHeaders(origin)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })

    const url = new URL(request.url)
    try {
      let response: Response
      if (request.method === 'GET' && url.pathname === '/health') {
        response = json({ ok: true, model: env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL })
      } else if (request.method === 'POST' && url.pathname === '/session') {
        response = await handleSession(request, env)
      } else if (request.method === 'POST' && url.pathname === '/chat') {
        response = await handleChat(request, env)
      } else if (request.method === 'POST' && url.pathname === '/v1/ads/conversions') {
        response = await handleAdsConversion(request, env)
      } else {
        response = json({ error: 'not_found' }, 404)
      }
      const headers = new Headers(response.headers)
      Object.entries(cors).forEach(([key, value]) => headers.set(key, value))
      return new Response(response.body, { status: response.status, headers })
    } catch (error) {
      console.error('Worker request failed', error instanceof Error ? error.message : 'unknown')
      return json({ error: 'service_unavailable' }, 503, cors)
    }
  },
} satisfies ExportedHandler<Env>
