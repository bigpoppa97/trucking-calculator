import type { Kysely } from 'kysely'
import type { DB, TollStatusDb } from '../db/schema.js'
import { roundEur } from '../domain/money.js'
import type { TollCheck, TollItem } from './tollChecks.js'
import { normalizeTollName } from './tollRules.js'

/**
 * Tolls net of VAT (16.11.2026).
 *
 * HERE returns every toll as the operator charges it, without a tax
 * breakdown (HERE's own knowledge base: no net price, no tax field, do not
 * apply one fixed percentage). Whether the amount holds VAT depends on the
 * toll: IT 22%, FR 20%, HU 27%, AT 20% (tariff net, HERE gross), BE Wallonia
 * 21%, PL concession motorways 23% … — DE, CZ, SK, PL e-TOLL, BE Flanders /
 * Brussels, LU, CH, NL have none (a tax or public levy). The company deducts
 * or reclaims the VAT, so the calculator counts tolls net.
 *
 * - The rate comes from `toll_vat_rates`: the longest fragment of the toll
 *   system's name in its country, else the country's default ('' fragment).
 *   No rate for the country → the amount counts as net, with a warning.
 * - A correction rule's amount is net unless the rule says it includes VAT
 *   (rules typed from net tariffs, e.g. ASFINAG's calculator; scale rules
 *   multiply HERE's gross price → gross).
 * - Verified / manual values are net (typed from invoices — 16.11.2026).
 * - Stored amounts stay gross as HERE gave them; the net is worked out on
 *   every read, so a changed rate applies to every route at once.
 */

export interface TollVatRate {
  id: number
  country: string
  /** '' = the country's default; otherwise a fragment of the toll-system name. */
  systemFragment: string
  ratePct: number
  note: string | null
  updatedBy: string | null
  updatedAt: string | null
}

export interface VatContext {
  rates: TollVatRate[]
  /** Correction rules whose amount includes VAT (amount_net = 0). */
  grossRuleIds: ReadonlySet<number>
}

/** Per HERE toll (same order as tollCheck.items). */
export interface TollItemVat {
  /** VAT % taken out; null = none (a net rule amount, or no rate known). */
  vatPct: number | null
  netEur: number
  source: 'rate' | 'rule-net' | 'no-rate'
}

export interface CountryTollVat {
  /** The amount the calculation uses. */
  netEur: number
  vatEur: number
  /**
   * verified: typed from an invoice — net as it is;
   * items: per HERE toll; country-rate: no per-toll detail (route checked
   * before 27.10.2026), the country's default rate; no-rate: none known.
   */
  basis: 'verified' | 'items' | 'country-rate' | 'no-rate'
  /** The single VAT % of the country's tolls; null when mixed / none. */
  vatPct: number | null
}

export interface TollVatView {
  countries: Record<string, CountryTollVat>
  items: TollItemVat[]
  warnings: string[]
}

export function findVatRate(rates: readonly TollVatRate[], country: string, tollSystem: string): TollVatRate | null {
  const own = rates.filter(r => r.country === country)
  const name = normalizeTollName(tollSystem)
  const byFragment = own
    .filter(r => r.systemFragment.trim() !== '' && name.includes(normalizeTollName(r.systemFragment)))
    .sort((a, b) => b.systemFragment.length - a.systemFragment.length)[0]
  return byFragment ?? own.find(r => r.systemFragment.trim() === '') ?? null
}

export function itemVat(item: TollItem, ctx: VatContext): TollItemVat {
  if (item.ruleId !== null && item.ruleApplied && !ctx.grossRuleIds.has(item.ruleId)) {
    return { vatPct: null, netEur: item.finalEur, source: 'rule-net' }
  }
  const rate = findVatRate(ctx.rates, item.country, item.tollSystem)
  if (!rate) return { vatPct: null, netEur: item.finalEur, source: 'no-rate' }
  return { vatPct: rate.ratePct, netEur: item.finalEur / (1 + rate.ratePct / 100), source: 'rate' }
}

/** Per-country amounts (stored EUR + status) → net, using the per-toll detail when it adds up to the stored amount. */
export function tollVatView(
  tolls: ReadonlyArray<{ country: string; tollEur: number; status: TollStatusDb }>,
  check: Pick<TollCheck, 'items'> | null | undefined,
  ctx: VatContext,
): TollVatView {
  const allItems = check?.items ?? []
  const items = allItems.map(item => itemVat(item, ctx))
  const countries: Record<string, CountryTollVat> = {}
  for (const toll of tolls) {
    if (toll.status === 'verified') {
      countries[toll.country] = { netEur: toll.tollEur, vatEur: 0, basis: 'verified', vatPct: null }
      continue
    }
    const own = allItems.map((item, i) => ({ item, vat: items[i]! })).filter(x => x.item.country === toll.country)
    const sum = own.reduce((s, x) => s + x.item.finalEur, 0)
    if (own.length > 0 && Math.abs(sum - toll.tollEur) <= 0.05) {
      const net = roundEur(own.reduce((s, x) => s + x.vat.netEur, 0))
      const pcts = new Set(own.map(x => x.vat.vatPct ?? 0))
      countries[toll.country] = {
        netEur: net,
        vatEur: roundEur(toll.tollEur - net),
        basis: 'items',
        vatPct: pcts.size === 1 ? [...pcts][0]! : null,
      }
      continue
    }
    const rate = findVatRate(ctx.rates, toll.country, '')
    if (!rate || rate.systemFragment !== '') {
      countries[toll.country] = { netEur: toll.tollEur, vatEur: 0, basis: 'no-rate', vatPct: null }
      continue
    }
    const net = roundEur(toll.tollEur / (1 + rate.ratePct / 100))
    countries[toll.country] = { netEur: net, vatEur: roundEur(toll.tollEur - net), basis: 'country-rate', vatPct: rate.ratePct }
  }
  return { countries, items, warnings: vatWarnings(allItems, items, tolls, countries) }
}

function vatWarnings(
  allItems: readonly TollItem[],
  items: readonly TollItemVat[],
  tolls: ReadonlyArray<{ country: string; status: TollStatusDb }>,
  countries: Record<string, CountryTollVat>,
): string[] {
  const missing = new Map<string, Set<string>>()
  allItems.forEach((item, i) => {
    if (items[i]!.source !== 'no-rate' || item.finalEur === 0) return
    const set = missing.get(item.country) ?? new Set<string>()
    set.add(item.tollSystem || '(bez nazwy)')
    missing.set(item.country, set)
  })
  for (const toll of tolls) {
    if (countries[toll.country]?.basis === 'no-rate' && !missing.has(toll.country) && toll.status !== 'verified') {
      missing.set(toll.country, new Set())
    }
  }
  return [...missing.entries()].map(([country, systems]) => {
    const list = systems.size > 0 ? ` (${[...systems].join(', ')})` : ''
    return `${country}: brak stawki VAT dla opłat${list} — liczone bez odliczenia VAT. Dodaj stawkę w Konfiguracji → „VAT w opłatach drogowych”.`
  })
}

export async function loadVatContext(db: Kysely<DB>): Promise<VatContext> {
  const [rates, grossRules] = await Promise.all([
    db.selectFrom('toll_vat_rates').selectAll().orderBy('country').orderBy('system_fragment').execute(),
    db.selectFrom('toll_system_rules').select('id').where('amount_net', '=', 0).execute(),
  ])
  return {
    rates: rates.map(r => ({
      id: r.id,
      country: r.country,
      systemFragment: r.system_fragment,
      ratePct: Number(r.rate_pct),
      note: r.note,
      updatedBy: r.updated_by,
      updatedAt: r.updated_at,
    })),
    grossRuleIds: new Set(grossRules.map(r => r.id)),
  }
}
