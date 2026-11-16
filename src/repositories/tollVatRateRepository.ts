import type { Kysely } from 'kysely'
import type { DB } from '../db/schema.js'
import { loadVatContext, type TollVatRate } from '../here/tollVat.js'

/**
 * VAT inside HERE's toll prices (16.11.2026, config screen "VAT w opłatach
 * drogowych"): a default per country plus exceptions for toll systems whose
 * name contains a fragment (BE "WALLON" 21%, PL "WIELKOPOLSKA" 23% …).
 */
export class TollVatRateRepository {
  constructor(private readonly db: Kysely<DB>) {}

  async listAll(): Promise<TollVatRate[]> {
    return (await loadVatContext(this.db)).rates
  }

  /** Same country + fragment overwrites. */
  async upsert(
    input: { country: string; systemFragment?: string; ratePct: number; note?: string },
    actor: string,
    now: string = new Date().toISOString(),
  ): Promise<void> {
    const values = {
      country: input.country.trim().toUpperCase(),
      system_fragment: (input.systemFragment ?? '').trim().replace(/\s+/g, ' ').toUpperCase(),
      rate_pct: input.ratePct,
      note: input.note?.trim() || null,
      updated_by: actor,
      updated_at: now,
    }
    await this.db
      .insertInto('toll_vat_rates')
      .values(values)
      .onConflict(oc =>
        oc.columns(['country', 'system_fragment']).doUpdateSet({
          rate_pct: values.rate_pct,
          note: values.note,
          updated_by: values.updated_by,
          updated_at: values.updated_at,
        }),
      )
      .execute()
  }

  async deleteById(id: number): Promise<boolean> {
    const result = await this.db.deleteFrom('toll_vat_rates').where('id', '=', id).executeTakeFirst()
    return Number(result.numDeletedRows ?? 0) > 0
  }
}
