import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { CalculationDto, RouteDetailsDto, RouteSummaryDto, UserDto } from '../lib/types.js'
import { AuthContext } from '../lib/auth.js'
import { RouteDbPage } from './RouteDbPage.js'
import { ConfigPage } from './ConfigPage.js'
import { HistoryPage } from './HistoryPage.js'

const FINANCE_USER: UserDto = {
  id: 1,
  email: 'kasia@firma.pl',
  displayName: 'Kasia',
  role: 'finance',
  active: true,
  createdAt: '2026-07-01',
}

const asFinance = (node: React.ReactNode) => (
  <AuthContext.Provider value={{ user: FINANCE_USER, login: async () => {}, logout: async () => {} }}>
    {node}
  </AuthContext.Provider>
)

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
      listRoutes: vi.fn(),
      overrideKm: vi.fn(),
      setToll: vi.fn(),
      verifyToll: vi.fn(),
      fillRouteFromHere: vi.fn(),
      updateConfig: vi.fn(),
      createVariant: vi.fn(),
      patchVariant: vi.fn(),
      listTollRules: vi.fn(),
      listSeenTollSystems: vi.fn(),
      listTollRecalcCandidates: vi.fn(),
      recalculateTolls: vi.fn(),
      upsertTollRule: vi.fn(),
      deleteTollRule: vi.fn(),
      listTollVatRates: vi.fn(),
      upsertTollVatRate: vi.fn(),
      deleteTollVatRate: vi.fn(),
      saveCalculation: vi.fn(),
      listCalculations: vi.fn(),
      listFerries: vi.fn(),
      createFerry: vi.fn(),
      updateFerry: vi.fn(),
      deleteFerry: vi.fn(),
    },
  }
})

const { api } = await import('../lib/api.js')
const mocked = vi.mocked(api)

const SUMMARIES: RouteSummaryDto[] = [
  { id: 1, routeCode: 'WAW-PRG', totalKm: 680, kmSource: 'manual', createdAt: '2026-07-01', tollsPending: false, hasEstimates: false },
  { id: 2, routeCode: 'WAW-OSL', totalKm: 1250, kmSource: 'here', createdAt: '2026-07-02', tollsPending: true, hasEstimates: true },
]

const WAW_OSL: RouteDetailsDto = {
  id: 2,
  routeCode: 'WAW-OSL',
  stops: ['WAW', 'OSL'],
  totalKm: 1250,
  kmSource: 'here',
  kmNote: null,
  kmUpdatedBy: null,
  kmUpdatedAt: null,
  countryKm: { PL: 300, DE: 700, DK: 150 },
  tolls: [
    { country: 'PL', tollEur: 45.5, status: 'estimate', fetchedAt: '2026-07-02', verifiedBy: null, verifiedAt: null },
    { country: 'DE', tollEur: 190.25, status: 'verified', fetchedAt: null, verifiedBy: 'finance', verifiedAt: '2026-07-02' },
  ],
  tollsPendingCountries: ['DK'],
  polylineSections: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  mocked.listFerries.mockResolvedValue([])
  mocked.getPlaces.mockResolvedValue([])
})

describe('RouteDbPage (PRD §5.3)', () => {
  it('lists routes and the pending filter hides fully verified ones', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))

    expect(await screen.findByText('WAW-PRG')).toBeInTheDocument()
    expect(screen.getByText('WAW-OSL')).toBeInTheDocument()

    await user.click(screen.getByLabelText(/tylko opłaty do weryfikacji/))
    expect(screen.queryByText('WAW-PRG')).not.toBeInTheDocument()
    expect(screen.getByText('WAW-OSL')).toBeInTheDocument()
  })

  it('verifies an estimate with a corrected value and refreshes the view', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    mocked.getRoute.mockResolvedValue(WAW_OSL)
    const verified: RouteDetailsDto = {
      ...WAW_OSL,
      tolls: WAW_OSL.tolls.map(t =>
        t.country === 'PL' ? { ...t, tollEur: 48, status: 'verified' as const, verifiedBy: 'kasia@firma.pl' } : t,
      ),
    }
    mocked.verifyToll.mockResolvedValue(verified)
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))

    await user.click(await screen.findByText('WAW-OSL'))
    const detail = await screen.findByRole('region', { name: 'Szczegóły trasy WAW-OSL' })
    expect(within(detail).getByText(/szacunek z HERE/)).toBeInTheDocument()

    const input = within(detail).getByLabelText('Kwota opłaty PL')
    await user.clear(input)
    await user.type(input, '48')
    await user.click(within(detail).getByRole('button', { name: 'Zweryfikuj' }))

    await waitFor(() => expect(mocked.verifyToll).toHaveBeenCalledWith('WAW-OSL', 'PL', 48))
    expect(await within(detail).findByText(/zweryfikowana · kasia@firma\.pl/)).toBeInTheDocument()
  })

  it('fills a pending toll via setToll (manual entry → verified)', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    mocked.getRoute.mockResolvedValue(WAW_OSL)
    mocked.setToll.mockResolvedValue(WAW_OSL)
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))

    await user.click(await screen.findByText('WAW-OSL'))
    const detail = await screen.findByRole('region', { name: 'Szczegóły trasy WAW-OSL' })

    await user.type(within(detail).getByLabelText('Kwota opłaty DK'), '0')
    await user.click(within(detail).getByRole('button', { name: 'Zapisz opłatę' }))
    await waitFor(() => expect(mocked.setToll).toHaveBeenCalledWith('WAW-OSL', 'DK', 0))
  })

  it('sends a manual km override with an audit note', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    mocked.getRoute.mockResolvedValue(WAW_OSL)
    mocked.overrideKm.mockResolvedValue({ ...WAW_OSL, totalKm: 1240, kmSource: 'manual' })
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))

    await user.click(await screen.findByText('WAW-OSL'))
    await user.click(await screen.findByRole('button', { name: 'Koryguj km ręcznie' }))

    const total = screen.getByLabelText('Łącznie km')
    await user.clear(total)
    await user.type(total, '1240')
    await user.type(screen.getByLabelText(/Notatka/), 'nasza trasa przez Świnoujście')
    await user.click(screen.getByRole('button', { name: 'Zapisz km' }))

    await waitFor(() =>
      expect(mocked.overrideKm).toHaveBeenCalledWith('WAW-OSL', {
        totalKm: 1240,
        countryKm: { PL: 300, DE: 700, DK: 150 },
        note: 'nasza trasa przez Świnoujście',
      }),
    )
  })
})

describe('RouteDbPage — HERE gap fill and per-route form state', () => {
  const WAW_PRG_DETAIL: RouteDetailsDto = {
    ...WAW_OSL,
    id: 1,
    routeCode: 'WAW-PRG',
    stops: ['WAW', 'PRG'],
    totalKm: 680,
    kmSource: 'manual',
    countryKm: { PL: 420, CZ: 260 },
    tolls: [],
    tollsPendingCountries: ['PL', 'CZ'],
  }

  it('fills a pending toll from HERE and shows it as an estimate', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    mocked.getRoute.mockResolvedValue(WAW_OSL)
    const filled: RouteDetailsDto = {
      ...WAW_OSL,
      tolls: [
        ...WAW_OSL.tolls,
        { country: 'DK', tollEur: 22.4, status: 'estimate', fetchedAt: '2026-10-06', verifiedBy: null, verifiedAt: null },
      ],
      tollsPendingCountries: [],
    }
    mocked.fillRouteFromHere.mockResolvedValue({
      route: filled,
      summary: {
        addedCountryKm: {},
        addedTolls: { DK: 22.4 },
        keptTollCountries: ['DE', 'PL'],
        stillPendingCountries: [],
        hereTotalKm: 1244,
        warnings: [],
      },
    })
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))

    await user.click(await screen.findByText('WAW-OSL'))
    const detail = await screen.findByRole('region', { name: 'Szczegóły trasy WAW-OSL' })
    await user.click(within(detail).getByRole('button', { name: 'Uzupełnij z HERE' }))
    await user.click(within(detail).getByRole('button', { name: 'Pobierz z HERE' }))

    await waitFor(() => expect(mocked.fillRouteFromHere).toHaveBeenCalledWith('WAW-OSL'))
    expect(await within(detail).findByText(/Dodane opłaty \(szacunek\): DK 22,40 €/)).toBeInTheDocument()
    expect(within(detail).getByText('Bez zmian: DE, PL')).toBeInTheDocument()
    expect(within(detail).getByLabelText('Kwota opłaty DK')).toHaveValue('22,4')
    // List refreshed so the "brakujące opłaty" badge can update
    expect(mocked.listRoutes).toHaveBeenCalledTimes(2)
  })

  it('never carries the km form of one route over to another', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    mocked.getRoute.mockImplementation(async code => (code === 'WAW-OSL' ? WAW_OSL : WAW_PRG_DETAIL))
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))

    await user.click(await screen.findByText('WAW-OSL'))
    await screen.findByRole('region', { name: 'Szczegóły trasy WAW-OSL' })
    await user.click(screen.getByText('WAW-PRG'))
    await screen.findByRole('region', { name: 'Szczegóły trasy WAW-PRG' })
    await user.click(screen.getByRole('button', { name: 'Koryguj km ręcznie' }))

    expect(screen.getByLabelText('Łącznie km')).toHaveValue('680')
  })
})

describe('ConfigPage (finance)', () => {
  beforeEach(() => {
    mocked.getConfig.mockResolvedValue({
      fuelPriceEurPerLitre: 1.4,
      fuelConsumptionLPer100Km: 28,
      driverDayRateEur: 160,
      monthlyOverheadEur: 3012,
      monthDays: 30,
    })
    mocked.getFleetVariants.mockResolvedValue([
      { id: 1, name: 'standard cooler', monthlyCostEur: 2750, active: true },
    ])
    mocked.listTollRules.mockResolvedValue([
      {
        id: 1,
        tollSystem: 'A2 AUTOSTRADA WIELKOPOLSKA',
        ruleType: 'replace_per_gate',
        value: 105,
        note: 'AWSA kat. 4',
        updatedBy: null,
        updatedAt: null,
      },
    ])
    mocked.listSeenTollSystems.mockResolvedValue([])
    mocked.listTollRecalcCandidates.mockResolvedValue([])
    mocked.listTollVatRates.mockResolvedValue([])
  })

  it('saves edited values, accepting comma decimals', async () => {
    mocked.updateConfig.mockResolvedValue({
      fuelPriceEurPerLitre: 1.52,
      fuelConsumptionLPer100Km: 28,
      driverDayRateEur: 160,
      monthlyOverheadEur: 3012,
      monthDays: 30,
    })
    const user = userEvent.setup()
    render(<ConfigPage />)

    const fuel = await screen.findByLabelText('Cena paliwa (EUR/L)')
    await user.clear(fuel)
    await user.type(fuel, '1,52')
    await user.click(screen.getByRole('button', { name: 'Zapisz konfigurację' }))

    await waitFor(() =>
      expect(mocked.updateConfig).toHaveBeenCalledWith({
        fuelPriceEurPerLitre: 1.52,
        fuelConsumptionLPer100Km: 28,
        driverDayRateEur: 160,
        monthlyOverheadEur: 3012,
        monthDays: 30,
      }),
    )
    expect(await screen.findByRole('status')).toHaveTextContent('Konfiguracja zapisana')
  })

  it('rejects non-numeric input with a message instead of calling the API', async () => {
    const user = userEvent.setup()
    render(<ConfigPage />)

    const fuel = await screen.findByLabelText('Cena paliwa (EUR/L)')
    await user.clear(fuel)
    await user.type(fuel, 'abc')
    await user.click(screen.getByRole('button', { name: 'Zapisz konfigurację' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Popraw wartości')
    expect(mocked.updateConfig).not.toHaveBeenCalled()
  })

  it('lists toll-system rules and saves a new one', async () => {
    mocked.upsertTollRule.mockResolvedValue([
      {
        id: 1,
        tollSystem: 'A2 AUTOSTRADA WIELKOPOLSKA',
        ruleType: 'replace_per_gate',
        value: 105,
        note: 'AWSA kat. 4',
        updatedBy: null,
        updatedAt: null,
      },
      { id: 2, tollSystem: 'A4 STALEXPORT', ruleType: 'replace_per_gate', value: 30, note: null, updatedBy: null, updatedAt: null },
    ])
    const user = userEvent.setup()
    render(<ConfigPage />)

    expect(await screen.findByText('A2 AUTOSTRADA WIELKOPOLSKA')).toBeInTheDocument()

    await user.type(screen.getByLabelText('System poboru (nazwa z HERE)'), 'A4 Stalexport')
    await user.type(screen.getByLabelText('Wartość'), '30')
    await user.click(screen.getByRole('button', { name: 'Zapisz regułę' }))

    await waitFor(() =>
      expect(mocked.upsertTollRule).toHaveBeenCalledWith({
        tollSystem: 'A4 Stalexport',
        ruleType: 'replace_per_gate',
        value: 30,
        amountNet: true,
      }),
    )
    expect(await screen.findByText('A4 STALEXPORT')).toBeInTheDocument()
  })

  it('shows rules that never matched, offers HERE names, and saves a gate-specific rule', async () => {
    mocked.listTollRules.mockResolvedValue([
      {
        id: 3,
        tollSystem: 'A2 WIELKOPOLSKA',
        gateFilter: '',
        ruleType: 'replace_per_gate',
        value: 165,
        note: null,
        updatedBy: null,
        updatedAt: null,
        lastMatchedAt: null,
      },
    ])
    mocked.listSeenTollSystems.mockResolvedValue([
      { country: 'PL', tollSystem: 'A2 AUTOSTRADA WIELKOPOLSKA', gates: ['Nowy Tomyśl', 'Świecko'], routes: 4 },
    ])
    mocked.upsertTollRule.mockResolvedValue([])
    const user = userEvent.setup()
    render(<ConfigPage />)

    expect(await screen.findByText('nigdy')).toBeInTheDocument()
    await user.click(await screen.findByText(/Systemy poboru zwrócone przez HERE/))
    // the misnamed rule does not cover the HERE name — one click puts name + gate into the form
    await user.click(screen.getByRole('button', { name: 'Świecko' }))
    expect(screen.getByLabelText('System poboru (nazwa z HERE)')).toHaveValue('A2 AUTOSTRADA WIELKOPOLSKA')
    expect(screen.getByLabelText('Tylko bramki zawierające (opcjonalnie)')).toHaveValue('Świecko')

    await user.type(screen.getByLabelText('Wartość'), '40')
    await user.click(screen.getByRole('button', { name: 'Zapisz regułę' }))
    await waitFor(() =>
      expect(mocked.upsertTollRule).toHaveBeenCalledWith({
        tollSystem: 'A2 AUTOSTRADA WIELKOPOLSKA',
        gateFilter: 'Świecko',
        ruleType: 'replace_per_gate',
        value: 40,
        amountNet: true,
      }),
    )
  })

  it('bulk recalculation runs the out-of-date routes one by one and reports warnings', async () => {
    mocked.listTollRecalcCandidates.mockResolvedValue([
      { routeCode: 'LCJ-BER', reason: 'rules-changed', tollWarnings: 1 },
      { routeCode: 'POZ-VIE', reason: 'never-checked', tollWarnings: 0 },
      { routeCode: 'WAW-WRO', reason: 'up-to-date', tollWarnings: 0 },
    ])
    mocked.recalculateTolls.mockImplementation(async code => ({
      route: {} as RouteDetailsDto,
      summary: {
        changes: [],
        hereTotalKm: 1,
        warnings: [],
        tollCheck: { checkedAt: '2026-10-27T12:00:00Z', items: [], warnings: code === 'POZ-VIE' ? ['CZ: podejrzanie niska opłata'] : [] },
      },
    }))
    const user = userEvent.setup()
    render(<ConfigPage />)

    await user.click(await screen.findByRole('button', { name: /Przelicz nieaktualne \(2/ }))

    expect(await screen.findByText(/Przeliczono 2/)).toBeInTheDocument()
    expect(mocked.recalculateTolls.mock.calls.map(c => c[0])).toEqual(['LCJ-BER', 'POZ-VIE'])
    expect(screen.getByText(/Z uwagami do opłat \(1\): POZ-VIE/)).toBeInTheDocument()
  })

  it('adds a fleet variant and toggles active state', async () => {
    mocked.createVariant.mockResolvedValue([
      { id: 1, name: 'standard cooler', monthlyCostEur: 2750, active: true },
      { id: 2, name: 'mega FRIGO', monthlyCostEur: 4800, active: true },
    ])
    mocked.patchVariant.mockResolvedValue([
      { id: 1, name: 'standard cooler', monthlyCostEur: 2750, active: false },
    ])
    const user = userEvent.setup()
    render(<ConfigPage />)

    await user.type(await screen.findByLabelText('Nowy wariant'), 'mega FRIGO')
    await user.type(screen.getByLabelText('Koszt/mies. (EUR)'), '4800')
    await user.click(screen.getByRole('button', { name: 'Dodaj wariant' }))
    await waitFor(() => expect(mocked.createVariant).toHaveBeenCalledWith('mega FRIGO', 4800))
    expect(await screen.findByText('mega FRIGO')).toBeInTheDocument()

    await user.click(screen.getByLabelText('Aktywny: standard cooler'))
    await waitFor(() => expect(mocked.patchVariant).toHaveBeenCalledWith(1, { active: false }))
  })
})

describe('HistoryPage (frozen snapshots)', () => {
  const CALC: CalculationDto = {
    id: 1,
    routeCode: 'WAW-PRG',
    days: 1,
    drivers: 1,
    fleetVariantId: 1,
    ferriesEur: 0,
    tunnelsEur: 0,
    revenueEur: 900,
    createdBy: 'anna@firma.pl',
    createdAt: '2026-07-02 12:00:00',
    snapshot: {
      input: {
        routeCode: 'WAW-PRG',
        totalKm: 680,
        orderDays: 1,
        driverCount: 1,
        fleetVariantName: 'standard cooler',
        fleetMonthlyCostEur: 3500,
        ferriesEur: 0,
        tunnelsEur: 0,
        revenueEur: 900,
      },
      config: {
        fuelPriceEurPerLitre: 1.4,
        fuelConsumptionLPer100Km: 28,
        driverDayRateEur: 160,
        monthlyOverheadEur: 1122,
        monthDays: 30,
      },
      breakdown: {
        fuelEur: 266.56,
        highwaysEur: 137,
        fleetEur: 116.67,
        driversEur: 160,
        overheadEur: 37.4,
        ferriesTunnelsEur: 0,
        totalEur: 717.63,
        tollWarnings: { estimatedCountries: [], missingCountries: [], usesEstimates: false, hasMissing: false },
        pnl: { revenueEur: 900, profitEur: 182.37, marginPct: 20.26 },
      },
    },
  }

  it('lists calculations and expands the frozen snapshot breakdown', async () => {
    mocked.listCalculations.mockResolvedValue([CALC])
    const user = userEvent.setup()
    render(<HistoryPage />)

    expect(await screen.findByText('WAW-PRG')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Szczegóły' }))

    expect(screen.getByText(/Zamrożony snapshot/)).toBeInTheDocument()
    expect(screen.getByTestId('total-cost')).toHaveTextContent('717,63')
    expect(screen.getByTestId('profit')).toHaveTextContent('182,37')
  })

  it('filters by route code', async () => {
    mocked.listCalculations.mockResolvedValue([CALC])
    const user = userEvent.setup()
    render(<HistoryPage />)
    await screen.findByText('WAW-PRG')

    mocked.listCalculations.mockResolvedValue([])
    await user.type(screen.getByLabelText('Filtr trasy'), 'WAW-BUD')
    await user.click(screen.getByRole('button', { name: 'Filtruj' }))

    await waitFor(() => expect(mocked.listCalculations).toHaveBeenLastCalledWith('WAW-BUD'))
    expect(await screen.findByText('Brak zapisanych kalkulacji.')).toBeInTheDocument()
  })
})

describe('16.11.2026 — VAT in tolls', () => {
  beforeEach(() => {
    mocked.getConfig.mockResolvedValue({ fuelPriceEurPerLitre: 1.4, fuelConsumptionLPer100Km: 28, driverDayRateEur: 160, monthlyOverheadEur: 3012, monthDays: 30 })
    mocked.getFleetVariants.mockResolvedValue([])
    mocked.listSeenTollSystems.mockResolvedValue([])
    mocked.listTollRecalcCandidates.mockResolvedValue([])
    mocked.listTollRules.mockResolvedValue([
      { id: 1, tollSystem: 'A2 AUTOSTRADA WIELKOPOLSKA', gateFilter: '', ruleType: 'replace_per_gate', value: 165, note: 'AWSA', updatedBy: null, updatedAt: null, amountNet: true },
    ])
    mocked.listTollVatRates.mockResolvedValue([
      { id: 1, country: 'BE', systemFragment: '', ratePct: 0, note: 'Flandria i Bruksela: podatek, bez VAT', updatedBy: 'start', updatedAt: null },
      { id: 2, country: 'BE', systemFragment: 'WALLON', ratePct: 21, note: 'Walonia', updatedBy: 'start', updatedAt: null },
    ])
  })

  it('config: the VAT table, a new rate, and a rule switched to "with VAT"', async () => {
    mocked.upsertTollVatRate.mockResolvedValue([])
    mocked.upsertTollRule.mockResolvedValue([])
    const user = userEvent.setup()
    render(<ConfigPage />)

    const section = await screen.findByRole('region', { name: 'VAT w opłatach drogowych' })
    expect(await within(section).findByText('WALLON')).toBeInTheDocument()
    expect(within(section).getByText('cały kraj')).toBeInTheDocument()
    expect(within(section).getByText('21%')).toBeInTheDocument()

    await user.type(within(section).getByLabelText('Kraj (kod)'), 'ro')
    await user.type(within(section).getByLabelText('VAT (%)'), '19')
    await user.click(within(section).getByRole('button', { name: 'Zapisz stawkę' }))
    await waitFor(() => expect(mocked.upsertTollVatRate).toHaveBeenCalledWith({ country: 'RO', ratePct: 19 }))

    const rules = screen.getByRole('region', { name: 'Korekty systemów poboru opłat' })
    await user.click(within(rules).getByRole('button', { name: 'netto' }))
    await waitFor(() =>
      expect(mocked.upsertTollRule).toHaveBeenCalledWith({
        tollSystem: 'A2 AUTOSTRADA WIELKOPOLSKA',
        ruleType: 'replace_per_gate',
        value: 165,
        note: 'AWSA',
        amountNet: false,
      }),
    )
  })

  it('route DB: an estimate shows (and confirms) its net amount', async () => {
    mocked.listRoutes.mockResolvedValue(SUMMARIES)
    mocked.getRoute.mockResolvedValue({
      ...WAW_OSL,
      tolls: [{ country: 'PL', tollEur: 61.5, status: 'estimate', fetchedAt: '2026-07-02', verifiedBy: null, verifiedAt: null }],
      tollVat: { countries: { PL: { netEur: 50, vatEur: 11.5, basis: 'items', vatPct: 23 } }, items: [], warnings: [] },
    })
    const user = userEvent.setup()
    render(asFinance(<RouteDbPage />))
    await user.click(await screen.findByText('WAW-OSL'))
    const detail = await screen.findByRole('region', { name: 'Szczegóły trasy WAW-OSL' })
    expect(within(detail).getByText('Opłata netto')).toBeInTheDocument()
    expect(within(detail).getByText('brutto 61,50 €')).toBeInTheDocument()
    expect(within(detail).getByText('szacunek z HERE · VAT 23%')).toBeInTheDocument()
    expect(within(detail).getByLabelText('Kwota opłaty PL')).toHaveValue('50')
  })
})

describe('02.12.2026 — Konfiguracja → Promy', () => {
  beforeEach(() => {
    mocked.getConfig.mockResolvedValue({ fuelPriceEurPerLitre: 1.4, fuelConsumptionLPer100Km: 28, driverDayRateEur: 160, monthlyOverheadEur: 3012, monthDays: 30 })
    mocked.getFleetVariants.mockResolvedValue([])
    mocked.listTollRules.mockResolvedValue([])
    mocked.listSeenTollSystems.mockResolvedValue([])
    mocked.listTollRecalcCandidates.mockResolvedValue([])
    mocked.listTollVatRates.mockResolvedValue([])
    mocked.listFerries.mockResolvedValue([
      { id: 1, portA: 'DUNK', portB: 'ROSL', name: 'Dunkierka – Rosslare', seaKm: 612.43, costEur: null, note: 'cena do uzupełnienia', updatedBy: 'start', updatedAt: null },
    ])
  })

  it('shows a connection without a price and sets the price', async () => {
    mocked.updateFerry.mockResolvedValue([])
    const user = userEvent.setup()
    render(<ConfigPage />)
    const section = await screen.findByRole('region', { name: 'Promy' })
    expect(await within(section).findByText('Dunkierka – Rosslare')).toBeInTheDocument()
    expect(within(section).getByText('brak ceny')).toBeInTheDocument()

    await user.click(within(section).getByRole('button', { name: 'Zmień' }))
    await user.type(within(section).getByLabelText('Cena (EUR netto)'), '1250,50')
    await user.click(within(section).getByRole('button', { name: 'Zapisz zmiany' }))
    await waitFor(() =>
      expect(mocked.updateFerry).toHaveBeenCalledWith(1, {
        portA: 'DUNK',
        portB: 'ROSL',
        name: 'Dunkierka – Rosslare',
        seaKm: 612.43,
        costEur: 1250.5,
        note: 'cena do uzupełnienia',
      }),
    )
  })

  it('adds a new connection; an empty price stays unknown', async () => {
    mocked.createFerry.mockResolvedValue([])
    const user = userEvent.setup()
    render(<ConfigPage />)
    const section = await screen.findByRole('region', { name: 'Promy' })
    await user.type(within(section).getByLabelText('Port 1 (kod miejsca)'), 'trav')
    await user.type(within(section).getByLabelText('Port 2 (kod miejsca)'), 'help')
    await user.type(within(section).getByLabelText('Km promem'), '1100')
    await user.click(within(section).getByRole('button', { name: 'Dodaj połączenie' }))
    await waitFor(() => expect(mocked.createFerry).toHaveBeenCalledWith({ portA: 'TRAV', portB: 'HELP', seaKm: 1100, costEur: null }))
  })
})
