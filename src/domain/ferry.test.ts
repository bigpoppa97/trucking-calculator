import { describe, expect, it } from 'vitest'
import {
  findFerry,
  formatRouteCode,
  insertFerry,
  routeFerryCrossings,
  routeFerryInfo,
  routeRoadLegs,
  routeStops,
  stripFerries,
  type FerryConnection,
} from './ferry.js'

const P = {
  WAW: { code: 'WAW', lat: 52.166, lon: 20.967 },
  FRA: { code: 'FRA', lat: 50.037, lon: 8.562 },
  DUB: { code: 'DUB', lat: 53.421, lon: -6.27 },
  DUNK: { code: 'DUNK', lat: 51.02, lon: 2.196 },
  ROSL: { code: 'ROSL', lat: 52.253, lon: -6.336 },
}

const DUNK_ROSL: FerryConnection = { id: 1, portA: 'DUNK', portB: 'ROSL', name: 'Dunkierka – Rosslare', seaKm: 612.4, costEur: 1200, note: null }

describe('ferry route codes', () => {
  it('splits a ferry code into stops, road legs and the crossing', () => {
    expect(routeStops('WAW-DUNK~ROSL-DUB')).toEqual(['WAW', 'DUNK', 'ROSL', 'DUB'])
    expect(routeRoadLegs('WAW-DUNK~ROSL-DUB')).toEqual([
      ['WAW', 'DUNK'],
      ['ROSL', 'DUB'],
    ])
    expect(routeFerryCrossings('WAW-DUNK~ROSL-DUB')).toEqual([['DUNK', 'ROSL']])
    expect(routeRoadLegs('WAW-PRG')).toEqual([['WAW', 'PRG']])
    expect(routeFerryCrossings('WAW-PRG')).toEqual([])
  })

  it('leaves out a road leg that is the port alone', () => {
    expect(routeRoadLegs('DUNK~ROSL-DUB')).toEqual([['ROSL', 'DUB']])
  })

  it('inserts the ferry the right way round, both directions', () => {
    expect(insertFerry([P.WAW, P.DUB], P.DUNK, P.ROSL)).toBe('WAW-DUNK~ROSL-DUB')
    expect(insertFerry([P.DUB, P.WAW], P.DUNK, P.ROSL)).toBe('DUB-ROSL~DUNK-WAW')
    // Port order in the table does not matter.
    expect(insertFerry([P.WAW, P.DUB], P.ROSL, P.DUNK)).toBe('WAW-DUNK~ROSL-DUB')
  })

  it('puts the ferry between the right stops of a longer route', () => {
    expect(insertFerry([P.WAW, P.FRA, P.DUB], P.DUNK, P.ROSL)).toBe('WAW-FRA-DUNK~ROSL-DUB')
    expect(insertFerry([P.DUB, P.FRA, P.WAW], P.DUNK, P.ROSL)).toBe('DUB-ROSL~DUNK-FRA-WAW')
  })

  it('does not repeat a stop that already is the port', () => {
    expect(insertFerry([P.DUNK, P.DUB], P.DUNK, P.ROSL)).toBe('DUNK~ROSL-DUB')
    expect(insertFerry([P.WAW], P.DUNK, P.ROSL)).toBeNull()
  })

  it('strips the ports back to the typed route', () => {
    expect(stripFerries('WAW-DUNK~ROSL-DUB')).toBe('WAW-DUB')
    expect(stripFerries('WAW-FRA-DUNK~ROSL-DUB')).toBe('WAW-FRA-DUB')
    expect(stripFerries('DUNK~ROSL-DUB')).toBe('DUNK-DUB')
    expect(stripFerries('WAW-PRG')).toBe('WAW-PRG')
  })

  it('finds the connection both ways and sums km and price', () => {
    expect(findFerry([DUNK_ROSL], 'ROSL', 'DUNK')).toBe(DUNK_ROSL)
    expect(routeFerryInfo('DUB-ROSL~DUNK-WAW', [DUNK_ROSL])).toMatchObject({ seaKm: 612.4, costEur: 1200 })
    expect(routeFerryInfo('WAW-DUNK~ROSL-DUB', [{ ...DUNK_ROSL, costEur: null }]).costEur).toBeNull()
    expect(routeFerryInfo('WAW-DUNK~XXXX-DUB', [DUNK_ROSL]).costEur).toBeNull()
    expect(routeFerryInfo('WAW-PRG', [DUNK_ROSL])).toMatchObject({ crossings: [], seaKm: 0, costEur: 0 })
  })

  it('labels the crossing', () => {
    expect(formatRouteCode('WAW-DUNK~ROSL-DUB')).toBe('WAW-DUNK ⛴ ROSL-DUB')
  })
})
