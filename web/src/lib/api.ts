import type {
  AirportDto,
  CalculationDto,
  CalculatorConfig,
  FetchedRouteDto,
  FleetVariantDto,
  GapFillResultDto,
  GeocodeCandidateDto,
  PlaceDto,
  RouteDetailsDto,
  RouteSummaryDto,
  RouteWaypointDto,
  SaveCalculationInput,
  SeenTollSystemDto,
  TollRecalcCandidateDto,
  TollRecalcResultDto,
  TollRuleType,
  TollSystemRuleDto,
  TollVatRateDto,
  FerryDto,
  FerryInputDto,
  UserDto,
  UserRole,
} from './types.js'

/** How the current user is signed in: Cloudflare Access (tunnel) or board password (localhost). */
export type AuthVia = 'access' | 'session'

export interface AuthSessionDto {
  user: UserDto
  via: AuthVia
}

/**
 * All backend calls go through this module. Every failure becomes an
 * ApiError with a stable code — components never see raw fetch errors.
 */

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * Called when any request (except login) comes back 401 — the session
 * expired or was revoked. The auth provider registers a handler that
 * returns the app to the login screen.
 */
let onUnauthenticated: (() => void) | null = null
export function setUnauthenticatedHandler(handler: (() => void) | null): void {
  onUnauthenticated = handler
}

/**
 * Signed in through Cloudflare Access (tunnel). An expired Access login makes
 * fetches fail like a lost connection (Cloudflare redirects to its sign-in page),
 * so the network message then also says to reload.
 */
let accessMode = false
export function setAccessMode(on: boolean): void {
  accessMode = on
}

/** Cloudflare Access sign-out for this site (also ends the Microsoft 365 sign-in for the board). */
export const ACCESS_LOGOUT_URL = '/cdn-cgi/access/logout'

/** For API clients outside this module (e.g. the board) that got a 401 UNAUTHENTICATED. */
export function reportUnauthenticated(): void {
  onUnauthenticated?.()
}

async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown): Promise<T> {
  const init: RequestInit =
    body === undefined
      ? { method }
      : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  let response: Response
  try {
    response = await fetch(url, init)
  } catch {
    throw new ApiError(
      'NETWORK',
      accessMode
        ? 'Brak połączenia z tablicą. Jeśli strona była długo otwarta, odśwież ją (F5) — logowanie mogło wygasnąć.'
        : 'Brak połączenia z serwerem. Sprawdź, czy backend działa.',
    )
  }

  if (!response.ok) {
    let code = 'HTTP_ERROR'
    let message = 'Serwer zwrócił błąd. Spróbuj ponownie.'
    try {
      const payload = (await response.json()) as { error?: { code?: string; message?: string } }
      if (payload.error?.code) code = payload.error.code
      if (payload.error?.message) message = payload.error.message
    } catch {
      // keep generic message
    }
    if (response.status === 401 && code === 'UNAUTHENTICATED' && onUnauthenticated !== null) {
      onUnauthenticated()
    }
    throw new ApiError(code, message, response.status)
  }
  return (await response.json()) as T
}

export const api = {
  // --- Auth ---

  async login(email: string, password: string): Promise<UserDto> {
    return (await request<{ user: UserDto }>('POST', '/api/auth/login', { email, password })).user
  },

  async logout(): Promise<void> {
    await request<{ ok: boolean }>('POST', '/api/auth/logout')
  },

  /**
   * Returns null when there is no valid session (password login). Throws ApiError
   * NO_ACCOUNT / ACCESS_* when a request from the internet cannot be accepted.
   */
  async me(): Promise<AuthSessionDto | null> {
    try {
      const session = await request<{ user: UserDto | null; via?: AuthVia | null }>('GET', '/api/auth/me')
      return session.user ? { user: session.user, via: session.via ?? 'session' } : null
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && error.code === 'UNAUTHENTICATED') return null
      throw error
    }
  },

  // --- Admin user management ---

  async listUsers(): Promise<UserDto[]> {
    return (await request<{ users: UserDto[] }>('GET', '/api/users')).users
  },

  async createUser(input: { email: string; displayName: string; role: UserRole; password: string }): Promise<UserDto> {
    return (await request<{ user: UserDto }>('POST', '/api/users', input)).user
  },

  async patchUser(
    id: number,
    patch: { role?: UserRole; active?: boolean; password?: string; displayName?: string },
  ): Promise<UserDto> {
    return (await request<{ user: UserDto }>('PATCH', `/api/users/${id}`, patch)).user
  },

  async getConfig(): Promise<CalculatorConfig> {
    return (await request<{ config: CalculatorConfig }>('GET', '/api/config')).config
  },

  async getFleetVariants(): Promise<FleetVariantDto[]> {
    return (await request<{ variants: FleetVariantDto[] }>('GET', '/api/fleet-variants')).variants
  },

  async getAirports(): Promise<AirportDto[]> {
    return (await request<{ airports: AirportDto[] }>('GET', '/api/airports')).airports
  },

  /** Route stops: airports + the board's place dictionary. */
  async getPlaces(): Promise<PlaceDto[]> {
    return (await request<{ places: PlaceDto[] }>('GET', '/api/places')).places
  },

  /** HERE search for a new place (same service as the board's "Nowe miejsce"). */
  async geocodePlace(query: string): Promise<GeocodeCandidateDto[]> {
    return (await request<{ candidates: GeocodeCandidateDto[] }>('GET', `/api/board/geocode?q=${encodeURIComponent(query)}`))
      .candidates
  },

  /** Adds a place to the shared dictionary; returns its code (e.g. BARW). */
  async createPlace(input: { name: string; code?: string; country?: string; lat: number; lon: number }): Promise<string> {
    return (await request<{ code: string }>('POST', '/api/board/places', input)).code
  },

  /** Table-first lookup (PRD §3.2 step 1). Returns null on the explicit not-found state. */
  async getRoute(routeCode: string): Promise<RouteDetailsDto | null> {
    try {
      const body = await request<{ route: RouteDetailsDto }>('GET', `/api/routes/${encodeURIComponent(routeCode)}`)
      return body.route
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ROUTE_NOT_FOUND') return null
      throw error
    }
  },

  /** The user-confirmed HERE call (PRD §3.2 step 2). */
  async fetchRouteFromHere(routeCode: string): Promise<FetchedRouteDto> {
    return (await request<{ fetched: FetchedRouteDto }>('POST', '/api/here/route-fetch', { routeCode })).fetched
  },

  /** "Save to route database" (PRD §3.2 step 3). */
  async saveFetchedRoute(fetched: FetchedRouteDto): Promise<RouteDetailsDto> {
    // The VAT view is the server's read-time calculation, not route data.
    const { tollVat: _tollVat, ...route } = fetched
    return (await request<{ route: RouteDetailsDto }>('POST', '/api/routes', route)).route
  },

  // --- Company-preferred via waypoints (PRD §3.3) ---

  async getRouteWaypoints(routeCode: string): Promise<RouteWaypointDto[]> {
    return (
      await request<{ waypoints: RouteWaypointDto[] }>('GET', `/api/route-waypoints/${encodeURIComponent(routeCode)}`)
    ).waypoints
  },

  async saveRouteWaypoints(
    routeCode: string,
    waypoints: Array<{ seq: number; name: string; lat: number; lon: number }>,
  ): Promise<RouteWaypointDto[]> {
    return (
      await request<{ waypoints: RouteWaypointDto[] }>('PUT', `/api/route-waypoints/${encodeURIComponent(routeCode)}`, {
        waypoints,
      })
    ).waypoints
  },

  /** Backfill the map shape for a stored route (1 HERE request; shape only). */
  async refreshRouteShape(routeCode: string): Promise<RouteDetailsDto> {
    return (await request<{ route: RouteDetailsDto }>('POST', `/api/routes/${encodeURIComponent(routeCode)}/shape`))
      .route
  },

  /**
   * Fill the gaps of a stored route from HERE (1 request): missing tolls as
   * estimates + missing countries' km. Stored/verified data stays untouched.
   */
  async fillRouteFromHere(routeCode: string): Promise<GapFillResultDto> {
    return request<GapFillResultDto>('POST', `/api/routes/${encodeURIComponent(routeCode)}/fill-from-here`)
  },

  /**
   * "Przelicz opłaty z HERE" (1 request): estimates replaced with the current
   * HERE value after correction rules; verified values and km stay.
   */
  async recalculateTolls(routeCode: string): Promise<TollRecalcResultDto> {
    return request<TollRecalcResultDto>('POST', `/api/routes/${encodeURIComponent(routeCode)}/recalculate-tolls`)
  },

  /** Stored routes with estimates and whether their toll check is out of date (no HERE call). */
  async listTollRecalcCandidates(): Promise<TollRecalcCandidateDto[]> {
    return (await request<{ candidates: TollRecalcCandidateDto[] }>('GET', '/api/toll-recalc/candidates')).candidates
  },

  // --- Route DB screen (PRD §5.3) ---

  async listRoutes(): Promise<RouteSummaryDto[]> {
    return (await request<{ routes: RouteSummaryDto[] }>('GET', '/api/routes')).routes
  },

  async overrideKm(
    routeCode: string,
    body: { totalKm: number; countryKm: Record<string, number>; note?: string },
  ): Promise<RouteDetailsDto> {
    return (await request<{ route: RouteDetailsDto }>('PUT', `/api/routes/${encodeURIComponent(routeCode)}/km`, body))
      .route
  },

  /** Fill in a pending toll — stored as verified (manual entry). */
  async setToll(routeCode: string, country: string, tollEur: number): Promise<RouteDetailsDto> {
    return (
      await request<{ route: RouteDetailsDto }>(
        'PUT',
        `/api/routes/${encodeURIComponent(routeCode)}/tolls/${encodeURIComponent(country)}`,
        { tollEur },
      )
    ).route
  },

  /** Promote an estimate to verified, optionally correcting the value. */
  async verifyToll(routeCode: string, country: string, correctedTollEur?: number): Promise<RouteDetailsDto> {
    return (
      await request<{ route: RouteDetailsDto }>(
        'POST',
        `/api/routes/${encodeURIComponent(routeCode)}/tolls/${encodeURIComponent(country)}/verify`,
        correctedTollEur === undefined ? {} : { correctedTollEur },
      )
    ).route
  },

  // --- Config screen (PRD §5.3) ---

  async updateConfig(config: {
    fuelPriceEurPerLitre: number
    fuelConsumptionLPer100Km: number
    driverDayRateEur: number
    monthlyOverheadEur: number
    monthDays: number
  }): Promise<CalculatorConfig> {
    return (await request<{ config: CalculatorConfig }>('PUT', '/api/config', config)).config
  },

  async createVariant(name: string, monthlyCostEur: number): Promise<FleetVariantDto[]> {
    return (await request<{ variants: FleetVariantDto[] }>('POST', '/api/fleet-variants', { name, monthlyCostEur }))
      .variants
  },

  async patchVariant(id: number, patch: { monthlyCostEur?: number; active?: boolean }): Promise<FleetVariantDto[]> {
    return (await request<{ variants: FleetVariantDto[] }>('PATCH', `/api/fleet-variants/${id}`, patch)).variants
  },

  // --- Toll-system correction rules (config screen) ---

  async listTollRules(): Promise<TollSystemRuleDto[]> {
    return (await request<{ rules: TollSystemRuleDto[] }>('GET', '/api/toll-rules')).rules
  },

  /** Toll systems HERE returned on stored routes, with gate names. */
  async listSeenTollSystems(): Promise<SeenTollSystemDto[]> {
    return (await request<{ seenSystems?: SeenTollSystemDto[] }>('GET', '/api/toll-rules')).seenSystems ?? []
  },

  async upsertTollRule(input: {
    tollSystem: string
    gateFilter?: string
    ruleType: TollRuleType
    value: number
    note?: string
    amountNet?: boolean
  }): Promise<TollSystemRuleDto[]> {
    return (await request<{ rules: TollSystemRuleDto[] }>('PUT', '/api/toll-rules', input)).rules
  },

  async deleteTollRule(id: number): Promise<TollSystemRuleDto[]> {
    return (await request<{ rules: TollSystemRuleDto[] }>('DELETE', `/api/toll-rules/${id}`)).rules
  },

  // --- VAT inside HERE's toll prices (16.11.2026, config screen) ---

  // --- Ferry connections (02.12.2026) ---

  async listFerries(): Promise<FerryDto[]> {
    return (await request<{ ferries: FerryDto[] }>('GET', '/api/ferries')).ferries
  },

  async createFerry(input: FerryInputDto): Promise<FerryDto[]> {
    return (await request<{ ferries: FerryDto[] }>('POST', '/api/ferries', input)).ferries
  },

  async updateFerry(id: number, input: FerryInputDto): Promise<FerryDto[]> {
    return (await request<{ ferries: FerryDto[] }>('PUT', `/api/ferries/${id}`, input)).ferries
  },

  async deleteFerry(id: number): Promise<FerryDto[]> {
    return (await request<{ ferries: FerryDto[] }>('DELETE', `/api/ferries/${id}`)).ferries
  },

  async listTollVatRates(): Promise<TollVatRateDto[]> {
    return (await request<{ rates: TollVatRateDto[] }>('GET', '/api/toll-vat-rates')).rates
  },

  async upsertTollVatRate(input: { country: string; systemFragment?: string; ratePct: number; note?: string }): Promise<TollVatRateDto[]> {
    return (await request<{ rates: TollVatRateDto[] }>('PUT', '/api/toll-vat-rates', input)).rates
  },

  async deleteTollVatRate(id: number): Promise<TollVatRateDto[]> {
    return (await request<{ rates: TollVatRateDto[] }>('DELETE', `/api/toll-vat-rates/${id}`)).rates
  },

  // --- History screen (PRD §5.3) ---

  async saveCalculation(input: SaveCalculationInput): Promise<CalculationDto> {
    return (await request<{ calculation: CalculationDto }>('POST', '/api/calculations', input)).calculation
  },

  async listCalculations(routeCode?: string): Promise<CalculationDto[]> {
    const query = routeCode === undefined || routeCode === '' ? '' : `?route=${encodeURIComponent(routeCode)}`
    return (await request<{ calculations: CalculationDto[] }>('GET', `/api/calculations${query}`)).calculations
  },
}

export type Api = typeof api
