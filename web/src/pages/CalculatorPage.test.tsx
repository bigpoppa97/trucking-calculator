import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CalculatorConfig } from '@domain'
import type { FetchedRouteDto, PlaceDto, RouteDetailsDto } from '../lib/types.js'
import { ApiError } from '../lib/api.js'
import { CalculatorPage } from './CalculatorPage.js'

// Leaflet needs a real layout engine — stub react-leaflet out; the map's own
// behavior is covered by RoutePreview.test.tsx.
vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children?: React.ReactNode }) => <div data-testid="map-container">{children}</div>,
  TileLayer: () => null,
  Polyline: () => null,
  CircleMarker: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tooltip: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  useMap: () => ({ fitBounds: () => {} }),
}))

vi.mock('../lib/api.js', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/api.js')>()
  return {
    ...original,
    api: {
      getConfig: vi.fn(),
      getFleetVariants: vi.fn(),
      getPlaces: vi.fn(),
      geocodePlace: vi.fn(),
      createPlace: vi.fn(),
      getRoute: vi.fn(),
      fetchRouteFromHere: vi.fn(),
      saveFetchedRoute: vi.fn(),
      saveCalculation: vi.fn(),
      fillRouteFromHere: vi.fn(),
      recalculateTolls: vi.fn(),
      listFerries: vi.fn(),
    },
  }
})

const { api } = await import('../lib/api.js')
const mocked = vi.mocked(api)

const CONFIG: CalculatorConfig = {
  fuelPriceEurPerLitre: 1.4,
  fuelConsumptionLPer100Km: 28,
  driverDayRateEur: 160,
  monthlyOverheadEur: 1122, // prototype value → reference totals apply
  monthDays: 30,
}

const VARIANTS = [
  { id: 1, name: 'standard cooler', monthlyCostEur: 3500, active: true }, // prototype fleet cost
  { id: 2, name: 'mega COOL', monthlyCostEur: 4500, active: true },
]

const WAW_PRG: RouteDetailsDto = {
  id: 1,
  routeCode: 'WAW-PRG',
  stops: ['WAW', 'PRG'],
  totalKm: 680,
  kmSource: 'manual',
  kmNote: null,
  kmUpdatedBy: null,
  kmUpdatedAt: null,
  countryKm: { PL: 420, CZ: 260 },
  tolls: [
    { country: 'PL', tollEur: 102, status: 'verified', fetchedAt: null, verifiedBy: 'v1-import', verifiedAt: '2026-01-01' },
    { country: 'CZ', tollEur: 35, status: 'verified', fetchedAt: null, verifiedBy: 'v1-import', verifiedAt: '2026-01-01' },
  ],
  tollsPendingCountries: [],
  polylineSections: null,
}

const FETCHED_WAW_OSL: FetchedRouteDto = {
  routeCode: 'WAW-OSL',
  stops: ['WAW', 'OSL'],
  totalKm: 1250,
  countryKm: { PL: 300, DE: 700, DK: 150, SE: 50, NO: 50 },
  tollEstimates: { PL: 45.5, DE: 190.25 },
  sections: [],
  vehicleProfile: { axleCount: 5, grossWeightKg: 40000, emissionType: 'euro6' },
  fetchedAt: '2026-07-02T12:00:00.000Z',
  warnings: [],
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.getConfig.mockResolvedValue(CONFIG)
  mocked.getFleetVariants.mockResolvedValue(VARIANTS)
  mocked.getPlaces.mockResolvedValue([])
  mocked.listFerries.mockResolvedValue([])
})

async function renderPage() {
  const user = userEvent.setup()
  render(<CalculatorPage />)
  await waitFor(() => expect(screen.getByLabelText('Kod trasy')).toBeInTheDocument())
  return user
}

async function lookupRoute(user: Awaited<ReturnType<typeof renderPage>>, code: string) {
  const input = screen.getByLabelText('Kod trasy')
  await user.clear(input)
  await user.type(input, code)
  await user.click(screen.getByRole('button', { name: 'Sprawdź trasę' }))
}

describe('table-first lookup (PRD §3.2)', () => {
  it('shows a stored route with the from-database indicator and NO HERE call', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')

    expect(await screen.findByTestId('route-status')).toHaveTextContent('z bazy tras')
    expect(screen.getByTestId('route-total-km')).toHaveTextContent('680 km')
    expect(mocked.fetchRouteFromHere).not.toHaveBeenCalled()
  })

  it('asks for explicit confirmation before calling HERE for an unknown route', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.fetchRouteFromHere.mockResolvedValue(FETCHED_WAW_OSL)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')

    // Not called yet — only after the user confirms
    expect(await screen.findByTestId('route-status')).toHaveTextContent('nowa trasa')
    expect(mocked.fetchRouteFromHere).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Zapytaj HERE API' }))
    await waitFor(() => expect(mocked.fetchRouteFromHere).toHaveBeenCalledWith('WAW-OSL'))
    expect(await screen.findByTestId('route-status')).toHaveTextContent('opłaty niezweryfikowane')
    expect(screen.getByRole('button', { name: 'Zapisz do bazy tras' })).toBeInTheDocument()
  })

  it('saves a fetched route on request', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.fetchRouteFromHere.mockResolvedValue(FETCHED_WAW_OSL)
    mocked.saveFetchedRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')
    await user.click(await screen.findByRole('button', { name: 'Zapytaj HERE API' }))
    await user.click(await screen.findByRole('button', { name: 'Zapisz do bazy tras' }))

    await waitFor(() => expect(mocked.saveFetchedRoute).toHaveBeenCalledWith(FETCHED_WAW_OSL))
    expect(await screen.findByText('Zapisano w bazie tras.')).toBeInTheDocument()
  })
})

describe('stale-data rule (PRD §5.4 — the v1 stale-toll bug)', () => {
  it('clears ALL previous route values when the next lookup is not found', async () => {
    mocked.getRoute.mockResolvedValueOnce(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    expect(await screen.findByTestId('toll-PL')).toHaveTextContent('102')

    mocked.getRoute.mockResolvedValueOnce(null)
    await lookupRoute(user, 'XXX-YYY')
    expect(await screen.findByTestId('route-status')).toHaveTextContent('nowa trasa')

    // No toll or km values from WAW-PRG survive
    expect(screen.queryByTestId('toll-PL')).not.toBeInTheDocument()
    expect(screen.queryByTestId('route-total-km')).not.toBeInTheDocument()
    expect(screen.queryByTestId('total-cost')).not.toBeInTheDocument()
  })

  it('clears previous values when the lookup errors', async () => {
    mocked.getRoute.mockResolvedValueOnce(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    expect(await screen.findByTestId('toll-PL')).toBeInTheDocument()

    const { ApiError } = await import('../lib/api.js')
    mocked.getRoute.mockRejectedValueOnce(new ApiError('NETWORK', 'Brak połączenia z serwerem.'))
    await lookupRoute(user, 'WAW-BUD')

    expect(await screen.findByRole('alert')).toHaveTextContent('Brak połączenia')
    expect(screen.queryByTestId('toll-PL')).not.toBeInTheDocument()
  })
})

describe('live calculation (validated reference case)', () => {
  it('reproduces the WAW-PRG prototype total with 1 day, 1 driver, standard fleet', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')

    const total = await screen.findByTestId('total-cost')
    // 266.56 + 137 + 116.67 + 160 + 37.40 → 717.63 (rounded raw sum)
    expect(total).toHaveTextContent('717,63')
  })

  it('accepts comma-decimal input and recalculates live', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('total-cost')

    const days = screen.getByLabelText('Dni (min 0,5)')
    await user.clear(days)
    await user.type(days, '1,5')
    // drivers: 1.5×160=240 (+80), fleet: 175 (+58.33), overhead: 56.10 (+18.70)
    // 266.56 + 137 + 175 + 240 + 56.1 = 874.66
    await waitFor(() => expect(screen.getByTestId('total-cost')).toHaveTextContent('874,66'))
  })

  it('shows P&L when revenue is entered', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('total-cost')

    await user.type(screen.getByLabelText(/Przychód/), '900')
    await waitFor(() => expect(screen.getByTestId('profit')).toHaveTextContent('182,37'))
  })

  it('shows a specific inline message for invalid days instead of an error state', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('total-cost')

    const days = screen.getByLabelText('Dni (min 0,5)')
    await user.clear(days)
    await user.type(days, '0,3')

    expect(await screen.findByText('Min. 0,5 dnia, krok co 0,5.')).toBeInTheDocument()
    expect(screen.queryByTestId('total-cost')).not.toBeInTheDocument()
  })

  it('flags estimate-based tolls in the breakdown (PRD §4.3)', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.fetchRouteFromHere.mockResolvedValue(FETCHED_WAW_OSL)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')
    await user.click(await screen.findByRole('button', { name: 'Zapytaj HERE API' }))

    await screen.findByTestId('total-cost')
    expect(screen.getByText(/szacunki z HERE/)).toBeInTheDocument()
    expect(screen.getByText(/Brak opłat drogowych dla: DK, SE, NO/)).toBeInTheDocument()
  })
})

describe('saving calculations (history, PRD §5.3)', () => {
  it('saves a calculation for a database route with the parsed inputs', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    mocked.saveCalculation.mockResolvedValue({} as never)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('total-cost')

    const days = screen.getByLabelText('Dni (min 0,5)')
    await user.clear(days)
    await user.type(days, '1,5')
    await user.type(screen.getByLabelText(/Przychód/), '900')

    await user.click(screen.getByRole('button', { name: 'Zapisz kalkulację' }))
    await waitFor(() =>
      expect(mocked.saveCalculation).toHaveBeenCalledWith({
        routeCode: 'WAW-PRG',
        days: 1.5,
        drivers: 1,
        fleetVariantId: 1,
        ferriesEur: 0,
        tunnelsEur: 0,
        revenueEur: 900,
      }),
    )
    expect(await screen.findByRole('button', { name: 'Zapisano ✓' })).toBeDisabled()
  })

  it('blocks saving until a fetched route is saved to the database', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.fetchRouteFromHere.mockResolvedValue(FETCHED_WAW_OSL)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')
    await user.click(await screen.findByRole('button', { name: 'Zapytaj HERE API' }))
    await screen.findByTestId('total-cost')

    expect(screen.getByRole('button', { name: 'Zapisz kalkulację' })).toBeDisabled()
    expect(screen.getByText(/Najpierw zapisz trasę do bazy/)).toBeInTheDocument()
  })
})

describe('fleet variant select (PRD §5.4 — free text impossible)', () => {
  it('renders variants as a constrained select and recalculates on change', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('total-cost')

    const select = screen.getByLabelText('Wariant taboru')
    expect(select.tagName).toBe('SELECT')

    await user.selectOptions(select, 'mega COOL')
    // fleet: 4500/30 = 150 vs 116.67 → total 751.local: 266.56+137+150+160+37.4 = 750.96
    await waitFor(() => expect(screen.getByTestId('total-cost')).toHaveTextContent('750,96'))
  })
})

describe('"Uzupełnij z HERE" for a stored route with gaps', () => {
  const WAW_PRG_GAPS: RouteDetailsDto = {
    ...WAW_PRG,
    totalKm: 680,
    countryKm: { PL: 420 }, // v1 sheet without a CZ column
    tolls: [],
    tollsPendingCountries: ['PL'],
  }
  const FILLED: RouteDetailsDto = {
    ...WAW_PRG_GAPS,
    countryKm: { PL: 420, CZ: 255.3 },
    tolls: [
      { country: 'PL', tollEur: 98.5, status: 'estimate', fetchedAt: '2026-10-06T09:00:00Z', verifiedBy: null, verifiedAt: null },
      { country: 'CZ', tollEur: 33.2, status: 'estimate', fetchedAt: '2026-10-06T09:00:00Z', verifiedBy: null, verifiedAt: null },
    ],
    tollsPendingCountries: [],
  }

  it('fills the gaps after confirmation and recalculates from the filled route', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG_GAPS)
    mocked.fillRouteFromHere.mockResolvedValue({
      route: FILLED,
      summary: {
        addedCountryKm: { CZ: 255.3 },
        addedTolls: { PL: 98.5, CZ: 33.2 },
        keptTollCountries: [],
        stillPendingCountries: [],
        hereTotalKm: 675.4,
        warnings: [],
      },
    })
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')

    // Without tolls: 266.56 + 0 + 116.67 + 160 + 37.40
    expect(await screen.findByTestId('total-cost')).toHaveTextContent('580,63')
    expect(screen.getByText('Brak opłat dla: PL.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Uzupełnij z HERE' }))
    expect(mocked.fillRouteFromHere).not.toHaveBeenCalled() // explicit confirmation first
    await user.click(screen.getByRole('button', { name: 'Pobierz z HERE' }))

    await waitFor(() => expect(mocked.fillRouteFromHere).toHaveBeenCalledWith('WAW-PRG'))
    // + 98.50 + 33.20 tolls
    await waitFor(() => expect(screen.getByTestId('total-cost')).toHaveTextContent('712,33'))
    expect(screen.getByText('Uzupełniono z HERE ✓')).toBeInTheDocument()
    expect(screen.getByText(/Dodane kraje: CZ 255,3 km/)).toBeInTheDocument()
  })

  it('offers nothing for a complete route', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('total-cost')
    expect(screen.queryByRole('button', { name: 'Uzupełnij z HERE' })).not.toBeInTheDocument()
  })
})

describe('route kept for the tab (27.10.2026 — leaving the calculator must not lose it)', () => {
  /** Leaving the calculator (Tablica, Baza tras…) unmounts it; coming back mounts it again. */
  async function leaveAndReturn() {
    cleanup()
    render(<CalculatorPage />)
    await waitFor(() => expect(screen.getByLabelText('Kod trasy')).toBeInTheDocument())
  }

  it('a database route and the order parameters come back — re-read from the database, no HERE call', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('route-status')
    const days = screen.getByLabelText('Dni (min 0,5)')
    await user.clear(days)
    await user.type(days, '2')
    await user.selectOptions(screen.getByLabelText('Wariant taboru'), '2')

    await leaveAndReturn()

    expect(await screen.findByTestId('route-status')).toHaveTextContent('z bazy tras')
    expect(screen.getByTestId('route-total-km')).toHaveTextContent('680 km')
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-PRG')
    expect(screen.getByLabelText('Dni (min 0,5)')).toHaveValue('2')
    expect(screen.getByLabelText('Wariant taboru')).toHaveValue('2')
    expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-PRG')
    expect(mocked.getRoute).toHaveBeenCalledTimes(2)
    expect(mocked.fetchRouteFromHere).not.toHaveBeenCalled()
  })

  it('an unsaved HERE route comes back as it was, without a second HERE request', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.fetchRouteFromHere.mockResolvedValue(FETCHED_WAW_OSL)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')
    await user.click(await screen.findByRole('button', { name: 'Zapytaj HERE API' }))
    await screen.findByRole('button', { name: 'Zapisz do bazy tras' })

    await leaveAndReturn()

    expect(screen.getByTestId('route-status')).toHaveTextContent('opłaty niezweryfikowane')
    expect(screen.getByTestId('route-total-km')).toHaveTextContent('1250 km')
    expect(screen.getByRole('button', { name: 'Zapisz do bazy tras' })).toBeInTheDocument()
    expect(mocked.fetchRouteFromHere).toHaveBeenCalledTimes(1)
  })

  it('once saved, the HERE route comes back from the database', async () => {
    mocked.getRoute.mockResolvedValueOnce(null)
    mocked.fetchRouteFromHere.mockResolvedValue(FETCHED_WAW_OSL)
    mocked.saveFetchedRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')
    await user.click(await screen.findByRole('button', { name: 'Zapytaj HERE API' }))
    await user.click(await screen.findByRole('button', { name: 'Zapisz do bazy tras' }))
    await screen.findByText('Zapisano w bazie tras.')

    mocked.getRoute.mockResolvedValue({ ...WAW_PRG, routeCode: 'WAW-OSL' })
    await leaveAndReturn()

    expect(await screen.findByTestId('route-status')).toHaveTextContent('z bazy tras')
    expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-OSL')
  })

  it('a HERE fetch that finishes after the calculator was left is still remembered', async () => {
    mocked.getRoute.mockResolvedValue(null)
    let finish: (route: FetchedRouteDto) => void = () => {}
    mocked.fetchRouteFromHere.mockImplementation(() => new Promise(resolve => (finish = resolve)))
    const user = await renderPage()
    await lookupRoute(user, 'WAW-OSL')
    await user.click(await screen.findByRole('button', { name: 'Zapytaj HERE API' }))

    cleanup() // user switches to Tablica while HERE is still answering
    finish(FETCHED_WAW_OSL)
    await new Promise(resolve => setTimeout(resolve, 0))
    render(<CalculatorPage />)

    expect(await screen.findByTestId('route-total-km')).toHaveTextContent('1250 km')
    expect(mocked.fetchRouteFromHere).toHaveBeenCalledTimes(1)
  })

  it('the next lookup replaces the remembered route', async () => {
    mocked.getRoute.mockResolvedValueOnce(WAW_PRG).mockResolvedValue(null)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('route-total-km')
    await lookupRoute(user, 'WAW-XYZ')
    await screen.findByRole('button', { name: 'Zapytaj HERE API' })

    await leaveAndReturn()

    expect(await screen.findByRole('button', { name: 'Zapytaj HERE API' })).toBeInTheDocument()
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-XYZ')
    expect(screen.queryByTestId('route-total-km')).not.toBeInTheDocument()
  })

  it('a passing error while coming back does not wipe the remembered route', async () => {
    mocked.getRoute.mockResolvedValueOnce(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-PRG')
    await screen.findByTestId('route-total-km')

    mocked.getRoute.mockRejectedValueOnce(new Error('server restarting'))
    await leaveAndReturn()
    expect(await screen.findByRole('alert')).toBeInTheDocument()

    mocked.getRoute.mockResolvedValue(WAW_PRG)
    await leaveAndReturn()
    expect(await screen.findByTestId('route-total-km')).toHaveTextContent('680 km')
  })
})

describe('09.11.2026 — places other than airports', () => {
  const PLACES: PlaceDto[] = [
    { code: 'WAW', name: 'Warszawa', detail: 'Warsaw Chopin', country: 'PL', lat: 52.1657, lon: 20.9671, kind: 'airport', aliases: ['warszawa', 'warsaw'] },
    { code: 'KUN', name: 'Kowno', detail: 'Kaunas', country: 'LT', lat: 54.9639, lon: 24.0848, kind: 'airport', aliases: ['kaunas', 'kowno'] },
    { code: 'TCZE', name: 'Tczew', detail: '', country: 'PL', lat: 54.092, lon: 18.778, kind: 'place', aliases: ['tczew'] },
    { code: 'WYSO', name: 'Wysogotowo', detail: '', country: 'PL', lat: 52.405, lon: 16.795, kind: 'place', aliases: ['wysogotowo'] },
  ]
  const BARW: PlaceDto = { code: 'BARW', name: 'Barwinek', detail: '', country: 'PL', lat: 50.6034, lon: 18.2818, kind: 'place', aliases: ['barwinek'] }

  beforeEach(() => {
    mocked.getPlaces.mockResolvedValue(PLACES)
  })

  it('a stop typed as a name becomes its code (Kowno → KUN)', async () => {
    mocked.getRoute.mockResolvedValue(null)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-Kowno')
    await waitFor(() => expect(mocked.getRoute).toHaveBeenCalledWith('WAW-KUN'))
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-KUN')
    // Known stops only → the usual HERE confirmation.
    expect(await screen.findByRole('button', { name: 'Zapytaj HERE API' })).toBeInTheDocument()
  })

  it('suggests dictionary places by name, not only airports by code', async () => {
    const user = await renderPage()
    await user.type(screen.getByLabelText('Kod trasy'), 'WAW-TCZ')
    const list = screen.getByRole('list', { name: 'Podpowiedzi miejsc' })
    await user.click(within(list).getByRole('button', { name: /TCZE · Tczew/ }))
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-TCZE')
  })

  it('an unknown stop: no HERE button, a close match offered instead', async () => {
    mocked.getRoute.mockResolvedValueOnce(null)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-WYSOG')
    expect(await screen.findByTestId('unknown-stops')).toHaveTextContent('Nie znam miejsca WYSOG')
    expect(screen.queryByRole('button', { name: 'Zapytaj HERE API' })).not.toBeInTheDocument()

    mocked.getRoute.mockResolvedValueOnce(null)
    await user.click(screen.getByRole('button', { name: /WYSO · Wysogotowo/ }))
    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-WYSO'))
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-WYSO')
    expect(await screen.findByRole('button', { name: 'Zapytaj HERE API' })).toBeInTheDocument()
  })

  it('"Dodaj miejsce": HERE search, pick, save to the dictionary, look the route up again', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.geocodePlace.mockResolvedValue([
      { title: 'Barwinek, 47-175 Kadłub, Polska', lat: 50.6034, lon: 18.2818, country: 'PL' },
    ])
    mocked.createPlace.mockResolvedValue('BARW')
    const user = await renderPage()
    await lookupRoute(user, 'WAW-BARWINEK')
    await user.click(await screen.findByRole('button', { name: 'Dodaj „Barwinek” jako nowe miejsce' }))

    const form = screen.getByRole('form', { name: 'Dodaj miejsce' })
    expect(within(form).getByLabelText('Nazwa *')).toHaveValue('Barwinek')
    await user.click(within(form).getByRole('button', { name: 'Szukaj' }))
    expect(mocked.geocodePlace).toHaveBeenCalledWith('Barwinek')
    await user.click(await within(form).findByRole('button', { name: /Barwinek, 47-175 Kadłub/ }))

    mocked.getPlaces.mockResolvedValue([...PLACES, BARW])
    await user.click(within(form).getByRole('button', { name: 'Dodaj miejsce' }))
    await waitFor(() =>
      expect(mocked.createPlace).toHaveBeenCalledWith({ name: 'Barwinek', lat: 50.6034, lon: 18.2818, country: 'PL' }),
    )
    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-BARW'))
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-BARW')
    expect(await screen.findByRole('button', { name: 'Zapytaj HERE API' })).toBeInTheDocument()
    expect(screen.queryByTestId('unknown-stops')).not.toBeInTheDocument()
  })

  it('a refused save shows the server message and keeps the form', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.createPlace.mockRejectedValue(new ApiError('BAD_COORDS', 'Podaj poprawne współrzędne (szerokość i długość geograficzną).', 400))
    const user = await renderPage()
    await lookupRoute(user, 'WAW-BARWINEK')
    await user.click(await screen.findByRole('button', { name: 'Dodaj „Barwinek” jako nowe miejsce' }))
    const form = screen.getByRole('form', { name: 'Dodaj miejsce' })
    await user.type(within(form).getByLabelText('Szerokość *'), '50,6034')
    await user.type(within(form).getByLabelText('Długość *'), '18,2818')
    await user.click(within(form).getByRole('button', { name: 'Dodaj miejsce' }))
    expect(await within(form).findByRole('alert')).toHaveTextContent('Podaj poprawne współrzędne')
    expect(mocked.createPlace).toHaveBeenCalledWith({ name: 'Barwinek', lat: 50.6034, lon: 18.2818 })
  })
})

describe('16.11.2026 — tolls net of VAT', () => {
  const MXP: FetchedRouteDto = {
    routeCode: 'MXP-AMS',
    stops: ['MXP', 'AMS'],
    totalKm: 1292.1,
    countryKm: { IT: 221.6, FR: 643, NL: 118.6 },
    tollEstimates: { IT: 505.2, FR: 187.4, NL: 18.17 },
    sections: [],
    vehicleProfile: { axleCount: 5, grossWeightKg: 40000, emissionType: 'euro6' },
    fetchedAt: '2026-11-16T09:40:00.000Z',
    warnings: [],
    tollCheck: {
      checkedAt: '2026-11-16T09:40:00.000Z',
      warnings: [],
      items: [
        { country: 'IT', tollSystem: "AUTOSTRADE PER L'ITALIA", gates: [], gateCoords: [], hereEur: 93.6, finalEur: 93.6, originalPrice: 93.6, originalCurrency: 'EUR', ruleId: null, ruleSignature: null, ruleApplied: false },
        { country: 'IT', tollSystem: 'TRAFORO DEL MONTE BIANCO', gates: [], gateCoords: [], hereEur: 411.6, finalEur: 411.6, originalPrice: 411.6, originalCurrency: 'EUR', ruleId: null, ruleSignature: null, ruleApplied: false },
        { country: 'FR', tollSystem: 'APRR', gates: [], gateCoords: [], hereEur: 187.4, finalEur: 187.4, originalPrice: 187.4, originalCurrency: 'EUR', ruleId: null, ruleSignature: null, ruleApplied: false },
        { country: 'NL', tollSystem: 'VRACHTWAGENHEFFING', gates: [], gateCoords: [], hereEur: 18.17, finalEur: 18.17, originalPrice: 18.17, originalCurrency: 'EUR', ruleId: null, ruleSignature: null, ruleApplied: false },
      ],
    },
    tollVat: {
      countries: {
        IT: { netEur: 414.1, vatEur: 91.1, basis: 'items', vatPct: 22 },
        FR: { netEur: 156.17, vatEur: 31.23, basis: 'items', vatPct: 20 },
        NL: { netEur: 18.17, vatEur: 0, basis: 'items', vatPct: 0 },
      },
      items: [
        { vatPct: 22, netEur: 76.72, source: 'rate' },
        { vatPct: 22, netEur: 337.38, source: 'rate' },
        { vatPct: 20, netEur: 156.17, source: 'rate' },
        { vatPct: 0, netEur: 18.17, source: 'rate' },
      ],
      warnings: [],
    },
  }

  it('the table, the HERE details and the costs show the net amounts', async () => {
    mocked.getRoute.mockResolvedValue(null)
    mocked.fetchRouteFromHere.mockResolvedValue(MXP)
    mocked.saveFetchedRoute.mockResolvedValue({ ...WAW_PRG, routeCode: 'MXP-AMS' })
    const user = await renderPage()
    await lookupRoute(user, 'MXP-AMS')
    await user.click(screen.getByRole('button', { name: 'Zapytaj HERE API' }))

    const italy = await screen.findByTestId('toll-IT')
    expect(italy).toHaveTextContent('414,10 €')
    expect(italy).toHaveTextContent('brutto 505,20 €')
    expect(screen.getByTestId('toll-NL')).not.toHaveTextContent('brutto')
    expect(screen.getByText('szacunek · VAT 22%')).toBeInTheDocument()
    expect(screen.getByText('szacunek · bez VAT')).toBeInTheDocument()
    await user.click(screen.getByText(/Szczegóły opłat z HERE/))
    expect(screen.getByText('337,38 €')).toBeInTheDocument()

    const costs = screen.getByRole('region', { name: 'Kalkulacja kosztów' })
    expect(within(costs).getByText('Autostrady (opłaty netto)')).toBeInTheDocument()
    expect(within(costs).getByText('588,44 €')).toBeInTheDocument() // 414,10 + 156,17 + 18,17
  })
})

describe('02.12.2026 — ferry picked from the list', () => {
  const place = (code: string, name: string, lat: number, lon: number, kind: 'airport' | 'place' = 'place'): PlaceDto => ({
    code,
    name,
    detail: '',
    country: '',
    lat,
    lon,
    kind,
    aliases: [],
  })
  const PLACES: PlaceDto[] = [
    place('WAW', 'Warszawa', 52.166, 20.967, 'airport'),
    place('DUB', 'Dublin', 53.421, -6.27, 'airport'),
    place('DUNK', 'Dunkierka port', 51.0175, 2.1955),
    place('ROSL', 'Rosslare port', 52.251, -6.3375),
  ]
  const FERRY = { id: 7, portA: 'DUNK', portB: 'ROSL', name: 'Dunkierka – Rosslare', seaKm: 612.43, costEur: 1250, note: null, updatedBy: null, updatedAt: null }
  // Road legs WAW → DUNK and ROSL → DUB, km and tolls added up.
  const FERRY_ROUTE: RouteDetailsDto = {
    ...WAW_PRG,
    routeCode: 'WAW-DUNK~ROSL-DUB',
    stops: ['WAW', 'DUNK', 'ROSL', 'DUB'],
    totalKm: 1680,
    countryKm: { PL: 470, DE: 690, NL: 150, BE: 200, FR: 50, IE: 120 },
    tolls: [{ country: 'PL', tollEur: 100, status: 'verified', fetchedAt: null, verifiedBy: 'x', verifiedAt: '2026-01-01' }],
  }

  beforeEach(() => {
    mocked.getPlaces.mockResolvedValue(PLACES)
    mocked.listFerries.mockResolvedValue([FERRY])
  })

  it('puts the ferry into the route, shows road + sea km and costs the ferry from the table', async () => {
    mocked.getRoute.mockImplementation(async code => (code === 'WAW-DUNK~ROSL-DUB' ? FERRY_ROUTE : WAW_PRG))
    const user = await renderPage()
    await user.selectOptions(screen.getByLabelText('⛴ Prom'), '7')
    await lookupRoute(user, 'WAW-DUB')

    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-DUNK~ROSL-DUB'))
    const summary = await screen.findByTestId('route-ferry-summary')
    expect(summary).toHaveTextContent('drogą 1680 km')
    expect(summary).toHaveTextContent('promem 612,4 km = 2292,4 km')
    expect(summary).toHaveTextContent('DUNK → ROSL')
    expect(screen.getByTestId('ferry-cost')).toHaveTextContent('1250,00')
    // The ferry price is in the costs; the manual "Promy" field is gone.
    expect(screen.queryByLabelText('Promy (EUR)')).not.toBeInTheDocument()
    expect(within(screen.getByLabelText('Kalkulacja kosztów')).getByText(/Promy \/ tunele/).parentElement).toHaveTextContent('1250,00')
  })

  it('the way back uses the same connection the other way round', async () => {
    mocked.getRoute.mockResolvedValue(null)
    const user = await renderPage()
    await user.selectOptions(screen.getByLabelText('⛴ Prom'), '7')
    await lookupRoute(user, 'DUB-WAW')
    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('DUB-ROSL~DUNK-WAW'))
  })

  it('choosing a ferry after the lookup looks the route up again; "Bez promu" takes it out', async () => {
    mocked.getRoute.mockResolvedValue(WAW_PRG)
    const user = await renderPage()
    await lookupRoute(user, 'WAW-DUB')
    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-DUB'))
    await user.selectOptions(screen.getByLabelText('⛴ Prom'), '7')
    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-DUNK~ROSL-DUB'))
    expect(screen.getByLabelText('Kod trasy')).toHaveValue('WAW-DUB')
    await user.selectOptions(screen.getByLabelText('⛴ Prom'), '')
    await waitFor(() => expect(mocked.getRoute).toHaveBeenLastCalledWith('WAW-DUB'))
  })

  it('a connection without a price stops the calculation and says where to set it', async () => {
    mocked.listFerries.mockResolvedValue([{ ...FERRY, costEur: null }])
    mocked.getRoute.mockResolvedValue(FERRY_ROUTE)
    const user = await renderPage()
    await user.selectOptions(screen.getByLabelText('⛴ Prom'), '7')
    await lookupRoute(user, 'WAW-DUB')
    expect(await screen.findByText(/Brak ceny promu/)).toBeInTheDocument()
    expect(screen.queryByTestId('total-cost')).not.toBeInTheDocument()
  })
})
