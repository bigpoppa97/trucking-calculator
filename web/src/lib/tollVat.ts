import type { CountryTollVatDto } from './types.js'

/**
 * Tolls net of VAT (16.11.2026): what the server took out of HERE's amount for
 * one country — "VAT 22%", "bez VAT", "VAT różny" (e.g. BE: Wallonia 21%,
 * Flanders 0%), "VAT 20% (stawka kraju)" (no per-toll detail), "brak stawki VAT".
 */
export function vatLabel(vat: CountryTollVatDto | undefined): string {
  if (vat === undefined) return 'VAT ?'
  if (vat.basis === 'verified') return 'netto'
  if (vat.basis === 'no-rate') return 'brak stawki VAT'
  if (vat.basis === 'country-rate') return `VAT ${formatPct(vat.vatPct ?? 0)}% (stawka kraju)`
  if (vat.vatPct === null) return vat.vatEur > 0 ? 'VAT różny' : 'bez VAT'
  return vat.vatPct === 0 ? 'bez VAT' : `VAT ${formatPct(vat.vatPct)}%`
}

export const formatPct = (value: number): string => String(value).replace('.', ',')
