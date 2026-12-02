import type { Kysely } from 'kysely'
import type { DB } from '../db/schema.js'
import type { FerryConnection } from '../domain/ferry.js'

/**
 * Ferry connections (02.12.2026, Konfiguracja → Promy). A connection works
 * both ways: DUNK–ROSL and ROSL–DUNK are one row, with one sea km and one price.
 */

export interface FerryConnectionDto extends FerryConnection {
  updatedBy: string | null
  updatedAt: string | null
}

export interface FerryInput {
  portA: string
  portB: string
  name?: string
  seaKm: number
  /** null = price not known yet. */
  costEur: number | null
  note?: string
}

export class FerryError extends Error {
  constructor(
    readonly code: 'SAME_PORT' | 'UNKNOWN_PORT' | 'DUPLICATE' | 'NOT_FOUND',
    message: string,
  ) {
    super(message)
    this.name = 'FerryError'
  }
}

export class FerryRepository {
  constructor(private readonly db: Kysely<DB>) {}

  async listAll(): Promise<FerryConnectionDto[]> {
    const rows = await this.db.selectFrom('ferry_connections').selectAll().orderBy('name').execute()
    return rows.map(r => ({
      id: r.id,
      portA: r.port_a,
      portB: r.port_b,
      name: r.name,
      seaKm: Number(r.sea_km),
      costEur: r.cost_eur === null ? null : Number(r.cost_eur),
      note: r.note,
      updatedBy: r.updated_by,
      updatedAt: r.updated_at,
    }))
  }

  /** Ports must be places of the shared dictionary (or airports): the road legs end and start there. */
  private async checkPorts(a: string, b: string): Promise<void> {
    if (a === b) throw new FerryError('SAME_PORT', 'Port wypłynięcia i przypłynięcia muszą być różne.')
    for (const code of [a, b]) {
      const place = await this.db.selectFrom('board_places').select('code').where('code', '=', code).executeTakeFirst()
      const airport = place ? undefined : await this.db.selectFrom('airports').select('iata').where('iata', '=', code).executeTakeFirst()
      if (!place && !airport) {
        throw new FerryError('UNKNOWN_PORT', `Nie znam miejsca ${code} — dodaj port jako miejsce (Kalkulator → „Dodaj miejsce”).`)
      }
    }
  }

  private async defaultName(a: string, b: string): Promise<string> {
    const names = await this.db.selectFrom('board_places').select(['code', 'name']).where('code', 'in', [a, b]).execute()
    const label = (code: string) => (names.find(n => n.code === code)?.name ?? code).replace(/\s+port$/i, '')
    return `${label(a)} – ${label(b)}`
  }

  private async values(input: FerryInput, actor: string, now: string) {
    const portA = input.portA.trim().toUpperCase()
    const portB = input.portB.trim().toUpperCase()
    await this.checkPorts(portA, portB)
    return {
      port_a: portA,
      port_b: portB,
      name: input.name?.trim() || (await this.defaultName(portA, portB)),
      sea_km: input.seaKm,
      cost_eur: input.costEur,
      note: input.note?.trim() || null,
      updated_by: actor,
      updated_at: now,
    }
  }

  private async pairTaken(a: string, b: string, exceptId?: number): Promise<boolean> {
    const rows = await this.db
      .selectFrom('ferry_connections')
      .select('id')
      .where(eb => eb.or([eb.and([eb('port_a', '=', a), eb('port_b', '=', b)]), eb.and([eb('port_a', '=', b), eb('port_b', '=', a)])]))
      .execute()
    return rows.some(r => r.id !== exceptId)
  }

  async create(input: FerryInput, actor: string, now: string = new Date().toISOString()): Promise<void> {
    const values = await this.values(input, actor, now)
    if (await this.pairTaken(values.port_a, values.port_b)) {
      throw new FerryError('DUPLICATE', 'To połączenie już jest w tabeli (działa w obie strony) — zmień istniejące.')
    }
    await this.db.insertInto('ferry_connections').values(values).execute()
  }

  async update(id: number, input: FerryInput, actor: string, now: string = new Date().toISOString()): Promise<void> {
    const values = await this.values(input, actor, now)
    if (await this.pairTaken(values.port_a, values.port_b, id)) {
      throw new FerryError('DUPLICATE', 'To połączenie już jest w tabeli (działa w obie strony).')
    }
    const result = await this.db.updateTable('ferry_connections').set(values).where('id', '=', id).executeTakeFirst()
    if (Number(result.numUpdatedRows ?? 0) === 0) throw new FerryError('NOT_FOUND', 'Nie ma takiego połączenia.')
  }

  async deleteById(id: number): Promise<boolean> {
    const result = await this.db.deleteFrom('ferry_connections').where('id', '=', id).executeTakeFirst()
    return Number(result.numDeletedRows ?? 0) > 0
  }
}
