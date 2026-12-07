import { useEffect, useRef, useState } from 'react'
import {
  getLandingReference,
  getMeasurementPreference,
  refreshAdReference,
  setMeasurementPreference,
  watchContactClicks,
  type MeasurementPreference,
} from '../site/advertisingMeasurement'

export function AdvertisingMeasurement({ endpoint }: { endpoint: string }) {
  const [ready, setReady] = useState(false)
  const [panel, setPanel] = useState<'landing' | 'settings' | null>(null)
  const [preference, setPreference] = useState<MeasurementPreference | null>(null)
  const landingReference = useRef<string | null>(null)
  const declinedOnPage = useRef(false)
  const settingsButton = useRef<HTMLButtonElement>(null)
  const declineButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    landingReference.current = getLandingReference(window.location.search)
    const saved = getMeasurementPreference()
    refreshAdReference(landingReference.current)
    setPreference(saved)
    setPanel(!saved && landingReference.current ? 'landing' : null)
    setReady(true)
    return watchContactClicks(endpoint, () => !declinedOnPage.current)
  }, [endpoint])

  useEffect(() => {
    if (panel === 'settings') declineButton.current?.focus()
  }, [panel])

  function choose(next: MeasurementPreference) {
    declinedOnPage.current = next === 'declined'
    setMeasurementPreference(next, landingReference.current)
    if (declinedOnPage.current) landingReference.current = null
    setPreference(getMeasurementPreference())
    setPanel(null)
    if (panel === 'settings') settingsButton.current?.focus()
  }

  if (!ready) return null

  return (
    <>
      <button
        className="sn-measurement-settings"
        type="button"
        ref={settingsButton}
        aria-expanded={panel !== null}
        onClick={() => {
          setPreference(getMeasurementPreference())
          setPanel('settings')
        }}
      >
        Werbemessung
      </button>
      {panel && (
        <section
          className="sn-measurement-panel"
          role="dialog"
          aria-labelledby="sn-measurement-title"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && panel === 'settings') {
              setPanel(null)
              settingsButton.current?.focus()
            }
          }}
        >
          <h2 id="sn-measurement-title">Werbemessung</h2>
          <p>
            Dürfen wir nach dem Aufruf über eine ChatGPT-Anzeige erfassen, ob du auf Anrufen oder E-Mail klickst?
            So sehen wir, welche Anzeigen zu Kontaktversuchen führen.
          </p>
          {panel === 'settings' && preference && (
            <p>{preference === 'allowed' ? 'Werbemessung ist erlaubt.' : 'Werbemessung ist abgelehnt.'}</p>
          )}
          <a href="/datenschutz/#werbemessung" target="_blank" rel="noreferrer">Details zum Datenschutz</a>
          <div className="sn-measurement-actions">
            <button type="button" ref={declineButton} onClick={() => choose('declined')}>Ablehnen</button>
            <button type="button" onClick={() => choose('allowed')}>Erlauben</button>
          </div>
        </section>
      )}
    </>
  )
}
