import { useEffect, useMemo, useState } from 'react'
import {
  calculateOrderCost,
  parseDecimalInput,
  routeFerryCrossings,
  routeFerryInfo,
  type CalculatorConfig,
  type CostBreakdown,
  type CountryToll,
  type DriverCount,
} from '@domain'
import { api, ApiError } from '../lib/api.js'
import type { FerryDto, FleetVariantDto, PlaceDto } from '../lib/types.js'
import { formatEur, formatKm } from '../lib/format.js'
import { NumberField } from '../components/NumberField.js'
import { CostBreakdownPanel } from '../components/CostBreakdownPanel.js'
import { RoutePanel, type RouteState } from '../components/RoutePanel.js'
import { RoutePreview } from '../components/RoutePreview/RoutePreview.js'
import { FillFromHerePanel } from '../components/FillFromHere.js'
import { RecalcTollsPanel } from '../components/TollCheck.js'
import { loadCalcSession, saveCalcForm, saveCalcRoute, type CalcSession } from '../lib/calcSession.js'

/**
 * Calculator screen (PRD §5.3), mirroring the validated sheet layout:
 * route lookup → order inputs → live cost breakdown + optional P&L.
 *
 * STALE-DATA RULE (PRD §5.4): every lookup transition REPLACES the entire
 * route state atomically. All derived values (km, tolls, breakdown) render
 * exclusively from that state, so a not-found or error result structurally
 * cannot leave old toll values on screen (the v1 stale-toll bug).
 *
 * KEPT FOR THE TAB (27.10.2026, lib/calcSession.ts): the last route and the
 * order parameters survive switching screens and reloading, until the tab is
 * closed or the next lookup replaces them. A database route is re-read from
 * the database on return (same atomic lookup — no stale values); an unsaved
 * HERE route is restored as fetched, without a second HERE request. Session
 * writes happen in the actions themselves, so a lookup or HERE fetch that
 * finishes after the screen was left is still remembered.
 *
 * FERRY (02.12.2026): a ferry picked in the route panel goes into the route
 * code (WAW-DUNK~ROSL-DUB). Its price comes from the ferry table and replaces
 * the manual "Promy" amount; a connection without a price blocks the
 * calculation instead of costing the ferry at €0. Fuel stays on road km.
 */

interface OrderFormState {
  days: string
  drivers: DriverCount
  fleetVariantId: number | null
  ferries: string
  tunnels: string
  revenue: string
  ferryId: number | null
}

const INITIAL_FORM: OrderFormState = {
  days: '1',
  drivers: 1,
  fleetVariantId: null,
  ferries: '0',
  tunnels: '0',
  revenue: '',
  ferryId: null,
}

/** First render after a return: an unsaved HERE route at once, a database route via a lookup. */
function restoredRouteState(route: CalcSession['route']): RouteState {
  if (route === null) return { kind: 'idle' }
  if (route.kind === 'fetched') return { kind: 'fetched', fetched: route.fetched, saved: false, saving: false }
  return { kind: 'loading', routeCode: route.routeCode }
}

const restoredCode = (route: CalcSession['route']): string | undefined =>
  route === null ? undefined : route.kind === 'fetched' ? route.fetched.routeCode : route.routeCode

type StaticData =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; config: CalculatorConfig; variants: FleetVariantDto[]; places: PlaceDto[]; ferries: FerryDto[] }

export function CalculatorPage() {
  const [staticData, setStaticData] = useState<StaticData>({ kind: 'loading' })
  // Read once per mount — what this tab had on screen before.
  const [session] = useState(loadCalcSession)
  const [routeState, setRouteState] = useState<RouteState>(() => restoredRouteState(session.route))
  const [form, setForm] = useState<OrderFormState>(() => ({ ...INITIAL_FORM, ...(session.form ?? {}) }))
  const [saveState, setSaveState] = useState<{ kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string }>(
    { kind: 'idle' },
  )

  useEffect(() => {
    let cancelled = false
    Promise.all([api.getConfig(), api.getFleetVariants(), api.getPlaces(), api.listFerries().catch(() => [] as FerryDto[])])
      .then(([config, variants, places, ferries]) => {
        if (cancelled) return
        setStaticData({ kind: 'ready', config, variants, places, ferries })
        // Keep a remembered variant while it still exists (and is active).
        setForm(f => ({
          ...f,
          fleetVariantId: variants.some(v => v.id === f.fleetVariantId) ? f.fleetVariantId : (variants[0]?.id ?? null),
        }))
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const message =
          error instanceof ApiError ? error.message : 'Nie udało się wczytać konfiguracji. Odśwież stronę.'
        setStaticData({ kind: 'error', message })
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Changing any input invalidates a previous "saved" confirmation.
  useEffect(() => {
    setSaveState(s => (s.kind === 'saved' || s.kind === 'error' ? { kind: 'idle' } : s))
  }, [form])

  // Parameters are remembered for the tab as they are typed.
  useEffect(() => {
    saveCalcForm(form)
  }, [form])

  // Back on the calculator with a remembered route: read it again from the database.
  useEffect(() => {
    const route = session.route
    if (route !== null && route.kind !== 'fetched') void lookup(route.routeCode)
    // Once per mount, with the session read at mount.
  }, [])

  const lookup = async (rawCode: string) => {
    const routeCode = rawCode.trim().toUpperCase()
    // Atomic reset BEFORE repopulating — nothing derived survives a lookup.
    setRouteState({ kind: 'loading', routeCode })
    setSaveState({ kind: 'idle' })
    try {
      const route = await api.getRoute(routeCode)
      saveCalcRoute(route === null ? { kind: 'notFound', routeCode } : { kind: 'db', routeCode: route.routeCode })
      setRouteState(route === null ? { kind: 'notFound', routeCode } : { kind: 'found', route })
    } catch (error) {
      // The remembered route stays as it was — a passing error (server restart) must not wipe it.
      setRouteState({
        kind: 'error',
        message: error instanceof ApiError ? error.message : 'Nie udało się sprawdzić trasy. Spróbuj ponownie.',
      })
    }
  }

  /** After "Dodaj miejsce": the new place joins the suggestions and the map. */
  const reloadPlaces = async () => {
    const places = await api.getPlaces()
    setStaticData(prev => (prev.kind === 'ready' ? { ...prev, places } : prev))
  }

  const confirmHereFetch = async () => {
    if (routeState.kind !== 'notFound') return
    const { routeCode } = routeState
    setRouteState({ kind: 'fetching', routeCode })
    try {
      const fetched = await api.fetchRouteFromHere(routeCode)
      // Remembered whole — coming back must not cost a second HERE request.
      saveCalcRoute({ kind: 'fetched', fetched })
      setRouteState({ kind: 'fetched', fetched, saved: false, saving: false })
    } catch (error) {
      setRouteState({
        kind: 'error',
        message:
          error instanceof ApiError ? error.message : 'Nie udało się pobrać trasy z HERE. Spróbuj ponownie.',
      })
    }
  }

  const saveFetched = async () => {
    if (routeState.kind !== 'fetched' || routeState.saved) return
    const current = routeState
    setRouteState({ ...current, saving: true })
    try {
      await api.saveFetchedRoute(current.fetched)
      saveCalcRoute({ kind: 'db', routeCode: current.fetched.routeCode })
      setRouteState({ ...current, saved: true, saving: false })
    } catch (error) {
      setRouteState({
        kind: 'error',
        message: error instanceof ApiError ? error.message : 'Nie udało się zapisać trasy. Spróbuj ponownie.',
      })
    }
  }

  const routeData = useMemo(() => {
    // Tolls net of VAT (16.11.2026): the server's view; the stored amount when it is missing.
    if (routeState.kind === 'found') {
      const { route } = routeState
      const tolls: CountryToll[] = [
        ...route.tolls.map(t => ({ country: t.country, tollEur: route.tollVat?.countries[t.country]?.netEur ?? t.tollEur, status: t.status })),
        ...route.tollsPendingCountries.map(country => ({ country, tollEur: 0, status: 'missing' as const })),
      ]
      return { totalKm: route.totalKm, tolls }
    }
    if (routeState.kind === 'fetched') {
      const { fetched } = routeState
      const tolls: CountryToll[] = [
        ...Object.entries(fetched.tollEstimates).map(([country, tollEur]) => ({
          country,
          tollEur: fetched.tollVat?.countries[country]?.netEur ?? tollEur,
          status: 'estimate' as const,
        })),
        ...Object.keys(fetched.countryKm)
          .filter(country => !(country in fetched.tollEstimates))
          .map(country => ({ country, tollEur: 0, status: 'missing' as const })),
      ]
      return { totalKm: fetched.totalKm, tolls }
    }
    return null
  }, [routeState])

  // Map + per-country breakdown data (sprint: route preview). Same atomic
  // routeState source as the calculation — no stale shapes possible.
  const previewData = useMemo(() => {
    if (routeData === null) return null
    if (routeState.kind === 'found') {
      return {
        stops: routeState.route.stops,
        sections: routeState.route.polylineSections,
        countryKm: routeState.route.countryKm,
      }
    }
    if (routeState.kind === 'fetched') {
      return {
        stops: routeState.fetched.stops,
        sections: routeState.fetched.sections,
        countryKm: routeState.fetched.countryKm,
      }
    }
    return null
  }, [routeState, routeData])

  // Ferry crossings of the route on screen, with km and price from the ferry table.
  const ferryInfo = useMemo(() => {
    const code = routeState.kind === 'found' ? routeState.route.routeCode : routeState.kind === 'fetched' ? routeState.fetched.routeCode : null
    if (code === null || staticData.kind !== 'ready') return null
    const info = routeFerryInfo(code, staticData.ferries)
    return info.crossings.length === 0 ? null : info
  }, [routeState, staticData])

  const calc = useMemo((): {
    breakdown: CostBreakdown | null
    errors: Record<string, string>
    parsed: { days: number; ferries: number; tunnels: number; revenue?: number } | null
  } => {
    if (staticData.kind !== 'ready' || routeData === null) return { breakdown: null, errors: {}, parsed: null }

    const errors: Record<string, string> = {}
    const days = parseDecimalInput(form.days)
    if (days === null) errors['days'] = 'Podaj liczbę dni, np. 1,5.'
    let ferries: number | null
    if (ferryInfo !== null) {
      // Price from the ferry table (both ways the same); none → no calculation rather than a €0 ferry.
      ferries = ferryInfo.costEur
      if (ferries === null) errors['ferries'] = 'Brak ceny promu — uzupełnij ją w Konfiguracji → Promy.'
    } else {
      ferries = form.ferries.trim() === '' ? 0 : parseDecimalInput(form.ferries)
      if (ferries === null) errors['ferries'] = 'Podaj kwotę w EUR, np. 220,00.'
    }
    const tunnels = form.tunnels.trim() === '' ? 0 : parseDecimalInput(form.tunnels)
    if (tunnels === null) errors['tunnels'] = 'Podaj kwotę w EUR, np. 450,00.'
    const revenue = form.revenue.trim() === '' ? undefined : parseDecimalInput(form.revenue)
    if (revenue === null) errors['revenue'] = 'Podaj kwotę w EUR albo zostaw puste.'

    const variant = staticData.variants.find(v => v.id === form.fleetVariantId)
    if (variant === undefined) errors['variant'] = 'Wybierz wariant taboru.'

    if (
      Object.keys(errors).length > 0 ||
      days === null ||
      ferries === null ||
      tunnels === null ||
      revenue === null ||
      !variant
    ) {
      return { breakdown: null, errors, parsed: null }
    }

    const result = calculateOrderCost(
      {
        totalKm: routeData.totalKm,
        orderDays: days,
        driverCount: form.drivers,
        fleetMonthlyCostEur: variant.monthlyCostEur,
        tolls: routeData.tolls,
        ferriesTunnelsEur: ferries + tunnels,
        ...(revenue !== undefined ? { revenueEur: revenue } : {}),
      },
      staticData.config,
    )

    if (!result.ok) {
      for (const issue of result.issues) {
        if (issue.field === 'orderDays') errors['days'] = 'Min. 0,5 dnia, krok co 0,5.'
        else if (issue.field === 'ferriesTunnelsEur') errors['ferries'] = 'Kwota nie może być ujemna.'
        else if (issue.field === 'revenueEur') errors['revenue'] = 'Kwota nie może być ujemna.'
        else errors[issue.field] = issue.message
      }
      return { breakdown: null, errors, parsed: null }
    }
    return {
      breakdown: result.breakdown,
      errors: {},
      parsed: { days, ferries, tunnels, ...(revenue !== undefined ? { revenue } : {}) },
    }
  }, [staticData, routeData, form, ferryInfo])

  // A calculation can be saved once the route itself is in the database
  // (history rows reference route_id) and the breakdown is valid.
  const savableRouteCode =
    routeState.kind === 'found'
      ? routeState.route.routeCode
      : routeState.kind === 'fetched' && routeState.saved
        ? routeState.fetched.routeCode
        : null

  const saveCalculation = async () => {
    if (savableRouteCode === null || calc.parsed === null || form.fleetVariantId === null) return
    setSaveState({ kind: 'saving' })
    try {
      await api.saveCalculation({
        routeCode: savableRouteCode,
        days: calc.parsed.days,
        drivers: form.drivers,
        fleetVariantId: form.fleetVariantId,
        ferriesEur: calc.parsed.ferries,
        tunnelsEur: calc.parsed.tunnels,
        ...(calc.parsed.revenue !== undefined ? { revenueEur: calc.parsed.revenue } : {}),
      })
      setSaveState({ kind: 'saved' })
    } catch (error) {
      setSaveState({
        kind: 'error',
        message: error instanceof ApiError ? error.message : 'Nie udało się zapisać kalkulacji.',
      })
    }
  }

  if (staticData.kind === 'loading') {
    return <p className="p-6 text-sm text-slate-500">Wczytywanie konfiguracji…</p>
  }
  if (staticData.kind === 'error') {
    return (
      <p role="alert" className="m-6 rounded bg-red-50 px-4 py-3 text-sm text-red-700">
        {staticData.message}
      </p>
    )
  }

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
    <div className="grid gap-4 md:grid-cols-2">
      <div className="space-y-4">
        <RoutePanel
          initialCode={restoredCode(session.route)}
          routeState={routeState}
          places={staticData.places}
          onLookup={lookup}
          onConfirmHereFetch={confirmHereFetch}
          onSaveFetched={saveFetched}
          onPlacesChanged={reloadPlaces}
          ferries={staticData.ferries}
          ferryId={form.ferryId}
          onFerryChange={ferryId => setForm(f => ({ ...f, ferryId }))}
        />

        <section aria-label="Parametry zlecenia" className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="mb-3 text-base font-semibold text-slate-800">Parametry zlecenia</h2>
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Dni (min 0,5)"
              value={form.days}
              onChange={days => setForm(f => ({ ...f, days }))}
              error={calc.errors['days']}
            />

            <div className="flex flex-col gap-1">
              <label htmlFor="drivers" className="text-sm font-medium text-slate-700">
                Kierowcy
              </label>
              <select
                id="drivers"
                value={form.drivers}
                onChange={e => setForm(f => ({ ...f, drivers: Number(e.target.value) as DriverCount }))}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:outline-none focus:ring-2 focus:ring-sky-300"
              >
                <option value={1}>1</option>
                <option value={2}>2</option>
              </select>
            </div>

            <div className="col-span-2 flex flex-col gap-1">
              <label htmlFor="fleet-variant" className="text-sm font-medium text-slate-700">
                Wariant taboru
              </label>
              {/* Constrained select — free text impossible by construction (PRD §5.4) */}
              <select
                id="fleet-variant"
                value={form.fleetVariantId ?? ''}
                onChange={e => setForm(f => ({ ...f, fleetVariantId: Number(e.target.value) }))}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm focus:outline-none focus:ring-2 focus:ring-sky-300"
              >
                {staticData.variants.map(v => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
              {calc.errors['variant'] !== undefined && (
                <p role="alert" className="text-xs text-red-600">
                  {calc.errors['variant']}
                </p>
              )}
            </div>

            {ferryInfo !== null ? (
              <div className="flex flex-col gap-1" data-testid="ferry-cost">
                <span className="text-sm font-medium text-slate-700">Prom (EUR, z cennika)</span>
                <span className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm tabular-nums text-slate-800">
                  {ferryInfo.costEur === null ? '—' : formatEur(ferryInfo.costEur)}
                </span>
                {calc.errors['ferries'] !== undefined ? (
                  <p role="alert" className="text-xs text-red-600">
                    {calc.errors['ferries']}
                  </p>
                ) : (
                  <p className="text-xs text-slate-500">
                    {ferryInfo.crossings.map(c => c.connection?.name ?? `${c.from} – ${c.to}`).join(', ')} · {formatKm(ferryInfo.seaKm)} promem
                  </p>
                )}
              </div>
            ) : (
              <NumberField
                label="Promy (EUR)"
                value={form.ferries}
                onChange={ferries => setForm(f => ({ ...f, ferries }))}
                error={calc.errors['ferries']}
              />
            )}
            <NumberField
              label="Tunele (EUR)"
              value={form.tunnels}
              onChange={tunnels => setForm(f => ({ ...f, tunnels }))}
              error={calc.errors['tunnels']}
            />
            <div className="col-span-2">
              <NumberField
                label="Przychód (EUR, opcjonalnie — dla marży)"
                value={form.revenue}
                onChange={revenue => setForm(f => ({ ...f, revenue }))}
                error={calc.errors['revenue']}
                placeholder="np. 900,00"
              />
            </div>
          </div>
        </section>
      </div>

      <div className="space-y-3">
        {calc.breakdown !== null ? (
          <>
            <CostBreakdownPanel breakdown={calc.breakdown} />
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={savableRouteCode === null || saveState.kind === 'saving' || saveState.kind === 'saved'}
                onClick={() => void saveCalculation()}
                className="rounded-md bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50"
              >
                {saveState.kind === 'saving' ? 'Zapisuję…' : saveState.kind === 'saved' ? 'Zapisano ✓' : 'Zapisz kalkulację'}
              </button>
              {savableRouteCode === null && (
                <p className="text-xs text-slate-500">Najpierw zapisz trasę do bazy, aby zapisać kalkulację.</p>
              )}
              {saveState.kind === 'error' && (
                <p role="alert" className="text-xs text-red-600">
                  {saveState.message}
                </p>
              )}
            </div>
          </>
        ) : (
          <section className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm text-slate-500">
            {routeData === null
              ? 'Sprawdź trasę, aby zobaczyć kalkulację kosztów.'
              : 'Popraw zaznaczone pola, aby zobaczyć kalkulację.'}
          </section>
        )}
      </div>
    </div>

    {previewData !== null && routeData !== null && (
      <RoutePreview
        stops={previewData.stops}
        places={staticData.places}
        sections={previewData.sections}
        countryKm={previewData.countryKm}
        tolls={routeData.tolls}
        ferryCrossings={routeFerryCrossings(routeState.kind === 'found' ? routeState.route.routeCode : routeState.kind === 'fetched' ? routeState.fetched.routeCode : '')}
        onRefreshShape={
          routeState.kind === 'found' && routeState.route.polylineSections === null
            ? async () => {
                // Shape-only backfill (1 HERE request) — km and tolls stay as stored.
                const route = await api.refreshRouteShape(routeState.route.routeCode)
                setRouteState({ kind: 'found', route })
              }
            : undefined
        }
        tollFooter={
          routeState.kind === 'found' ? (
            <>
              <FillFromHerePanel
                key={routeState.route.routeCode}
                route={routeState.route}
                // Same atomic replacement as a lookup — every derived value
                // (km, tolls, breakdown, map) re-renders from the filled route.
                onFilled={route => setRouteState({ kind: 'found', route })}
              />
              <RecalcTollsPanel
                key={`recalc-${routeState.route.routeCode}`}
                route={routeState.route}
                onRecalculated={route => setRouteState({ kind: 'found', route })}
              />
            </>
          ) : undefined
        }
      />
    )}
    </div>
  )
}
