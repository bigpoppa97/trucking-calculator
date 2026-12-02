/**
 * Ferry connections in calculator routes (02.12.2026).
 *
 * A route with a ferry is still ONE route code, with "~" marking the sea
 * crossing between two ports:
 *
 *     WAW-DUB + prom Dunkierka – Rosslare  →  WAW-DUNK~ROSL-DUB
 *
 * The truck drives WAW → DUNK (first road leg), sails DUNK → ROSL and drives
 * ROSL → DUB (second road leg). Road km, per-country km and tolls come from
 * the road legs only (one HERE request per leg, summed); the crossing's own
 * km and price come from the ferry table (Konfiguracja → Promy). Every
 * connection works both ways with the same ports, km and price, so the code
 * may go either way (ROSL~DUNK).
 *
 * Pure functions — used by the server (HERE legs, route codes) and the web
 * app (inserting the chosen ferry, map, labels).
 */

export const FERRY_SEPARATOR = '~'

export interface FerryConnection {
  id: number
  /** Place codes of the two ports (dictionary places). */
  portA: string
  portB: string
  /** Display name, e.g. "Dunkierka – Rosslare". */
  name: string
  /** Sea distance of the crossing, km. */
  seaKm: number
  /** Price of one crossing for the company's truck, EUR net; null = not set yet. */
  costEur: number | null
  note: string | null
}

export interface GeoPoint {
  code: string
  lat: number
  lon: number
}

/** All stops of a route code in driving order, ports included: WAW-DUNK~ROSL-DUB → WAW, DUNK, ROSL, DUB. */
export function routeStops(code: string): string[] {
  return code.split(/[-~]/).filter(s => s !== '')
}

export function hasFerry(code: string): boolean {
  return code.includes(FERRY_SEPARATOR)
}

/**
 * Road legs of a route code — the parts HERE is asked about. WAW-DUNK~ROSL-DUB
 * → [[WAW, DUNK], [ROSL, DUB]]. A part that is a port alone (a route starting
 * or ending in the port, DUNK~ROSL-DUB) has nothing to drive and is left out.
 */
export function routeRoadLegs(code: string): string[][] {
  return code
    .split(FERRY_SEPARATOR)
    .map(part => part.split('-').filter(s => s !== ''))
    .filter(stops => stops.length >= 2)
}

/** Ferry crossings of a route code, as [departure port, arrival port]. */
export function routeFerryCrossings(code: string): Array<[string, string]> {
  const parts = code.split(FERRY_SEPARATOR).map(part => part.split('-').filter(s => s !== ''))
  const out: Array<[string, string]> = []
  for (let i = 0; i + 1 < parts.length; i++) {
    const from = parts[i]![parts[i]!.length - 1]
    const to = parts[i + 1]![0]
    if (from !== undefined && to !== undefined) out.push([from, to])
  }
  return out
}

/** The table's connection between two ports, in either direction. */
export function findFerry<T extends Pick<FerryConnection, 'portA' | 'portB'>>(
  connections: readonly T[],
  from: string,
  to: string,
): T | undefined {
  return connections.find(c => (c.portA === from && c.portB === to) || (c.portA === to && c.portB === from))
}

export interface RouteFerryInfo<T extends FerryConnection = FerryConnection> {
  crossings: Array<{ from: string; to: string; connection: T | null }>
  /** Sum of the crossings' sea km (known connections only). */
  seaKm: number
  /** Sum of the crossings' prices; null when any crossing has no price (or is not in the table). */
  costEur: number | null
}

/** What the ferry table says about the crossings of a route code. */
export function routeFerryInfo<T extends FerryConnection>(code: string, connections: readonly T[]): RouteFerryInfo<T> {
  const crossings = routeFerryCrossings(code).map(([from, to]) => ({ from, to, connection: findFerry(connections, from, to) ?? null }))
  let seaKm = 0
  let cost: number | null = 0
  for (const c of crossings) {
    seaKm += c.connection?.seaKm ?? 0
    if (c.connection === null || c.connection.costEur === null || cost === null) cost = null
    else cost += c.connection.costEur
  }
  return {
    crossings,
    seaKm: Math.round(seaKm * 10) / 10,
    costEur: cost === null ? null : Math.round(cost * 100) / 100,
  }
}

function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLon = rad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(h))
}

/**
 * Puts a ferry into a route: the truck leaves the road at one port and joins
 * it again at the other. Where (between which two stops) and which way round
 * is chosen by distance — the placement with the shortest drive to the
 * departure port and from the arrival port wins:
 *
 *   WAW-DUB         + Dunkierka – Rosslare → WAW-DUNK~ROSL-DUB
 *   DUB-WAW         + the same connection  → DUB-ROSL~DUNK-WAW
 *   WAW-FRA-DUB     → WAW-FRA-DUNK~ROSL-DUB
 *
 * A stop that already is the port is not repeated (DUNK-DUB → DUNK~ROSL-DUB).
 * Returns null when the route has fewer than two stops.
 */
export function insertFerry(stops: readonly GeoPoint[], portA: GeoPoint, portB: GeoPoint): string | null {
  if (stops.length < 2) return null
  let best: { cost: number; k: number; from: GeoPoint; to: GeoPoint } | null = null
  for (let k = 0; k + 1 < stops.length; k++) {
    for (const [from, to] of [
      [portA, portB],
      [portB, portA],
    ] as const) {
      const cost = haversineKm(stops[k]!, from) + haversineKm(to, stops[k + 1]!)
      if (best === null || cost < best.cost - 1e-9) best = { cost, k, from, to }
    }
  }
  const { k, from, to } = best!
  const before = stops.slice(0, k + 1).map(s => s.code)
  const after = stops.slice(k + 1).map(s => s.code)
  if (before[before.length - 1] !== from.code) before.push(from.code)
  if (after[0] !== to.code) after.unshift(to.code)
  return `${before.join('-')}${FERRY_SEPARATOR}${after.join('-')}`
}

/**
 * The route as typed, without the ferry ports: WAW-DUNK~ROSL-DUB → WAW-DUB.
 * A port that is the route's own end (DUNK~ROSL-DUB) stays.
 */
export function stripFerries(code: string): string {
  const parts = code.split(FERRY_SEPARATOR).map(part => part.split('-').filter(s => s !== ''))
  const out: string[] = []
  parts.forEach((stops, i) => {
    let kept = stops
    if (i > 0 && kept.length > 1) kept = kept.slice(1)
    if (i < parts.length - 1 && kept.length > 1) kept = kept.slice(0, -1)
    out.push(...kept)
  })
  return out.join('-')
}

/** "WAW-DUNK~ROSL-DUB" → "WAW-DUNK ⛴ ROSL-DUB" for labels. */
export function formatRouteCode(code: string): string {
  return code.split(FERRY_SEPARATOR).join(' ⛴ ')
}
