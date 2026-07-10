# nem-to-dot

Generates a live **NEM energy-flow** graph for the Sankey Diagram Creator.

It pulls the current NEM snapshot — generation by fuel per region and
operational demand per region — from the [OpenElectricity API][oe], works out
every interconnector's flow and direction, and prints a DOT graph you paste
straight into the tool's editor.

```
Sources (fuel) → Generation by state → Interconnectors → Consumption (demand) → End use
```

## Try it now (no key, no network)

```bash
node nem-to-dot.mjs --demo
```

Copy the output (stdout) into the tool and hit **Draw**. Set **Unit Prefix** to
empty and **Unit Suffix** to ` MW` so the labels read `1900 MW` instead of
`$1900b`.

## Live snapshot

1. Get a free API key at <https://platform.openelectricity.org.au> (Account → API Keys).
2. Install the client (once):
   ```bash
   cd scripts/nem-to-dot && npm install
   ```
3. Run:
   ```bash
   OPENELECTRICITY_API_KEY=oe_xxx node nem-to-dot.mjs
   ```
   (or `npm run live` with the env var set). Diagnostics go to **stderr**, the
   DOT to **stdout**, so you can redirect it: `... > nem.dot`.

Every run prints a per-region table (grid generation, rooftop, demand, net
export) plus corridor flows to **stderr**, and warns when a flow exceeds a
corridor's nominal limit or when generation and demand don't balance — a quick
way to spot bad input data. Add:

- `--snapshot` — also dump the normalised snapshot (per-region sources + demand).
- `--debug` — also dump the *raw* API series per region (each fueltech's MW and
  the demand series tail), for diagnosing an implausible number.

> Uses the [`openelectricity`][npm] client (v0.9.x). Note that version takes
> `secondaryGrouping` (singular) — the script already accounts for this.

## Tests

```bash
npm install    # includes the dev dependency used by the tests
npm test
```

Covers the interconnector decomposition, snapshot normalisation from a synthetic
API payload (null handling, fueltech merging, load-skipping), and that the
generated DOT parses and balances. None of it needs a key or network.

## How the interconnectors are worked out

The NEM regions form a **tree**:

```
QLD --- NSW --- VIC --- SA
                 |
                TAS
```

Cutting any corridor splits the network into two halves, so the power crossing
it is exactly the **net export of one half**. That means per-region net
interchange alone fixes every corridor's flow *and* direction — which flips in
real time as the market moves — without needing per-interconnector data. The
four corridors aggregate the physical links (e.g. SA–VIC = Heywood + Murraylink).

Per-region net interchange comes from OpenElectricity's **measured**
`flow_imports` / `flow_exports` metrics — not from `generation − demand`. That
matters: across the NEM, generation exceeds operational demand by ~2 GW at any
time because of transmission losses and battery/pumped-hydro charging, so
`gen − demand` is *not* net export and using it overstates the corridor flows
past their physical limits. The measured flow avoids that entirely.

Each region's **consumption** is then derived as `generation − exports +
imports`, so the diagram is energy-balanced. Rooftop solar is included as a
source (it's part of what the region consumed); the run also prints the reported
operational demand alongside as a cross-check (the two differ by rooftop + losses).

The `--demo` fixture has no flow data, so it falls back to `gen − demand`; that
fixture is deliberately constructed to balance.

## End-use column (where the demand goes)

Each region's consumption is split into an **End use** column:

- **Battery charging** and **Pumped hydro** — *measured*, straight from the
  fueltech feed (the storage/pumping load drawing off the grid, e.g. soaking up
  midday solar).
- **Residential / Commercial / Industrial / Other** — *estimated*. Real-time
  sectoral demand is not published, so the non-storage remainder is split using
  indicative NEM annual shares (2024: industrial ~32%, residential ~28%,
  commercial ~26%, other ~14%) in `SECTOR_SHARES`. These rows are labelled
  `(est.)`; the estimate also absorbs transmission losses and rooftop-served
  load, so treat it as illustrative, not metered. Adjust the shares to taste.

## If the live numbers ever look off

The API response is parsed in a single place — `normaliseSeries()` /
`latestValue()` in `nem-to-dot.mjs`. If OpenElectricity changes its field names,
that's the only function to adjust; the rest of the pipeline
(`corridorFlows`, `snapshotToDot`) is pure and covered by the `--demo` fixture.

[oe]: https://openelectricity.org.au
[npm]: https://www.npmjs.com/package/openelectricity
