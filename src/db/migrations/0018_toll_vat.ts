import { Kysely, sql } from 'kysely'

/**
 * 16.11.2026 — tolls net of VAT (kalkulator: „opłaty drogowe netto”).
 *
 * HERE returns each toll as the operator charges it, with no tax breakdown:
 * where the toll carries VAT (IT, FR, HU, AT, BE Wallonia, PL concession
 * motorways …) the amount includes it; where the toll is a tax or a public
 * levy (DE, CZ, SK, PL e-TOLL, BE Flanders/Brussels, LU, CH, NL) there is no
 * VAT at all. The company deducts / reclaims the VAT, so costs are net.
 *
 *  - `toll_vat_rates`: the VAT rate inside HERE's price, per country
 *    (system_fragment '' = the country's default) with exceptions for toll
 *    systems whose name contains the fragment (longest fragment wins).
 *    Seeded with the rates agreed on 16.11.2026; edited on the config screen.
 *  - `toll_system_rules.amount_net`: the amount a correction rule puts in is
 *    net (1) or includes VAT (0). Existing per-gate rules were typed from
 *    net tariffs (ASFINAG's calculator shows net only) → 1; scale rules
 *    multiply HERE's (gross) price → 0; the A2 (Autostrada Wielkopolska)
 *    rules come from AWSA's public price list, with VAT → 0.
 */

const SEED: Array<{ country: string; fragment: string; rate: number; note: string }> = [
  { country: 'AT', fragment: '', rate: 20, note: 'GO-Maut: cennik netto, HERE podaje z VAT' },
  { country: 'BE', fragment: '', rate: 0, note: 'Flandria i Bruksela: podatek, bez VAT' },
  { country: 'BE', fragment: 'WALLON', rate: 21, note: 'Walonia: opłata z VAT (SOFICO)' },
  { country: 'CH', fragment: '', rate: 0, note: 'LSVA: danina, bez VAT' },
  { country: 'CZ', fragment: '', rate: 0, note: 'mýtné: opłata publiczna, bez VAT' },
  { country: 'DE', fragment: '', rate: 0, note: 'Toll Collect: opłata publiczna, bez VAT' },
  { country: 'DE', fragment: 'WARNOW', rate: 19, note: 'tunel prywatny, z VAT' },
  { country: 'DE', fragment: 'HERRENTUNNEL', rate: 19, note: 'tunel prywatny, z VAT' },
  { country: 'ES', fragment: '', rate: 21, note: 'autopistas: z VAT' },
  { country: 'FR', fragment: '', rate: 20, note: 'péages: z VAT (TTC)' },
  { country: 'HR', fragment: '', rate: 25, note: 'autoceste: z VAT' },
  { country: 'HU', fragment: '', rate: 27, note: 'HU-GO: z VAT' },
  { country: 'IT', fragment: '', rate: 22, note: 'pedaggi: z VAT (także Mont Blanc od strony włoskiej)' },
  { country: 'LU', fragment: '', rate: 0, note: 'Eurovignette: podatek, bez VAT' },
  { country: 'NL', fragment: '', rate: 0, note: 'vrachtwagenheffing: bez VAT (przyjęte 16.11.2026)' },
  { country: 'PL', fragment: '', rate: 0, note: 'e-TOLL: opłata publiczna, bez VAT' },
  { country: 'PL', fragment: 'WIELKOPOLSKA', rate: 23, note: 'A2 koncesyjna: z VAT' },
  { country: 'PL', fragment: 'STALEXPORT', rate: 23, note: 'A4 koncesyjna: z VAT' },
  { country: 'PL', fragment: 'AMBER', rate: 23, note: 'A1 koncesyjna: z VAT' },
  { country: 'PL', fragment: 'GDANSK TRANSPORT', rate: 23, note: 'A1 koncesyjna: z VAT' },
  { country: 'PT', fragment: '', rate: 23, note: 'portagens: z VAT' },
  { country: 'SI', fragment: '', rate: 22, note: 'DarsGo: z VAT' },
  { country: 'SK', fragment: '', rate: 0, note: 'mýto: opłata publiczna, bez VAT' },
]

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE toll_vat_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      country TEXT NOT NULL,
      system_fragment TEXT NOT NULL DEFAULT '',
      rate_pct NUMERIC NOT NULL CHECK (rate_pct >= 0 AND rate_pct < 100),
      note TEXT,
      updated_by TEXT,
      updated_at TEXT,
      UNIQUE (country, system_fragment)
    )
  `.execute(db)
  await db
    .insertInto('toll_vat_rates')
    .values(SEED.map(r => ({ country: r.country, system_fragment: r.fragment, rate_pct: r.rate, note: r.note, updated_by: 'start' })))
    .execute()

  await sql`ALTER TABLE toll_system_rules ADD COLUMN amount_net INTEGER NOT NULL DEFAULT 1`.execute(db)
  await sql`UPDATE toll_system_rules SET amount_net = 0 WHERE rule_type = 'scale'`.execute(db)
  // A2 rules came from AWSA's public price list (kat. 4: 105 → 160/165 PLN per gate), which includes 23% VAT.
  await sql`UPDATE toll_system_rules SET amount_net = 0 WHERE upper(toll_system) LIKE '%WIELKOPOLSKA%'`.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.alterTable('toll_system_rules').dropColumn('amount_net').execute()
  await db.schema.dropTable('toll_vat_rates').execute()
}
