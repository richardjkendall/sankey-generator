// Tests for the pure core of nem-to-dot: corridor decomposition, snapshot
// normalisation from a synthetic API payload, and DOT node balance.
// Run: node test.mjs   (uses the repo's dotparser-normalized to check the DOT parses)
import assert from 'node:assert/strict'
import { parse } from 'dotparser-normalized'
import { corridorFlows, buildSnapshot, snapshotToDot, analyse } from './nem-to-dot.mjs'

let passed = 0
const ok = (name) => { console.log('  ok -', name); passed++ }

// --- 1. corridor decomposition round-trips net exports ---
{
  const netExport = { QLD: 600, NSW: -900, VIC: 300, SA: 200, TAS: -200 }
  const flows = corridorFlows(netExport)
  const recon = { QLD: 0, NSW: 0, VIC: 0, SA: 0, TAS: 0 }
  for (const f of flows) { recon[f.from] += f.mw; recon[f.to] -= f.mw }
  assert.deepEqual(recon, netExport)
  assert.equal(flows.find(f => f.id === 'QN').to, 'NSW')      // QLD exports to NSW
  assert.equal(flows.find(f => f.id === 'VT').to, 'TAS')      // VIC exports to TAS (Basslink south)
  ok('corridorFlows reconstructs net exports and directions')
}

// --- 2. buildSnapshot from a synthetic API payload ---
// Helpers to mimic the OpenElectricity ITimeSeriesResponse shape.
const oneMetric = (results, metric) => ({ data: [{ metric, results }] })
const res = (region, fueltech, points) => ({ columns: { network_region: region, fueltech }, data: points })
const rres = (region, points) => ({ columns: { network_region: region }, data: points })

const power = oneMetric([
  // NSW: trailing null must be ignored -> 5200; two gas techs merge -> Gas 300; loads/nets skipped
  res('NSW1', 'coal_black', [['t1', 5100], ['t2', 5200], ['t3', null]]),
  res('NSW1', 'gas_ccgt', [['t2', 200]]),
  res('NSW1', 'gas_ocgt', [['t2', 100]]),
  res('NSW1', 'solar_rooftop', [['t2', 2100]]),
  res('NSW1', 'battery_charging', [['t2', 400]]),   // load -> skipped
  res('NSW1', 'battery', [['t2', -350]]),           // net battery -> skipped (avoids double count)
  res('NSW1', 'battery_discharging', [['t2', 50]]), // the only battery generation -> 50
  res('NSW1', 'wind', [['t2', 700]]),
  // VIC
  res('VIC1', 'coal_brown', [['t2', 3200]]),
  res('VIC1', 'solar_rooftop', [['t2', 550]]),
  res('VIC1', 'wind', [['t2', 800]]),
], 'power')
// measured flow: NSW imports 900, exports 300 -> net export -600
const flow = { data: [
  { metric: 'flow_imports', results: [rres('NSW1', [['t2', 900]]), rres('VIC1', [['t2', 200]])] },
  { metric: 'flow_exports', results: [rres('NSW1', [['t2', 300]]), rres('VIC1', [['t2', 800]])] },
] }
const demand = oneMetric([
  rres('NSW1', [['t2', 7000]]),
  rres('VIC1', [['t2', 4000]]),
], 'demand')

const snap = buildSnapshot(power, flow, demand, '2026-07-09T12:00:00Z')

assert.equal(snap.regions.NSW.sources['Black Coal'], 5200, 'trailing null ignored')
assert.equal(snap.regions.NSW.sources['Gas'], 300, 'gas techs merged')
assert.equal(snap.regions.NSW.sources['Rooftop Solar'], 2100)
assert.equal(snap.regions.NSW.sources['Battery'], 50, 'only battery_discharging counts (net + charging skipped)')
assert.equal(snap.regions.NSW.demandOp, 7000)
assert.equal(snap.regions.NSW.netInterchange, -600, 'net interchange = exports - imports')
assert.equal(snap.regions.VIC.netInterchange, 600, 'VIC net export = 800 - 200')
assert.equal(snap.regions.NSW.loads['Battery charging'], 400, 'battery_charging captured as a measured load')
ok('buildSnapshot normalises fuel, merges, skips nets, reads flow, captures loads')

// --- 2b. end-use split: measured storage + estimated sectors, fully allocates consumption ---
{
  const { der } = analyse(snap)
  const eu = der.NSW.endUse
  const C = der.NSW.consumption
  assert.equal(Math.round(eu['Battery charging']), 400, 'battery charging shown as end use')
  const total = Object.values(eu).reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(total - C) < 1e-6, 'end uses sum to consumption (fully allocated)')
  const consumer = C - 400
  assert.ok(Math.abs(eu['Industrial (est.)'] - consumer * 0.32) < 1e-6, 'sector share applied to non-storage remainder')
  ok('end-use split allocates all consumption (measured storage + estimated sectors)')
}

// --- 3. DOT parses and every node balances (max in/out consistent) ---
{
  const dot = snapshotToDot(snap)
  const ast = parse(dot)                                  // throws if invalid
  assert.equal(ast.length, 1)

  // Reconstruct node in/out from the edges and check flow conservation on the
  // intermediate (state generation + interconnector) nodes.
  const edges = ast[0].edges.map(e => ({ s: e.source, t: e.target, w: Number(e.attr.weight) }))
  const inSum = {}, outSum = {}
  for (const e of edges) { outSum[e.s] = (outSum[e.s] || 0) + e.w; inSum[e.t] = (inSum[e.t] || 0) + e.w }

  // state generation nodes: inflow (from fuels) === outflow (own use + exports)
  for (const g of ['gNSW', 'gVIC']) {
    assert.equal(inSum[g], outSum[g], `${g} balances (in ${inSum[g]} == out ${outSum[g]})`)
  }
  // interconnector nodes: inflow === outflow
  for (const n of Object.keys(inSum)) {
    if (n.startsWith('i')) assert.equal(inSum[n], outSum[n], `${n} balances`)
  }
  ok('snapshotToDot output parses and intermediate nodes balance')
}

console.log(`\n${passed} checks passed`)
