import { centralContact, centralRemoteContact } from './contacts'

const consentKey = 'schultes-it.ads-measurement-consent'
const referenceKey = 'schultes-it.ads-attribution'
const attributionLifetime = 30 * 24 * 60 * 60 * 1000

export type MeasurementPreference = 'allowed' | 'declined'
type ContactEventName = 'contact_phone_click' | 'contact_email_click'
type AdReference = { oppref: string; expiresAt: number }

const businessPhones = new Set([centralContact.phoneHref, centralRemoteContact.phoneHref])
const businessEmails = new Set([centralContact.email.toLowerCase(), centralRemoteContact.email.toLowerCase()])

function isAdReference(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/\s|[\x00-\x1f\x7f]/.test(value)
}

export function getLandingReference(search: string): string | null {
  const references = new URLSearchParams(search).getAll('oppref')
  return references.length === 1 && isAdReference(references[0]) ? references[0] : null
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // Contact links remain usable when browser storage is unavailable.
  }
}

export function getMeasurementPreference(): MeasurementPreference | null {
  const consent = readStorage(consentKey)
  return consent === 'allowed' || consent === 'declined' ? consent : null
}

function readReference(): AdReference | null {
  const stored = readStorage(referenceKey)
  if (stored === null) return null
  try {
    const data: Partial<AdReference> | null = JSON.parse(stored)
    if (data && isAdReference(data.oppref) && Number.isFinite(data.expiresAt) && typeof data.expiresAt === 'number') {
      return { oppref: data.oppref, expiresAt: data.expiresAt }
    }
  } catch {
    // Discard a malformed record.
  }
  writeStorage(referenceKey, null)
  return null
}

export function refreshAdReference(landingReference: string | null, now = Date.now()): string | null {
  if (getMeasurementPreference() !== 'allowed') {
    writeStorage(referenceKey, null)
    return null
  }
  const current = readReference()
  if (current && current.expiresAt <= now) {
    writeStorage(referenceKey, null)
    if (landingReference === current.oppref) return null
  }
  if (isAdReference(landingReference) && landingReference !== current?.oppref) {
    writeStorage(referenceKey, JSON.stringify({ oppref: landingReference, expiresAt: now + attributionLifetime }))
    return landingReference
  }
  return current && current.expiresAt > now ? current.oppref : null
}

export function setMeasurementPreference(preference: MeasurementPreference, landingReference: string | null) {
  writeStorage(consentKey, preference)
  if (preference === 'declined') writeStorage(referenceKey, null)
  else refreshAdReference(landingReference)
}

export function contactEventForHref(href: string): ContactEventName | null {
  const target = href.trim().toLowerCase().split(/[?#]/, 1)[0]
  if (businessPhones.has(target)) return 'contact_phone_click'
  if (target.startsWith('mailto:') && businessEmails.has(target.slice('mailto:'.length))) return 'contact_email_click'
  return null
}

export function watchContactClicks(endpoint: string, permitsMeasurement: () => boolean) {
  function handleClick(event: MouseEvent) {
    if (!event.isTrusted || event.defaultPrevented || !permitsMeasurement() || !(event.target instanceof Element)) return
    const link = event.target.closest('a[href]')
    const eventName = contactEventForHref(link?.getAttribute('href') ?? '')
    if (!eventName) return

    const oppref = refreshAdReference(null)
    if (!oppref || typeof window.crypto?.randomUUID !== 'function') return

    void fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventName, eventId: window.crypto.randomUUID(), oppref }),
      keepalive: true,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).catch(() => {
      // Measurement failures must never interrupt an attempt to contact us.
    })
  }

  window.addEventListener('click', handleClick)
  return () => window.removeEventListener('click', handleClick)
}
