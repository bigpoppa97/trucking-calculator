import { beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { DB } from '../db/schema.js'
import { createTestDatabase, migrateToLatest } from '../db/database.js'
import { RouteRepository } from '../repositories/routeRepository.js'
import { TollSystemRuleRepository } from '../repositories/tollSystemRuleRepository.js'
import { TollVatRateRepository } from '../repositories/tollVatRateRepository.js'
import type { TollItem } from './tollChecks.js'
import { findVatRate, loadVatContext, tollVatView } from './tollVat.js'

const item = (country: string, tollSystem: string, finalEur: number, over: Partial<TollItem> = {}): TollItem => ({
  country,
  tollSystem,
  gates: [],
  gateCoords: [],
  hereEur: finalEur,
  finalEur,
  originalPrice: null,
  originalCurrency: null,
  ruleId: null,
  ruleSignature: null,
  ruleApplied: false,
  ...over,
})

// The 16.11.2026 example: MXP-74400-AMS through the Mont Blanc tunnel (HERE amounts).
const MXP_AMS: TollItem[] = [
  item('IT', "AUTOSTRADE PER L'ITALIA S.P.A.", 93.6),
  item('IT', 'TRAFORO DEL MONTE BIANCO', 411.6),
  item('FR', 'ATMB', 25.7),
  item('FR', 'APRR', 161.7),
  item('LU', 'EUROVIGNETTE LUXEMBOURG', 13),
  item('BE', 'VIAPASS WALLONIA', 35.78),
  item('BE', 'VIAPASS FLANDERS', 28.15),
  item('BE', 'VIAPASS BRUSSELS MOTORWAY', 0.27),
  item('NL', 'VRACHTWAGENHEFFING', 18.17),
]
const estimates = (items: TollItem[]) => {
  const per = new Map<string, number>()
  for (const i of items) per.set(i.country, Math.round(((per.get(i.country) ?? 0) + i.finalEur) * 100) / 100)
  return [...per].map(([country, tollEur]) => ({ country, tollEur, status: 'estimate' as const }))
}

let db: Kysely<DB>
beforeEach(async () => {
  db = createTestDatabase()
  await migrateToLatest(db)
})

describe('16.11.2026 — tolls net of VAT', () => {
  it('seeded rates: country default, the longest matching fragment wins', async () => {
    const { rates } = await loadVatContext(db)
    expect(findVatRate(rates, 'IT', 'TRAFORO DEL MONTE BIANCO')?.ratePct).toBe(22)
    expect(findVatRate(rates, 'BE', 'VIAPASS WALLONIA')?.ratePct).toBe(21)
    expect(findVatRate(rates, 'BE', 'VIAPASS FLANDERS')?.ratePct).toBe(0)
    expect(findVatRate(rates, 'PL', 'A2 AUTOSTRADA WIELKOPOLSKA')?.ratePct).toBe(23)
    expect(findVatRate(rates, 'PL', 'E-TOLL')?.ratePct).toBe(0)
    expect(findVatRate(rates, 'AT', 'ASFINAG')?.ratePct).toBe(20)
    expect(findVatRate(rates, 'NL', 'VRACHTWAGENHEFFING')?.ratePct).toBe(0)
    expect(findVatRate(rates, 'RO', 'ROVINIETA')).toBeNull()
  })

  it('MXP-74400-AMS: 787,97 € from HERE → 659,43 € net', async () => {
    const view = tollVatView(estimates(MXP_AMS), { items: MXP_AMS }, await loadVatContext(db))
    expect(view.countries['IT']).toEqual({ netEur: 414.1, vatEur: 91.1, basis: 'items', vatPct: 22 })
    expect(view.countries['FR']).toMatchObject({ netEur: 156.17, vatPct: 20 })
    expect(view.countries['BE']).toMatchObject({ netEur: 57.99, vatEur: 6.21, vatPct: null }) // mixed: Wallonia 21%, Flanders / Brussels 0%
    expect(view.countries['LU']).toMatchObject({ netEur: 13, vatEur: 0 })
    expect(view.countries['NL']).toMatchObject({ netEur: 18.17, vatEur: 0 })
    const total = Object.values(view.countries).reduce((s, c) => s + c.netEur, 0)
    expect(Math.round(total * 100) / 100).toBe(659.43)
    expect(view.items[1]).toEqual({ vatPct: 22, netEur: 411.6 / 1.22, source: 'rate' })
    expect(view.warnings).toEqual([])
  })

  it('verified values are net as typed; no per-toll detail → the country default; no rate → as is, with a warning', async () => {
    const ctx = await loadVatContext(db)
    const view = tollVatView(
      [
        { country: 'IT', tollEur: 300, status: 'verified' },
        { country: 'FR', tollEur: 120, status: 'estimate' },
        { country: 'RO', tollEur: 40, status: 'estimate' },
      ],
      { items: [item('RO', 'ROVINIETA', 40)] },
      ctx,
    )
    expect(view.countries['IT']).toEqual({ netEur: 300, vatEur: 0, basis: 'verified', vatPct: null })
    expect(view.countries['FR']).toEqual({ netEur: 100, vatEur: 20, basis: 'country-rate', vatPct: 20 })
    expect(view.countries['RO']).toMatchObject({ netEur: 40, vatEur: 0, basis: 'items' })
    expect(view.warnings).toEqual([
      'RO: brak stawki VAT dla opłat (ROVINIETA) — liczone bez odliczenia VAT. Dodaj stawkę w Konfiguracji → „VAT w opłatach drogowych”.',
    ])
  })

  it('a correction rule: net by default (per-gate price), with VAT when the rule says so (and every scale rule)', async () => {
    const rules = new TollSystemRuleRepository(db)
    const perGate = await rules.upsertBySystem({ tollSystem: 'ASFINAG', ruleType: 'replace_per_gate', value: 50 }, 'test')
    const scale = await rules.upsertBySystem({ tollSystem: 'HU-GO', ruleType: 'scale', value: 0.5 }, 'test')
    expect(perGate.amountNet).toBe(true)
    expect(scale.amountNet).toBe(false)
    const items = [
      item('AT', 'ASFINAG', 50, { ruleId: perGate.id, ruleApplied: true, hereEur: 70 }),
      item('HU', 'HU-GO', 127, { ruleId: scale.id, ruleApplied: true, hereEur: 254 }),
    ]
    let view = tollVatView(estimates(items), { items }, await loadVatContext(db))
    expect(view.items.map(i => i.source)).toEqual(['rule-net', 'rate'])
    expect(view.countries['AT']).toMatchObject({ netEur: 50, vatEur: 0 })
    expect(view.countries['HU']).toMatchObject({ netEur: 100, vatEur: 27 })

    await rules.upsertBySystem({ tollSystem: 'ASFINAG', ruleType: 'replace_per_gate', value: 60, amountNet: false }, 'test')
    view = tollVatView(estimates(items), { items }, await loadVatContext(db))
    expect(view.countries['AT']).toMatchObject({ netEur: 41.67, vatEur: 8.33 })
  })

  it('a stored route carries the net view; a changed rate applies on the next read', async () => {
    const routes = new RouteRepository(db)
    const items = [item('IT', 'AUTOSTRADE', 122), item('PL', 'E-TOLL', 50)]
    await routes.create({
      routeCode: 'MXP-WAW',
      totalKm: 1400,
      kmSource: 'here',
      createdBy: 'test',
      countryKm: { IT: 300, PL: 400 },
      tollCheck: { checkedAt: '2026-11-16T09:00:00Z', items, warnings: [] },
      tolls: [
        { country: 'IT', tollEur: 122, status: 'estimate' },
        { country: 'PL', tollEur: 50, status: 'estimate' },
      ],
    })
    expect((await routes.findByCode('MXP-WAW'))!.tollVat.countries).toEqual({
      IT: { netEur: 100, vatEur: 22, basis: 'items', vatPct: 22 },
      PL: { netEur: 50, vatEur: 0, basis: 'items', vatPct: 0 },
    })
    await new TollVatRateRepository(db).upsert({ country: 'it', ratePct: 0 }, 'test')
    expect((await routes.findByCode('MXP-WAW'))!.tollVat.countries['IT']).toMatchObject({ netEur: 122, vatEur: 0 })
  })
})

describe('16.11.2026 — migration 0018 on rules typed before it', () => {
  it('per-gate rules become net, scale rules and the A2 (AWSA price list) stay with VAT', async () => {
    const { Migrator } = await import('kysely/migration')
    const { migrations } = await import('../db/migrations/index.js')
    const fresh = createTestDatabase()
    const migrator = new Migrator({ db: fresh, provider: { getMigrations: async () => migrations } })
    expect((await migrator.migrateTo('0017_board_place_short_names')).error).toBeUndefined()
    await fresh
      .insertInto('toll_system_rules')
      .values([
        { toll_system: 'TEST PER GATE', gate_filter: '', rule_type: 'replace_per_gate', value: 165 },
        { toll_system: 'TEST SCALE', gate_filter: '', rule_type: 'scale', value: 0.54 },
      ] as never)
      .execute()
    expect((await migrator.migrateToLatest()).error).toBeUndefined()
    const rules = await new TollSystemRuleRepository(fresh).listAll()
    expect(rules.filter(r => r.tollSystem.startsWith('TEST')).map(r => [r.tollSystem, r.amountNet])).toEqual([
      ['TEST PER GATE', true],
      ['TEST SCALE', false],
    ])
    // the seeded A2 rule (AWSA price list, with VAT)
    expect(rules.find(r => r.tollSystem === 'A2 AUTOSTRADA WIELKOPOLSKA')?.amountNet).toBe(false)
    expect((await loadVatContext(fresh)).rates).toHaveLength(23)
  })
})
