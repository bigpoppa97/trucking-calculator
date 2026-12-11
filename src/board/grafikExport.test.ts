import ExcelJS from 'exceljs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance, InjectOptions } from 'fastify'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase, migrateToLatest } from '../db/database.js'
import type { DB } from '../db/schema.js'
import type { RouteFetchService } from '../here/routeFetchService.js'
import { buildApp } from '../server/app.js'
import { seedSession } from '../server/testAuth.js'
import { BoardService } from './boardService.js'
import { DistanceService } from './distances.js'
import { ensurePlaceSeed } from './placeSeed.js'

/** Feed for the Excel planner macro (07.12.2026): /api/grafik/week. Synthetic data only. */

let db: Kysely<DB>
let app: FastifyInstance
let cookies: { session: string }
let filesDir: string
const call = (options: InjectOptions) => app.inject({ ...options, cookies })

beforeEach(async () => {
  db = createTestDatabase()
  await migrateToLatest(db)
  await ensurePlaceSeed(db)
  filesDir = mkdtempSync(join(tmpdir(), 'tablica-grafik-'))
  const board = new BoardService(db, new DistanceService({ db, allowHere: false }), { filesDir, now: () => '2026-09-27T18:00:00Z' })
  app = buildApp({ db, fetchService: {} as RouteFetchService, board })
  cookies = (await seedSession(db, 'dispatcher')).cookies
})

afterEach(async () => {
  await app.close()
  await db.destroy()
  rmSync(filesDir, { recursive: true, force: true })
})

async function exportFile(rows: unknown[][]): Promise<string> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('ag-grid')
  ws.addRow(['Numer zlecenia', 'Zleceniodawca', 'Miejsce załadunku', 'Data załadunku', 'Miejsce dostawy', 'Data rozładunku', 'Zleceniobiorca', 'Fracht zakup', 'Fracht sprzedaż', 'Uwagi', 'Ciągnik podwykonawcy', 'Naczepa podwykonawcy'])
  for (const r of rows) ws.addRow(r)
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64')
}

async function setUp() {
  await call({ method: 'POST', url: '/api/board/fleet', payload: { plate: 'AA1001A', validFrom: '2026-01-01', carrier: 'Alfa' } })
  await call({ method: 'POST', url: '/api/board/fleet', payload: { plate: 'BB2002B', validFrom: '2026-01-01', carrier: 'Beta' } })
  const data = await exportFile([
    // Two loading points, a ferry in the notes.
    ['79-1-26', 'Klient', 'Warszawa + Kraków', '2026-09-21', 'Vecsés', '2026-09-22', 'Alfa', 1450, 1250, 'PROM 100', 'AA1001A', 'TRX1'],
    // Relay in Katowice: AA1001A hands over to BB2002B.
    ['79-2-26', 'Klient', 'Warszawa', '2026-09-23', 'Wiedeń', '2026-09-25', 'Alfa', 1500, 1100, 'PRZ Katowice 24.09 AA1001A>BB2002B 500/600', 'AA1001A', 'TRX1'],
    // Loaded this week, unloaded next week.
    ['79-3-26', 'Klient', 'Wiedeń', '2026-09-27', 'Warszawa', '2026-09-28', 'Beta', 1300, 1100, '', 'BB2002B', 'TRX2'],
    // Cancelled — nothing in the planner.
    ['79-4-26', 'Klient', 'Praga', '2026-09-24', 'Warszawa', '2026-09-25', 'Beta', 900, 800, '', 'BB2002B', 'TRX2'],
  ])
  const res = await call({ method: 'POST', url: '/api/board/import', payload: { filename: 'e.xlsx', mode: 'daily', dataBase64: data } })
  expect(res.statusCode).toBe(200)
  await call({ method: 'POST', url: '/api/board/orders/79-4-26/overrides', payload: { field: 'cancel', value: '1' } })
}

function parse(text: string) {
  const lines = text.trim().split(/\r?\n/).map(l => l.split('\t'))
  return {
    head: lines.filter(l => l[0] !== 'EV'),
    ev: lines.filter(l => l[0] === 'EV').map(l => ({ truck: l[1], day: Number(l[2]), key: l[3], order: l[4], text: l[5], rev: l[6], km: l[7], cost: l[8], ferry: l[9] })),
  }
}

describe('Excel planner feed (/api/grafik/week)', () => {
  it('lists loadings with the money and unloadings, in the planner style, without a session', async () => {
    await setUp()
    const res = await app.inject({ method: 'GET', url: '/api/grafik/week?day=2026-09-23' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/plain')
    const { head, ev } = parse(res.body)
    expect(head[0]).toEqual(['GRAFIK', '1'])
    expect(head[1]).toEqual(['WEEK', '2026-09-21', '39'])
    expect(head.filter(l => l[0] === 'TRUCK').map(l => l[2])).toEqual(['AA1001A', 'BB2002B'])
    expect(head[head.length - 1]).toEqual(['END', String(ev.length)])

    const truckA = head.find(l => l[2] === 'AA1001A')![1]
    const truckB = head.find(l => l[2] === 'BB2002B')![1]
    const a = ev.filter(e => e.truck === truckA)
    const b = ev.filter(e => e.truck === truckB)

    expect(a.map(e => [e.day, e.key, e.text])).toEqual([
      [0, '79-1-26|0|S', 'Warszawa, Kraków - załadunek'],
      [1, '79-1-26|0|E', 'Budapeszt - rozładunek'],
      [2, '79-2-26|0|S', 'Warszawa - załadunek'],
      [3, '79-2-26|0|E', 'Katowice - przepinka do BB2002B'],
    ])
    expect(a[0]).toMatchObject({ rev: '1450', cost: '1250', ferry: '100' })
    expect(a[1]).toMatchObject({ rev: '', km: '', cost: '', ferry: '' })
    expect(a[2]).toMatchObject({ cost: '500', ferry: '' })

    expect(b.map(e => [e.day, e.key, e.text])).toEqual([
      [3, '79-2-26|1|S', 'Katowice - przepinka od AA1001A'],
      [4, '79-2-26|1|E', 'Wiedeń - rozładunek'],
      [6, '79-3-26|0|S', 'Wiedeń - załadunek'],
    ])
    expect(b[0]).toMatchObject({ cost: '600' })
    // The relay's revenue is split between the two legs and adds up to the client rate.
    expect(Number(a[2]!.rev) + Number(b[0]!.rev)).toBeCloseTo(1500)
    // The cancelled order is not there at all.
    expect(ev.some(e => e.order === '79-4-26')).toBe(false)

    // Next week: only the unloading of 79-3-26.
    const next = parse((await app.inject({ method: 'GET', url: '/api/grafik/week?day=2026-09-28' })).body).ev
    expect(next.map(e => [e.day, e.key, e.text])).toEqual([[0, '79-3-26|0|E', 'Warszawa - rozładunek']])
  })

  it('joins unloading and loading at the same place on the same day (08.12.2026)', async () => {
    await call({ method: 'POST', url: '/api/board/fleet', payload: { plate: 'AA1001A', validFrom: '2026-01-01', carrier: 'Alfa' } })
    const data = await exportFile([
      ['79-1-26', 'Klient', 'Monachium', '2026-09-21', 'Frankfurt', '2026-09-21', 'Alfa', 620, 520, '', 'AA1001A', 'TRX1'],
      ['79-2-26', 'Klient', 'Frankfurt', '2026-09-21', 'Wysogotowo', '2026-09-22', 'Alfa', 1600, 1300, '', 'AA1001A', 'TRX1'],
    ])
    expect((await call({ method: 'POST', url: '/api/board/import', payload: { filename: 'e.xlsx', mode: 'daily', dataBase64: data } })).statusCode).toBe(200)
    const { ev } = parse((await app.inject({ method: 'GET', url: '/api/grafik/week?day=2026-09-21' })).body)
    expect(ev.map(e => [e.day, e.key, e.order, e.text, e.rev, e.cost])).toEqual([
      [0, '79-1-26|0|S', '79-1-26', 'Monachium - załadunek', '620', '520'],
      [0, '79-1-26|0|E+79-2-26|0|S', '79-1-26,79-2-26', 'Frankfurt - rozładunek, załadunek', '1600', '1300'],
      [1, '79-2-26|0|E', '79-2-26', 'Wysogotowo - rozładunek', '', ''],
    ])
  })

  it('is refused through the tunnel or with a non-local Host', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/grafik/week?day=2026-09-23', headers: { 'cf-ray': 'abc', 'cf-connecting-ip': '1.2.3.4' } })
    expect(res.statusCode).toBe(403)
    res = await app.inject({ method: 'GET', url: '/api/grafik/week?day=2026-09-23', headers: { host: 'tablica.example.com' } })
    expect(res.statusCode).toBe(403)
    res = await app.inject({ method: 'GET', url: '/api/grafik/week?day=2026-09-23', headers: { 'x-forwarded-for': '10.0.0.5' } })
    expect(res.statusCode).toBe(403)
  })
})
