import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Kysely, Selectable } from 'kysely'
import type { BoardOrdersTable, DB, ImportMode, NoteKind, ServiceTarget } from '../db/schema.js'
import {
  buildOrder,
  computeOrders,
  linkCoLoads,
  normalizeOrderNo,
  parsePaidCancel,
  routeLabel,
  type ComputedLeg,
  type ComputedOrder,
  type OverrideInfo,
} from './compute.js'
import { parseNumberInput } from './amount.js'
import { loadBoardContext, retiredOn, servesBetween, type BoardContext, type TruckRecord } from './context.js'
import type { DistanceService } from './distances.js'
import { importExportFile, draftLabel, FIELD_LABELS, OVERRIDE_FIELD_LABELS, overrideAppValue, type ImportSummary } from './importService.js'
import { DRAFT_PREFIX, replaceDraft } from './drafts.js'
import { grafikFeed } from './grafikExport.js'
import { atKey, displayAt, formatAt, normTime, parseAtInput, parseAtValue, type At } from './times.js'
import { DEFAULT_THRESHOLDS, deriveIssues, fmtDate, syncDerivedIssues, type IssueThresholds } from './issues.js'
import { planFleetSync, type FleetPlan } from './fleetList.js'
import { parsePrz, resolveSwapDate, similarPlates } from './prz.js'
import {
  CERT_FILE_MAX_BYTES,
  FROM_THE_BEGINNING,
  certStatus,
  certWarnings,
  cleanFilename,
  sniffScan,
  type CertStatus,
  kindKey as kindKeyOf,
  type DriverRecord,
  type LegDrivers,
} from './drivers.js'
import { addDays, aliasKey, isoWeekNumber, normalizePlate, splitPlaces, weekStart } from './normalize.js'
import {
  dm as dmDay,
  fullyCoveredDays,
  isRealDay,
  targetLabel,
  toServiceDto,
  validateWhen,
  warsawNow,
  whenLabel,
  whenOf,
  type ServiceDto,
  type ServiceRecord,
  type ServiceWhen,
} from './services.js'

/**
 * Application service for the board: week view, order details, notes,
 * manual corrections, the review queue and the registries (fleet, trailers,
 * places). The HTTP layer is a thin wrapper around this class.
 */

export class BoardError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
    this.name = 'BoardError'
  }
}

export const OVERRIDE_FIELDS = [
  'rev',
  'cost',
  'extra_cost',
  'trailer',
  'prz',
  'exclude',
  // "Km razem" (26.10.2026) — the only km correction offered from now on.
  'km_total',
  'km_total:1',
  // Older km corrections: still read and removable, no longer offered in the panel.
  'km_loaded',
  'km_empty',
  'km_loaded:1',
  'km_empty:1',
  'driver',
  'driver:1',
  'load_at',
  'unload_at',
  // Co-load (doładunek) of another order (28.10.2026): the main order number, '-' = not a co-load.
  'coload',
  // "Anuluj zlecenie" (30.10.2026): '1' = cancelled on the board — off the board, out of the
  // results and the review queue until taken back. Replaces "Wyłącz z wyników" ('exclude') in
  // the panel; older 'exclude' entries still count and can be removed.
  'cancel',
  // "Wolny od" (10.11.2026): from when the truck is free after the leg — the label with the pin at
  // the truck's last entered order. app_value = the leg's end it was typed against.
  'free_at',
  'free_at:1',
] as const
/** Loading / unloading date and hour typed on the board (12.10.2026). */
const AT_OVERRIDES = new Set(['load_at', 'unload_at'])
export type OverrideField = (typeof OVERRIDE_FIELDS)[number]
const NUMERIC_OVERRIDES = new Set(['rev', 'cost', 'extra_cost', 'km_total', 'km_loaded', 'km_empty'])

/** Free-form day events; a service has its own record (board_services). */
const NOTE_KINDS: NoteKind[] = ['note', 'pause', 'driver', 'trailer', 'position']
/** How far back the board looks for a truck's last unloading when its week is empty ("Pusty", 09.11.2026). */
const IDLE_LOOKBACK_DAYS = 120

export interface WeekBar {
  key: string
  orderNo: string
  legIndex: number
  legCount: number
  title: string
  startDate: string
  endDate: string
  /** Hours at the start / end of the leg ("HH:MM", null = unknown) — two orders sharing a day can share a row. */
  startTime: string | null
  endTime: string | null
  /** Day index in the week, clipped: -1 = started before Monday, 7 = ends after Sunday. */
  startDay: number
  endDay: number
  revAlloc: number | null
  amount: number | null
  margin: number | null
  kmLoaded: number | null
  kmEmpty: number | null
  kmEstimated: boolean
  prz: boolean
  issue: boolean
  excluded: string | null
  missing: boolean
  noCarrier: boolean
  /** Preliminary order typed on the board (12.10.2026). */
  draft: boolean
  /** Co-load riding with another order on this truck ("doładunek", 28.10.2026): main order number. */
  coLoadOf: string | null
  /** Paid cancellation ("Anulacja płatna", 09.11.2026): a chip on the loading day, not a bar. */
  paidCancel: boolean
  inWeek: boolean
  noteLines: string[]
  /** Set when the truck is in service all day on a day of this leg (red outline on the board). */
  serviceConflict: string | null
}

export interface WeekEvent {
  id: number | null
  day: string
  kind: NoteKind
  text: string
  auto: boolean
  /** Set for a driver change (board_driver_changes) — opens its edit dialog. */
  driverChangeId?: number
  driverId?: number | null
  /** Board day events (notes, pauses, trailer, position): place code and name, author — open for editing. */
  place?: string | null
  placeName?: string | null
  createdBy?: string
  createdAt?: string
  /** Hour of the event ("HH:MM", 28.10.2026), null = the whole day. */
  time?: string | null
  /**
   * Trailer change (28.10.2026): the automatic change this chip is (auto) or replaces (a board
   * entry typed over it) — click opens the trailer-change dialog. Absent on other events and on
   * a typed change whose automatic one is no longer computed (it is a normal "Naczepa" event).
   */
  autoKey?: string
  /** The automatic change's own day and description (to restore the defaults in the dialog). */
  autoDay?: string
  autoText?: string
}

/** An automatic trailer change between two legs of a truck, and the board entry typed over it (if any). */
interface AutoTrailerChange {
  /** "<order>:<leg>:<old>><new>" — names the change in board_notes.auto_key. */
  key: string
  leg: ComputedLeg
  day: string
  place: string | null
  text: string
  entry: { id: number; day: string | null; time: string | null; suppress: number } | null
}

export interface CertWarning {
  kind: string
  validTo: string
  status: 'expiring' | 'expired'
}

export interface WeekTruck {
  id: number
  plate: string
  carrier: string
  /** Driver on the reference day (today in the current week, else the last day of the week). */
  driverId: number | null
  driver: string
  phone: string
  /** Expiring / expired certificates of that driver (newest per kind). */
  driverWarnings: CertWarning[]
  trailer: string | null
  trailerTypePl: string
  trailerTypeEn: string
  copyText: string
  bars: WeekBar[]
  events: WeekEvent[]
  /** Planned services in this week shown in the service strip (tractor + trailer services of the trailer behind it). */
  services: ServiceDto[]
  /** Required services (no date yet) of the tractor and of the trailer currently behind it. */
  required: ServiceDto[]
  /** revenue = ours; carrier = what the carrier gets (sum of the truck's amounts, without ferries). */
  totals: { revenue: number; carrier: number; cost: number; margin: number; km: number; kmEmpty: number; legs: number; kmEstimated: boolean }
  /**
   * "Pusty · Wilno" (09.11.2026): the truck has no order in this week — where it stands since when:
   * the last unloading of an order it drove before the week, or a later "Pozycja auta". null when
   * the week has an order, or nothing is known (no earlier order on the board).
   */
  idle: IdleSpot | null
  /**
   * "Koniec" (10.11.2026): where and from when the truck is free after its last entered order —
   * the label with the pin on that day. Only in the week of that day; null in the other weeks,
   * when a later order exists, or when the "Pusty" tile already says it.
   */
  lastSpot: EndSpot | null
}

export interface EndSpot {
  placeName: string
  /** The free moment: the hour typed on the board ("wolny od"), else the unloading / relay / position. */
  date: string
  time: string | null
  /** order = the end of the truck's last leg (an unloading, or a relay); position = a later "Pozycja auta". */
  via: 'order' | 'position'
  orderNo: string | null
  /** The correction's field for this leg ('free_at', 'free_at:1'); null for a position. */
  field: string | null
  /** The truck hands the trailer over there (first leg of a relay). */
  relay: boolean
  /** The leg's route ("Warszawa → Frankfurt"). */
  title: string | null
  /** The leg's own end — the default of "wolny od". */
  endDate: string | null
  endTime: string | null
  /** Who typed the "wolny od" hour, and when; null = it is the leg's end. */
  correctedBy: string | null
  correctedAt: string | null
  /** The "Pozycja auta" event (opens its dialog). */
  eventId: number | null
}

export interface IdleSpot {
  placeName: string
  since: string
  sinceTime: string | null
  /** order = the last unloading (the order opens on click); position = a "Pozycja auta" event. */
  via: 'order' | 'position'
  orderNo: string | null
  /** The last order's route, for the tooltip ("Wiedeń → Wilno"). */
  title: string | null
}

export interface TruckOrderRow {
  orderNo: string
  legIndex: number
  legCount: number
  title: string
  startDate: string
  endDate: string
  revAlloc: number | null
  /** Amount for the truck including a ferry on the first leg (column "Koszt"). */
  amount: number | null
  /** What the carrier gets for this leg (without ferries) — "€/km przewoźnika". */
  carrierAmount: number | null
  margin: number | null
  km: number | null
  kmEstimated: boolean
  prz: boolean
  excluded: string | null
  noCarrier: boolean
  missing: boolean
  draft: boolean
  /** Co-load of this order (no km of its own, 28.10.2026). */
  coLoadOf: string | null
  /** Paid cancellation (09.11.2026): money counts, no km. */
  paidCancel: boolean
  /** "A → B (zmiana 11.10)"; manual = corrected in the order panel. */
  driver: string
  driverManual: boolean
}

export interface TruckView {
  truck: {
    id: number
    plate: string
    plates: Array<{ plate: string; validFrom: string; validTo: string | null }>
    carrier: string
    driverId: number | null
    driver: string
    phone: string
    driverWarnings: CertWarning[]
    trailer: string | null
    trailerTypePl: string
    active: boolean
    /** Last day in the department of a withdrawn tractor, null = still in it (26.10.2026). */
    retiredOn: string | null
    copyText: string
    required: ServiceDto[]
    /** Driver changes of this tractor, newest first (the first entry may be "from the beginning"). */
    driverChanges: Array<{ id: number; day: string; time: string | null; driverId: number | null; driver: string; createdBy: string; createdAt: string }>
  }
  from: string
  to: string
  today: string
  weeks: Array<{ weekStart: string; weekEnd: string; weekNumber: number; days: string[]; row: WeekTruck }>
  totals: { revenue: number; carrier: number; cost: number; margin: number; km: number; kmEmpty: number; legs: number; kmEstimated: boolean; services: number }
  orders: TruckOrderRow[]
  services: ServiceDto[]
  activeOrder: { orderNo: string; title: string; startDate: string; endDate: string; upcoming: boolean } | null
}

export interface DriverListItem {
  id: number
  name: string
  phone: string
  carrier: string
  notes: string
  active: boolean
  /** Tractors the driver is on today. */
  trucks: Array<{ id: number; plate: string }>
  avsec: { validTo: string | null; number: string; files: number; status: CertStatus; daysLeft: number | null } | null
  certCount: number
  warnings: CertWarning[]
}

export interface DriverDetails {
  driver: { id: number; name: string; phone: string; carrier: string; notes: string; active: boolean }
  trucks: Array<{ id: number; plate: string }>
  history: Array<{ truckId: number; plate: string; from: string; to: string | null }>
  certs: Array<{
    id: number
    kind: string
    number: string
    validTo: string | null
    notes: string
    status: CertStatus
    daysLeft: number | null
    createdBy: string
    updatedBy: string
    updatedAt: string
    files: Array<{ id: number; filename: string; mime: string; size: number; uploadedBy: string; uploadedAt: string }>
  }>
  warnings: CertWarning[]
}

export interface ServiceInput {
  truckId: number
  target: ServiceTarget
  trailerPlate?: string | undefined
  status: 'required' | 'planned'
  description?: string | undefined
  place?: string | undefined
  allDay?: boolean | undefined
  startDay?: string | undefined
  startTime?: string | undefined
  endDay?: string | undefined
  endTime?: string | undefined
}

export interface ServicePatch {
  status?: 'required' | 'planned' | 'cancelled' | undefined
  target?: ServiceTarget | undefined
  trailerPlate?: string | undefined
  description?: string | undefined
  place?: string | undefined
  allDay?: boolean | undefined
  startDay?: string | undefined
  startTime?: string | null | undefined
  endDay?: string | undefined
  endTime?: string | null | undefined
}

/** A preliminary order as typed in its form (rates as typed: "2350", "2 350 €"; empty = not known yet). */
export interface DraftInput {
  truckId: number
  loadPlaces: string
  loadDate: string
  loadTime?: string | null | undefined
  unloadPlaces: string
  unloadDate: string
  unloadTime?: string | null | undefined
  client?: string | undefined
  rev?: string | null | undefined
  cost?: string | null | undefined
  /** Board note added with a new draft (moves to the order that replaces it). */
  note?: string | undefined
}

export type DraftPatch = Partial<Omit<DraftInput, 'truckId' | 'note'>>

export interface WeekView {
  weekStart: string
  weekEnd: string
  weekNumber: number
  days: string[]
  today: string
  trucks: WeekTruck[]
  kpis: {
    margin: number
    revenue: number
    cost: number
    orders: number
    /** Preliminary orders among `orders`. */
    drafts: number
    km: number
    kmEmpty: number
    revenuePerKm: number | null
    costPerKm: number | null
    kmEstimated: boolean
    openIssues: number
    /**
     * "Średni obrót na auto" (29.10.2026): the trucks' week revenue (ours / the carriers', as in the
     * truck column "Przychód") ÷ the trucks on the board that week. Null without trucks.
     */
    trucks: number
    revenuePerTruck: number | null
    carrierPerTruck: number | null
  }
  /** Last full export; `supplement` = a partial one imported after it (a few last-minute orders). */
  lastImport: { importedAt: string; filename: string; supplement: { importedAt: string; filename: string; orders: number } | null } | null
}

export interface BoardServiceOptions {
  actor?: string
  now?: () => string
  /** Where certificate scans are stored (default data/pliki next to the database). */
  filesDir?: string
}

export class BoardService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly distances: DistanceService,
    private readonly options: BoardServiceOptions = {},
  ) {}

  private now(): string {
    return this.options.now ? this.options.now() : new Date().toISOString()
  }

  private actor(): string {
    return this.options.actor ?? 'tablica'
  }

  /** Same service, with notes/corrections/resolutions signed by the given user. */
  withActor(actor: string): BoardService {
    return new BoardService(this.db, this.distances, { ...this.options, actor })
  }

  async thresholds(): Promise<IssueThresholds> {
    const rows = await this.db
      .selectFrom('config')
      .selectAll()
      .where('key', 'in', ['board_margin_warn_pct', 'board_rev_per_km_min', 'board_rev_per_km_max'])
      .execute()
    const get = (k: string, d: number) => {
      const v = Number(rows.find(r => r.key === k)?.value)
      return Number.isFinite(v) ? v : d
    }
    return {
      marginWarnPct: get('board_margin_warn_pct', DEFAULT_THRESHOLDS.marginWarnPct),
      revPerKmMin: get('board_rev_per_km_min', DEFAULT_THRESHOLDS.revPerKmMin),
      revPerKmMax: get('board_rev_per_km_max', DEFAULT_THRESHOLDS.revPerKmMax),
    }
  }

  // ---------------------------------------------------------------- import

  async importFile(data: ArrayBuffer | Uint8Array, filename: string, mode: ImportMode): Promise<ImportSummary> {
    const summary = await importExportFile(this.db, data, filename, { mode, now: this.now() })
    if (summary.rangeFrom && summary.rangeTo) {
      // Computing the affected range queues distances for any new pairs.
      const ctx = await loadBoardContext(this.db)
      await computeOrders(this.db, ctx, this.distances, {
        from: addDays(summary.rangeFrom, -21),
        to: addDays(summary.rangeTo, 14),
      })
    }
    await this.refreshIssues()
    return summary
  }

  async imports(limit = 20) {
    const rows = await this.db.selectFrom('board_imports').selectAll().orderBy('id', 'desc').limit(limit).execute()
    return rows.map(r => ({ ...r, summary: JSON.parse(r.summary) as ImportSummary }))
  }

  // ---------------------------------------------------------------- issues

  async refreshIssues(): Promise<void> {
    const ctx = await loadBoardContext(this.db)
    const today = this.today()
    const orders = await computeOrders(this.db, ctx, this.distances, {
      from: addDays(today, -45),
      to: addDays(today, 60),
    })
    await syncDerivedIssues(this.db, deriveIssues(orders, ctx, await this.thresholds(), today), this.now())
  }

  async listIssues(status: 'open' | 'all' = 'open') {
    let q = this.db.selectFrom('board_issues').selectAll()
    if (status === 'open') q = q.where('status', '=', 'open')
    const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(500).execute()
    return rows.map(r => ({ ...r, details: JSON.parse(r.details) as Record<string, unknown> }))
  }

  /**
   * Resolve a review item. `action` depends on the kind:
   *  - any:              dismiss (derived → ignored until the values change)
   *  - UNKNOWN_TRAILER:  alias {trailer} | new {plate?, typePl?, typeEn?}
   *  - UNKNOWN_PLACE / PRZ_PLACE_UNKNOWN: alias {code} | new {code, name, lat, lon, country}
   *  - NEW_TRUCK:        new-plate {truckId, validFrom} | add-truck {carrier?} | restore (withdrawn tractor) | ignore
   *  - MISSING_TRAILER:  set {trailer}
   *  - DISAPPEARED:      keep | delete
   *  - DRAFT_MATCH:      replace {orderNo} | keep (none of them)
   *  - DRAFT_STALE:      delete (the preliminary order); dismiss = keep it
   */
  async resolveIssue(id: number, action: string, payload: Record<string, unknown>): Promise<void> {
    const issue = await this.db.selectFrom('board_issues').selectAll().where('id', '=', id).executeTakeFirst()
    if (!issue) throw new BoardError('ISSUE_NOT_FOUND', 'Nie ma takiej pozycji do sprawdzenia.', 404)
    const details = JSON.parse(issue.details) as Record<string, unknown>
    const now = this.now()
    const str = (k: string) => (typeof payload[k] === 'string' ? (payload[k] as string).trim() : '')
    const done = async (resolution: string, status: 'resolved' | 'ignored' = 'resolved') => {
      await this.db
        .updateTable('board_issues')
        .set({ status, resolution, resolved_by: this.actor(), updated_at: now })
        .where('id', '=', id)
        .execute()
    }

    switch (`${issue.kind}:${action}`) {
      case 'PRZ_TRUCK_UNKNOWN:fix_plate': {
        // "Popraw na KN4814J": the mistyped plate replaced in the order's current relay entry.
        const wrong = normalizePlate(String(details['plate'] ?? ''))
        const plate = normalizePlate(str('plate'))
        const allowed = Array.isArray(details['suggestions']) ? (details['suggestions'] as unknown[]).map(String) : []
        if (!plate || !allowed.includes(plate)) throw new BoardError('BAD_PLATE', 'Wybierz numer z podpowiedzi.')
        await this.setOverride(issue.ref, 'prz', await this.przTextWithPlate(issue.ref, wrong, plate))
        // setOverride re-derives the review items — this one closes by itself once the entry is right.
        break
      }
      case 'UNKNOWN_TRAILER:alias': {
        const trailer = normalizePlate(str('trailer'))
        if (!(await this.db.selectFrom('board_trailers').select('plate').where('plate', '=', trailer).executeTakeFirst())) {
          throw new BoardError('TRAILER_NOT_FOUND', `Naczepy ${trailer} nie ma w bazie.`)
        }
        await this.addTrailerAlias(String(details['raw'] ?? issue.ref), trailer)
        await done(`alias:${trailer}`)
        break
      }
      case 'UNKNOWN_TRAILER:new': {
        // New trailer, or a retired one brought back into the fleet.
        const plate = normalizePlate(str('plate') || String(details['raw'] ?? issue.ref))
        const carrier = typeof details['carrier'] === 'string' ? details['carrier'] : undefined
        const exists = await this.db.selectFrom('board_trailers').select(['plate', 'carrier']).where('plate', '=', plate).executeTakeFirst()
        await this.upsertTrailer({
          plate,
          typePl: str('typePl') || undefined,
          typeEn: str('typeEn') || undefined,
          activeTo: null,
          ...(carrier && !exists?.carrier ? { carrier } : {}),
        })
        await this.addTrailerAlias(String(details['raw'] ?? issue.ref), plate)
        await done(`new:${plate}`)
        break
      }
      case 'UNKNOWN_PLACE:alias':
      case 'PRZ_PLACE_UNKNOWN:alias': {
        const code = str('code').toUpperCase()
        if (!(await this.db.selectFrom('board_places').select('code').where('code', '=', code).executeTakeFirst())) {
          throw new BoardError('PLACE_NOT_FOUND', `Nie ma miejsca o kodzie ${code}.`)
        }
        await this.addPlaceAlias(String(details['raw'] ?? issue.ref), code)
        await done(`alias:${code}`)
        break
      }
      case 'UNKNOWN_PLACE:new':
      case 'PRZ_PLACE_UNKNOWN:new': {
        const code = await this.createPlace({
          code: str('code'),
          name: str('name') || String(details['raw'] ?? issue.ref),
          country: str('country'),
          lat: Number(payload['lat']),
          lon: Number(payload['lon']),
        })
        await this.addPlaceAlias(String(details['raw'] ?? issue.ref), code)
        await done(`new:${code}`)
        break
      }
      case 'NEW_TRUCK:new-plate': {
        const truckId = Number(payload['truckId'])
        const validFrom = str('validFrom') || String(details['firstDate'] ?? now.slice(0, 10))
        await this.addTruckPlate(truckId, issue.ref, validFrom)
        await done(`plate:${truckId}`)
        break
      }
      case 'NEW_TRUCK:add-truck': {
        await this.createTruck({
          plate: issue.ref,
          validFrom: String(details['firstDate'] ?? now.slice(0, 10)),
          carrier: str('carrier') || String(details['carrier'] ?? ''),
        })
        await done('added')
        break
      }
      case 'NEW_TRUCK:restore': {
        // An order on a withdrawn tractor (26.10.2026): bring it back to the department.
        const truckId = Number(details['retiredTruckId'])
        if (!truckId) throw new BoardError('UNKNOWN_ACTION', 'To auto nie jest wycofane.')
        await this.restoreTruck(truckId)
        await done('restored')
        break
      }
      case 'NEW_TRUCK:ignore': {
        await this.db
          .insertInto('board_ignored_plates')
          .values({ plate: issue.ref, reason: String(details['carrier'] ?? '') })
          .onConflict(oc => oc.column('plate').doNothing())
          .execute()
        await done('ignored', 'ignored')
        break
      }
      case 'MISSING_TRAILER:set': {
        await this.setOverride(issue.ref, 'trailer', normalizePlate(str('trailer')))
        await done('set')
        break
      }
      case 'DISAPPEARED:keep':
        await done('keep')
        break
      case 'DISAPPEARED:delete':
        await this.db.deleteFrom('board_notes').where('order_no', '=', issue.ref).execute()
        await this.db.deleteFrom('board_orders').where('order_no', '=', issue.ref).execute()
        await done('deleted')
        break
      case 'DRAFT_MATCH:replace': {
        const orderNo = str('orderNo')
        const candidates = Array.isArray(details['candidates']) ? (details['candidates'] as string[]) : []
        if (!candidates.includes(orderNo)) throw new BoardError('BAD_ORDER', 'Wybierz jedno z zaproponowanych zleceń.')
        const draft = await this.db.selectFrom('board_orders').selectAll().where('order_no', '=', issue.ref).where('draft', '=', 1).executeTakeFirst()
        if (draft) {
          const ctx = await loadBoardContext(this.db)
          await replaceDraft(this.db, issue.ref, orderNo, draftLabel(issue.ref, draft.load_places, draft.unload_places, draft.load_date, ctx), now)
        }
        await done(`replaced:${orderNo}`)
        break
      }
      case 'DRAFT_MATCH:keep':
        await done('keep')
        break
      case 'DRAFT_STALE:delete':
        await this.deleteDraft(issue.ref)
        await done('deleted')
        break
      default:
        if (action !== 'dismiss') throw new BoardError('UNKNOWN_ACTION', 'Nieznana akcja.')
        await done('dismissed', issue.kind.startsWith('DISAPPEARED') || issue.kind === 'OVERRIDE_SUPERSEDED' ? 'resolved' : 'ignored')
    }
    await this.refreshIssues()
  }

  // ---------------------------------------------------------------- week view

  async weekView(anyDayInWeek: string): Promise<WeekView> {
    const start = weekStart(anyDayInWeek)
    const end = addDays(start, 6)
    // A withdrawn truck stays in the weeks up to its last day (26.10.2026); a truck appears from its first plate.
    const { orders, weeks, today } = await this.loadWeeks([start], t => t.active && servesBetween(t, start, end))
    const week = weeks[0]!
    const trucks = week.trucks

    // Department KPIs: whole-order margins for orders loaded this week; km from fleet legs.
    const weekOrders = orders.filter(o => o.hasFleetLeg && !o.excluded && !o.noCarrier && o.loadDate >= start && o.loadDate <= end)
    const drafts = weekOrders.filter(o => o.draft).length
    const revenue = weekOrders.reduce((s, o) => s + (o.rev ?? 0), 0)
    const cost = weekOrders.reduce((s, o) => s + (o.amountsTotal ?? 0), 0)
    const legRevenue = trucks.reduce((s, t) => s + t.totals.revenue, 0)
    const legCost = trucks.reduce((s, t) => s + t.totals.cost, 0)
    const legCarrier = trucks.reduce((s, t) => s + t.totals.carrier, 0)
    const km = trucks.reduce((s, t) => s + t.totals.km, 0)
    const kmEmpty = trucks.reduce((s, t) => s + t.totals.kmEmpty, 0)
    // The last full export, and a partial one after it ("uzupełnienie", 26.10.2026).
    const lastFull = await this.db.selectFrom('board_imports').select(['id', 'imported_at', 'filename']).where('partial', '=', 0).orderBy('id', 'desc').executeTakeFirst()
    const lastPartial = await this.db
      .selectFrom('board_imports')
      .select(['id', 'imported_at', 'filename', 'rows_in_scope'])
      .where('partial', '=', 1)
      .orderBy('id', 'desc')
      .executeTakeFirst()
    const supplement =
      lastPartial && (!lastFull || lastPartial.id > lastFull.id)
        ? { importedAt: lastPartial.imported_at, filename: lastPartial.filename, orders: lastPartial.rows_in_scope }
        : null
    const lastImport = lastFull
      ? { importedAt: lastFull.imported_at, filename: lastFull.filename, supplement }
      : supplement
        ? { importedAt: supplement.importedAt, filename: supplement.filename, supplement: null }
        : null
    const openIssues = await this.db
      .selectFrom('board_issues')
      .select(eb => eb.fn.countAll<number>().as('n'))
      .where('status', '=', 'open')
      .executeTakeFirst()
    return {
      weekStart: start,
      weekEnd: end,
      weekNumber: isoWeekNumber(start),
      days: week.days,
      today,
      trucks,
      kpis: {
        margin: round2(revenue - cost),
        revenue: round2(revenue),
        cost: round2(cost),
        orders: weekOrders.length,
        drafts,
        km,
        kmEmpty,
        revenuePerKm: km > 0 ? round2(legRevenue / km) : null,
        costPerKm: km > 0 ? round2(legCost / km) : null,
        kmEstimated: trucks.some(t => t.totals.kmEstimated),
        openIssues: Number(openIssues?.n ?? 0),
        trucks: trucks.length,
        revenuePerTruck: trucks.length > 0 ? round2(legRevenue / trucks.length) : null,
        carrierPerTruck: trucks.length > 0 ? round2(legCarrier / trucks.length) : null,
      },
      lastImport,
    }
  }

  /**
   * The week's orders for the Excel planner macro (07.12.2026) — see grafikExport.ts. The same
   * trucks and legs as the board's week (withdrawn trucks up to their last day).
   */
  async grafikWeekFeed(anyDayInWeek: string): Promise<string> {
    const start = weekStart(anyDayInWeek)
    const end = addDays(start, 6)
    const { ctx, legsByTruck } = await this.loadWeeks([start], t => t.active && servesBetween(t, start, end))
    const trucks = ctx.fleet.trucks
      .filter(t => t.active && servesBetween(t, start, end))
      .map(t => ({
        id: t.id,
        plates: [...t.plates].sort((a, b) => b.validFrom.localeCompare(a.validFrom)).map(p => p.plate),
      }))
    return grafikFeed({
      weekStart: start,
      weekNumber: isoWeekNumber(start),
      trucks,
      legsByTruck,
      placeName: stop => {
        const name = stop.code ? ctx.places.name(stop.code) : '?'
        return name === '?' ? stop.raw : name
      },
    })
  }

  /**
   * Truck rows for one or more consecutive weeks (board week view, set page).
   * Orders are computed once for the whole range; services planned in the range
   * and every required one come along.
   */
  private async loadWeeks(weekStarts: string[], include: (t: TruckRecord) => boolean) {
    const first = weekStarts[0]!
    const last = addDays(weekStarts[weekStarts.length - 1]!, 6)
    const nowLocal = warsawNow(this.now())
    const today = nowLocal.slice(0, 10) // the board's "today" is the Polish date
    const ctx = await loadBoardContext(this.db)
    const orders = await computeOrders(this.db, ctx, this.distances, { from: addDays(first, -21), to: addDays(last, 14) })

    const openIssueRefs = new Set(
      (await this.db.selectFrom('board_issues').select('ref').where('status', '=', 'open').execute()).map(r => r.ref),
    )
    const orderNotes = await this.boardNotesFor(orders.map(o => o.orderNo))
    const dayNotes = await this.db
      .selectFrom('board_notes')
      .selectAll()
      .where('scope', '=', 'truck_day')
      .where('deleted', '=', 0)
      .where('suppress', '=', 0)
      .where('kind', '!=', 'service')
      .where('day', '>=', first)
      .where('day', '<=', last)
      .orderBy('id')
      .execute()
    // Trailer changes typed over automatic ones (28.10.2026), whatever their day: the automatic
    // change may sit in this week while the entry moved it to another one, or the other way round.
    const autoNotes = await this.db
      .selectFrom('board_notes')
      .selectAll()
      .where('scope', '=', 'truck_day')
      .where('deleted', '=', 0)
      .where('auto_key', 'is not', null)
      .orderBy('id')
      .execute()

    // Planned services around the range (wider, so bars reaching into the range see their conflicts) + every required one.
    const serviceRows = (await this.db
      .selectFrom('board_services')
      .selectAll()
      .where(eb =>
        eb.or([
          eb('status', '=', 'required'),
          eb.and([eb('status', '=', 'planned'), eb('start_day', '<=', addDays(last, 14)), eb('end_day', '>=', addDays(first, -21))]),
        ]),
      )
      .orderBy('id')
      .execute()) as ServiceRecord[]
    const history = await this.serviceHistory(serviceRows.map(r => r.id))
    const dtos = new Map(serviceRows.map(r => [r.id, toServiceDto(r, nowLocal, history.get(r.id) ?? [])]))
    const certsByDriver = await this.certsByDriver()

    const legsByTruck = new Map<number, Array<{ o: ComputedOrder; l: ComputedLeg }>>()
    for (const o of orders) {
      for (const l of o.legs) {
        if (l.kind !== 'fleet' || l.truckId === null) continue
        const list = legsByTruck.get(l.truckId) ?? []
        list.push({ o, l })
        legsByTruck.set(l.truckId, list)
      }
    }
    for (const list of legsByTruck.values()) {
      list.sort((a, b) => a.l.startDate.localeCompare(b.l.startDate) || a.l.endDate.localeCompare(b.l.endDate) || a.l.orderNo.localeCompare(b.l.orderNo))
    }

    // Automatic trailer changes between consecutive legs of each truck (gray chips), and the
    // board entries typed over them (28.10.2026: other day, hour or place).
    const autoChanges = new Map<number, AutoTrailerChange[]>()
    const autoEntry = new Map<string, (typeof autoNotes)[number]>()
    for (const n of autoNotes) if (n.truck_id !== null && n.auto_key) autoEntry.set(`${n.truck_id}|${n.auto_key}`, n)
    for (const [truckId, legs] of legsByTruck) {
      const list: AutoTrailerChange[] = []
      let prevTrailer: string | null = null
      for (const { o, l } of legs) {
        if (o.excluded || o.noCarrier || o.paidCancel) continue
        if (l.trailer && prevTrailer && l.trailer !== prevTrailer) {
          const place = l.stops[0]?.code ?? null
          const where = place ? `${place}: ` : ''
          const key = `${o.orderNo}:${l.index}:${prevTrailer}>${l.trailer}`
          const entry = autoEntry.get(`${truckId}|${key}`) ?? null
          list.push({
            key,
            leg: l,
            day: l.startDate,
            place,
            text: l.przRole === 'to' ? `${where}przepinka, bierze ${l.trailer}` : `${where}${prevTrailer} → ${l.trailer}`,
            entry,
          })
        }
        if (l.trailer) prevTrailer = l.trailer
      }
      autoChanges.set(truckId, list)
    }

    /** Moments the truck took a trailer: each leg's start, or the day/hour of a change typed over the automatic one. */
    const trailerSteps = new Map<number, Array<{ trailer: string; since: string; at: string | null }>>()
    const stepsOf = (truckId: number) => {
      const cached = trailerSteps.get(truckId)
      if (cached) return cached
      const moved = new Map<ComputedLeg, { day: string; time: string | null }>()
      for (const c of autoChanges.get(truckId) ?? []) {
        if (c.entry && c.entry.suppress === 0 && c.entry.day) moved.set(c.leg, { day: c.entry.day, time: c.entry.time })
      }
      // Orders the truck does not carry (cancelled — in the application or on the board —,
      // unconfirmed, carrier cancelled, paid cancellation) give it no trailer, like the automatic changes above.
      const steps = (legsByTruck.get(truckId) ?? [])
        .filter(x => x.l.trailer && !x.o.excluded && !x.o.noCarrier && !x.o.paidCancel)
        .map(x => {
          const m = moved.get(x.l)
          return { trailer: x.l.trailer!, since: m?.day ?? x.l.startDate, at: m ? m.time : null }
        })
        .sort((a, b) => a.since.localeCompare(b.since) || (a.at ?? '').localeCompare(b.at ?? ''))
      trailerSteps.set(truckId, steps)
      return steps
    }

    /**
     * Trailer behind the truck on a day: the latest order loaded by then (or the change typed
     * over the automatic one, from its day and hour), else the fixed trailer. `time` = now on today.
     */
    const trailerOn = (truck: TruckRecord, day: string, time?: string | null): { trailer: string; since: string } | null => {
      const latest = [...stepsOf(truck.id)]
        .reverse()
        .find(x => x.since < day || (x.since === day && (!x.at || !time || x.at <= time)))
      if (latest) return { trailer: latest.trailer, since: `${latest.since} ${latest.at ?? ''}` }
      return truck.trailerPlate ? { trailer: truck.trailerPlate, since: '' } : null
    }
    const nowTime = nowLocal.slice(11, 16)
    const timeFor = (day: string) => (day === today ? nowTime : null)

    /** The truck the trailer is behind on a day (most recent order with it), or null. */
    const trailerHolder = (plate: string | null, day: string): number | null => {
      if (!plate) return null
      let best: { truckId: number; since: string } | null = null
      for (const t of ctx.fleet.trucks) {
        const on = trailerOn(t, day, timeFor(day))
        if (on && on.trailer === plate && (!best || on.since > best.since)) best = { truckId: t.id, since: on.since }
      }
      return best?.truckId ?? null
    }

    // A planned trailer service shows on the truck that has the trailer on the first service day
    // (else on the truck it was entered at).
    const holderOf = new Map<number, number | null>()
    for (const r of serviceRows) {
      if (r.status === 'planned' && r.target === 'trailer' && r.start_day) holderOf.set(r.id, trailerHolder(r.trailer_plate, r.start_day) ?? r.truck_id)
    }
    const coveredDays = new Map<number, string[]>()
    for (const r of serviceRows) {
      const w = whenOf(r)
      if (r.status === 'planned' && r.target === 'truck' && w) coveredDays.set(r.id, fullyCoveredDays(w))
    }

    // "Pusty · <miejsce>" for a truck without an order in a week (09.11.2026): the last order it
    // drove before the week (as in the km chain: not cancelled, not a paid cancellation, not a
    // co-load) or a later "Pozycja auta" with a place. Orders older than the computed window are
    // read only when a truck has none in it — without km (buildOrder), up to IDLE_LOOKBACK_DAYS back.
    const driven = (x: { o: ComputedOrder; l: ComputedLeg }) => !x.o.excluded && !x.o.noCarrier && !x.o.paidCancel && !x.l.coLoad
    const shownTrucks = ctx.fleet.trucks.filter(include)
    const older = shownTrucks.some(t => !(legsByTruck.get(t.id) ?? []).some(x => driven(x) && x.l.endDate < first))
      ? await this.fleetLegsLoadedBetween(ctx, addDays(first, -IDLE_LOOKBACK_DAYS), addDays(first, -1))
      : new Map<number, Array<{ o: ComputedOrder; l: ComputedLeg }>>()
    // Every "Pozycja auta" with a place from the look-back on — also after the range: a later one
    // means the truck's last entered position is not in these weeks ("Koniec", 10.11.2026).
    const positionNotes = await this.db
      .selectFrom('board_notes')
      .select(['id', 'truck_id', 'day', 'time', 'place_code'])
      .where('scope', '=', 'truck_day')
      .where('deleted', '=', 0)
      .where('kind', '=', 'position')
      .where('place_code', 'is not', null)
      .where('day', '>=', addDays(first, -IDLE_LOOKBACK_DAYS))
      .execute()
    type TruckLeg = { o: ComputedOrder; l: ComputedLeg }
    const latestLeg = (legs: TruckLeg[]) => legs.reduce<TruckLeg | null>((best, x) => (!best || legEndKey(x.l) > legEndKey(best.l) ? x : best), null)
    /** The latest "Pozycja auta" of a truck after its last leg (and before `before`, when given). */
    const latestPosition = (truckId: number, lastLeg: TruckLeg | null, before?: string) =>
      positionNotes
        .filter(n => n.truck_id === truckId && n.day !== null && (before === undefined || n.day < before) && (!lastLeg || positionAfterLeg(n, lastLeg.l)))
        .sort((a, b) => `${a.day} ${a.time ?? ''}`.localeCompare(`${b.day} ${b.time ?? ''}`) || a.id - b.id)
        .pop()
    const idleAt = (truckId: number, start: string): IdleSpot | null => {
      const lastLeg = latestLeg([...(legsByTruck.get(truckId) ?? []), ...(older.get(truckId) ?? [])].filter(x => driven(x) && x.l.endDate < start))
      const position = latestPosition(truckId, lastLeg, start)
      if (position?.place_code) {
        return { placeName: ctx.places.name(position.place_code), since: position.day!, sinceTime: position.time, via: 'position', orderNo: null, title: null }
      }
      if (!lastLeg) return null
      // since the "wolny od" hour typed on the board (10.11.2026), else the unloading
      const free = freeAtOf(lastLeg.o, lastLeg.l)
      return {
        placeName: legEndPlace(lastLeg.l, ctx),
        since: free.date,
        sinceTime: free.time,
        via: 'order',
        orderNo: lastLeg.o.orderNo,
        title: legTitle(lastLeg.l, ctx),
      }
    }

    // "Koniec" (10.11.2026): the end of the truck's last entered order — or a "Pozycja auta" after
    // it — with the pin, on the day the truck is free. Orders loaded after the computed window
    // (read without km) only tell that the last one is later than these weeks.
    const later = await this.fleetLegsLoadedBetween(ctx, addDays(last, 15), '9999-12-31')
    const endSpots = new Map<number, EndSpot | null>()
    const endSpotOf = (truckId: number): EndSpot | null => {
      if (endSpots.has(truckId)) return endSpots.get(truckId)!
      let spot: EndSpot | null = null
      if (!(later.get(truckId) ?? []).some(driven)) {
        const lastLeg = latestLeg((legsByTruck.get(truckId) ?? []).filter(driven))
        const position = latestPosition(truckId, lastLeg)
        if (position?.place_code) {
          spot = {
            placeName: ctx.places.name(position.place_code),
            date: position.day!,
            time: position.time,
            via: 'position',
            orderNo: null,
            field: null,
            relay: false,
            title: null,
            endDate: null,
            endTime: null,
            correctedBy: null,
            correctedAt: null,
            eventId: position.id,
          }
        } else if (lastLeg) {
          const free = freeAtOf(lastLeg.o, lastLeg.l)
          spot = {
            placeName: legEndPlace(lastLeg.l, ctx),
            date: free.date,
            time: free.time,
            via: 'order',
            orderNo: lastLeg.o.orderNo,
            field: freeAtField(lastLeg.l.index),
            relay: lastLeg.l.przRole === 'from',
            title: legTitle(lastLeg.l, ctx),
            endDate: lastLeg.l.endDate,
            endTime: lastLeg.l.endTime,
            correctedBy: free.corrected?.createdBy ?? null,
            correctedAt: free.corrected?.createdAt ?? null,
            eventId: null,
          }
        }
      }
      endSpots.set(truckId, spot)
      return spot
    }

    const weeks = weekStarts.map(start => {
      const end = addDays(start, 6)
      const days = Array.from({ length: 7 }, (_, i) => addDays(start, i))
      const refDay = today < end ? today : end
      const requiredTrailerHolder = new Map(
        serviceRows.filter(r => r.status === 'required' && r.target === 'trailer').map(r => [r.id, trailerHolder(r.trailer_plate, refDay)]),
      )
      const trucks: WeekTruck[] = []
      for (const truck of ctx.fleet.trucks.filter(include)) {
        const legs = legsByTruck.get(truck.id) ?? []

        // Automatic trailer-change events between consecutive legs (unless typed over or dismissed).
        const events: WeekEvent[] = []
        const typedOver = new Map<number, AutoTrailerChange>()
        for (const c of autoChanges.get(truck.id) ?? []) {
          if (c.entry) {
            if (c.entry.suppress === 0) typedOver.set(c.entry.id, c)
            continue
          }
          if (c.day < start || c.day > end) continue
          events.push({
            id: null,
            day: c.day,
            kind: 'trailer',
            text: c.text,
            auto: true,
            place: c.place,
            placeName: c.place ? ctx.places.name(c.place) : null,
            // at the loading hour of the order with the new trailer (29.10.2026: chips stand at their hour)
            time: c.leg.startTime,
            autoKey: c.key,
            autoDay: c.day,
            autoText: c.text,
          })
        }
        for (const n of dayNotes.filter(n => n.truck_id === truck.id && n.day !== null && n.day >= start && n.day <= end)) {
          const over = typedOver.get(n.id)
          events.push({
            id: n.id,
            day: n.day ?? start,
            kind: n.kind,
            text: n.text,
            auto: false,
            place: n.place_code,
            placeName: n.place_code ? ctx.places.name(n.place_code) : null,
            createdBy: n.created_by,
            createdAt: n.created_at,
            time: n.time,
            ...(over ? { autoKey: over.key, autoDay: over.day, autoText: over.text } : {}),
          })
        }
        // Driver changes (the "from the beginning" entry is never in a week).
        const changes = ctx.drivers.changesOf(truck.id)
        for (const [i, c] of changes.entries()) {
          if (c.day < start || c.day > end || c.day <= FROM_THE_BEGINNING) continue
          const prev = i > 0 ? changes[i - 1]! : null
          const text = prev ? `${ctx.drivers.name(prev.driverId)} → ${ctx.drivers.name(c.driverId)}` : ctx.drivers.name(c.driverId)
          events.push({ id: null, day: c.day, kind: 'driver', text: `Kierowca: ${text}`, auto: false, driverChangeId: c.id, driverId: c.driverId, time: c.time })
        }

        const truckServiceDays = serviceRows
          .filter(r => r.status === 'planned' && r.target === 'truck' && r.truck_id === truck.id)
          .flatMap(r => coveredDays.get(r.id) ?? [])
        // A cancelled forwarding order (no PRZ) is not this truck's job any more — off the board
        // (still listed on the truck page). Decision of 09.10.2026. The same for an order
        // cancelled on the board ("Anuluj zlecenie", 30.10.2026). A paid cancellation (09.11.2026)
        // shows only in the week of its loading day — as a chip there, the truck did not drive.
        const visible = legs.filter(
          x =>
            !x.o.noCarrier &&
            x.o.excluded !== 'cancelled_board' &&
            (x.o.paidCancel ? x.l.startDate >= start && x.l.startDate <= end : x.l.endDate >= start && x.l.startDate <= end),
        )
        const bars: WeekBar[] = visible.map(({ o, l }) => {
          const conflict =
            o.excluded || o.noCarrier || o.paidCancel ? [] : [...new Set(truckServiceDays.filter(d => d >= l.startDate && d <= l.endDate))].sort()
          return this.toBar(o, l, start, ctx, openIssueRefs, orderNotes.get(o.orderNo) ?? [], conflict)
        })

        const counted = legs.filter(x => !x.o.excluded && !x.o.noCarrier && x.l.startDate >= start && x.l.startDate <= end)
        const revenue = counted.reduce((s, x) => s + (x.l.revAlloc ?? 0), 0)
        const carrier = counted.reduce((s, x) => s + (x.l.amount ?? 0), 0)
        const cost = counted.reduce((s, x) => s + (x.l.amount ?? 0) + (x.l.index === 0 && !x.o.draftNoMoney ? x.o.extraCost : 0), 0)
        const km = counted.reduce((s, x) => s + (x.l.kmLoaded ?? 0) + (x.l.kmEmpty ?? 0), 0)
        const kmEmpty = counted.reduce((s, x) => s + (x.l.kmEmpty ?? 0), 0)

        const trailer = trailerOn(truck, refDay, timeFor(refDay))?.trailer ?? null
        const trailerRec = trailer ? ctx.trailers.get(trailer) : undefined
        const plate = ctx.fleet.plateOn(truck, today >= start && today <= end ? today : end)
        const typePl = trailerRec?.typePl ?? 'chłodnia 2,61 m · rolki'
        const typeEn = trailerRec?.typeEn ?? 'cooler 2.61m rollerbed'

        const services = serviceRows
          .filter(
            r =>
              r.status === 'planned' &&
              r.start_day !== null &&
              r.end_day !== null &&
              r.start_day <= end &&
              r.end_day >= start &&
              (r.target === 'truck' ? r.truck_id === truck.id : holderOf.get(r.id) === truck.id),
          )
          .map(r => dtos.get(r.id)!)
          .sort((a, b) => `${a.startDay}T${a.startTime ?? ''}`.localeCompare(`${b.startDay}T${b.startTime ?? ''}`))
        const required = serviceRows
          .filter(r => r.status === 'required' && (r.target === 'truck' ? r.truck_id === truck.id : requiredTrailerHolder.get(r.id) === truck.id))
          .map(r => dtos.get(r.id)!)
          .sort((a, b) => a.reportedAt.localeCompare(b.reportedAt))

        const driverDay = today >= start && today <= end ? today : end
        const driver = ctx.drivers.driverOn(truck.id, driverDay, timeFor(driverDay))
        // Only when nothing is on the truck's row this week (a paid cancellation is not a trip).
        const idle = visible.some(x => !x.o.paidCancel) ? null : idleAt(truck.id, start)
        const lastSpot = endSpotOf(truck.id)
        trucks.push({
          id: truck.id,
          plate,
          carrier: truck.carrier,
          driverId: driver?.id ?? null,
          driver: driver?.name ?? '',
          phone: driver?.phone ?? '',
          driverWarnings: driver ? certWarnings(certsByDriver.get(driver.id) ?? [], today) : [],
          trailer,
          trailerTypePl: typePl,
          trailerTypeEn: typeEn,
          copyText: copyTextFor(plate, trailer, typeEn, driver),
          bars,
          events: events.sort((a, b) => a.day.localeCompare(b.day) || (a.time ?? '').localeCompare(b.time ?? '')),
          services,
          required,
          totals: {
            revenue: round2(revenue),
            carrier: round2(carrier),
            cost: round2(cost),
            margin: round2(revenue - cost),
            km,
            kmEmpty,
            legs: counted.length,
            kmEstimated: counted.some(x => x.l.kmEstimated),
          },
          idle,
          // On its day; in a week with the "Pusty" tile only a later "Pozycja auta" (the tile says the rest).
          lastSpot: lastSpot && lastSpot.date >= start && lastSpot.date <= end && !(idle && lastSpot.via === 'order') ? lastSpot : null,
        })
      }
      return { start, end, days, weekNumber: isoWeekNumber(start), trucks }
    })
    const requiredAll = serviceRows.filter(r => r.status === 'required').map(r => dtos.get(r.id)!)
    return { ctx, orders, weeks, today, nowLocal, legsByTruck, requiredAll, certsByDriver }
  }

  /**
   * Fleet legs of orders loaded in [from, to], without km — enough to know where a truck
   * unloaded last ("Pusty", 09.11.2026). Corrections count (cancelled, paid cancellation, PRZ).
   */
  private async fleetLegsLoadedBetween(ctx: BoardContext, from: string, to: string) {
    const rows = await this.db
      .selectFrom('board_orders')
      .selectAll()
      .where('history', '=', 0)
      .where('load_date', '>=', from)
      .where('load_date', '<=', to)
      .execute()
    const byTruck = new Map<number, Array<{ o: ComputedOrder; l: ComputedLeg }>>()
    if (rows.length === 0) return byTruck
    const overrideRows = await this.db
      .selectFrom('board_overrides')
      .selectAll()
      .where('active', '=', 1)
      .where(
        'order_no',
        'in',
        rows.map(r => r.order_no),
      )
      .orderBy('id')
      .execute()
    const overrides = new Map<string, Record<string, OverrideInfo>>()
    for (const ov of overrideRows) {
      const rec = overrides.get(ov.order_no) ?? {}
      rec[ov.field] = { value: ov.value, appValue: ov.app_value, createdAt: ov.created_at, createdBy: ov.created_by }
      overrides.set(ov.order_no, rec)
    }
    const orders = rows.map(r => buildOrder(r, overrides.get(r.order_no) ?? {}, ctx))
    linkCoLoads(orders)
    for (const o of orders) {
      for (const l of o.legs) {
        if (l.kind !== 'fleet' || l.truckId === null) continue
        const list = byTruck.get(l.truckId) ?? []
        list.push({ o, l })
        byTruck.set(l.truckId, list)
      }
    }
    return byTruck
  }

  private toBar(
    o: ComputedOrder,
    l: ComputedLeg,
    weekStartIso: string,
    ctx: BoardContext,
    openIssueRefs: Set<string>,
    notes: Array<{ text: string; created_by: string; created_at: string }>,
    serviceDays: string[] = [],
  ): WeekBar {
    const dayIndex = (iso: string) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${weekStartIso}T00:00:00Z`)) / 86400000)
    const s = dayIndex(l.startDate)
    const e = dayIndex(l.endDate)
    const noteLines: string[] = []
    const serviceConflict = serviceDays.length > 0 ? `Auto w serwisie cały dzień ${serviceDays.map(dmDay).join(', ')}.` : null
    if (serviceConflict) noteLines.push(serviceConflict)
    // "Zniknęło" shows only in the order panel (12.10.2026), not on the board.
    if (o.excluded === 'cancelled') noteLines.push('Zlecenie anulowane (status A).')
    if (o.excluded === 'unconfirmed') noteLines.push('Zlecenie niezatwierdzone (status N).')
    if (o.noCarrier) noteLines.push('Zlecenie spedycyjne anulowane — auto go nie wiezie.')
    if (o.paidCancel) noteLines.push('Anulacja płatna — klient płaci, auto nie jechało (bez km).')
    if (l.coLoad && o.coLoad) noteLines.push(`Doładunek do ${o.coLoad.of} — bez własnych km.`)
    if (o.coLoads.length > 0 && l.kind === 'fleet') noteLines.push(`Doładunki: ${o.coLoads.join(', ')}.`)
    if (l.amountGross !== null && l.amount !== null) noteLines.push(`Kwota po skoncie: ${eurText(l.amount)} (${eurText(l.amountGross)} − 1,5%).`)
    if (o.notesApp) noteLines.push(`Z aplikacji: ${o.notesApp}`)
    for (const n of notes) noteLines.push(`Tablica · ${n.created_by}, ${fmtStamp(n.created_at)}: ${n.text}`)
    return {
      key: `${o.orderNo}|${l.index}`,
      orderNo: o.orderNo,
      legIndex: l.index,
      legCount: o.legs.length,
      title: legTitle(l, ctx),
      startDate: l.startDate,
      endDate: l.endDate,
      startTime: l.startTime,
      endTime: l.endTime,
      startDay: Math.max(-1, Math.min(7, s)),
      endDay: Math.max(-1, Math.min(7, e)),
      revAlloc: l.revAlloc,
      amount: l.amount,
      margin: legMargin(o, l),
      kmLoaded: l.kmLoaded,
      kmEmpty: l.kmEmpty,
      kmEstimated: l.kmEstimated,
      prz: l.przRole !== 'none',
      issue: openIssueRefs.has(o.orderNo),
      excluded: o.excluded,
      missing: o.missing,
      noCarrier: o.noCarrier,
      draft: o.draft,
      coLoadOf: l.coLoad && o.coLoad ? o.coLoad.of : null,
      paidCancel: o.paidCancel !== null,
      inWeek: l.startDate >= weekStartIso,
      noteLines,
      serviceConflict,
    }
  }

  // ---------------------------------------------------------------- set page (strona zestawu)

  /** One tractor over whole weeks covering [from, to] (week or month view). */
  async truckView(truckId: number, from: string, to: string): Promise<TruckView> {
    if (!isRealDay(from) || !isRealDay(to)) throw new BoardError('BAD_DATE', 'Podaj poprawną datę.')
    const first = weekStart(from)
    const lastStart = weekStart(to < from ? from : to)
    const weekStarts: string[] = []
    for (let s = first; s <= lastStart && weekStarts.length < 7; s = addDays(s, 7)) weekStarts.push(s)
    const exists = await this.db.selectFrom('board_trucks').select('id').where('id', '=', truckId).executeTakeFirst()
    if (!exists) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)

    const { ctx, weeks, today, nowLocal, legsByTruck, requiredAll, certsByDriver } = await this.loadWeeks(weekStarts, t => t.id === truckId)
    const truck = ctx.fleet.byId(truckId)!
    const rows = weeks.map(w => ({ weekStart: w.start, weekEnd: w.end, weekNumber: w.weekNumber, days: w.days, row: w.trucks[0]! }))
    const periodFrom = first
    const periodTo = addDays(weekStarts[weekStarts.length - 1]!, 6)

    const sum = (f: (r: WeekTruck) => number) => rows.reduce((s, w) => s + f(w.row), 0)
    const shownServices = new Set(rows.flatMap(w => w.row.services.map(sv => sv.id)))
    const totals = {
      revenue: round2(sum(r => r.totals.revenue)),
      carrier: round2(sum(r => r.totals.carrier)),
      cost: round2(sum(r => r.totals.cost)),
      margin: round2(sum(r => r.totals.margin)),
      km: sum(r => r.totals.km),
      kmEmpty: sum(r => r.totals.kmEmpty),
      legs: sum(r => r.totals.legs),
      kmEstimated: rows.some(w => w.row.totals.kmEstimated),
      services: shownServices.size,
    }

    const legs = legsByTruck.get(truckId) ?? []
    const orderRows: TruckOrderRow[] = legs
      .filter(x => x.l.startDate >= periodFrom && x.l.startDate <= periodTo)
      .map(({ o, l }) => ({
        orderNo: o.orderNo,
        legIndex: l.index,
        legCount: o.legs.length,
        title: legTitle(l, ctx),
        startDate: l.startDate,
        endDate: l.endDate,
        revAlloc: l.revAlloc,
        amount: l.amount === null ? null : round2(l.amount + (l.index === 0 ? o.extraCost : 0)),
        carrierAmount: l.amount,
        margin: legMargin(o, l),
        km: l.kmLoaded === null && l.kmEmpty === null ? null : (l.kmLoaded ?? 0) + (l.kmEmpty ?? 0),
        kmEstimated: l.kmEstimated,
        prz: l.przRole !== 'none',
        excluded: o.excluded,
        noCarrier: o.noCarrier,
        missing: o.missing,
        draft: o.draft,
        coLoadOf: l.coLoad && o.coLoad ? o.coLoad.of : null,
        paidCancel: o.paidCancel !== null,
        ...((): { driver: string; driverManual: boolean } => {
          const d = legDriversOf(o, l, ctx)
          return { driver: d.text, driverManual: d.manual }
        })(),
      }))

    // Active order and the header (trailer, badges) are about today; computed around today when the period is elsewhere.
    const todayRow = rows.find(w => today >= w.weekStart && today <= w.weekEnd)?.row ?? null
    let todayLegs = legs
    const windowFrom = addDays(periodFrom, -21)
    const windowTo = addDays(periodTo, 14)
    if (today < windowFrom || today > windowTo) {
      const around = await computeOrders(this.db, ctx, this.distances, { from: addDays(today, -21), to: addDays(today, 14) })
      todayLegs = around
        .flatMap(o => o.legs.filter(l => l.kind === 'fleet' && l.truckId === truckId).map(l => ({ o, l })))
        .sort((a, b) => a.l.startDate.localeCompare(b.l.startDate) || a.l.endDate.localeCompare(b.l.endDate) || a.l.orderNo.localeCompare(b.l.orderNo))
    }
    const live = todayLegs.filter(x => !x.o.excluded && !x.o.noCarrier && !x.o.paidCancel)
    const current = [...live].reverse().find(x => x.l.startDate <= today && x.l.endDate >= today)
    const next = live.filter(x => x.l.startDate > today && x.l.startDate <= addDays(today, 14)).sort((a, b) => a.l.startDate.localeCompare(b.l.startDate))[0]
    const pick = current ?? next
    const activeOrder = pick
      ? { orderNo: pick.o.orderNo, title: legTitle(pick.l, ctx), startDate: pick.l.startDate, endDate: pick.l.endDate, upcoming: !current }
      : null

    const plateToday = ctx.fleet.plateOn(truck, today)
    const driverToday = ctx.drivers.driverOn(truckId, today, nowLocal.slice(11, 16))
    let header: { trailer: string | null; trailerTypePl: string; copyText: string; required: ServiceDto[] }
    if (todayRow) {
      header = { trailer: todayRow.trailer, trailerTypePl: todayRow.trailerTypePl, copyText: todayRow.copyText, required: todayRow.required }
    } else {
      const latest = [...todayLegs].reverse().find(x => x.l.startDate <= today && x.l.trailer && !x.o.excluded && !x.o.noCarrier && !x.o.paidCancel)
      const trailer = latest?.l.trailer ?? truck.trailerPlate
      const rec = trailer ? ctx.trailers.get(trailer) : undefined
      const typeEn = rec?.typeEn ?? 'cooler 2.61m rollerbed'
      header = {
        trailer,
        trailerTypePl: rec?.typePl ?? 'chłodnia 2,61 m · rolki',
        copyText: copyTextFor(plateToday, trailer, typeEn, driverToday),
        required: requiredAll.filter(sv => (sv.target === 'truck' ? sv.truckId === truckId : trailer !== null && sv.trailerPlate === trailer)),
      }
    }
    const headerRow = header

    // Service list: the tractor's own services, those of its current trailer and trailer services shown on it in the period.
    const listRows = (await this.db
      .selectFrom('board_services')
      .selectAll()
      .where('status', '!=', 'deleted')
      .where(eb => {
        const ors = [eb.and([eb('target', '=', 'truck'), eb('truck_id', '=', truckId)])]
        if (headerRow.trailer) ors.push(eb.and([eb('target', '=', 'trailer'), eb('trailer_plate', '=', headerRow.trailer)]))
        if (shownServices.size > 0) ors.push(eb('id', 'in', [...shownServices]))
        return eb.or(ors)
      })
      .execute()) as ServiceRecord[]
    const listHistory = await this.serviceHistory(listRows.map(r => r.id))
    const services = listRows.map(r => toServiceDto(r, nowLocal, listHistory.get(r.id) ?? [])).sort(serviceListOrder)

    return {
      truck: {
        id: truck.id,
        plate: plateToday,
        plates: truck.plates.map(p => ({ plate: p.plate, validFrom: p.validFrom, validTo: p.validTo })),
        carrier: truck.carrier,
        driverId: driverToday?.id ?? null,
        driver: driverToday?.name ?? '',
        phone: driverToday?.phone ?? '',
        driverWarnings: driverToday ? certWarnings(certsByDriver.get(driverToday.id) ?? [], today) : [],
        trailer: headerRow.trailer,
        trailerTypePl: headerRow.trailerTypePl,
        active: truck.active,
        retiredOn: retiredOn(truck),
        copyText: headerRow.copyText,
        required: headerRow.required,
        driverChanges: [...ctx.drivers.changesOf(truckId)].reverse().map(c => ({
          id: c.id,
          day: c.day,
          time: c.time,
          driverId: c.driverId,
          driver: ctx.drivers.name(c.driverId),
          createdBy: c.createdBy,
          createdAt: c.createdAt,
        })),
      },
      from: periodFrom,
      to: periodTo,
      today,
      weeks: rows,
      totals,
      orders: orderRows,
      services,
      activeOrder,
    }
  }

  // ---------------------------------------------------------------- services (serwis)

  private async serviceHistory(ids: number[]): Promise<Map<number, ServiceDto['history']>> {
    const map = new Map<number, ServiceDto['history']>()
    if (ids.length === 0) return map
    const rows = await this.db.selectFrom('board_service_changes').selectAll().where('service_id', 'in', ids).orderBy('id').execute()
    for (const r of rows) {
      const list = map.get(r.service_id) ?? []
      list.push({ at: r.created_at, by: r.created_by, text: r.text })
      map.set(r.service_id, list)
    }
    return map
  }

  /** Required services of every tractor and trailer (Flota shows trailers that are not behind a fleet tractor). */
  async requiredServices(): Promise<ServiceDto[]> {
    const rows = (await this.db.selectFrom('board_services').selectAll().where('status', '=', 'required').orderBy('reported_at').execute()) as ServiceRecord[]
    const history = await this.serviceHistory(rows.map(r => r.id))
    const nowLocal = warsawNow(this.now())
    return rows.map(r => toServiceDto(r, nowLocal, history.get(r.id) ?? []))
  }

  private async resolveServiceTarget(target: ServiceTarget, trailerRaw: string | undefined): Promise<string | null> {
    if (target === 'truck') return null
    const raw = (trailerRaw ?? '').trim()
    if (!raw) throw new BoardError('TRAILER_REQUIRED', 'Podaj numer naczepy.')
    const ctx = await loadBoardContext(this.db)
    const plate = ctx.trailers.canonical(raw)
    if (!plate) throw new BoardError('TRAILER_NOT_FOUND', `Nie znam naczepy ${normalizePlate(raw)} — dodaj ją we Flocie.`)
    return plate
  }

  async createService(input: ServiceInput): Promise<number> {
    const truck = await this.db.selectFrom('board_trucks').select('id').where('id', '=', input.truckId).executeTakeFirst()
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    const trailerPlate = await this.resolveServiceTarget(input.target, input.trailerPlate)
    const description = (input.description ?? '').trim()
    const place = (input.place ?? '').trim()
    let when: ServiceWhen | null = null
    if (input.status === 'planned') {
      when = whenFromInput(input)
      const problem = validateWhen(when)
      if (problem) throw new BoardError('BAD_SERVICE_DATES', problem)
    } else if (!description) {
      throw new BoardError('EMPTY_SERVICE', 'Wpisz, co trzeba zrobić (np. wymiana oleju).')
    }
    const now = this.now()
    const actor = this.actor()
    const row = await this.db
      .insertInto('board_services')
      .values({
        truck_id: input.truckId,
        target: input.target,
        trailer_plate: trailerPlate,
        status: input.status,
        all_day: when?.allDay ? 1 : 0,
        start_day: when?.startDay ?? null,
        start_time: when && !when.allDay ? when.startTime : null,
        end_day: when?.endDay ?? null,
        end_time: when && !when.allDay ? when.endTime : null,
        description,
        place,
        reported_at: now,
        created_by: actor,
        created_at: now,
        updated_by: actor,
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const what = `${targetLabel(input.target, trailerPlate)}${description ? `: ${description}` : ''}`
    await this.logService(
      row.id,
      input.status === 'required' ? `Zgłoszono serwis wymagany (${what}).` : `Dodano serwis (${what}): ${whenLabel(when)}${place ? `, ${place}` : ''}.`,
    )
    return row.id
  }

  /**
   * Edit a service. `status` moves it: required → planned (Zaplanuj, needs dates),
   * planned → required (Odłóż, dates cleared), → cancelled (Odwołaj); a cancelled
   * one can come back. Every change goes to the service history.
   */
  async updateService(id: number, patch: ServicePatch): Promise<void> {
    const row = (await this.db.selectFrom('board_services').selectAll().where('id', '=', id).executeTakeFirst()) as ServiceRecord | undefined
    if (!row || row.status === 'deleted') throw new BoardError('SERVICE_NOT_FOUND', 'Nie ma takiego serwisu.', 404)
    if (row.status === 'cancelled') {
      const other = Object.entries(patch).filter(([k, v]) => k !== 'status' && v !== undefined)
      if (other.length > 0 || patch.status === undefined) throw new BoardError('SERVICE_CANCELLED', 'Odwołany serwis najpierw przywróć, potem zmieniaj.')
    }
    const status = patch.status ?? (row.status as 'required' | 'planned' | 'cancelled')
    const target = patch.target ?? row.target
    const trailerPlate =
      patch.target !== undefined || patch.trailerPlate !== undefined
        ? await this.resolveServiceTarget(target, patch.trailerPlate ?? row.trailer_plate ?? undefined)
        : row.trailer_plate
    const description = patch.description !== undefined ? patch.description.trim() : row.description
    const place = patch.place !== undefined ? patch.place.trim() : row.place
    const oldWhen = whenOf(row)
    let when: ServiceWhen | null = oldWhen
    if (status === 'planned') {
      when = {
        allDay: patch.allDay ?? (oldWhen?.allDay ?? false),
        startDay: patch.startDay ?? oldWhen?.startDay ?? '',
        startTime: patch.startTime !== undefined ? patch.startTime : (oldWhen?.startTime ?? null),
        endDay: patch.endDay ?? oldWhen?.endDay ?? '',
        endTime: patch.endTime !== undefined ? patch.endTime : (oldWhen?.endTime ?? null),
      }
      if (when.allDay) when = { ...when, startTime: null, endTime: null }
      const problem = validateWhen(when)
      if (problem) throw new BoardError('BAD_SERVICE_DATES', problem)
    } else if (status === 'required') {
      when = null
      if (!description) throw new BoardError('EMPTY_SERVICE', 'Wpisz, co trzeba zrobić (np. wymiana oleju).')
    }

    const lines: string[] = []
    if (status !== row.status) {
      if (row.status === 'cancelled') lines.push(`Przywrócono${status === 'planned' ? `: ${whenLabel(when)}` : ' do wymaganych'}.`)
      else if (status === 'planned') lines.push(`Zaplanowano: ${whenLabel(when)}.`)
      else if (status === 'required') lines.push(`Odłożono — wraca do wymaganych (było ${whenLabel(oldWhen)}).`)
      else lines.push('Odwołano.')
    } else if (status === 'planned' && whenLabel(oldWhen) !== whenLabel(when)) {
      lines.push(`Przesunięto: ${whenLabel(oldWhen)} → ${whenLabel(when)}.`)
    }
    if (target !== row.target || trailerPlate !== row.trailer_plate) {
      lines.push(`Dotyczy: ${targetLabel(row.target, row.trailer_plate)} → ${targetLabel(target, trailerPlate)}.`)
    }
    if (description !== row.description) lines.push(`Opis: „${row.description || '—'}” → „${description || '—'}”.`)
    if (place !== row.place) lines.push(`Miejsce: ${row.place || '—'} → ${place || '—'}.`)
    if (lines.length === 0) return

    await this.db
      .updateTable('board_services')
      .set({
        status,
        target,
        trailer_plate: trailerPlate,
        all_day: when?.allDay ? 1 : 0,
        start_day: when?.startDay ?? null,
        start_time: when && !when.allDay ? when.startTime : null,
        end_day: when?.endDay ?? null,
        end_time: when && !when.allDay ? when.endTime : null,
        description,
        place,
        updated_by: this.actor(),
        updated_at: this.now(),
      })
      .where('id', '=', id)
      .execute()
    for (const line of lines) await this.logService(id, line)
  }

  /** "Usuń": entered by mistake — hidden everywhere, the change log keeps it. */
  async deleteService(id: number): Promise<void> {
    const res = await this.db
      .updateTable('board_services')
      .set({ status: 'deleted', updated_by: this.actor(), updated_at: this.now() })
      .where('id', '=', id)
      .where('status', '!=', 'deleted')
      .executeTakeFirst()
    if (Number(res.numUpdatedRows) === 0) throw new BoardError('SERVICE_NOT_FOUND', 'Nie ma takiego serwisu.', 404)
    await this.logService(id, 'Usunięto (wpis przez pomyłkę).')
  }

  private async logService(id: number, text: string): Promise<void> {
    await this.db.insertInto('board_service_changes').values({ service_id: id, text, created_by: this.actor(), created_at: this.now() }).execute()
  }

  private async boardNotesFor(orderNos: string[]) {
    const map = new Map<string, Array<{ id: number; text: string; created_by: string; created_at: string }>>()
    if (orderNos.length === 0) return map
    const rows = await this.db
      .selectFrom('board_notes')
      .select(['id', 'order_no', 'text', 'created_by', 'created_at'])
      .where('scope', '=', 'order')
      .where('deleted', '=', 0)
      .where('order_no', 'in', orderNos)
      .orderBy('id')
      .execute()
    for (const r of rows) {
      if (!r.order_no) continue
      const list = map.get(r.order_no) ?? []
      list.push({ id: r.id, text: r.text, created_by: r.created_by, created_at: r.created_at })
      map.set(r.order_no, list)
    }
    return map
  }

  // ---------------------------------------------------------------- order details

  async orderDetails(orderNo: string) {
    const row = await this.db.selectFrom('board_orders').selectAll().where('order_no', '=', orderNo).executeTakeFirst()
    if (!row) throw new BoardError('ORDER_NOT_FOUND', 'Nie ma takiego zlecenia na tablicy.', 404)
    const ctx = await loadBoardContext(this.db)
    const orders = await computeOrders(
      this.db,
      ctx,
      this.distances,
      { from: addDays(row.load_date, -21), to: addDays(row.unload_date, 1) },
      { includeHistory: true },
    )
    const o = orders.find(x => x.orderNo === orderNo)
    if (!o) throw new BoardError('ORDER_NOT_FOUND', 'Nie ma takiego zlecenia na tablicy.', 404)
    const [notes, changes, overrides, issues] = await Promise.all([
      this.db.selectFrom('board_notes').selectAll().where('order_no', '=', orderNo).where('deleted', '=', 0).orderBy('id').execute(),
      this.db.selectFrom('board_order_changes').selectAll().where('order_no', '=', orderNo).orderBy('id').execute(),
      this.db.selectFrom('board_overrides').selectAll().where('order_no', '=', orderNo).orderBy('id').execute(),
      // Items about this order; "Czy była przepinka?" also in the panel of the first of its two orders;
      // "Nie znam miejsca" (one item per spelling, listing its orders) in the panel of each such order —
      // otherwise the order showed "— km" with no reason and no way to fix it there (10.11.2026).
      this.db
        .selectFrom('board_issues')
        .selectAll()
        .where('status', '=', 'open')
        .where(eb =>
          eb.or([
            eb('ref', '=', orderNo),
            eb.and([eb('kind', 'in', ['ROUTE_GAP', 'UNKNOWN_PLACE']), eb('details', 'like', `%"${orderNo}"%`)]),
          ]),
        )
        .orderBy('id')
        .execute(),
    ])
    const overrideDisplay = (field: string, value: string) =>
      field.startsWith('driver')
        ? ctx.drivers.name(Number(value) || null)
        : AT_OVERRIDES.has(field) || field.startsWith('free_at')
          ? displayAt(value, this.today().slice(0, 4))
          : field === 'coload'
            ? value === '-'
              ? 'nie jest doładunkiem'
              : `do ${value}`
            : field === 'cancel'
              ? value === 'paid'
                ? 'anulacja płatna'
                : value === '0'
                  ? 'nie jest anulacją płatną'
                  : 'anulowane na tablicy'
              : value
    const history = [
      ...changes.map(c => ({
        at: c.created_at,
        text:
          c.field === 'created'
            ? 'dodano z importu'
            : c.field === 'draft_created'
              ? `dodano jako zlecenie wstępne (${c.new_value ?? ''})`
              : c.field === 'draft_updated'
                ? `zmiana zlecenia wstępnego — ${c.new_value ?? ''}`
                : c.field === 'draft_replaced'
                  ? `zastąpiło zlecenie wstępne ${c.new_value ?? c.old_value ?? ''}`
                  : `${FIELD_LABELS[c.field] ?? c.field}: ${c.old_value ?? '—'} → ${c.new_value ?? '—'} (zmiana w aplikacji)`,
      })),
      ...overrides
        .filter(ov => ov.field !== 'cancel')
        .map(ov => ({
          at: ov.created_at,
          text: `ręczna poprawka (${OVERRIDE_FIELD_LABELS[ov.field] ?? ov.field}): ${overrideDisplay(ov.field, ov.value)}${ov.active ? '' : ` — zastąpiona: ${ov.superseded_note ?? ''}`}`,
        })),
      // "Anuluj zlecenie" / "Przywróć" (30.10.2026): two plain lines, with who.
      ...overrides
        .filter(ov => ov.field === 'cancel')
        .flatMap(ov => [
          {
            at: ov.created_at,
            text:
              ov.value === 'paid'
                ? `anulacja płatna na tablicy (${ov.created_by})`
                : ov.value === '0'
                  ? `nie jest anulacją płatną, wbrew uwagom (${ov.created_by})`
                  : `anulowane na tablicy (${ov.created_by})`,
          },
          ...(ov.active || !ov.superseded_at ? [] : [{ at: ov.superseded_at, text: ov.superseded_note ?? 'przywrócone na tablicę' }]),
        ]),
    ].sort((a, b) => a.at.localeCompare(b.at))

    return {
      order: {
        orderNo: o.orderNo,
        client: o.client,
        clientRef: o.clientRef,
        carrier: o.carrier,
        statusClient: o.statusClient,
        statusSped: o.statusSped,
        loadDate: o.loadDate,
        unloadDate: o.unloadDate,
        loadTime: o.loadTime,
        unloadTime: o.unloadTime,
        loadAtManual: o.loadAtManual,
        unloadAtManual: o.unloadAtManual,
        route: routeLabel(o.loadPlaces, o.unloadPlaces, ctx),
        draftNoMoney: o.draftNoMoney,
        /** The preliminary order as typed (for "Edytuj"); null for orders from the application. */
        draft: o.draft
          ? {
              truckId: row.draft_truck_id,
              loadPlaces: row.load_places,
              loadDate: row.load_date,
              loadTime: row.load_time,
              unloadPlaces: row.unload_places,
              unloadDate: row.unload_date,
              unloadTime: row.unload_time,
              client: row.client,
              rev: row.rev_eur,
              cost: row.cost_eur,
            }
          : null,
        rev: o.rev,
        costApp: o.costApp,
        amountsTotal: o.amountsTotal,
        extraCost: o.extraCost,
        extraCostManual: o.extraCostManual,
        ferryCost: o.ferryCost,
        ferryEntries: o.ferryEntries,
        ferryErrors: o.ferryErrors,
        margin: o.margin,
        marginPct: o.marginPct,
        excluded: o.excluded,
        /** "Anuluj zlecenie" on the board (30.10.2026): who and when; null = not cancelled on the board. */
        cancelledOnBoard:
          o.excluded === 'cancelled_board' && o.overrides['cancel']
            ? { createdBy: o.overrides['cancel'].createdBy, createdAt: o.overrides['cancel'].createdAt }
            : null,
        /**
         * Paid cancellation (09.11.2026): from the notes or marked on the board (who and when);
         * null = not one. `dismissed` = the notes say so, but it was turned off on the board.
         */
        paidCancel: o.paidCancel
          ? {
              source: o.paidCancel.source,
              createdBy: o.paidCancel.source === 'manual' ? (o.overrides['cancel']?.createdBy ?? '') : null,
              createdAt: o.paidCancel.source === 'manual' ? (o.overrides['cancel']?.createdAt ?? '') : null,
            }
          : null,
        paidCancelDismissed: o.overrides['cancel']?.value === '0' && parsePaidCancel(o.notesApp),
        noCarrier: o.noCarrier,
        missing: o.missing,
        notesApp: o.notesApp,
        prz: o.prz,
        /** The PRZ entry was typed on the board ("Popraw ręcznie → Wpis przepinki"), not in the application's notes. */
        przManual: o.prz && o.overrides['prz'] ? { createdBy: o.overrides['prz'].createdBy, createdAt: o.overrides['prz'].createdAt } : null,
        przErrors: o.przErrors,
        trailer: o.legs[0]?.trailer ?? null,
        /** Skonto (28.10.2026): the legs carry the amount after it; `amountGross` on the leg is the PRZ amount. */
        skonto: o.skonto,
        /** Co-load of another order (doładunek, 28.10.2026); valid = rides with it (no km of its own). */
        coLoad: o.coLoad && o.coLoad.of ? { of: o.coLoad.of, valid: o.coLoad.valid, source: o.coLoad.source, problem: o.coLoad.problem } : null,
        /** Co-loads riding with this order. */
        coLoads: o.coLoads,
      },
      legs: o.legs.map(l => ({
        index: l.index,
        plate: l.plate,
        kind: l.kind,
        truckId: l.truckId,
        stops: l.stops.map(st => (st.code ? ctx.places.name(st.code) : st.raw)),
        from: l.stops[0] ? (l.stops[0].code ? ctx.places.name(l.stops[0].code) : l.stops[0].raw) : '?',
        to: (() => {
          const s = l.stops[l.stops.length - 1]
          return s ? (s.code ? ctx.places.name(s.code) : s.raw) : '?'
        })(),
        startDate: l.startDate,
        endDate: l.endDate,
        amount: l.amount,
        amountGross: l.amountGross,
        coLoad: l.coLoad,
        revAlloc: l.revAlloc,
        kmLoaded: l.kmLoaded,
        kmEmpty: l.kmEmpty,
        kmEmptyFrom: l.kmEmptyFrom ? ctx.places.name(l.kmEmptyFrom) : null,
        kmEstimated: l.kmEstimated,
        kmManual: l.kmManual,
        ...((): { driver: string; driverManual: boolean; drivers: Array<{ id: number | null; name: string }> } => {
          const d = legDriversOf(o, l, ctx)
          return { driver: d.text, driverManual: d.manual, drivers: d.drivers.map(x => ({ id: x.id, name: x.name })) }
        })(),
      })),
      notes: notes.map(n => ({ id: n.id, text: n.text, createdBy: n.created_by, createdAt: n.created_at })),
      overrides: overrides
        // "Wolny od" only while it counts (the leg still ends when it did when it was typed).
        .filter(ov => ov.active === 1 && (!ov.field.startsWith('free_at') || o.legs.some(l => freeAtField(l.index) === ov.field && freeAtOf(o, l).corrected)))
        .map(ov => ({
          field: ov.field,
          value: ov.value,
          display: overrideDisplay(ov.field, ov.value),
          createdAt: ov.created_at,
        })),
      issues: issues.map(i => ({ id: i.id, kind: i.kind, ref: i.ref, message: i.message, details: JSON.parse(i.details) as Record<string, unknown> })),
      history,
    }
  }

  // ---------------------------------------------------------------- notes & corrections

  async addOrderNote(orderNo: string, text: string) {
    await this.requireOrder(orderNo)
    const clean = text.trim()
    if (!clean) throw new BoardError('EMPTY_NOTE', 'Notatka jest pusta.')
    await this.db
      .insertInto('board_notes')
      .values({ scope: 'order', order_no: orderNo, kind: 'note', text: clean, created_by: this.actor(), created_at: this.now() })
      .execute()
  }

  /**
   * A day event on a truck. With `autoKey` (28.10.2026) it is a trailer change typed over the
   * automatic one with that key (replacing an earlier entry for it); `suppress` = "Usuń — nie
   * było zmiany": the automatic change is not shown at all.
   */
  async addTruckEvent(input: {
    truckId: number
    day: string
    kind: NoteKind
    text: string
    place?: string
    time?: string | null | undefined
    autoKey?: string | undefined
    suppress?: boolean | undefined
  }) {
    if (input.kind === 'service') throw new BoardError('USE_SERVICE_FORM', 'Serwis dodaje się formularzem serwisu.')
    if (!NOTE_KINDS.includes(input.kind)) throw new BoardError('BAD_KIND', 'Nieznany rodzaj zdarzenia.')
    if (input.autoKey !== undefined && input.kind !== 'trailer') throw new BoardError('BAD_KIND', 'Tylko zmianę naczepy można poprawić w miejscu automatycznej.')
    const time = eventTime(input.time)
    const truck = await this.db.selectFrom('board_trucks').select('id').where('id', '=', input.truckId).executeTakeFirst()
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    let placeCode: string | null = null
    if (input.place && input.place.trim()) {
      const ctx = await loadBoardContext(this.db)
      placeCode = ctx.places.resolve(input.place)
      if (!placeCode) throw new BoardError('PLACE_UNKNOWN', `Nie znam miejsca „${input.place}”. Dodaj je w słowniku miejsc.`)
    }
    const text = input.text.trim()
    if (!text) throw new BoardError('EMPTY_NOTE', 'Opis jest pusty.')
    const autoKey = input.autoKey?.trim() || null
    await this.db.transaction().execute(async trx => {
      if (autoKey) {
        await trx
          .updateTable('board_notes')
          .set({ deleted: 1 })
          .where('scope', '=', 'truck_day')
          .where('truck_id', '=', input.truckId)
          .where('auto_key', '=', autoKey)
          .where('deleted', '=', 0)
          .execute()
      }
      await trx
        .insertInto('board_notes')
        .values({
          scope: 'truck_day',
          truck_id: input.truckId,
          day: input.day,
          kind: input.kind,
          text,
          place_code: placeCode,
          time,
          auto_key: autoKey,
          suppress: autoKey && input.suppress ? 1 : 0,
          created_by: this.actor(),
          created_at: this.now(),
        })
        .execute()
    })
  }

  // ---------------------------------------------------------------- preliminary orders (zlecenia wstępne)

  private draftFields(input: Omit<DraftInput, 'truckId' | 'note'>) {
    const places = (raw: string) => raw.replace(/\s+/g, ' ').trim()
    const loadPlaces = places(input.loadPlaces)
    const unloadPlaces = places(input.unloadPlaces)
    if (!loadPlaces) throw new BoardError('EMPTY_PLACE', 'Podaj miejsce załadunku.')
    if (!unloadPlaces) throw new BoardError('EMPTY_PLACE', 'Podaj miejsce rozładunku.')
    if (!isRealDay(input.loadDate) || !isRealDay(input.unloadDate)) throw new BoardError('BAD_DATE', 'Podaj daty załadunku i rozładunku.')
    const time = (raw: string | null | undefined, what: string) => {
      if (raw === null || raw === undefined || !raw.trim()) return null
      const t = normTime(raw)
      if (!t) throw new BoardError('BAD_TIME', `Godzina ${what} w formacie GG:MM, np. 14:30.`)
      return t
    }
    const loadTime = time(input.loadTime, 'załadunku')
    const unloadTime = time(input.unloadTime, 'rozładunku')
    if (atKey({ date: input.loadDate, time: loadTime }, '00:00') > atKey({ date: input.unloadDate, time: unloadTime }, '23:59')) {
      throw new BoardError('AT_ORDER', 'Rozładunek nie może być przed załadunkiem.')
    }
    const money = (raw: string | null | undefined, what: string) => {
      if (raw === null || raw === undefined || !raw.trim()) return null
      const n = parseNumberInput(raw)
      if (n === null) throw new BoardError('BAD_NUMBER', `Wpisz ${what} w EUR liczbą, np. 2350 albo 2350,50 — albo zostaw puste.`)
      return n
    }
    return {
      load_places: loadPlaces,
      load_date: input.loadDate,
      load_time: loadTime,
      unload_places: unloadPlaces,
      unload_date: input.unloadDate,
      unload_time: unloadTime,
      client: (input.client ?? '').trim(),
      rev_eur: money(input.rev, 'stawkę klienta'),
      cost_eur: money(input.cost, 'kwotę dla przewoźnika'),
    }
  }

  private async nextDraftNo(): Promise<string> {
    const row = await this.db.selectFrom('config').select('value').where('key', '=', 'board_draft_seq').executeTakeFirst()
    let n = (Number(row?.value) || 0) + 1
    while (await this.db.selectFrom('board_orders').select('order_no').where('order_no', '=', `${DRAFT_PREFIX}${n}`).executeTakeFirst()) n++
    await this.db
      .insertInto('config')
      .values({ key: 'board_draft_seq', value: String(n) })
      .onConflict(oc => oc.column('key').doUpdateSet({ value: String(n) }))
      .execute()
    return `${DRAFT_PREFIX}${n}`
  }

  /** New preliminary order on a fleet truck; returns its number ("W-3"). */
  async createDraft(input: DraftInput): Promise<string> {
    const ctx = await loadBoardContext(this.db)
    const truck = ctx.fleet.byId(input.truckId)
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    const fields = this.draftFields(input)
    const orderNo = await this.nextDraftNo()
    const now = this.now()
    const note = (input.note ?? '').trim()
    await this.db.transaction().execute(async trx => {
      await trx
        .insertInto('board_orders')
        .values({
          order_no: orderNo,
          ...fields,
          client_ref: '',
          status_client: '',
          status_sped: '',
          own_plate: '',
          trailer_raw: '',
          load_country: '',
          unload_country: '',
          notes_app: '',
          carrier: truck.carrier,
          sub_plate: ctx.fleet.plateOn(truck, fields.load_date),
          draft: 1,
          draft_truck_id: truck.id,
          first_import_id: 0,
          last_import_id: 0,
          updated_at: now,
        })
        .execute()
      await trx
        .insertInto('board_order_changes')
        .values({ order_no: orderNo, import_id: null, field: 'draft_created', old_value: null, new_value: this.actor(), created_at: now })
        .execute()
      if (note) {
        await trx
          .insertInto('board_notes')
          .values({ scope: 'order', order_no: orderNo, kind: 'note', text: note, created_by: this.actor(), created_at: now })
          .execute()
      }
    })
    await this.refreshIssues()
    return orderNo
  }

  async updateDraft(orderNo: string, patch: DraftPatch): Promise<void> {
    const row = await this.db.selectFrom('board_orders').selectAll().where('order_no', '=', orderNo).where('draft', '=', 1).executeTakeFirst()
    if (!row) throw new BoardError('DRAFT_NOT_FOUND', 'Nie ma takiego zlecenia wstępnego.', 404)
    const ctx = await loadBoardContext(this.db)
    const money = (n: number | null) => (n === null ? '' : String(n))
    const fields = this.draftFields({
      loadPlaces: patch.loadPlaces ?? row.load_places,
      loadDate: patch.loadDate ?? row.load_date,
      loadTime: patch.loadTime !== undefined ? patch.loadTime : row.load_time,
      unloadPlaces: patch.unloadPlaces ?? row.unload_places,
      unloadDate: patch.unloadDate ?? row.unload_date,
      unloadTime: patch.unloadTime !== undefined ? patch.unloadTime : row.unload_time,
      client: patch.client ?? row.client,
      rev: patch.rev !== undefined ? patch.rev : money(row.rev_eur),
      cost: patch.cost !== undefined ? patch.cost : money(row.cost_eur),
    })
    const show = (v: string | number | null) => (v === null || v === '' ? '—' : String(v))
    const labels: Record<string, string> = {
      load_places: 'załadunek',
      load_date: 'data załadunku',
      load_time: 'godzina załadunku',
      unload_places: 'rozładunek',
      unload_date: 'data rozładunku',
      unload_time: 'godzina rozładunku',
      client: 'klient',
      rev_eur: 'stawka klienta',
      cost_eur: 'kwota dla przewoźnika',
    }
    const changed = (Object.keys(labels) as Array<keyof typeof fields>).filter(k => String(fields[k] ?? '') !== String(row[k] ?? ''))
    if (changed.length === 0) return
    const truck = row.draft_truck_id !== null ? ctx.fleet.byId(row.draft_truck_id) : undefined
    const now = this.now()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('board_orders')
        .set({ ...fields, ...(truck ? { sub_plate: ctx.fleet.plateOn(truck, fields.load_date) } : {}), updated_at: now })
        .where('order_no', '=', orderNo)
        .execute()
      await trx
        .insertInto('board_order_changes')
        .values({
          order_no: orderNo,
          import_id: null,
          field: 'draft_updated',
          old_value: null,
          new_value: `${this.actor()}: ${changed.map(k => `${labels[k]} ${show(row[k])} → ${show(fields[k])}`).join('; ')}`,
          created_at: now,
        })
        .execute()
    })
    await this.refreshIssues()
  }

  /** Removes a preliminary order with its notes (the client did not send it, or it was a mistake). */
  async deleteDraft(orderNo: string): Promise<void> {
    const row = await this.db.selectFrom('board_orders').select('order_no').where('order_no', '=', orderNo).where('draft', '=', 1).executeTakeFirst()
    if (!row) throw new BoardError('DRAFT_NOT_FOUND', 'Nie ma takiego zlecenia wstępnego.', 404)
    const now = this.now()
    await this.db.transaction().execute(async trx => {
      await trx.deleteFrom('board_notes').where('scope', '=', 'order').where('order_no', '=', orderNo).execute()
      await trx
        .updateTable('board_issues')
        .set({ status: 'resolved', resolution: 'draft-deleted', resolved_by: this.actor(), updated_at: now })
        .where('ref', '=', orderNo)
        .where('status', '=', 'open')
        .execute()
      await trx.deleteFrom('board_orders').where('order_no', '=', orderNo).execute()
    })
    await this.refreshIssues()
  }

  /**
   * Edit a day event (note, pause, trailer, position) from the board. `place` '' clears it.
   * Only "Pozycja auta" moves the empty run — the place of other kinds is information only.
   */
  async updateTruckEvent(
    id: number,
    patch: {
      day?: string | undefined
      kind?: NoteKind | undefined
      text?: string | undefined
      place?: string | null | undefined
      time?: string | null | undefined
      /** "Usuń — nie było zmiany" on a change typed over an automatic one. */
      suppress?: boolean | undefined
    },
  ) {
    const row = await this.db.selectFrom('board_notes').selectAll().where('id', '=', id).where('scope', '=', 'truck_day').where('deleted', '=', 0).executeTakeFirst()
    if (!row) throw new BoardError('EVENT_NOT_FOUND', 'Nie ma takiego zdarzenia.', 404)
    const set: Record<string, unknown> = {}
    if (patch.day !== undefined) {
      if (!isRealDay(patch.day)) throw new BoardError('BAD_DATE', 'Podaj poprawną datę.')
      set['day'] = patch.day
    }
    if (patch.kind !== undefined) {
      if (patch.kind === 'service') throw new BoardError('USE_SERVICE_FORM', 'Serwis dodaje się formularzem serwisu.')
      if (!NOTE_KINDS.includes(patch.kind)) throw new BoardError('BAD_KIND', 'Nieznany rodzaj zdarzenia.')
      set['kind'] = patch.kind
    }
    if (patch.text !== undefined) {
      const text = patch.text.trim()
      if (!text) throw new BoardError('EMPTY_NOTE', 'Opis jest pusty.')
      set['text'] = text
    }
    if (patch.place !== undefined) {
      const raw = (patch.place ?? '').trim()
      if (!raw) set['place_code'] = null
      else {
        const ctx = await loadBoardContext(this.db)
        const code = ctx.places.resolve(raw)
        if (!code) throw new BoardError('PLACE_UNKNOWN', `Nie znam miejsca „${raw}”. Dodaj je w słowniku miejsc.`)
        set['place_code'] = code
      }
    }
    if (patch.time !== undefined) set['time'] = eventTime(patch.time)
    if (patch.suppress !== undefined) {
      if (!row.auto_key) throw new BoardError('NOT_AUTO', 'To zdarzenie nie zastępuje automatycznej zmiany naczepy — usuń je zwykłym „Usuń”.')
      set['suppress'] = patch.suppress ? 1 : 0
    }
    if (Object.keys(set).length === 0) return
    await this.db.updateTable('board_notes').set(set).where('id', '=', id).execute()
  }

  async deleteNote(id: number) {
    await this.db.updateTable('board_notes').set({ deleted: 1 }).where('id', '=', id).execute()
  }

  /** `refresh: false` = the caller refreshes the review queue once after several corrections. */
  async setOverride(orderNo: string, field: string, value: string, options: { refresh?: boolean } = {}) {
    if (!(OVERRIDE_FIELDS as readonly string[]).includes(field)) throw new BoardError('BAD_FIELD', 'Tego pola nie można poprawić.')
    if (NUMERIC_OVERRIDES.has(field.split(':')[0]!)) {
      // Never store a number the board cannot read — it would be silently ignored (09.10.2026: "2350e").
      const n = parseNumberInput(value)
      if (n === null) {
        throw new BoardError(
          'BAD_NUMBER',
          field.startsWith('km') ? 'Wpisz liczbę kilometrów, np. 590.' : 'Wpisz kwotę w EUR liczbą, np. 2350 albo 2350,50.',
        )
      }
      value = String(n)
    }
    if (field.startsWith('driver')) {
      const driver = await this.db.selectFrom('board_drivers').select('id').where('id', '=', Number(value) || 0).executeTakeFirst()
      if (!driver) throw new BoardError('DRIVER_NOT_FOUND', 'Wybierz kierowcę z listy.')
    }
    const row = await this.requireOrder(orderNo)
    if (field === 'cancel') {
      if (row.draft === 1) throw new BoardError('DRAFT_CANCEL', 'Zlecenie wstępne usuń przyciskiem „Usuń”.')
      // '1' = the client does not pay, 'paid' = paid cancellation (09.11.2026), '0' = not a paid
      // cancellation although the notes say so. Anything else (older clients) = '1'.
      if (value === '0' && !parsePaidCancel(row.notes_app)) {
        throw new BoardError('NOT_PAID_CANCEL', 'W uwagach z aplikacji nie ma „Anulacja płatna” — nie ma czego wyłączać.')
      }
      value = value === 'paid' || value === '0' ? value : '1'
    }
    if (AT_OVERRIDES.has(field)) value = await this.resolveAtOverride(row, field as 'load_at' | 'unload_at', value)
    if (field === 'prz') value = await this.checkPrzOverride(row, value)
    if (field === 'coload') value = await this.checkCoLoadOverride(orderNo, value)
    let appValue = overrideAppValue(field, row)
    if (field === 'free_at' || field === 'free_at:1') {
      const free = await this.resolveFreeAt(row, field, value)
      // The leg's own end again: no correction (the label follows the unloading from now on).
      if (free.value === free.base) return this.clearOverride(orderNo, field)
      value = free.value
      appValue = free.base
    }
    const now = this.now()
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('board_overrides')
        .set({ active: 0, superseded_at: now, superseded_note: 'zastąpiona nowszą poprawką' })
        .where('order_no', '=', orderNo)
        .where('field', '=', field)
        .where('active', '=', 1)
        .execute()
      await trx
        .insertInto('board_overrides')
        .values({
          order_no: orderNo,
          field,
          value,
          app_value: appValue === null ? null : String(appValue),
          created_by: this.actor(),
          created_at: now,
        })
        .execute()
      // Cancelled on the board: the order's import events are handled too — "zniknęło" (the
      // application deleted it) and superseded corrections no longer need a decision.
      if (field === 'cancel' && value === '1') {
        await trx
          .updateTable('board_issues')
          .set({ status: 'resolved', resolution: 'cancelled-on-board', resolved_by: this.actor(), updated_at: now })
          .where('ref', '=', orderNo)
          .where('kind', 'in', ['DISAPPEARED', 'OVERRIDE_SUPERSEDED'])
          .where('status', '=', 'open')
          .execute()
      }
    })
    // "Wolny od" changes nothing the review queue looks at.
    if (options.refresh !== false && !field.startsWith('free_at')) await this.refreshIssues()
  }

  /**
   * "Wolny od" typed at the pin (10.11.2026): "13.11 14:00", "14:00" (the day of the leg's end),
   * "2026-11-13 14:00" → "YYYY-MM-DD HH:MM", with the leg's end it is typed against (app_value).
   * The hour is required; not before the loading, at most 14 days after the leg's end.
   */
  private async resolveFreeAt(row: Selectable<BoardOrdersTable>, field: 'free_at' | 'free_at:1', input: string): Promise<{ value: string; base: string }> {
    const overrideRows = await this.db.selectFrom('board_overrides').selectAll().where('order_no', '=', row.order_no).where('active', '=', 1).orderBy('id').execute()
    const overrides: Record<string, OverrideInfo> = {}
    for (const ov of overrideRows) overrides[ov.field] = { value: ov.value, appValue: ov.app_value, createdAt: ov.created_at, createdBy: ov.created_by }
    const order = buildOrder(row, overrides, await loadBoardContext(this.db))
    const index = field === 'free_at' ? 0 : 1
    const leg = order.legs.find(l => l.index === index && l.kind === 'fleet' && l.truckId !== null)
    if (!leg) throw new BoardError('NO_LEG', 'Ten odcinek zlecenia nie jest jazdą auta działu.')
    const end: At = { date: leg.endDate, time: leg.endTime }
    const parsed = parseAtInput(input, end, end.date)
    if (!parsed || !parsed.time) throw new BoardError('BAD_AT', 'Wpisz dzień i godzinę, np. 13.11 14:00, albo samą godzinę, np. 14:00.')
    if (atKey(parsed, '00:00') < atKey({ date: leg.startDate, time: leg.startTime }, '00:00')) {
      throw new BoardError('FREE_BEFORE_LOAD', 'Auto nie może być wolne przed załadunkiem tego zlecenia.')
    }
    if (parsed.date > addDays(end.date, 14)) {
      throw new BoardError('FREE_TOO_LATE', 'Najpóźniej 14 dni po rozładunku — dłuższy postój wpisz jako zdarzenie (np. „Pauza”).')
    }
    return { value: formatAt(parsed), base: formatAt(end) }
  }

  /**
   * "Anulacja płatna" with its amounts (09.11.2026): the client's fee and what the carrier gets,
   * typed right when the order is marked (prefilled with the current amounts). Both amounts are
   * checked before anything is saved. An amount equal to the current one (the application's, or
   * an earlier correction) adds no correction, so a later change in the application still counts.
   * `cost` is left out for an order with a relay (its amounts are in the PRZ entry).
   */
  async markPaidCancel(orderNo: string, input: { rev: string; cost?: string | null }) {
    const row = await this.requireOrder(orderNo)
    if (row.draft === 1) throw new BoardError('DRAFT_CANCEL', 'Zlecenie wstępne usuń przyciskiem „Usuń”.')
    const rev = parseNumberInput(input.rev)
    if (rev === null) throw new BoardError('BAD_NUMBER', 'Wpisz fracht od klienta w EUR liczbą, np. 400 albo 400,50.')
    const costRaw = input.cost?.trim() ?? ''
    const cost = costRaw === '' ? undefined : parseNumberInput(costRaw)
    if (cost === null) throw new BoardError('BAD_NUMBER', 'Wpisz koszt przewoźnika w EUR liczbą, np. 150 (0, gdy nic nie dostaje).')
    const active = await this.db
      .selectFrom('board_overrides')
      .select(['field', 'value'])
      .where('order_no', '=', orderNo)
      .where('active', '=', 1)
      .where('field', 'in', ['rev', 'cost'])
      .execute()
    const current = (field: 'rev' | 'cost', app: number | null) => {
      const ov = active.find(a => a.field === field)
      return ov ? parseNumberInput(ov.value) : app
    }
    const same = (a: number, b: number | null) => b !== null && Math.abs(a - b) < 0.005
    const withIt: string[] = []
    if (!same(rev, current('rev', row.rev_eur))) {
      await this.setOverride(orderNo, 'rev', String(rev), { refresh: false })
      withIt.push('rev')
    }
    if (cost !== undefined && !same(cost, current('cost', row.cost_eur))) {
      await this.setOverride(orderNo, 'cost', String(cost), { refresh: false })
      withIt.push('cost')
    }
    await this.setOverride(orderNo, 'cancel', 'paid')
    // The mark remembers the amounts typed with it: "Przywróć zlecenie" takes them back too.
    if (withIt.length > 0) {
      await this.db
        .updateTable('board_overrides')
        .set({ app_value: withIt.join(',') })
        .where('order_no', '=', orderNo)
        .where('field', '=', 'cancel')
        .where('active', '=', 1)
        .execute()
    }
  }

  /** "Doładunek do zlecenia": a number of an order on the board (not this one), or '-' = not a co-load. */
  private async checkCoLoadOverride(orderNo: string, raw: string): Promise<string> {
    const clean = raw.trim()
    if (clean === '-' || clean.toLowerCase() === 'nie') return '-'
    const main = normalizeOrderNo(clean)
    if (!main) throw new BoardError('BAD_ORDER_NO', 'Wpisz numer zlecenia głównego, np. 79-1234-26.')
    if (main === orderNo) throw new BoardError('BAD_ORDER_NO', 'Zlecenie nie może być doładunkiem do samego siebie.')
    const exists = await this.db.selectFrom('board_orders').select('order_no').where('order_no', '=', main).executeTakeFirst()
    if (!exists) throw new BoardError('ORDER_NOT_FOUND', `Nie ma zlecenia ${main} na tablicy.`)
    return main
  }

  async clearOverride(orderNo: string, field: string) {
    // "Przywróć" of a cancelled order (30.10.2026) is told in the history with who did it; taking
    // back "nie jest anulacją płatną" makes the notes count again (09.11.2026).
    let note = 'usunięta ręcznie'
    if (field === 'cancel') {
      const current = await this.db
        .selectFrom('board_overrides')
        .select(['value', 'app_value'])
        .where('order_no', '=', orderNo)
        .where('field', '=', 'cancel')
        .where('active', '=', 1)
        .executeTakeFirst()
      note = current?.value === '0' ? `znowu anulacja płatna z uwag (${this.actor()})` : `przywrócone na tablicę (${this.actor()})`
      // A paid cancellation marked with its amounts (09.11.2026): the fee and the carrier's amount
      // typed with it go too — the restored order counts the application's amounts again.
      const typedWith = current?.value === 'paid' ? (current.app_value ?? '').split(',').filter(f => f === 'rev' || f === 'cost') : []
      if (typedWith.length > 0) {
        await this.db
          .updateTable('board_overrides')
          .set({ active: 0, superseded_at: this.now(), superseded_note: `usunięta przy przywróceniu zlecenia (${this.actor()})` })
          .where('order_no', '=', orderNo)
          .where('field', 'in', typedWith)
          .where('active', '=', 1)
          .execute()
      }
    }
    await this.db
      .updateTable('board_overrides')
      .set({ active: 0, superseded_at: this.now(), superseded_note: note })
      .where('order_no', '=', orderNo)
      .where('field', '=', field)
      .where('active', '=', 1)
      .execute()
    if (!field.startsWith('free_at')) await this.refreshIssues()
  }

  /**
   * The order's relay text (board entry, else the application's notes) with one plate of
   * its PRZ entry replaced. Everything else in the text stays — the notes also carry flight
   * numbers and PROM entries, which the board entry replaces as a whole.
   */
  private async przTextWithPlate(orderNo: string, wrong: string, plate: string): Promise<string> {
    const row = await this.requireOrder(orderNo)
    const override = await this.db
      .selectFrom('board_overrides')
      .select('value')
      .where('order_no', '=', orderNo)
      .where('field', '=', 'prz')
      .where('active', '=', 1)
      .executeTakeFirst()
    const text = (override?.value ?? row.notes_app).replace(/_x000D_/g, '').replace(/\r/g, '')
    const entry = parsePrz(text).entries[0]
    if (!entry || (entry.from !== wrong && entry.to !== wrong) || !text.includes(entry.raw)) {
      throw new BoardError('PRZ_CHANGED', 'Wpis przepinki zmienił się w międzyczasie — otwórz zlecenie i popraw go w panelu.')
    }
    const pad = (n: number) => String(n).padStart(2, '0')
    const amount = (n: number) => String(n).replace('.', ',')
    const from = entry.from === wrong ? plate : entry.from
    const to = entry.to === wrong ? plate : entry.to
    const fixed = `PRZ ${entry.place} ${pad(entry.day)}.${pad(entry.month)} ${from}>${to} ${amount(entry.amountFrom)}/${amount(entry.amountTo)}`
    return text.replace(entry.raw, fixed).trim()
  }

  /**
   * A relay typed on the board ("Wpis przepinki (PRZ)", 27.10.2026). Refused when the board
   * could not use it — the order would otherwise change or vanish without anyone noticing:
   *  - text that is not a readable PRZ entry (the panel would only show it in red);
   *  - a plate that is neither in the fleet nor in the own fleet but one keyboard slip away
   *    from one that is (KN4841J for KN4814J) — "Czy chodziło o …?";
   *  - no plate that is a fleet truck on its leg's day: no leg would be on the board, so the
   *    order would disappear from it.
   * A truck from outside both fleets with no similar plate is accepted (a third-party truck);
   * it still gets the "Literówka?" review item.
   */
  private async checkPrzOverride(row: Selectable<BoardOrdersTable>, input: string): Promise<string> {
    const text = input.trim()
    const parsed = parsePrz(text)
    const entry = parsed.entries[0]
    if (!entry || parsed.errors.length > 0 || parsed.entries.length > 1) {
      throw new BoardError(
        'BAD_PRZ',
        `Nie rozumiem wpisu przepinki: „${parsed.errors[0] ?? text}”. Wzór: PRZ MIEJSCE DD.MM [GG:MM] AUTO>AUTO KWOTA/KWOTA, np. PRZ WAW 28.10 AB123CD>AB456CD 1400/900 albo z godziną PRZ WAW 28.10 14:00 AB123CD>AB456CD 1400/900 (jedna przepinka w jednym wpisie).`,
      )
    }
    const ctx = await loadBoardContext(this.db)
    const known = [...ctx.fleet.allPlates(), ...ctx.ownPlates]
    for (const plate of [entry.from, entry.to]) {
      if (ctx.fleet.isFleetPlate(plate) || ctx.ownPlates.has(plate)) continue
      const similar = similarPlates(plate, known)
      if (similar.length > 0) {
        throw new BoardError(
          'PRZ_PLATE_TYPO',
          `Auta ${plate} nie ma ani w Twojej flocie, ani we flocie własnej. Czy chodziło o ${similar.join(' albo ')}? Popraw numer we wpisie.`,
        )
      }
    }
    const swapDate = resolveSwapDate(entry.day, entry.month, row.load_date)
    const legB = swapDate < row.load_date ? row.load_date : swapDate
    if (!ctx.fleet.truckFor(entry.from, row.load_date) && !ctx.fleet.truckFor(entry.to, legB)) {
      throw new BoardError(
        'PRZ_NO_FLEET_TRUCK',
        `Żadne auto z wpisu (${entry.from}, ${entry.to}) nie jest w Twojej flocie w tych dniach — po zapisaniu zlecenie zniknęłoby z tablicy` +
          (row.sub_plate ? ` (auto z eksportu: ${row.sub_plate}).` : '.') +
          ' Sprawdź numery aut.',
      )
    }
    return text
  }

  /**
   * Loading / unloading typed in the order panel ("07.10 12:00", "12:00", "07.10") →
   * "YYYY-MM-DD[ HH:MM]". Missing parts keep the current value; loading may not be
   * after unloading.
   */
  private async resolveAtOverride(row: Selectable<BoardOrdersTable>, field: 'load_at' | 'unload_at', input: string): Promise<string> {
    const active = await this.db
      .selectFrom('board_overrides')
      .select(['field', 'value'])
      .where('order_no', '=', row.order_no)
      .where('field', 'in', ['load_at', 'unload_at'])
      .where('active', '=', 1)
      .execute()
    const current = (f: 'load_at' | 'unload_at') =>
      parseAtValue(active.find(a => a.field === f)?.value) ??
      (f === 'load_at' ? { date: row.load_date, time: row.load_time } : { date: row.unload_date, time: row.unload_time })
    // The year of a day typed without one: for the unloading the one closest to the loading
    // day, for the loading the one closest to today — never the (possibly mistyped) year of the
    // value being corrected (05.11.2026: export 04.10.2027, "03.11" became 03.11.2027).
    const reference = field === 'unload_at' ? current('load_at').date : this.today()
    const parsed = parseAtInput(input, current(field), reference)
    if (!parsed) throw new BoardError('BAD_AT', 'Wpisz datę i godzinę, np. 07.10 12:00, albo samą godzinę, np. 12:00.')
    const load = field === 'load_at' ? parsed : current('load_at')
    const unload = field === 'unload_at' ? parsed : current('unload_at')
    if (atKey(load, '00:00') > atKey(unload, '23:59')) {
      throw new BoardError(
        'AT_ORDER',
        field === 'load_at' ? 'Załadunek nie może być po rozładunku — popraw najpierw rozładunek.' : 'Rozładunek nie może być przed załadunkiem.',
      )
    }
    return formatAt(parsed)
  }

  private async requireOrder(orderNo: string) {
    const row = await this.db.selectFrom('board_orders').selectAll().where('order_no', '=', orderNo).executeTakeFirst()
    if (!row) throw new BoardError('ORDER_NOT_FOUND', 'Nie ma takiego zlecenia na tablicy.', 404)
    return row
  }

  // ---------------------------------------------------------------- drivers (kierowcy)

  private filesRoot(): string {
    return this.options.filesDir ?? join('data', 'pliki')
  }

  private certPath(storedName: string): string {
    return join(this.filesRoot(), 'certyfikaty', storedName)
  }

  /** Certificates (kind + valid to) of every driver, for the board warnings. */
  private async certsByDriver(): Promise<Map<number, Array<{ kind: string; validTo: string | null }>>> {
    const rows = await this.db.selectFrom('board_driver_certs').select(['driver_id', 'kind', 'valid_to']).where('deleted', '=', 0).execute()
    const map = new Map<number, Array<{ kind: string; validTo: string | null }>>()
    for (const r of rows) {
      const list = map.get(r.driver_id) ?? []
      list.push({ kind: r.kind, validTo: r.valid_to })
      map.set(r.driver_id, list)
    }
    return map
  }

  async drivers(): Promise<DriverListItem[]> {
    const ctx = await loadBoardContext(this.db)
    const today = this.today()
    const certs = await this.db.selectFrom('board_driver_certs').selectAll().where('deleted', '=', 0).execute()
    const fileCounts = await this.db
      .selectFrom('board_driver_cert_files')
      .select(['cert_id', eb => eb.fn.countAll<number>().as('n')])
      .groupBy('cert_id')
      .execute()
    const filesOf = new Map(fileCounts.map(f => [f.cert_id, Number(f.n)]))
    const truckIds = ctx.fleet.trucks.map(t => t.id)
    return ctx.drivers
      .all()
      .map(d => {
        const own = certs.filter(c => c.driver_id === d.id)
        const avsec = own
          .filter(c => kindKeyOf(c.kind) === 'AVSEC')
          .sort((a, b) => (b.valid_to ?? '9999').localeCompare(a.valid_to ?? '9999'))[0]
        return {
          id: d.id,
          name: d.name,
          phone: d.phone,
          carrier: d.carrier,
          notes: d.notes,
          active: d.active,
          trucks: ctx.drivers.trucksOf(d.id, today, truckIds, this.nowTime()).map(id => ({ id, plate: ctx.fleet.plateOn(ctx.fleet.byId(id)!, today) })),
          avsec: avsec ? { validTo: avsec.valid_to, number: avsec.number, files: filesOf.get(avsec.id) ?? 0, ...certStatus(avsec.valid_to, today) } : null,
          certCount: own.length,
          warnings: certWarnings(
            own.map(c => ({ kind: c.kind, validTo: c.valid_to })),
            today,
          ),
        }
      })
      .sort((a, b) => Number(b.active) - Number(a.active) || a.carrier.localeCompare(b.carrier, 'pl') || a.name.localeCompare(b.name, 'pl'))
  }

  async driverDetails(id: number): Promise<DriverDetails> {
    const ctx = await loadBoardContext(this.db)
    const d = ctx.drivers.byId.get(id)
    if (!d) throw new BoardError('DRIVER_NOT_FOUND', 'Nie ma takiego kierowcy.', 404)
    const today = this.today()
    const certs = await this.db.selectFrom('board_driver_certs').selectAll().where('driver_id', '=', id).where('deleted', '=', 0).execute()
    const files = certs.length
      ? await this.db
          .selectFrom('board_driver_cert_files')
          .selectAll()
          .where(
            'cert_id',
            'in',
            certs.map(c => c.id),
          )
          .orderBy('id')
          .execute()
      : []
    // Tractors this driver drove: each change to him, until the next change of that tractor.
    const history: DriverDetails['history'] = []
    for (const t of ctx.fleet.trucks) {
      const changes = ctx.drivers.changesOf(t.id)
      changes.forEach((c, i) => {
        if (c.driverId !== id) return
        const next = changes[i + 1]
        history.push({
          truckId: t.id,
          plate: ctx.fleet.plateOn(t, next ? addDays(next.day, -1) : today),
          from: c.day,
          to: next ? addDays(next.day, -1) : null,
        })
      })
    }
    history.sort((a, b) => b.from.localeCompare(a.from))
    return {
      driver: { id: d.id, name: d.name, phone: d.phone, carrier: d.carrier, notes: d.notes, active: d.active },
      trucks: ctx.drivers
        .trucksOf(
          id,
          today,
          ctx.fleet.trucks.map(t => t.id),
          this.nowTime(),
        )
        .map(tid => ({ id: tid, plate: ctx.fleet.plateOn(ctx.fleet.byId(tid)!, today) })),
      history,
      certs: certs
        .map(c => ({
          id: c.id,
          kind: c.kind,
          number: c.number,
          validTo: c.valid_to,
          notes: c.notes,
          ...certStatus(c.valid_to, today),
          createdBy: c.created_by,
          updatedBy: c.updated_by,
          updatedAt: c.updated_at,
          files: files
            .filter(f => f.cert_id === c.id)
            .map(f => ({ id: f.id, filename: f.filename, mime: f.mime, size: f.size, uploadedBy: f.uploaded_by, uploadedAt: f.uploaded_at })),
        }))
        .sort((a, b) => (kindKeyOf(a.kind) === 'AVSEC' ? 0 : 1) - (kindKeyOf(b.kind) === 'AVSEC' ? 0 : 1) || (b.validTo ?? '').localeCompare(a.validTo ?? '')),
      warnings: certWarnings(
        certs.map(c => ({ kind: c.kind, validTo: c.valid_to })),
        today,
      ),
    }
  }

  async createDriver(input: { name: string; phone?: string | undefined; carrier?: string | undefined; notes?: string | undefined }): Promise<number> {
    const name = cleanName(input.name)
    if (!name) throw new BoardError('EMPTY_DRIVER', 'Podaj imię i nazwisko kierowcy.')
    const carrier = (input.carrier ?? '').trim()
    const all = await this.db.selectFrom('board_drivers').select(['id', 'name', 'carrier']).execute()
    if (all.some(d => sameName(d.name, name) && sameName(d.carrier, carrier))) {
      throw new BoardError('DRIVER_EXISTS', `${name} już jest na liście kierowców${carrier ? ` (${carrier})` : ''}.`)
    }
    const row = await this.db
      .insertInto('board_drivers')
      .values({ name, phone: (input.phone ?? '').trim(), carrier, notes: (input.notes ?? '').trim(), created_at: this.now() })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  /** Same name and carrier → the existing driver (used when a tractor is added with its driver). */
  private async findOrCreateDriver(input: { name: string; phone: string; carrier: string }): Promise<number> {
    const name = cleanName(input.name)
    const all = await this.db.selectFrom('board_drivers').select(['id', 'name', 'carrier']).execute()
    const found = all.find(d => sameName(d.name, name) && sameName(d.carrier, input.carrier))
    return found ? found.id : this.createDriver(input)
  }

  async updateDriver(id: number, patch: { name?: string | undefined; phone?: string | undefined; carrier?: string | undefined; notes?: string | undefined; active?: boolean | undefined }) {
    const set: Record<string, unknown> = {}
    if (patch.name !== undefined) {
      const name = cleanName(patch.name)
      if (!name) throw new BoardError('EMPTY_DRIVER', 'Podaj imię i nazwisko kierowcy.')
      set['name'] = name
    }
    if (patch.phone !== undefined) set['phone'] = patch.phone.trim()
    if (patch.carrier !== undefined) set['carrier'] = patch.carrier.trim()
    if (patch.notes !== undefined) set['notes'] = patch.notes.trim()
    if (patch.active !== undefined) set['active'] = patch.active ? 1 : 0
    if (Object.keys(set).length === 0) return
    const res = await this.db.updateTable('board_drivers').set(set).where('id', '=', id).executeTakeFirst()
    if (Number(res.numUpdatedRows) === 0) throw new BoardError('DRIVER_NOT_FOUND', 'Nie ma takiego kierowcy.', 404)
  }

  /**
   * Driver of a tractor from a day (one change per tractor and day — a second one replaces it).
   * `driverId` null = no driver. With `releaseOther` the driver leaves any other tractor he is on
   * that day (drivers move between a carrier's tractors).
   */
  async setDriverChange(input: {
    truckId: number
    day: string
    driverId: number | null
    releaseOther?: boolean | undefined
    time?: string | null | undefined
  }): Promise<{ released: string[] }> {
    if (!isRealDay(input.day)) throw new BoardError('BAD_DATE', 'Podaj poprawną datę.')
    const time = eventTime(input.time)
    const truck = await this.db.selectFrom('board_trucks').select('id').where('id', '=', input.truckId).executeTakeFirst()
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    if (input.driverId !== null && !(await this.db.selectFrom('board_drivers').select('id').where('id', '=', input.driverId).executeTakeFirst())) {
      throw new BoardError('DRIVER_NOT_FOUND', 'Nie ma takiego kierowcy.', 404)
    }
    const released: string[] = []
    const ctx = await loadBoardContext(this.db)
    const others =
      input.releaseOther && input.driverId !== null
        ? ctx.drivers.trucksOf(
            input.driverId,
            input.day,
            ctx.fleet.trucks.map(t => t.id).filter(id => id !== input.truckId),
            time,
          )
        : []
    await this.db.transaction().execute(async trx => {
      // The driver leaving another tractor leaves it at the same hour.
      const upsert = async (truckId: number, driverId: number | null) =>
        trx
          .insertInto('board_driver_changes')
          .values({ truck_id: truckId, driver_id: driverId, day: input.day, time, created_by: this.actor(), created_at: this.now() })
          .onConflict(oc => oc.columns(['truck_id', 'day']).doUpdateSet({ driver_id: driverId, time, created_by: this.actor(), created_at: this.now() }))
          .execute()
      await upsert(input.truckId, input.driverId)
      for (const other of others) {
        await upsert(other, null)
        released.push(ctx.fleet.plateOn(ctx.fleet.byId(other)!, input.day))
      }
    })
    return { released }
  }

  async updateDriverChange(id: number, patch: { day?: string | undefined; driverId?: number | null | undefined; time?: string | null | undefined }) {
    const row = await this.db.selectFrom('board_driver_changes').selectAll().where('id', '=', id).executeTakeFirst()
    if (!row) throw new BoardError('CHANGE_NOT_FOUND', 'Nie ma takiej zmiany kierowcy.', 404)
    const day = patch.day ?? row.day
    const time = patch.time !== undefined ? eventTime(patch.time) : row.time
    if (!isRealDay(day)) throw new BoardError('BAD_DATE', 'Podaj poprawną datę.')
    const driverId = patch.driverId !== undefined ? patch.driverId : row.driver_id
    if (driverId !== null && !(await this.db.selectFrom('board_drivers').select('id').where('id', '=', driverId).executeTakeFirst())) {
      throw new BoardError('DRIVER_NOT_FOUND', 'Nie ma takiego kierowcy.', 404)
    }
    if (day !== row.day) {
      const clash = await this.db.selectFrom('board_driver_changes').select('id').where('truck_id', '=', row.truck_id).where('day', '=', day).executeTakeFirst()
      if (clash) throw new BoardError('CHANGE_EXISTS', 'Tego dnia auto ma już zmianę kierowcy — popraw tamtą albo ją usuń.')
    }
    await this.db
      .updateTable('board_driver_changes')
      .set({ day, time, driver_id: driverId, created_by: this.actor(), created_at: this.now() })
      .where('id', '=', id)
      .execute()
  }

  async deleteDriverChange(id: number) {
    const res = await this.db.deleteFrom('board_driver_changes').where('id', '=', id).executeTakeFirst()
    if (Number(res.numDeletedRows) === 0) throw new BoardError('CHANGE_NOT_FOUND', 'Nie ma takiej zmiany kierowcy.', 404)
  }

  // ---------------------------------------------------------------- certificates (certyfikaty)

  private certInput(input: { kind?: string | undefined; number?: string | undefined; validTo?: string | null | undefined; notes?: string | undefined }) {
    const out: Record<string, unknown> = {}
    if (input.kind !== undefined) {
      const kind = input.kind.replace(/\s+/g, ' ').trim()
      if (!kind) throw new BoardError('EMPTY_KIND', 'Podaj rodzaj certyfikatu (np. AVSEC).')
      out['kind'] = kindKeyOf(kind) === 'AVSEC' ? 'AVSEC' : kind
    }
    if (input.number !== undefined) out['number'] = input.number.trim()
    if (input.validTo !== undefined) {
      if (input.validTo !== null && !isRealDay(input.validTo)) throw new BoardError('BAD_DATE', 'Podaj poprawną datę ważności.')
      out['valid_to'] = input.validTo
    }
    if (input.notes !== undefined) out['notes'] = input.notes.trim()
    return out
  }

  async createCert(driverId: number, input: { kind: string; number?: string | undefined; validTo?: string | null | undefined; notes?: string | undefined }): Promise<number> {
    if (!(await this.db.selectFrom('board_drivers').select('id').where('id', '=', driverId).executeTakeFirst())) {
      throw new BoardError('DRIVER_NOT_FOUND', 'Nie ma takiego kierowcy.', 404)
    }
    const values = this.certInput(input)
    const now = this.now()
    const row = await this.db
      .insertInto('board_driver_certs')
      .values({
        driver_id: driverId,
        kind: String(values['kind']),
        number: (values['number'] as string | undefined) ?? '',
        valid_to: (values['valid_to'] as string | null | undefined) ?? null,
        notes: (values['notes'] as string | undefined) ?? '',
        created_by: this.actor(),
        created_at: now,
        updated_by: this.actor(),
        updated_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async updateCert(id: number, patch: { kind?: string | undefined; number?: string | undefined; validTo?: string | null | undefined; notes?: string | undefined }) {
    const set = this.certInput(patch)
    if (Object.keys(set).length === 0) return
    const res = await this.db
      .updateTable('board_driver_certs')
      .set({ ...set, updated_by: this.actor(), updated_at: this.now() })
      .where('id', '=', id)
      .where('deleted', '=', 0)
      .executeTakeFirst()
    if (Number(res.numUpdatedRows) === 0) throw new BoardError('CERT_NOT_FOUND', 'Nie ma takiego certyfikatu.', 404)
  }

  /** Removes the certificate and its scans from disk (personal data is not kept after a delete). */
  async deleteCert(id: number) {
    const cert = await this.db.selectFrom('board_driver_certs').select('id').where('id', '=', id).where('deleted', '=', 0).executeTakeFirst()
    if (!cert) throw new BoardError('CERT_NOT_FOUND', 'Nie ma takiego certyfikatu.', 404)
    // Scans first: if anything fails, the certificate is still there to retry.
    const files = await this.db.selectFrom('board_driver_cert_files').select('id').where('cert_id', '=', id).execute()
    for (const f of files) await this.deleteCertFile(f.id)
    await this.db.updateTable('board_driver_certs').set({ deleted: 1, updated_by: this.actor(), updated_at: this.now() }).where('id', '=', id).execute()
  }

  async addCertFile(certId: number, filename: string, data: Uint8Array): Promise<number> {
    const cert = await this.db.selectFrom('board_driver_certs').select('id').where('id', '=', certId).where('deleted', '=', 0).executeTakeFirst()
    if (!cert) throw new BoardError('CERT_NOT_FOUND', 'Nie ma takiego certyfikatu.', 404)
    if (data.length === 0) throw new BoardError('EMPTY_FILE', 'Plik jest pusty.')
    if (data.length > CERT_FILE_MAX_BYTES) throw new BoardError('FILE_TOO_BIG', 'Plik jest za duży — najwyżej 15 MB.')
    const type = sniffScan(data)
    if (!type) throw new BoardError('BAD_FILE_TYPE', 'Wgraj skan jako PDF, JPG albo PNG.')
    const storedName = `${randomUUID()}.${type.ext}`
    const path = this.certPath(storedName)
    await mkdir(join(this.filesRoot(), 'certyfikaty'), { recursive: true })
    await writeFile(path, data)
    try {
      const row = await this.db
        .insertInto('board_driver_cert_files')
        .values({
          cert_id: certId,
          filename: cleanFilename(filename, type.ext),
          stored_name: storedName,
          mime: type.mime,
          size: data.length,
          uploaded_by: this.actor(),
          uploaded_at: this.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return row.id
    } catch (error) {
      await rm(path, { force: true })
      throw error
    }
  }

  async certFile(id: number): Promise<{ filename: string; mime: string; data: Buffer }> {
    const row = await this.db
      .selectFrom('board_driver_cert_files')
      .innerJoin('board_driver_certs', 'board_driver_certs.id', 'board_driver_cert_files.cert_id')
      .select(['board_driver_cert_files.filename', 'board_driver_cert_files.stored_name', 'board_driver_cert_files.mime'])
      .where('board_driver_cert_files.id', '=', id)
      .where('board_driver_certs.deleted', '=', 0)
      .executeTakeFirst()
    if (!row) throw new BoardError('FILE_NOT_FOUND', 'Nie ma takiego pliku.', 404)
    try {
      return { filename: row.filename, mime: row.mime, data: await readFile(this.certPath(row.stored_name)) }
    } catch {
      throw new BoardError('FILE_MISSING', 'Pliku nie ma na dysku (folder data\\pliki). Wgraj skan jeszcze raz.', 404)
    }
  }

  async deleteCertFile(id: number) {
    const row = await this.db.selectFrom('board_driver_cert_files').select(['stored_name']).where('id', '=', id).executeTakeFirst()
    if (!row) throw new BoardError('FILE_NOT_FOUND', 'Nie ma takiego pliku.', 404)
    // Remove from disk first (a scan open in a viewer on Windows can refuse — then nothing changes and the user can retry).
    try {
      await rm(this.certPath(row.stored_name), { force: true })
    } catch {
      throw new BoardError('FILE_BUSY', 'Nie udało się usunąć pliku z dysku — zamknij podgląd skanu i spróbuj ponownie.', 409)
    }
    await this.db.deleteFrom('board_driver_cert_files').where('id', '=', id).execute()
  }

  // ---------------------------------------------------------------- registries

  /**
   * Current fleet pasted as text (see fleetList.ts). Without `apply` only the plan is returned,
   * so the user sees every change before it is made.
   */
  async syncFleetList(text: string, apply: boolean): Promise<Omit<FleetPlan, 'operations'> & { applied: boolean }> {
    const ctx = await loadBoardContext(this.db)
    const today = this.now().slice(0, 10)
    const plan = planFleetSync(text, ctx, today)
    const { operations, ...summary } = plan
    if (!apply || plan.errors.length > 0 || operations.length === 0) return { ...summary, applied: false }
    await this.db.transaction().execute(async trx => {
      for (const o of operations) {
        switch (o.op) {
          case 'truck-fixed-trailer':
            await trx.updateTable('board_trucks').set({ trailer_plate: o.trailer }).where('id', '=', o.truckId).execute()
            break
          case 'truck-activate':
            await trx.updateTable('board_trucks').set({ active: 1 }).where('id', '=', o.truckId).execute()
            break
          case 'trailer-add':
            await trx.insertInto('board_trailers').values({ plate: o.plate, carrier: o.carrier }).execute()
            await trx
              .insertInto('board_trailer_aliases')
              .values({ alias: o.plate, trailer_plate: o.plate })
              .onConflict(oc => oc.column('alias').doUpdateSet({ trailer_plate: o.plate }))
              .execute()
            break
          case 'trailer-carrier':
            await trx.updateTable('board_trailers').set({ carrier: o.carrier }).where('plate', '=', o.plate).execute()
            break
          case 'trailer-reactivate':
            await trx.updateTable('board_trailers').set({ active_to: null }).where('plate', '=', o.plate).execute()
            break
          case 'trailer-retire':
            await trx.updateTable('board_trailers').set({ active_to: o.activeTo }).where('plate', '=', o.plate).execute()
            break
        }
      }
    })
    await this.refreshIssues()
    return { ...summary, applied: true }
  }

  async fleet() {
    const ctx = await loadBoardContext(this.db)
    const today = this.today()
    return ctx.fleet.trucks.map(truck => {
      const { driver: _legacyDriver, phone: _legacyPhone, ...t } = truck
      const d = ctx.drivers.driverOn(t.id, today, this.nowTime())
      return { ...t, currentPlate: ctx.fleet.plateOn(truck, today), driverId: d?.id ?? null, driver: d?.name ?? '', retiredOn: retiredOn(truck) }
    })
  }

  /**
   * Withdraw a tractor from the department with its last day (26.10.2026). Up to that day
   * it stays in the weeks, totals and history; its plate stops matching orders after it.
   * The driver leaves it the next day — onto another tractor (`moveDriverTo`) or none.
   */
  async retireTruck(truckId: number, lastDay: string, opts: { moveDriverTo?: number | null | undefined } = {}): Promise<{ plate: string; driverMovedTo: string | null }> {
    if (!isRealDay(lastDay)) throw new BoardError('BAD_DATE', 'Podaj poprawną datę.')
    const ctx = await loadBoardContext(this.db)
    const truck = ctx.fleet.byId(truckId)
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    const open = truck.plates.filter(p => p.validTo === null)
    if (open.length === 0) throw new BoardError('ALREADY_RETIRED', `Auto ${ctx.fleet.plateOn(truck, lastDay)} jest już wycofane.`)
    for (const p of open) {
      if (p.validFrom > lastDay) {
        throw new BoardError('BAD_DATE', `Numer ${p.plate} obowiązuje od ${fmtDate(p.validFrom)} — ostatni dzień nie może być wcześniejszy.`)
      }
    }
    const plate = ctx.fleet.plateOn(truck, lastDay)
    const nextDay = addDays(lastDay, 1)
    const driver = ctx.drivers.driverOn(truckId, lastDay)
    let target: TruckRecord | null = null
    if (opts.moveDriverTo) {
      target = ctx.fleet.byId(opts.moveDriverTo) ?? null
      if (!target || target.id === truckId || retiredOn(target) !== null) throw new BoardError('BAD_TRUCK', 'Wybierz auto, które zostaje w dziale.')
    }
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('board_truck_plates').set({ valid_to: lastDay }).where('truck_id', '=', truckId).where('valid_to', 'is', null).execute()
      if (driver) {
        await trx
          .insertInto('board_driver_changes')
          .values({ truck_id: truckId, driver_id: null, day: nextDay, created_by: this.actor(), created_at: this.now() })
          .onConflict(oc => oc.columns(['truck_id', 'day']).doUpdateSet({ driver_id: null, created_by: this.actor(), created_at: this.now() }))
          .execute()
      }
    })
    if (driver && target) await this.setDriverChange({ truckId: target.id, day: nextDay, driverId: driver.id })
    await this.refreshIssues()
    return { plate, driverMovedTo: driver && target ? ctx.fleet.plateOn(target, nextDay) : null }
  }

  /** Bring a withdrawn tractor back: its last plate is valid again (orders after the withdrawal match it). */
  async restoreTruck(truckId: number): Promise<{ plate: string }> {
    const ctx = await loadBoardContext(this.db)
    const truck = ctx.fleet.byId(truckId)
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    const last = retiredOn(truck)
    const latest = [...truck.plates].sort((a, b) => b.validFrom.localeCompare(a.validFrom))[0]
    if (last === null || !latest) throw new BoardError('NOT_RETIRED', 'To auto nie jest wycofane.')
    const clash = ctx.fleet.trucks.find(t => t.id !== truckId && t.plates.some(p => p.plate === latest.plate && p.validTo === null))
    if (clash) throw new BoardError('PLATE_TAKEN', `Numer ${latest.plate} ma teraz inne auto we flocie.`)
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('board_truck_plates').set({ valid_to: null }).where('id', '=', latest.id).execute()
      // The "no driver" entry made by the withdrawal goes away with it.
      await trx
        .deleteFrom('board_driver_changes')
        .where('truck_id', '=', truckId)
        .where('day', '=', addDays(last, 1))
        .where('driver_id', 'is', null)
        .execute()
    })
    await this.resolveNewTruckIssue(latest.plate, 'restored')
    await this.refreshIssues()
    return { plate: latest.plate }
  }

  /** "New tractor of a fleet carrier" asked about a plate that is now in the fleet — answered. */
  private async resolveNewTruckIssue(plate: string, resolution: string): Promise<void> {
    await this.db
      .updateTable('board_issues')
      .set({ status: 'resolved', resolution, resolved_by: this.actor(), updated_at: this.now() })
      .where('key', '=', `NEW_TRUCK:${plate}`)
      .where('status', '=', 'open')
      .execute()
  }

  /** The board's "today": the Polish date. */
  private today(): string {
    return warsawNow(this.now()).slice(0, 10)
  }

  /** Polish hour now ("HH:MM") — driver changes with an hour switch at it (28.10.2026). */
  private nowTime(): string {
    return warsawNow(this.now()).slice(11, 16)
  }

  async createTruck(input: { plate: string; validFrom: string; carrier?: string; driver?: string; phone?: string; trailerPlate?: string }) {
    const plate = normalizePlate(input.plate)
    if (!plate) throw new BoardError('BAD_PLATE', 'Podaj numer rejestracyjny ciągnika.')
    const clash = await this.db.selectFrom('board_truck_plates').select('id').where('plate', '=', plate).where('valid_to', 'is', null).executeTakeFirst()
    if (clash) throw new BoardError('PLATE_TAKEN', `Numer ${plate} jest już przypisany do auta we flocie.`)
    const max = await this.db.selectFrom('board_trucks').select(eb => eb.fn.max('sort_order').as('m')).executeTakeFirst()
    const truck = await this.db
      .insertInto('board_trucks')
      .values({
        carrier: input.carrier ?? '',
        trailer_plate: input.trailerPlate ? normalizePlate(input.trailerPlate) : null,
        sort_order: Number(max?.m ?? 0) + 1,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await this.db.insertInto('board_truck_plates').values({ truck_id: truck.id, plate, valid_from: input.validFrom, valid_to: null }).execute()
    await this.db.deleteFrom('board_ignored_plates').where('plate', '=', plate).execute()
    await this.resolveNewTruckIssue(plate, 'added')
    if (input.driver?.trim()) {
      const driverId = await this.findOrCreateDriver({ name: input.driver, phone: input.phone ?? '', carrier: input.carrier ?? '' })
      await this.setDriverChange({ truckId: truck.id, day: FROM_THE_BEGINNING, driverId })
    }
    return truck.id
  }

  async updateTruck(id: number, patch: { carrier?: string; trailerPlate?: string | null; notes?: string; active?: boolean; sortOrder?: number }) {
    const set: Record<string, unknown> = {}
    if (patch.carrier !== undefined) set['carrier'] = patch.carrier
    if (patch.trailerPlate !== undefined) set['trailer_plate'] = patch.trailerPlate ? normalizePlate(patch.trailerPlate) : null
    if (patch.notes !== undefined) set['notes'] = patch.notes
    if (patch.active !== undefined) set['active'] = patch.active ? 1 : 0
    if (patch.sortOrder !== undefined) set['sort_order'] = patch.sortOrder
    if (Object.keys(set).length === 0) return
    const res = await this.db.updateTable('board_trucks').set(set).where('id', '=', id).executeTakeFirst()
    if (Number(res.numUpdatedRows) === 0) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
  }

  /** New plate for an existing truck from a date; the previous plate ends the day before. */
  async addTruckPlate(truckId: number, rawPlate: string, validFrom: string) {
    const plate = normalizePlate(rawPlate)
    if (!plate) throw new BoardError('BAD_PLATE', 'Podaj numer rejestracyjny.')
    const truck = await this.db.selectFrom('board_trucks').select('id').where('id', '=', truckId).executeTakeFirst()
    if (!truck) throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    await this.db.transaction().execute(async trx => {
      await trx
        .updateTable('board_truck_plates')
        .set({ valid_to: addDays(validFrom, -1) })
        .where('truck_id', '=', truckId)
        .where('valid_to', 'is', null)
        .where('valid_from', '<', validFrom)
        .execute()
      await trx
        .insertInto('board_truck_plates')
        .values({ truck_id: truckId, plate, valid_from: validFrom, valid_to: null })
        .onConflict(oc => oc.columns(['plate', 'valid_from']).doUpdateSet({ truck_id: truckId, valid_to: null }))
        .execute()
      await trx.deleteFrom('board_ignored_plates').where('plate', '=', plate).execute()
    })
    await this.resolveNewTruckIssue(plate, `plate:${truckId}`)
    await this.refreshIssues()
  }

  async trailers() {
    const ctx = await loadBoardContext(this.db)
    const aliases = await this.db.selectFrom('board_trailer_aliases').selectAll().execute()
    const today = this.today()
    return ctx.trailers.all().map(t => {
      const fixed = ctx.fleet.trucks.find(tr => tr.trailerPlate === t.plate) ?? null
      return {
        ...t,
        aliases: aliases.filter(a => a.trailer_plate === t.plate && a.alias !== t.plate).map(a => a.alias),
        fixedTruckId: fixed?.id ?? null,
        fixedTruckPlate: fixed ? ctx.fleet.plateOn(fixed, today) : null,
      }
    })
  }

  /**
   * "Stały ciągnik" of a trailer (moved here from the tractor list, 08.10.2026): only for a carrier
   * with one set. null = the trailer rotates; a tractor keeps at most one fixed trailer.
   */
  async setTrailerFixedTruck(rawPlate: string, truckId: number | null) {
    const plate = normalizePlate(rawPlate)
    if (!(await this.db.selectFrom('board_trailers').select('plate').where('plate', '=', plate).executeTakeFirst())) {
      throw new BoardError('TRAILER_NOT_FOUND', `Naczepy ${plate} nie ma w bazie.`, 404)
    }
    if (truckId !== null && !(await this.db.selectFrom('board_trucks').select('id').where('id', '=', truckId).executeTakeFirst())) {
      throw new BoardError('TRUCK_NOT_FOUND', 'Nie ma takiego auta.', 404)
    }
    await this.db.transaction().execute(async trx => {
      await trx.updateTable('board_trucks').set({ trailer_plate: null }).where('trailer_plate', '=', plate).execute()
      if (truckId !== null) await trx.updateTable('board_trucks').set({ trailer_plate: plate }).where('id', '=', truckId).execute()
    })
  }

  /**
   * Add or change a trailer. `carrier`: owning carrier ('' = none); `activeTo`: last day in the
   * fleet (null = back in the fleet, undefined = unchanged; a new trailer starts in the fleet).
   */
  async upsertTrailer(input: {
    plate: string
    typePl?: string | undefined
    typeEn?: string | undefined
    notes?: string | undefined
    carrier?: string | undefined
    activeTo?: string | null | undefined
  }) {
    const plate = normalizePlate(input.plate)
    if (!plate) throw new BoardError('BAD_PLATE', 'Podaj numer naczepy.')
    if (input.activeTo && !/^\d{4}-\d{2}-\d{2}$/.test(input.activeTo)) throw new BoardError('BAD_DATE', 'Podaj datę w formacie RRRR-MM-DD.')
    const changes = {
      ...(input.typePl ? { type_pl: input.typePl } : {}),
      ...(input.typeEn ? { type_en: input.typeEn } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.carrier !== undefined ? { carrier: input.carrier.trim() } : {}),
      ...(input.activeTo !== undefined ? { active_to: input.activeTo } : {}),
    }
    const values = { plate, ...changes }
    const update = changes
    await this.db
      .insertInto('board_trailers')
      .values(values)
      .onConflict(oc => (Object.keys(update).length > 0 ? oc.column('plate').doUpdateSet(update) : oc.column('plate').doNothing()))
      .execute()
    await this.addTrailerAlias(plate, plate)
  }

  async addTrailerAlias(raw: string, trailerPlate: string) {
    const alias = normalizePlate(raw)
    if (!alias) return
    await this.db
      .insertInto('board_trailer_aliases')
      .values({ alias, trailer_plate: trailerPlate })
      .onConflict(oc => oc.column('alias').doUpdateSet({ trailer_plate: trailerPlate }))
      .execute()
  }

  async places() {
    const ctx = await loadBoardContext(this.db)
    const aliases = await this.db.selectFrom('board_place_aliases').selectAll().execute()
    return [...ctx.places.places.values()]
      .map(p => ({ ...p, aliases: aliases.filter(a => a.place_code === p.code).map(a => a.alias) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pl'))
  }

  async createPlace(input: { code?: string; name: string; country?: string; lat: number; lon: number }): Promise<string> {
    const name = input.name.trim()
    if (!name) throw new BoardError('BAD_PLACE', 'Podaj nazwę miejsca.')
    if (!Number.isFinite(input.lat) || !Number.isFinite(input.lon) || Math.abs(input.lat) > 90 || Math.abs(input.lon) > 180) {
      throw new BoardError('BAD_COORDS', 'Podaj poprawne współrzędne (szerokość i długość geograficzną).')
    }
    let code = (input.code ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    if (!code) code = aliasKey(name).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4).padEnd(4, 'X')
    if (/^[A-Z]{3}$/.test(code)) code = `${code}X` // 3 letters are reserved for real IATA codes
    let candidate = code
    for (let i = 2; await this.db.selectFrom('board_places').select('code').where('code', '=', candidate).executeTakeFirst(); i++) {
      candidate = `${code}${i}`
    }
    await this.db
      .insertInto('board_places')
      .values({ code: candidate, name, country: (input.country ?? '').toUpperCase(), lat: input.lat, lon: input.lon, kind: 'custom' })
      .execute()
    await this.addPlaceAlias(name, candidate)
    return candidate
  }

  async addPlaceAlias(raw: string, code: string) {
    const alias = aliasKey(raw)
    if (!alias) return
    await this.db
      .insertInto('board_place_aliases')
      .values({ alias, place_code: code })
      .onConflict(oc => oc.column('alias').doUpdateSet({ place_code: code }))
      .execute()
  }

  async setDistance(from: string, to: string, km: number, note: string | null) {
    if (!(km >= 0)) throw new BoardError('BAD_KM', 'Podaj liczbę kilometrów.')
    await this.distances.setManual(from.toUpperCase(), to.toUpperCase(), km, note)
  }

  async setThresholds(t: Partial<IssueThresholds>) {
    const entries: Array<[string, number | undefined]> = [
      ['board_margin_warn_pct', t.marginWarnPct],
      ['board_rev_per_km_min', t.revPerKmMin],
      ['board_rev_per_km_max', t.revPerKmMax],
    ]
    for (const [key, value] of entries) {
      if (value === undefined) continue
      await this.db
        .insertInto('config')
        .values({ key, value: String(value) })
        .onConflict(oc => oc.column('key').doUpdateSet({ value: String(value) }))
        .execute()
    }
    await this.refreshIssues()
  }
}

/** "1 773 €" (no decimals unless there are cents). */
function eurText(n: number): string {
  return `${n.toLocaleString('pl-PL', { maximumFractionDigits: 2 }).replace(/\u00a0/g, ' ')} €`
}

/** Optional hour of a day event or a driver change ("7:05" → "07:05"; empty = none). */
function eventTime(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || !raw.trim()) return null
  const t = normTime(raw)
  if (!t) throw new BoardError('BAD_TIME', 'Wpisz godzinę jako GG:MM, np. 14:00 — albo zostaw pole puste.')
  return t
}

/** Text for "Kopiuj" (sent to clients in English). */
function copyTextFor(plate: string, trailer: string | null, typeEn: string, driver: DriverRecord | null): string {
  return `Truck ${plate}, Trailer ${trailer ?? '—'} (${typeEn}), Driver: ${driver?.name ?? ''}${driver?.phone ? ` ${formatPhone(driver.phone)}` : ''}`
}

/** Driver(s) of a fleet leg; a manual correction ("driver" / "driver:1" = driver id) wins. */
function legDriversOf(o: ComputedOrder, l: ComputedLeg, ctx: BoardContext): LegDrivers {
  if (l.kind !== 'fleet' || l.truckId === null) return { drivers: [], text: '', manual: false }
  const ov = l.index === 0 ? (o.overrides['driver'] ?? o.overrides['driver:0']) : o.overrides[`driver:${l.index}`]
  const manual = ov ? Number(ov.value) : null
  return ctx.drivers.legDrivers(
    l.truckId,
    l.startDate,
    l.endDate,
    manual !== null && Number.isInteger(manual) && manual > 0 ? manual : null,
    l.startTime,
    l.endTime,
  )
}

/** Where a leg ends: its last stop ("Frankfurt"; the text from the export when the place is not known). */
function legEndPlace(l: ComputedLeg, ctx: BoardContext): string {
  const stop = l.stops[l.stops.length - 1]
  return stop ? (stop.code ? ctx.places.name(stop.code) : stop.raw) : '?'
}

/** Field of the "wolny od" correction of a leg (10.11.2026): leg 0 'free_at', leg 1 'free_at:1'. */
export function freeAtField(legIndex: number): 'free_at' | 'free_at:1' {
  return legIndex === 0 ? 'free_at' : 'free_at:1'
}

/** The leg still ends when it did when "wolny od" was typed (the end kept in app_value; a day without an hour compares the day). */
function freeAtBaseHolds(base: string | null, end: At): boolean {
  const b = parseAtValue(base)
  if (!b) return false
  return b.time === null ? b.date === end.date : formatAt(b) === formatAt(end)
}

/**
 * "Wolny od" of a leg (10.11.2026): the moment typed on the board while the leg still ends when it
 * did then; once the unloading (or the relay) moves — in the application or by a correction — the
 * default comes back: the leg's own end.
 */
export function freeAtOf(o: ComputedOrder, l: ComputedLeg): { date: string; time: string | null; corrected: OverrideInfo | null } {
  const ov = o.overrides[freeAtField(l.index)]
  const at = parseAtValue(ov?.value)
  if (ov && at && freeAtBaseHolds(ov.appValue, { date: l.endDate, time: l.endTime })) return { date: at.date, time: at.time, corrected: ov }
  return { date: l.endDate, time: l.endTime, corrected: null }
}

/** Sort key of a leg's end (a missing hour = the end of the day). */
function legEndKey(l: ComputedLeg): string {
  return `${l.endDate} ${l.endTime ?? '24:00'} ${l.orderNo}`
}

/** A "Pozycja auta" at or after the end of a leg (the same day: from the unloading hour on; no hour = counts). */
function positionAfterLeg(n: { day: string | null; time: string | null }, l: ComputedLeg): boolean {
  if (n.day === null) return false
  if (n.day !== l.endDate) return n.day > l.endDate
  return !n.time || !l.endTime || n.time >= l.endTime
}

/** "Warszawa → Budapeszt (przez Kraków)" */
function legTitle(l: ComputedLeg, ctx: BoardContext): string {
  const from = l.stops[0] ? (ctx.places.name(l.stops[0].code) === '?' ? l.stops[0].raw : ctx.places.name(l.stops[0].code)) : '?'
  const lastStop = l.stops[l.stops.length - 1]
  const to = lastStop ? (lastStop.code ? ctx.places.name(lastStop.code) : lastStop.raw) : '?'
  const middle = l.stops.slice(1, -1).map(st => (st.code ? ctx.places.name(st.code) : st.raw))
  const via = middle.length > 0 ? ` (przez ${middle.join(', ')})` : ''
  return `${from} → ${to}${via}`
}

function legMargin(o: ComputedOrder, l: ComputedLeg): number | null {
  return l.revAlloc !== null && l.amount !== null ? round2(l.revAlloc - l.amount - (l.index === 0 ? o.extraCost : 0)) : null
}

function whenFromInput(input: { allDay?: boolean | undefined; startDay?: string | undefined; startTime?: string | undefined; endDay?: string | undefined; endTime?: string | undefined }): ServiceWhen {
  const allDay = input.allDay === true
  return {
    allDay,
    startDay: input.startDay ?? '',
    startTime: allDay ? null : (input.startTime ?? null),
    endDay: input.endDay ?? input.startDay ?? '',
    endTime: allDay ? null : (input.endTime ?? null),
  }
}

const PHASE_ORDER: Record<string, number> = { required: 0, ongoing: 1, upcoming: 2, done: 3, cancelled: 4 }

/** Required first, then ongoing and upcoming (soonest first), then past ones (latest first). */
function serviceListOrder(a: ServiceDto, b: ServiceDto): number {
  const pa = PHASE_ORDER[a.phase] ?? 9
  const pb = PHASE_ORDER[b.phase] ?? 9
  if (pa !== pb) return pa - pb
  if (a.phase === 'required') return a.reportedAt.localeCompare(b.reportedAt)
  const ka = `${a.startDay ?? ''}T${a.startTime ?? ''}`
  const kb = `${b.startDay ?? ''}T${b.startTime ?? ''}`
  return pa <= 2 ? ka.localeCompare(kb) : kb.localeCompare(ka)
}

function cleanName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

/** Names compared without case, diacritics and extra spaces. */
function sameName(a: string, b: string): boolean {
  return aliasKey(a) === aliasKey(b)
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function fmtStamp(iso: string): string {
  return `${fmtDate(iso.slice(0, 10))}, ${iso.slice(11, 16)}`
}

function formatPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '')
  return digits.length === 9 ? `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}` : raw
}
