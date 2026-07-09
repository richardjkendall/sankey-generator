#!/usr/bin/env node
/*
 * nem-to-dot — build a live NEM energy-flow graph for the Sankey Diagram Creator.
 *
 * Pulls the current NEM snapshot (generation by fuel per region + operational
 * demand per region) from the OpenElectricity API, works out every
 * interconnector's flow and direction, and prints a DOT graph you paste
 * straight into the tool's editor.
 *
 * Usage:
 *   OPENELECTRICITY_API_KEY=oe_... node nem-to-dot.mjs      # live snapshot -> DOT on stdout
 *   node nem-to-dot.mjs --demo                              # baked fixture -> DOT (no key/network)
 *   node nem-to-dot.mjs --demo --snapshot                   # also print the normalised snapshot to stderr
 *
 * Get a free API key at https://platform.openelectricity.org.au (Account -> API Keys).
 * In the tool, set Unit Prefix = (empty) and Unit Suffix = " MW".
 */

// ---------------------------------------------------------------------------
// NEM topology. The regions form a TREE:
//    QLD --- NSW --- VIC --- SA
//                     |
//                    TAS
// Cutting any corridor splits the network in two, so the flow across it equals
// the net export of either side. Per-region net interchange therefore fixes
// every corridor's flow AND direction — no per-interconnector telemetry needed.
// ---------------------------------------------------------------------------
const REGIONS = ['QLD', 'NSW', 'VIC', 'SA', 'TAS']
const ADJ = { QLD: ['NSW'], NSW: ['QLD', 'VIC'], VIC: ['NSW', 'SA', 'TAS'], SA: ['VIC'], TAS: ['VIC'] }
const CORRIDORS = [
  { id: 'QN', a: 'QLD', b: 'NSW', name: 'QLD–NSW (QNI + Terranora)' },
  { id: 'NV', a: 'NSW', b: 'VIC', name: 'NSW–VIC' },
  { id: 'SV', a: 'SA', b: 'VIC', name: 'SA–VIC (Heywood + Murraylink)' },
  { id: 'VT', a: 'VIC', b: 'TAS', name: 'VIC–TAS (Basslink)' },
]

// AEMO region ids -> short names
const REGION_OF = { QLD1: 'QLD', NSW1: 'NSW', VIC1: 'VIC', SA1: 'SA', TAS1: 'TAS' }

// OpenElectricity fueltech code -> display bucket. `null` = a load or a series
// we compute ourselves (imports/exports), so it is skipped as a source.
// Codes are OpenElectricity UnitFueltechType values (secondaryGrouping: fueltech).
const FUEL_BUCKET = {
  coal_black: 'Black Coal',
  coal_brown: 'Brown Coal',
  gas_ccgt: 'Gas', gas_ocgt: 'Gas', gas_steam: 'Gas', gas_recip: 'Gas', gas_wcmg: 'Gas',
  distillate: 'Distillate',
  hydro: 'Hydro', hydro_and_storage: 'Hydro',
  wind: 'Wind', wind_offshore: 'Wind',
  solar_utility: 'Solar (utility)', solar_thermal: 'Solar (utility)', solar: 'Solar (utility)',
  solar_rooftop: 'Rooftop Solar',
  bioenergy_biomass: 'Bioenergy', bioenergy_biogas: 'Bioenergy',
  battery: 'Battery', battery_discharging: 'Battery', aggregator_vpp: 'Battery',
  nuclear: 'Other', other: 'Other',
  // loads / self-computed — never a generation source, so skipped:
  battery_charging: null, pumps: null, aggregator_dr: null,
  imports: null, exports: null, interconnector: null,
}
// left-to-right order of source rows in the diagram (unknown codes fall to 'Other')
const SOURCE_ORDER = ['Black Coal', 'Brown Coal', 'Gas', 'Distillate', 'Hydro', 'Wind', 'Solar (utility)', 'Rooftop Solar', 'Bioenergy', 'Battery', 'Other']

// ---------------------------------------------------------------------------
// Pure core (unit-testable, no network)
// ---------------------------------------------------------------------------

// Sum net_export over the component on `a`'s side when edge (a,b) is cut.
function subtreeNetExport(a, b, netExport) {
  let total = 0
  const seen = new Set([b])
  const stack = [a]
  while (stack.length) {
    const n = stack.pop()
    if (seen.has(n)) continue
    seen.add(n)
    total += netExport[n]
    for (const m of ADJ[n]) if (!seen.has(m)) stack.push(m)
  }
  return total
}

// Directed flow per corridor: { id, name, from, to, mw >= 0 }.
export function corridorFlows(netExport) {
  return CORRIDORS.map(c => {
    const f = subtreeNetExport(c.a, c.b, netExport)
    return f >= 0
      ? { id: c.id, name: c.name, from: c.a, to: c.b, mw: f }
      : { id: c.id, name: c.name, from: c.b, to: c.a, mw: -f }
  })
}

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')

/*
 * snapshot shape:
 * {
 *   time: "2026-07-09T04:35:00+10:00",
 *   regions: {
 *     QLD: { sources: { "Black Coal": 3800, "Rooftop Solar": 1900, ... }, demandOp: 5500 },
 *     ...
 *   }
 * }
 * `sources` includes rooftop; `demandOp` is operational (grid) demand.
 */
export function snapshotToDot(snapshot, { round = true } = {}) {
  const r = n => (round ? Math.round(n) : n)
  const regions = REGIONS.filter(x => snapshot.regions[x])

  // Per-region derived quantities on a physically-consistent grid basis:
  //   rooftop nets out of both generation and demand, so it must be excluded
  //   from net interchange but still shown as a source into local consumption.
  const der = {}
  for (const reg of regions) {
    const src = snapshot.regions[reg].sources || {}
    const totalGen = Object.values(src).reduce((a, b) => a + b, 0)
    const rooftop = src['Rooftop Solar'] || 0
    const demandOp = snapshot.regions[reg].demandOp || 0
    const gridGen = totalGen - rooftop
    der[reg] = { src, totalGen, rooftop, demandOp, netExport: gridGen - demandOp }
  }

  const netExport = Object.fromEntries(regions.map(reg => [reg, der[reg].netExport]))
  const flows = corridorFlows(netExport).filter(f => regions.includes(f.from) && regions.includes(f.to))

  // exports/imports per region from the corridor flows
  const out = Object.fromEntries(regions.map(reg => [reg, 0]))
  const inc = Object.fromEntries(regions.map(reg => [reg, 0]))
  for (const f of flows) { out[f.from] += f.mw; inc[f.to] += f.mw }

  // national source totals (for the first column)
  const sourceTotals = {}
  for (const reg of regions)
    for (const [label, mw] of Object.entries(der[reg].src))
      sourceTotals[label] = (sourceTotals[label] || 0) + mw
  const sourceLabels = SOURCE_ORDER.filter(l => sourceTotals[l] > 0)

  // ---- assemble DOT ----
  const L = []
  L.push('graph nem {')
  L.push('  subgraph sources {')
  L.push('    label = "Sources (fuel)";')
  for (const label of sourceLabels) L.push(`    s_${slug(label)} [label="${label}"];`)
  L.push('  }')
  L.push('')
  L.push('  subgraph states {')
  L.push('    label = "Generation by state";')
  for (const reg of regions) L.push(`    g${reg} [label="${reg}"];`)
  L.push('  }')
  L.push('')
  L.push('  subgraph interconnectors {')
  L.push('    label = "Interconnectors";')
  for (const f of flows) if (r(f.mw) > 0) L.push(`    i${f.id} [label="${f.from} to ${f.to}"];`)
  L.push('  }')
  L.push('')
  L.push('  subgraph consumption {')
  L.push('    label = "Consumption (demand)";')
  for (const reg of regions) L.push(`    d${reg} [label="${reg} demand"];`)
  L.push('  }')
  L.push('')

  const edge = (from, to, mw) => { if (r(mw) > 0) L.push(`  ${from} -- ${to} [weight=${r(mw)}];`) }

  L.push('  // fuel -> state generation (MW)')
  for (const label of sourceLabels)
    for (const reg of regions) edge(`s_${slug(label)}`, `g${reg}`, der[reg].src[label] || 0)
  L.push('')
  L.push('  // generation kept in-state (own consumption)')
  for (const reg of regions) edge(`g${reg}`, `d${reg}`, der[reg].totalGen - out[reg])
  L.push('')
  L.push('  // generation exported onto an interconnector')
  for (const f of flows) edge(`g${f.from}`, `i${f.id}`, f.mw)
  L.push('')
  L.push('  // interconnector delivered into the importing state')
  for (const f of flows) edge(`i${f.id}`, `d${f.to}`, f.mw)
  L.push('}')
  return L.join('\n')
}

// ---------------------------------------------------------------------------
// Live fetch (OpenElectricity SDK). Isolated so the rest stays testable.
// If the API response shape ever drifts, this is the only function to adjust.
// ---------------------------------------------------------------------------

// Pull the most recent NON-NULL value out of a timeseries result. The newest
// interval is frequently still null (not yet finalised), so scan backwards.
function latestValue(result) {
  const data = result?.data || result?.values || []
  for (let i = data.length - 1; i >= 0; i--) {
    const pt = data[i]
    const v = Array.isArray(pt) ? pt[1] : (pt?.value ?? pt?.[1])
    if (v != null && Number.isFinite(Number(v))) return Number(v)
  }
  return 0
}

// response.data -> [ series ] ; series.results -> [ { columns, data } ]
function eachSeries(response, pick) {
  for (const series of response?.data || []) {
    for (const res of series?.results || []) {
      const cols = res.columns || res.groupings || {}
      const region = REGION_OF[cols.network_region] || REGION_OF[cols.region]
      if (!region) continue
      pick(region, cols, latestValue(res))
    }
  }
}

// Turn the two raw API responses into a normalised snapshot. Pure — no network,
// so it can be tested with synthetic payloads.
export function buildSnapshot(powerResponse, demandResponse, timeIso) {
  const regions = {}
  for (const reg of REGIONS) regions[reg] = { sources: {}, demandOp: 0 }

  eachSeries(powerResponse, (region, cols, mw) => {
    if (mw <= 0) return                                  // ignore loads / no output
    const code = cols.fueltech || cols.fueltech_group || cols.fueltech_id
    const bucket = code in FUEL_BUCKET ? FUEL_BUCKET[code] : 'Other'
    if (!bucket) return                                  // explicit load code -> skip
    regions[region].sources[bucket] = (regions[region].sources[bucket] || 0) + mw
  })
  eachSeries(demandResponse, (region, _cols, mw) => {
    regions[region].demandOp = mw
  })

  return { time: timeIso, regions }
}

async function fetchLive() {
  if (!process.env.OPENELECTRICITY_API_KEY)
    throw new Error('OPENELECTRICITY_API_KEY is not set. Get a free key at https://platform.openelectricity.org.au')

  let OpenElectricityClient
  try {
    ({ OpenElectricityClient } = await import('openelectricity'))
  } catch {
    throw new Error("The 'openelectricity' package is not installed. Run: cd scripts/nem-to-dot && npm install")
  }
  const client = new OpenElectricityClient()

  // The NEM runs on fixed AEST (UTC+10, no daylight saving), and the API expects
  // network-local timestamps. Request the last few hours in AEST and take the
  // most recent finalised interval per series.
  const AEST_OFFSET_MS = 10 * 60 * 60 * 1000
  const nowAest = new Date(Date.now() + AEST_OFFSET_MS)
  const fmt = d => d.toISOString().slice(0, 19)                       // wall-clock string, no offset
  const window = {
    interval: '5m',
    dateStart: fmt(new Date(nowAest.getTime() - 3 * 60 * 60 * 1000)), // 3h back
    dateEnd: fmt(new Date(nowAest.getTime() + 15 * 60 * 1000)),       // slightly ahead to include the current interval
    primaryGrouping: 'network_region',
  }

  // NOTE: 0.9.x uses `secondaryGrouping` (singular, an array), not `secondaryGroupings`.
  const power = await client.getNetworkData('NEM', ['power'], { ...window, secondaryGrouping: ['fueltech'] })
  const demand = await client.getMarket('NEM', ['demand'], { ...window })

  return buildSnapshot(power.response, demand.response, new Date().toISOString())
}

// ---------------------------------------------------------------------------
// Demo fixture — a plausible sunny weekday midday, no key/network required.
// ---------------------------------------------------------------------------
const DEMO = {
  time: '2026-07-09T12:30:00+10:00',
  regions: {
    QLD: { demandOp: 5500, sources: { 'Black Coal': 3800, Gas: 500, Hydro: 120, Wind: 300, 'Solar (utility)': 1300, 'Rooftop Solar': 1900, Battery: 80 } },
    NSW: { demandOp: 8300, sources: { 'Black Coal': 5200, Gas: 150, Hydro: 350, Wind: 700, 'Solar (utility)': 900, 'Rooftop Solar': 2100, Battery: 100 } },
    VIC: { demandOp: 4350, sources: { 'Brown Coal': 3200, Gas: 80, Hydro: 220, Wind: 800, 'Solar (utility)': 300, 'Rooftop Solar': 550, Battery: 50 } },
    SA: { demandOp: 1300, sources: { Gas: 250, Wind: 900, 'Solar (utility)': 350, 'Rooftop Solar': 500 } },
    TAS: { demandOp: 1300, sources: { Hydro: 950, Wind: 150 } },
  },
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function main() {
  const argv = process.argv.slice(2)
  const demo = argv.includes('--demo')
  const showSnapshot = argv.includes('--snapshot')
  try {
    const snapshot = demo ? DEMO : await fetchLive()
    if (showSnapshot) console.error(JSON.stringify(snapshot, null, 2))
    console.error(`# NEM snapshot @ ${snapshot.time}${demo ? ' (demo fixture)' : ''}`)
    console.log(snapshotToDot(snapshot))
  } catch (err) {
    console.error('Error:', err.message)
    process.exit(1)
  }
}

// run as CLI, but allow importing the pure functions for tests
if (import.meta.url === `file://${process.argv[1]}`) main()
