import type { ComputedLeg, ComputedOrder, Stop } from './compute.js'

/**
 * Orders of one week laid out for the Excel planner "Grafik podwykonawców" (07.12.2026).
 *
 * The planner is still the colleagues' working file. A macro in it (docs/grafik/Tablica.bas)
 * reads this feed from the office PC and writes the orders into the week sheet: one entry per
 * loading and per unloading, in the planner's own style —
 *
 *   load day:    "Kraków, Katowice - załadunek" | obrót | km | obrót podwykonawcy | zysk
 *   unload day:  "Budapeszt - rozładunek"
 *
 * Unloading and loading at the same place on the same day go into one entry, as typed by hand
 * (08.12.2026): "Frankfurt - rozładunek, załadunek" with the new order's money (key "<E key>+<S key>").
 *
 * Only orders: notes, pauses, positions and driver changes stay typed by hand. Cells the macro
 * wrote and somebody changed afterwards stay as they are (the macro's business, not the feed's).
 *
 * Feed (text/plain, UTF-8, tab-separated, one record per line):
 *
 *   GRAFIK  1
 *   WEEK    <monday YYYY-MM-DD>  <ISO week number>
 *   TRUCK   <truck id>  <plates, comma-separated — current first>
 *   EV      <truck id>  <day 0–6>  <key>  <order no>  <text>  <obrót>  <km>  <obrót podwykonawcy>  <prom>
 *   END     <number of EV lines>
 *
 * Numbers use a dot; empty = unknown. <km> is a number or a formula ("=1080+390": loaded + empty,
 * as typed in the planner). <prom> = ferry / extra cost taken off the profit ("=C4-E4-1180").
 * EV lines come in the order they go into a day (unloading before loading when hours are unknown).
 * END lets the macro tell a whole feed from a cut-off one (it only clears cells after a whole one).
 */

export interface GrafikEvent {
  truckId: number
  /** 0 = Monday … 6 = Sunday. */
  day: number
  /** "<order>|<leg>|S" (start: loading / taking over) or "|E" (end: unloading / handing over). */
  key: string
  orderNo: string
  text: string
  rev: number | null
  km: string
  cost: number | null
  ferry: number
  /** Sort within the day. */
  sort: string
  /** Plain unloading / loading at `place` (can be joined into one entry); null for anything else. */
  plain?: { kind: 'load' | 'unload'; place: string; suffix: string } | undefined
}

export interface GrafikTruckRef {
  id: number
  /** Current plate first, then the earlier ones (the planner's header may still show an old one). */
  plates: string[]
}

export interface GrafikFeedInput {
  weekStart: string
  weekNumber: number
  trucks: GrafikTruckRef[]
  legsByTruck: Map<number, Array<{ o: ComputedOrder; l: ComputedLeg }>>
  placeName: (stop: Stop) => string
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function dayIndex(weekStart: string, iso: string): number {
  return Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${weekStart}T00:00:00Z`)) / 86400000)
}

/** "Kraków, Katowice" — names of the stops, a repeated neighbour once. */
function names(stops: Stop[], placeName: (stop: Stop) => string): string {
  const out: string[] = []
  for (const stop of stops) {
    const name = placeName(stop)
    if (out[out.length - 1] !== name) out.push(name)
  }
  return out.join(', ')
}

function kmCell(l: ComputedLeg, noKm: boolean): string {
  if (noKm) return '0'
  const loaded = l.kmLoaded === null ? null : Math.round(l.kmLoaded)
  const empty = l.kmEmpty === null ? null : Math.round(l.kmEmpty)
  if (loaded === null && empty === null) return ''
  if (loaded !== null && empty !== null && empty > 0) return `=${loaded}+${empty}`
  return String((loaded ?? 0) + (empty ?? 0))
}

function clean(text: string): string {
  return text.replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
}

/** The legs of the week as planner entries, per truck, in the order they go into a day. */
export function grafikEvents(input: GrafikFeedInput): GrafikEvent[] {
  const { weekStart, placeName } = input
  const weekEnd = addDays(weekStart, 6)
  const inWeek = (iso: string) => iso >= weekStart && iso <= weekEnd
  const events: GrafikEvent[] = []

  for (const truck of input.trucks) {
    for (const { o, l } of input.legsByTruck.get(truck.id) ?? []) {
      // Not this truck's job (cancelled in the application or on the board, forwarding order
      // cancelled, excluded): nothing in the planner — and an entry written earlier goes away.
      if (o.excluded !== null || o.noCarrier) continue
      if (l.kind !== 'fleet' || l.truckId !== truck.id) continue

      const loads = l.stops.slice(0, l.loadCount)
      const unloads = l.stops.slice(l.stops.length - l.unloadCount)
      const other = o.legs.find(x => x.index !== l.index)
      const draft = o.draft ? ' (wstępne)' : ''
      const money = !o.draftNoMoney
      const rev = money ? l.revAlloc : null
      const cost = money ? l.amount : null
      const ferry = money && l.index === 0 ? o.extraCost : 0

      // Start: loading (or taking the trailer over at a PRZ swap) — the money goes here.
      if (inWeek(l.startDate)) {
        let text: string
        if (o.paidCancel) {
          const first = l.stops[0]
          const last = l.stops[l.stops.length - 1]
          text = `${first ? placeName(first) : '?'} - ${last ? placeName(last) : '?'} - anulacja płatna`
        } else if (l.coLoad && o.coLoad) {
          text = `${names(loads, placeName) || '?'} - doładunek do ${o.coLoad.of}`
        } else if (l.przRole === 'to') {
          const swap = l.stops[0]
          text = `${swap ? placeName(swap) : '?'} - przepinka od ${other?.plate ?? '?'}`
          if (loads.length > 0) text += `, ${names(loads, placeName)} - załadunek`
        } else {
          text = `${names(loads, placeName) || '?'} - załadunek`
        }
        events.push({
          truckId: truck.id,
          day: dayIndex(weekStart, l.startDate),
          key: `${o.orderNo}|${l.index}|S`,
          orderNo: o.orderNo,
          text: clean(text + draft),
          rev,
          km: kmCell(l, o.paidCancel !== null || l.coLoad),
          cost,
          ferry: ferry > 0 ? ferry : 0,
          // Within a day: unloadings of earlier orders, then loadings, then unloadings of orders
          // loaded the same day (11.12.2026: hours are time windows, not the order of work).
          sort: `1|${l.startTime ?? '99:99'}`,
          plain:
            !o.paidCancel && !(l.coLoad && o.coLoad) && l.przRole !== 'to' && loads.length > 0
              ? { kind: 'load', place: names(loads, placeName), suffix: draft }
              : undefined,
        })
      }

      // End: unloading (or handing the trailer over at a PRZ swap). None for a paid cancellation.
      if (inWeek(l.endDate) && !o.paidCancel) {
        let text: string
        if (l.przRole === 'from') {
          const swap = l.stops[l.stops.length - 1]
          const before = unloads.length > 0 ? `${names(unloads, placeName)} - rozładunek, ` : ''
          text = `${before}${swap ? placeName(swap) : '?'} - przepinka do ${other?.plate ?? '?'}`
        } else {
          text = `${names(unloads, placeName) || '?'} - rozładunek`
        }
        events.push({
          truckId: truck.id,
          day: dayIndex(weekStart, l.endDate),
          key: `${o.orderNo}|${l.index}|E`,
          orderNo: o.orderNo,
          text: clean(text + draft),
          rev: null,
          km: '',
          cost: null,
          ferry: 0,
          sort: `${l.startDate === l.endDate ? 2 : 0}|${l.endTime ?? '99:99'}`,
          plain: l.przRole !== 'from' && unloads.length > 0 ? { kind: 'unload', place: names(unloads, placeName), suffix: draft } : undefined,
        })
      }
    }
  }

  events.sort((a, b) => a.truckId - b.truckId || a.day - b.day || a.sort.localeCompare(b.sort) || a.key.localeCompare(b.key))
  return joinSamePlace(events)
}

/**
 * "Frankfurt - rozładunek" + "Frankfurt - załadunek" on the same truck and day → one entry
 * "Frankfurt - rozładunek, załadunek" (the planner's own style; also leaves the day's second row
 * free). The loading's money and order; the entry sits where the unloading was.
 */
function joinSamePlace(events: GrafikEvent[]): GrafikEvent[] {
  // Pair each plain unloading with a plain loading at the same place, truck and day.
  const partner = new Map<GrafikEvent, GrafikEvent>()
  for (const e of events) {
    if (e.plain?.kind !== 'unload') continue
    const load = events.find(
      x =>
        !partner.has(x) &&
        x.truckId === e.truckId &&
        x.day === e.day &&
        x.plain?.kind === 'load' &&
        x.plain.place === e.plain!.place &&
        x.plain.suffix === e.plain!.suffix,
    )
    if (load) {
      partner.set(e, load)
      partner.set(load, e)
    }
  }
  const out: GrafikEvent[] = []
  const done = new Set<GrafikEvent>()
  for (const e of events) {
    if (done.has(e)) continue
    const other = partner.get(e)
    if (other === undefined) {
      out.push(e)
      continue
    }
    done.add(other)
    const [unload, load] = e.plain!.kind === 'unload' ? [e, other] : [other, e]
    out.push({
      ...load,
      key: `${unload.key}+${load.key}`,
      // Both orders: an entry edited by hand freezes both in the planner macro.
      orderNo: unload.orderNo === load.orderNo ? load.orderNo : `${unload.orderNo},${load.orderNo}`,
      text: clean(`${unload.plain!.place} - rozładunek, załadunek${load.plain!.suffix}`),
      sort: e.sort,
      plain: undefined,
    })
  }
  return out
}

function num(n: number | null): string {
  return n === null ? '' : String(Math.round(n * 100) / 100)
}

/** The feed as text (see the header comment). */
export function grafikFeed(input: GrafikFeedInput): string {
  const events = grafikEvents(input)
  const lines = ['GRAFIK\t1', `WEEK\t${input.weekStart}\t${input.weekNumber}`]
  for (const t of input.trucks) lines.push(`TRUCK\t${t.id}\t${t.plates.join(',')}`)
  for (const e of events) {
    lines.push(['EV', e.truckId, e.day, e.key, e.orderNo, e.text, num(e.rev), e.km, num(e.cost), e.ferry > 0 ? num(e.ferry) : ''].join('\t'))
  }
  lines.push(`END\t${events.length}`)
  return lines.join('\r\n') + '\r\n'
}
