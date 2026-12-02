import type { Migration } from 'kysely/migration'
import * as m0001 from './0001_initial_schema.js'
import * as m0002 from './0002_toll_vehicle_profile.js'
import * as m0003 from './0003_km_override_audit.js'
import * as m0004 from './0004_users_and_sessions.js'
import * as m0005 from './0005_toll_system_rules.js'
import * as m0006 from './0006_route_polyline.js'
import * as m0007 from './0007_editable_month_days.js'
import * as m0008 from './0008_route_waypoints.js'
import * as m0009 from './0009_board.js'
import * as m0010 from './0010_trailer_carrier.js'
import * as m0011 from './0011_board_services.js'
import * as m0012 from './0012_board_drivers.js'
import * as m0013 from './0013_board_hours_drafts.js'
import * as m0014 from './0014_board_partial_imports.js'
import * as m0015 from './0015_toll_checks.js'
import * as m0016 from './0016_board_event_hours.js'
import * as m0017 from './0017_board_place_short_names.js'
import * as m0018 from './0018_toll_vat.js'
import * as m0019 from './0019_ferry_connections.js'

/**
 * In-code migration registry (instead of FileMigrationProvider) so migrations
 * run identically under tsx CLIs, vitest, and the compiled server — no
 * filesystem/loader coupling. Keys are ordered lexicographically by Kysely.
 */
export const migrations: Record<string, Migration> = {
  '0001_initial_schema': m0001,
  '0002_toll_vehicle_profile': m0002,
  '0003_km_override_audit': m0003,
  '0004_users_and_sessions': m0004,
  '0005_toll_system_rules': m0005,
  '0006_route_polyline': m0006,
  '0007_editable_month_days': m0007,
  '0008_route_waypoints': m0008,
  '0009_board': m0009,
  '0010_trailer_carrier': m0010,
  '0011_board_services': m0011,
  '0012_board_drivers': m0012,
  '0013_board_hours_drafts': m0013,
  '0014_board_partial_imports': m0014,
  '0015_toll_checks': m0015,
  '0016_board_event_hours': m0016,
  '0017_board_place_short_names': m0017,
  '0018_toll_vat': m0018,
  '0019_ferry_connections': m0019,
}
