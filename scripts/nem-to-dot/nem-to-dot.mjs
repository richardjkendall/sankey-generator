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
  battery_discharging: 'Battery', aggregator_vpp: 'Battery',
  nuclear: 'Other', other: 'Other',
  // loads / nets / self-computed — never a generation source, so skipped.
  // `battery` is the NET (charge+discharge); we count only battery_discharging
  // to avoid double-counting where the net is positive.
  battery: null, battery_charging: null, pumps: null, aggregator_dr: null,
  imports: null, exports: null, interconnector: null,
}
// left-to-right order of source rows in the diagram (unknown codes fall to 'Other')
const SOURCE_ORDER = ['Black Coal', 'Brown Coal', 'Gas', 'Distillate', 'Hydro', 'Wind', 'Solar (utility)', 'Rooftop Solar', 'Bioenergy', 'Battery', 'Other']

// Grid LOADS captured from the fueltech feed (measured, not generation sources).
const LOAD_BUCKET = { battery_charging: 'Battery charging', pumps: 'Pumped hydro' }

// End-use split of the remaining (non-storage) consumption. These sector shares
// are INDICATIVE annual NEM figures (2024: industrial ~32%, residential ~28%,
// commercial ~26%, other ~14%) applied as a flat estimate — real-time sectoral
// demand is not published, so these rows are labelled "(est.)".
const SECTOR_SHARES = { Residential: 0.28, Commercial: 0.26, Industrial: 0.32, Other: 0.14 }
// left-to-right order of end-use rows
const END_USE_ORDER = ['Battery charging', 'Pumped hydro', 'Residential (est.)', 'Commercial (est.)', 'Industrial (est.)', 'Other (est.)']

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
// Approximate nominal corridor transfer limits (MW), for sanity warnings only.
// SA–VIC = Heywood + Murraylink; QLD–NSW = QNI + Terranora; VIC–TAS = Basslink.
export const CORRIDOR_CAP = { QN: 1500, NV: 1900, SV: 870, VT: 500 }

// Derive per-region quantities and corridor flows from a snapshot. Pure.
export function analyse(snapshot) {
  const regions = REGIONS.filter(x => snapshot.regions[x])

  // Per-region derived quantities on a physically-consistent grid basis:
  //   rooftop nets out of both generation and demand, so it must be excluded
  //   from net interchange but still shown as a source into local consumption.
  const der = {}
  for (const reg of regions) {
    const r = snapshot.regions[reg]
    const src = r.sources || {}
    const totalGen = Object.values(src).reduce((a, b) => a + b, 0)
    const rooftop = src['Rooftop Solar'] || 0
    const demandOp = r.demandOp || 0
    const gridGen = totalGen - rooftop
    // Prefer measured interconnector flow; fall back to gen−demand (used by the
    // demo fixture, which has no flow data but is internally consistent).
    const netExport = r.netInterchange != null ? r.netInterchange : gridGen - demandOp
    der[reg] = { src, totalGen, rooftop, demandOp, gridGen, netExport }
  }

  const netExport = Object.fromEntries(regions.map(reg => [reg, der[reg].netExport]))
  const flows = corridorFlows(netExport).filter(f => regions.includes(f.from) && regions.includes(f.to))

  const out = Object.fromEntries(regions.map(reg => [reg, 0]))
  const inc = Object.fromEntries(regions.map(reg => [reg, 0]))
  for (const f of flows) { out[f.from] += f.mw; inc[f.to] += f.mw }

  // consumption served in each region = generation kept in-region + imports,
  // then split into end uses: measured storage loads (battery charging, pumping)
  // plus an estimated sector split of the remainder.
  for (const reg of regions) {
    const C = der[reg].totalGen - out[reg] + inc[reg]
    der[reg].consumption = C
    const loads = snapshot.regions[reg].loads || {}
    let bc = loads['Battery charging'] || 0
    let ph = loads['Pumped hydro'] || 0
    if (bc + ph > C && bc + ph > 0) { const k = C / (bc + ph); bc *= k; ph *= k } // clamp to consumption
    const consumer = Math.max(0, C - bc - ph)
    der[reg].endUse = {
      'Battery charging': bc,
      'Pumped hydro': ph,
      'Residential (est.)': consumer * SECTOR_SHARES.Residential,
      'Commercial (est.)': consumer * SECTOR_SHARES.Commercial,
      'Industrial (est.)': consumer * SECTOR_SHARES.Industrial,
      'Other (est.)': consumer * SECTOR_SHARES.Other,
    }
  }

  const sourceTotals = {}
  for (const reg of regions)
    for (const [label, mw] of Object.entries(der[reg].src))
      sourceTotals[label] = (sourceTotals[label] || 0) + mw

  // Net interchange should sum to ~0; a large residual means the flow data is
  // missing/misread (it gets silently absorbed at the VIC hub).
  const imbalance = regions.reduce((s, reg) => s + der[reg].netExport, 0)
  return { regions, der, netExport, flows, out, inc, sourceTotals, imbalance }
}

export function snapshotToDot(snapshot, { round = true } = {}) {
  const r = n => (round ? Math.round(n) : n)
  const { regions, der, flows, out, sourceTotals } = analyse(snapshot)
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

  // national totals per end-use category (only render categories that occur)
  const endUseTotals = {}
  for (const reg of regions)
    for (const [label, mw] of Object.entries(der[reg].endUse))
      endUseTotals[label] = (endUseTotals[label] || 0) + mw
  const endUseLabels = END_USE_ORDER.filter(l => r(endUseTotals[l] || 0) > 0)

  L.push('  subgraph enduse {')
  L.push('    label = "End use";')
  for (const label of endUseLabels) L.push(`    e_${slug(label)} [label="${label}"];`)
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
  L.push('')
  L.push('  // state consumption -> end use (battery charging & pumping measured; sectors estimated)')
  for (const reg of regions)
    for (const label of endUseLabels) edge(`d${reg}`, `e_${slug(label)}`, der[reg].endUse[label] || 0)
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

// response.data -> [ series (per metric) ] ; series.results -> [ { columns, data } ]
// pick receives (region, columns, latestValue, metric).
function eachSeries(response, pick) {
  for (const series of response?.data || []) {
    const metric = series?.metric
    for (const res of series?.results || []) {
      const cols = res.columns || res.groupings || {}
      const region = REGION_OF[cols.network_region] || REGION_OF[cols.region]
      if (!region) continue
      pick(region, cols, latestValue(res), metric)
    }
  }
}

// Turn the raw API responses into a normalised snapshot. Pure — no network, so
// it can be tested with synthetic payloads. `flowResponse` carries the measured
// interconnector flow (flow_imports/flow_exports per region); `demandResponse`
// is kept only as a diagnostic cross-check.
export function buildSnapshot(powerResponse, flowResponse, demandResponse, timeIso) {
  const regions = {}
  for (const reg of REGIONS) regions[reg] = { sources: {}, loads: {}, imports: 0, exports: 0, demandOp: 0 }

  eachSeries(powerResponse, (region, cols, mw) => {
    const code = cols.fueltech || cols.fueltech_group || cols.fueltech_id
    if (code in LOAD_BUCKET) {                            // measured grid load (charging/pumping)
      if (mw > 0) regions[region].loads[LOAD_BUCKET[code]] = (regions[region].loads[LOAD_BUCKET[code]] || 0) + mw
      return
    }
    if (mw <= 0) return                                  // no output / net series
    const bucket = code in FUEL_BUCKET ? FUEL_BUCKET[code] : 'Other'
    if (!bucket) return                                  // explicit net code -> skip
    regions[region].sources[bucket] = (regions[region].sources[bucket] || 0) + mw
  })

  eachSeries(flowResponse, (region, _cols, mw, metric) => {
    if (metric === 'flow_imports') regions[region].imports = Math.abs(mw)
    else if (metric === 'flow_exports') regions[region].exports = Math.abs(mw)
  })

  eachSeries(demandResponse, (region, _cols, mw) => {
    regions[region].demandOp = mw
  })

  // Measured net interchange (positive = net exporter). This — not gen−demand —
  // is what drives the interconnector layer, so battery charging and losses
  // (which make gen exceed demand) can't inflate the corridor flows.
  for (const reg of REGIONS)
    regions[reg].netInterchange = regions[reg].exports - regions[reg].imports

  return { time: timeIso, regions }
}

// Dump the raw API series so we can see exactly what the feed returned per
// region (used by --debug to diagnose implausible values).
function dumpRaw(powerResponse, flowResponse, demandResponse) {
  console.error('\n--- raw generation by region/fueltech (latest MW) ---')
  const byRegion = {}
  eachSeries(powerResponse, (region, cols, mw) => {
    const code = cols.fueltech || cols.fueltech_group || '?'
    ;(byRegion[region] ||= []).push(`${code}=${Math.round(mw)}`)
  })
  for (const reg of REGIONS) if (byRegion[reg]) console.error(`  ${reg}: ${byRegion[reg].join(', ')}`)

  console.error('\n--- raw flow imports/exports per region (latest MW) ---')
  const flow = {}
  eachSeries(flowResponse, (region, _cols, mw, metric) => {
    ;(flow[region] ||= {})[metric] = Math.round(mw)
  })
  for (const reg of REGIONS) if (flow[reg]) console.error(`  ${reg}: ${JSON.stringify(flow[reg])}`)

  console.error('')
}

async function fetchLive({ debug = false } = {}) {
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
  // Measured interconnector flow + demand (for a diagnostic cross-check).
  const flow = await client.getMarket('NEM', ['flow_imports', 'flow_exports'], { ...window })
  const demand = await client.getMarket('NEM', ['demand'], { ...window })

  if (debug) dumpRaw(power.response, flow.response, demand.response)
  return buildSnapshot(power.response, flow.response, demand.response, new Date().toISOString())
}

// Per-region summary + physical sanity checks, printed to stderr.
function printDiagnostics(snapshot) {
  const { regions, der, flows, imbalance } = analyse(snapshot)
  const pad = (s, n) => String(s).padStart(n)
  console.error('\n  region     gen   net export   consumption   reported demand')
  for (const reg of regions) {
    const d = der[reg]
    const sign = d.netExport >= 0 ? '+' : ''
    console.error(
      `  ${reg.padEnd(5)} ${pad(Math.round(d.totalGen), 6)} ${pad(sign + Math.round(d.netExport), 12)} ${pad(Math.round(d.consumption), 13)} ${pad(Math.round(d.demandOp), 17)}`,
    )
  }
  console.error('\n  corridor flows:')
  for (const f of flows) {
    const cap = CORRIDOR_CAP[f.id]
    const warn = cap && f.mw > cap ? `  ⚠ exceeds ~${cap} MW nominal limit` : ''
    console.error(`    ${f.from} → ${f.to}: ${Math.round(f.mw)} MW${warn}`)
  }
  if (Math.abs(imbalance) > 100)
    console.error(`\n  ⚠ net interchange sums to ${Math.round(imbalance)} MW (should be ~0): flow data looks missing or misread.`)

  // Detect a silent flow-metric failure: measured flow fields present but all zero.
  const hasFlowFields = regions.some(reg => snapshot.regions[reg].imports != null)
  const totalFlow = regions.reduce((s, reg) => s + (snapshot.regions[reg].imports || 0) + (snapshot.regions[reg].exports || 0), 0)
  if (hasFlowFields && totalFlow === 0)
    console.error('  ⚠ no interconnector flow returned (flow_imports/flow_exports empty): regions shown as islanded. Re-run with --debug to inspect.')
  console.error('')
}

// ---------------------------------------------------------------------------
// Demo fixture — a plausible sunny weekday midday, no key/network required.
// ---------------------------------------------------------------------------
const DEMO = {
  time: '2026-07-09T12:30:00+10:00',
  regions: {
    QLD: { demandOp: 5500, sources: { 'Black Coal': 3800, Gas: 500, Hydro: 120, Wind: 300, 'Solar (utility)': 1300, 'Rooftop Solar': 1900, Battery: 80 }, loads: { 'Battery charging': 400, 'Pumped hydro': 200 } },
    NSW: { demandOp: 8300, sources: { 'Black Coal': 5200, Gas: 150, Hydro: 350, Wind: 700, 'Solar (utility)': 900, 'Rooftop Solar': 2100, Battery: 100 }, loads: { 'Battery charging': 300 } },
    VIC: { demandOp: 4350, sources: { 'Brown Coal': 3200, Gas: 80, Hydro: 220, Wind: 800, 'Solar (utility)': 300, 'Rooftop Solar': 550, Battery: 50 }, loads: { 'Pumped hydro': 150 } },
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
  const debug = argv.includes('--debug')
  try {
    const snapshot = demo ? DEMO : await fetchLive({ debug })
    if (showSnapshot) console.error(JSON.stringify(snapshot, null, 2))
    console.error(`# NEM snapshot @ ${snapshot.time}${demo ? ' (demo fixture)' : ''}`)
    printDiagnostics(snapshot)                       // per-region table + sanity checks
    console.log(snapshotToDot(snapshot))
  } catch (err) {
    console.error('Error:', err.message)
    process.exit(1)
  }
}

// run as CLI, but allow importing the pure functions for tests
if (import.meta.url === `file://${process.argv[1]}`) main()
