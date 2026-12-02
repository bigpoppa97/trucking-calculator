import { beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { DB } from '../db/schema.js'
import { createTestDatabase, migrateToLatest } from '../db/database.js'
import { FerryRepository } from './ferryRepository.js'

let db: Kysely<DB>
let repo: FerryRepository

beforeEach(async () => {
  db = createTestDatabase()
  await migrateToLatest(db)
  repo = new FerryRepository(db)
  await db
    .insertInto('board_places')
    .values([
      { code: 'TRAV', name: 'Travemünde port', country: 'DE', lat: 53.95, lon: 10.87, kind: 'custom' },
      { code: 'HELP', name: 'Helsinki port', country: 'FI', lat: 60.15, lon: 24.92, kind: 'custom' },
    ])
    .execute()
})

describe('FerryRepository (02.12.2026)', () => {
  it('starts with Dunkierka – Rosslare without a price, ports in the dictionary', async () => {
    const list = await repo.listAll()
    expect(list).toEqual([
      expect.objectContaining({ portA: 'DUNK', portB: 'ROSL', name: 'Dunkierka – Rosslare', seaKm: 612.43, costEur: null }),
    ])
    const ports = await db.selectFrom('board_places').select(['code', 'country']).where('code', 'in', ['DUNK', 'ROSL']).orderBy('code').execute()
    expect(ports).toEqual([
      { code: 'DUNK', country: 'FR' },
      { code: 'ROSL', country: 'IE' },
    ])
  })

  it('adds a connection with a default name and refuses the same pair the other way round', async () => {
    await repo.create({ portA: 'trav', portB: 'HELP', seaKm: 1100, costEur: 1180 }, 'wojciech')
    const added = (await repo.listAll()).find(f => f.portA === 'TRAV')
    expect(added).toMatchObject({ name: 'Travemünde – Helsinki', costEur: 1180, updatedBy: 'wojciech' })
    await expect(repo.create({ portA: 'HELP', portB: 'TRAV', seaKm: 1100, costEur: 1000 }, 'x')).rejects.toMatchObject({ code: 'DUPLICATE' })
  })

  it('refuses unknown or identical ports', async () => {
    await expect(repo.create({ portA: 'TRAV', portB: 'XXXX', seaKm: 10, costEur: 1 }, 'x')).rejects.toMatchObject({ code: 'UNKNOWN_PORT' })
    await expect(repo.create({ portA: 'TRAV', portB: 'TRAV', seaKm: 10, costEur: 1 }, 'x')).rejects.toMatchObject({ code: 'SAME_PORT' })
  })

  it('sets the price of the seeded connection and deletes', async () => {
    const [seed] = await repo.listAll()
    await repo.update(seed!.id, { portA: 'DUNK', portB: 'ROSL', name: seed!.name, seaKm: 612.43, costEur: 1250.5 }, 'wojciech')
    expect((await repo.listAll())[0]).toMatchObject({ costEur: 1250.5, note: null })
    expect(await repo.deleteById(seed!.id)).toBe(true)
    expect(await repo.listAll()).toEqual([])
  })
})
