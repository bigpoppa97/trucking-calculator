import { Kysely, sql } from 'kysely'

/**
 * 02.12.2026 — ferry connections in the calculator (kalkulator: „Prom”).
 *
 * `ferry_connections`: one row per connection between two ports (places of
 * the shared dictionary, `board_places`). A connection works both ways with
 * the same ports, sea km and price. The calculator inserts the chosen
 * connection into the route (WAW-DUB → WAW-DUNK~ROSL-DUB): road legs end and
 * start in the ports, the crossing's price and km come from this table.
 * Edited on the config screen (Konfiguracja → Promy).
 *
 * Seeded with the first connection (Dunkierka – Rosslare, sea km as in the
 * reference calculator, 612,43 km). Its price is left empty on purpose — the
 * calculator asks for it instead of costing the ferry at €0.
 *
 * Ports go into the dictionary like any place (code 4 characters; 3 letters
 * are reserved for airports). An existing place with the same code is kept.
 */

const PORTS: Array<{ code: string; name: string; country: string; lat: number; lon: number; aliases: string[] }> = [
  { code: 'DUNK', name: 'Dunkierka port', country: 'FR', lat: 51.0175, lon: 2.1955, aliases: ['dunkierka port', 'dunkerque', 'dunkirk', 'dunkerque port', 'loon plage'] },
  { code: 'ROSL', name: 'Rosslare port', country: 'IE', lat: 52.251, lon: -6.3375, aliases: ['rosslare', 'rosslare port', 'rosslare europort', 'rosslare harbour'] },
]

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE ferry_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      port_a TEXT NOT NULL,
      port_b TEXT NOT NULL,
      name TEXT NOT NULL,
      sea_km NUMERIC NOT NULL CHECK (sea_km > 0),
      cost_eur NUMERIC CHECK (cost_eur IS NULL OR cost_eur >= 0),
      note TEXT,
      updated_by TEXT,
      updated_at TEXT,
      CHECK (port_a <> port_b)
    )
  `.execute(db)
  // One row per pair of ports, whichever way round it was typed.
  await sql`CREATE UNIQUE INDEX ferry_connections_pair ON ferry_connections (min(port_a, port_b), max(port_a, port_b))`.execute(db)

  for (const port of PORTS) {
    await sql`
      INSERT OR IGNORE INTO board_places (code, name, country, lat, lon, kind)
      VALUES (${port.code}, ${port.name}, ${port.country}, ${port.lat}, ${port.lon}, 'custom')
    `.execute(db)
    for (const alias of port.aliases) {
      await sql`INSERT OR IGNORE INTO board_place_aliases (alias, place_code) VALUES (${alias}, ${port.code})`.execute(db)
    }
  }

  await sql`
    INSERT INTO ferry_connections (port_a, port_b, name, sea_km, cost_eur, note, updated_by)
    VALUES ('DUNK', 'ROSL', 'Dunkierka – Rosslare', 612.43, NULL, NULL, 'start')
  `.execute(db)
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('ferry_connections').execute()
}
