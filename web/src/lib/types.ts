import type { CalculatorConfig, TollStatus } from '@domain'

/** DTOs mirroring the portal backend responses (src/server/app.ts). */

export interface FleetVariantDto {
  id: number
  name: string
  monthlyCostEur: number
  active: boolean
}

export interface AirportDto {
  iata: string
  name: string
  city: string
  country: string
  lat: number
  lon: number
}

/**
 * A route stop (GET /api/places, 09.11.2026): an airport (3-letter IATA) or a
 * place from the board's dictionary (own code, e.g. WYSO, TCZE).
 */
export interface PlaceDto {
  code: string
  /** Polish name from the board dictionary when known, else the airport's city. */
  name: string
  /** Airport's full name; '' for dictionary places. */
  detail: string
  country: string
  lat: number
  lon: number
  kind: 'airport' | 'place'
  /** Folded spellings (lowercase, no diacritics) — search only. */
  aliases: string[]
}

/** A HERE geocoding hit for "Dodaj miejsce". */
export interface GeocodeCandidateDto {
  title: string
  lat: number
  lon: number
  country: string
}

export interface RouteTollDto {
  country: string
  tollEur: number
  status: Exclude<TollStatus, 'missing'>
  fetchedAt: string | null
  verifiedBy: string | null
  verifiedAt: string | null
}

export interface RouteWaypointDto {
  id: number
  routeCode: string
  seq: number
  name: string
  lat: number
  lon: number
}

export interface PolylineSectionDto {
  /** Raw HERE flexible-polyline string — decode with @here/flexpolyline. */
  polyline: string
  spans: Array<{ offset: number; country: string }>
}

export interface RouteDetailsDto {
  id: number
  routeCode: string
  stops: string[]
  totalKm: number
  kmSource: 'here' | 'manual'
  kmNote: string | null
  kmUpdatedBy: string | null
  kmUpdatedAt: string | null
  countryKm: Record<string, number>
  tolls: RouteTollDto[]
  tollsPendingCountries: string[]
  /** Null for v1-imported routes — map shows the straight-line fallback. */
  polylineSections: PolylineSectionDto[] | null
  /** Last HERE toll check (per-toll details + warnings); null/absent = never checked. */
  tollCheck?: TollCheckDto | null
  /** Tolls net of VAT (16.11.2026), worked out by the server from the current rates. */
  tollVat?: TollVatViewDto
}

/** VAT inside one HERE toll (same order as tollCheck.items) — src/here/tollVat.ts. */
export interface TollItemVatDto {
  /** VAT % taken out; null = none (a net rule amount, or no rate known). */
  vatPct: number | null
  netEur: number
  source: 'rate' | 'rule-net' | 'no-rate'
}

export interface CountryTollVatDto {
  netEur: number
  vatEur: number
  basis: 'verified' | 'items' | 'country-rate' | 'no-rate'
  /** Single VAT % of the country's tolls; null when mixed / none. */
  vatPct: number | null
}

export interface TollVatViewDto {
  countries: Record<string, CountryTollVatDto>
  items: TollItemVatDto[]
  warnings: string[]
}

/** VAT inside HERE's toll prices: '' fragment = the country's default (16.11.2026). */
export interface TollVatRateDto {
  id: number
  country: string
  systemFragment: string
  ratePct: number
  note: string | null
  updatedBy: string | null
  updatedAt: string | null
}

/** Ferry connection (Konfiguracja → Promy, 02.12.2026) — both ways, same km and price. */
export interface FerryDto {
  id: number
  portA: string
  portB: string
  name: string
  seaKm: number
  /** EUR net per crossing; null = price not set yet. */
  costEur: number | null
  note: string | null
  updatedBy: string | null
  updatedAt: string | null
}

export interface FerryInputDto {
  portA: string
  portB: string
  name?: string
  seaKm: number
  costEur: number | null
  note?: string
}

/** One HERE toll (fare) as counted in the estimate (src/here/tollChecks.ts). */
export interface TollItemDto {
  country: string
  tollSystem: string
  gates: string[]
  gateCoords: string[]
  hereEur: number
  finalEur: number
  originalPrice: number | null
  originalCurrency: string | null
  ruleId: number | null
  ruleSignature: string | null
  ruleApplied: boolean
}

export interface TollCheckDto {
  checkedAt: string
  items: TollItemDto[]
  warnings: string[]
}

export interface TollRecalcChangeDto {
  country: string
  beforeEur: number | null
  hereEur: number | null
  outcome: 'updated' | 'unchanged' | 'added' | 'kept-verified' | 'no-here-value' | 'pending'
}

/** Result of "Przelicz opłaty z HERE" on a stored route. */
export interface TollRecalcResultDto {
  route: RouteDetailsDto
  summary: {
    changes: TollRecalcChangeDto[]
    hereTotalKm: number
    warnings: string[]
    tollCheck: TollCheckDto
  }
}

export interface TollRecalcCandidateDto {
  routeCode: string
  reason: 'never-checked' | 'rules-changed' | 'up-to-date'
  tollWarnings: number
}

/** A toll system HERE returned on stored routes (rule form suggestions). */
export interface SeenTollSystemDto {
  country: string
  tollSystem: string
  gates: string[]
  routes: number
}

/** Result of "Uzupełnij z HERE" on an existing route (add-only gap fill). */
export interface GapFillSummaryDto {
  addedCountryKm: Record<string, number>
  addedTolls: Record<string, number>
  keptTollCountries: string[]
  stillPendingCountries: string[]
  hereTotalKm: number
  warnings: string[]
}

export interface GapFillResultDto {
  route: RouteDetailsDto
  summary: GapFillSummaryDto
}

export interface RouteSummaryDto {
  id: number
  routeCode: string
  totalKm: number
  kmSource: 'here' | 'manual'
  createdAt: string
  tollsPending: boolean
  hasEstimates: boolean
  /** Warnings of the last HERE toll check. */
  tollWarnings?: number
}

export interface VehicleProfileDto {
  axleCount: number
  grossWeightKg: number
  emissionType: string
}

export interface FetchedRouteDto {
  routeCode: string
  stops: string[]
  totalKm: number
  countryKm: Record<string, number>
  tollEstimates: Record<string, number>
  sections: PolylineSectionDto[]
  vehicleProfile: VehicleProfileDto
  fetchedAt: string
  warnings: string[]
  tollCheck?: TollCheckDto
  /** Tolls net of VAT (16.11.2026) — display and calculation; not sent back on save. */
  tollVat?: TollVatViewDto
}

import type { CostBreakdown, DriverCount } from '@domain'

export interface CalculationSnapshotDto {
  input: {
    routeCode: string
    totalKm: number
    orderDays: number
    driverCount: DriverCount
    fleetVariantName: string
    fleetMonthlyCostEur: number
    ferriesEur: number
    tunnelsEur: number
    revenueEur?: number
  }
  config: CalculatorConfig
  breakdown: CostBreakdown
  /** Highways net of VAT (16.11.2026); absent = older calculation with gross tolls. */
  tollsNet?: boolean
}

export interface CalculationDto {
  id: number
  routeCode: string
  days: number
  drivers: number
  fleetVariantId: number
  ferriesEur: number
  tunnelsEur: number
  revenueEur: number | null
  snapshot: CalculationSnapshotDto
  createdBy: string
  createdAt: string
}

export interface SaveCalculationInput {
  routeCode: string
  days: number
  drivers: DriverCount
  fleetVariantId: number
  ferriesEur: number
  tunnelsEur: number
  revenueEur?: number
}

export type UserRole = 'dispatcher' | 'finance' | 'admin'

export type TollRuleType = 'replace_per_gate' | 'scale'

export interface TollSystemRuleDto {
  id: number
  tollSystem: string
  /** '' = the whole system; otherwise a gate-name fragment (e.g. 'Świecko'). */
  gateFilter?: string
  ruleType: TollRuleType
  value: number
  note: string | null
  updatedBy: string | null
  updatedAt: string | null
  /** Last time a HERE fetch applied the rule; null = never. */
  lastMatchedAt?: string | null
  /** The rule's amount is net (16.11.2026; scale rules: false = with VAT). */
  amountNet?: boolean
}

export interface UserDto {
  id: number
  email: string
  displayName: string
  role: UserRole
  active: boolean
  createdAt: string
}

export type { CalculatorConfig }
