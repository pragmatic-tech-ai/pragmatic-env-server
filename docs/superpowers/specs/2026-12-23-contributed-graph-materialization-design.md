# Materialize contributed graph packages into a live, viewable graph

Date: 2026-12-23
Repo home: pragmatic-env-server (core); touches pragmatic-protocol, pragmatic-shared (graph-connection), plexus.
Project #1 item: PVTI_lADOE0Zc984Biu4ozhUTSIU — "[Plexus/env-server] Contributed graph
packages don't materialize into the live Cypher graph (viewer renders empty)".

## 1. Symptom

Eugene's graph-data journey: create dev env → create solution → write TODL → **publish to
graph** → open Plexus → **connect to graph** → expect to see the graph in the viewer.

Sign-in and publish succeed, but the viewer's `MATCH (n)` returns 0 nodes.

## 2. Root cause (verified in code, origin/main baseline)

The publish/contribute path writes packages but **never feeds any live graph engine**, and —
more fundamentally — the viewer's query plane and the published named graph are two unrelated
things.

### 2a. "Publish to graph" only catalogs bytes

- Plexus `IGraphCapability.Contribute` → wire `graph/contribute` (`pragmatic-protocol/src/contracts/graph-protocol.ts:24`).
- Server handler `server-connection-handler.ts:782` → `DevGraphService.ContributeGraph`
  (`host/graphs/dev-graph-service.ts:120`).
- `ContributeGraph` does exactly two things: `ingest.Store(packages)` (writes each package's
  `modelJson` to the packages store) and records slice refs in a `DevGraphRecord`
  (`dev-graph-store.ts`). **No engine compose, no Upgrade.** A compiled package is an opaque
  `modelJson` string (`ContributedPackageDto`, `wire-dtos.ts:953`); nothing parses it into
  nodes/edges.

### 2b. The dev env's query plane is the *active solution*, not the named graph

- A connection is attached with **one** `cypherQuery` per environment
  (`pragmatic-server-host.ts:458`: `runtime.cypherQuery ?? development.cypherQuery`).
- In a dev env that is `DevCypher()` = `EngineCypherQuery(DevEngine, DevScopes)`
  (`pragmatic-server.ts:1020`), and `DevEngine` is built over **the active solution's saved
  sources** (`pragmatic-server.ts:976`, `() => (await Manager()).ActiveSolution`).
- `RunCypherQuery` (`server-connection-handler.ts:615`) routes to that single engine with **no
  graph selection** — `CypherQueryParams` carries no graph name.
- Named graphs (`DevGraphService`) are a **catalog with no engine and no query surface** at all.

### 2c. The viewer never names the graph on the wire

- Plexus `GraphViewerService.OpenGraph(target, graphName, mode)` uses `graphName` only for the
  document **title** (`graph-viewer-service.ts:46`). The read is `MATCH (n) RETURN n` against
  `target` = the *environment* (`graph-cypher-source.ts`), over the per-env inspect relay
  (`?environment=<name>&action=inspect`). The named graph's identity is cosmetic.

**Net:** publishing to graph `journey-graph` writes package bytes into a catalog; connecting the
viewer runs `MATCH (n)` against the env's active-solution engine. The two never meet, so the
viewer is empty (and would stay empty even if the active-solution engine were populated by a
different graph).

## 3. The proven materialization path (the model to copy)

The runtime promote path already turns published packages into a live Cypher graph:

- `graph/load` → `PragmaticServer.LoadEnvironmentGraph` (`pragmatic-server.ts:537`):
  `GraphPackageIngest.Store(packages)` → `EnvironmentEngine().Deliver({Channel: Promote,
  Packages}, persist)` → `EnvironmentCatalogComposer.Compose` + `GraphEngine.Upgrade(Description)`
  against the per-env LMDB `GraphEngine` from `@pragmatic-tech-ai/pragmatic-graph`
  (`environment-engine-host.ts`).
- The runtime viewer reads that same `EnvironmentEngine` via the runtime cypher plane.

So the ingredients to materialize a package set into a queryable graph already exist
(`GraphPackageIngest`, `EnvironmentCatalogComposer`, `GraphEngine.Open/Upgrade`,
`EngineCypherQuery`). The gap is that the **dev contribute path and the named-graph catalog are
not wired through them**, and the viewer has no way to query a specific named graph.

Note: `AssertRuntimePurpose()` passes for a dev env with `runtimeCoHosted === true`
(`pragmatic-server.ts:470, 815`), so the runtime surface is reachable from a dev env — relevant
to option R below.

## 4. Goal & principles

- One architecture for everything that connects to an env's graph (Eugene's standing rule).
- Named graphs are first-class (`DevGraphService` already supports create / list / contribute /
  delete with per-solution slices). Publishing to a named graph and then viewing it must show
  that graph.
- No workaround, no per-demo templates. Reuse the compose/Upgrade/Cypher machinery.

## 5. Options

### Option R — one env graph, reuse the runtime promote path (rejected)

Make dev envs `runtimeCoHosted`; have `ContributeGraph` additionally deliver the graph's
effective packages into `EnvironmentEngine` via the Promote channel (as `LoadEnvironmentGraph`
does); the viewer reads the runtime cypher plane.

- Pro: reuses the entire proven path; minimal new code.
- **Con (fatal): `EnvironmentEngine` is singular per env** — one promote record, one LMDB engine.
  Multiple named graphs in one env would overwrite each other. That contradicts first-class
  named graphs and "one architecture"; it is a one-graph-per-env special case. Rejected.

### Option G — per-named-graph materialized engine (recommended)

Each named graph owns a live `GraphEngine`, composed from its **effective packages** (the
deduped union across slices, `DevGraphService.EffectivePackages`) through the same
compose/Upgrade gate, materialized on every `ContributeGraph` (and created empty on
`CreateGraph`, torn down on `DeleteGraph`). The viewer connects to a **specific named graph**;
the inspect/cypher plane routes to that graph's engine.

- Pro: named graphs are genuinely first-class and independent; many coexist; the viewer shows
  exactly the graph it connected to. Same compose/Upgrade/Cypher machinery as runtime — one
  architecture, two front doors (runtime promote record vs. dev named-graph catalog).
- Con: needs (a) a per-graph engine host in env-server, (b) a wire way for the viewer to name
  the graph it queries, (c) a small Plexus viewer change to send that name.

**Recommendation: see §7 Resolution.** After the two journey-lane facts below, Option G as
stated (the viewer connecting to a *specific named graph*) turned out to be unreachable over the
current wire, so the chosen closure is the **dev analogue of the runtime promote** (§7).

## 6. Proposed implementation (Option G)

### 6a. env-server — per-named-graph live engine

- New `NamedGraphEngineHost` (host/graphs/) that owns one `GraphEngine` per graph name, LMDB at
  `<graphsRoot>/named-graphs/<graphName>/engine`, composed from a package set via
  `EnvironmentCatalogComposer` over a `StoragePackageSource` on `PackagesStorage`, applied with
  `GraphEngine.Upgrade` — the dev analogue of `EnvironmentEngineHost`'s promote compose/upgrade.
  Reuse, don't re-implement, the composer + engine primitives.
- `DevGraphService.ContributeGraph` (and `CreateGraph`/`DeleteGraph`): after the catalog write,
  materialize — `NamedGraphEngineHost.Materialize(graphName, EffectivePackages(record))`.
  Compose failure maps to the same `EnvironmentCatalogError → InvalidParams` contract as
  `LoadEnvironmentGraph`; the catalog write stays (last-writer-wins dev posture is unchanged).
- A per-graph read surface: `NamedGraphCypher(graphName) = EngineCypherQuery(engine, scopes)`,
  reusing the dev scope rules (unrestricted for admitted principals, as `DevScopes`).

### 6b. Query routing — name the graph on the inspect plane

Pick ONE (see §7 — depends on the Plexus workbench contract):

- **(i) Relay/connection parameter:** the inspect relay carries `graph=<name>`; env-server picks
  `NamedGraphCypher(graph)` for that connection's `cypherQuery` in `DevelopmentAttachArgs`
  instead of the active-solution `DevCypher`. No new RPC; the whole connection is graph-scoped.
- **(ii) Bind RPC:** a `graph/open` RPC binds the connection to a named graph (mirrors
  `application/open` → `boundApp`); `RunCypherQuery` routes to the bound graph's engine, falling
  back to the active-solution engine when none is bound.

Either way the materialized node/edge shape is already what the viewer decodes
(`CypherCells.AsNode`: id/concept/label/fields + outgoing refs), so no viewer render change.

### 6c. pragmatic-protocol / pragmatic-shared

- Carry the graph name on the chosen routing (relay param or `graph/open` DTO). The shared read
  abstraction is `IGraphSource` / `GraphCypherSource`
  (`pragmatic-shared/packages/pragmatic-graph-connection`); if routing is per-connection (i) it
  needs no change, only the connection target.

### 6d. plexus

- `GraphViewerService.OpenGraph` already has `graphName`; thread it into the inspect
  target/connection so the wire carries it. **This is the piece most likely to overlap with the
  unpushed "Graph Data Workbench" branch** (see §7).

## 7. Resolution (2026-12-23, after two journey-lane facts)

The journey lane confirmed two facts that settle the design:

1. **The viewer opens the *environment*, with no graph selector.** `GraphViewerService.OpenGraph`
   → `GraphCypherSource.LoadRoots` runs `MATCH (n) WHERE NOT ()-->(n) RETURN n` via
   `api.environments.Cypher(envTarget, cypher)` with **no modelId and no graph name**. The
   `cypher/*` wire carries only an optional `modelId`; `graphName` exists only on `graph/*`. The
   Graph Data Workbench branch adds **no server code** and keeps this per-env seam.
2. **journey1-dev is a plain Development env** (not runtime-co-hosted). The inspect connection
   presents the plain realm session token (no Develop/RunTest scope), so
   `EffectivePurposeResolver` falls to the env's own purpose = Development → the connection reads
   the **Development cypher stack** (`DevCypher` over `DevEngine`, the active solution).

So **Option G is unreachable** over the current wire without a new protocol + viewer change the
workbench deliberately isn't making, and per-named-graph viewing can't work at all while the
cypher plane takes no graph selector.

**Chosen closure — the dev analogue of the runtime promote.** Publishing a graph composes its
**effective packages** into a live `GraphEngine` (via the same `EnvironmentCatalogComposer` +
`StoragePackageSource` + `GraphEngine.Open/Upgrade` machinery `EnvironmentEngineHost` uses for
runtime promote), and the **Development read plane the viewer uses (`cypher/query` over the
inspect connection) serves that engine**, so the viewer's whole-graph no-modelId query returns
the published nodes. This needs **no protocol change and no viewer change**; it is "one
architecture" (identical compose/Upgrade as runtime) and keeps live Cypher (not the ExportGraph
read-around).

### 7a. Implementation shape (env-server)

- A dev "loaded graph" engine: compose a named graph's `EffectivePackages` and
  `GraphEngine.Upgrade`, mirroring `EnvironmentEngineHost`/`LoadEnvironmentGraph` but on the
  Development surface (no `AssertRuntimePurpose`). Persist which named graph is live (mirror
  `PromoteRecords`) so it survives a restart.
- Trigger: `DevGraphService.ContributeGraph` (and a dev `graph/load`/`graph/loaded` aligned with
  the runtime seam) materializes after the catalog write. Compose failure → `InvalidParams`,
  catalog untouched (same contract as `LoadEnvironmentGraph`).
- Read-plane routing: the Development `cypher/query` (inspect) serves the loaded-graph engine
  when a graph is loaded; authoring (`develop`: `model/view`, `cypher/execute`) stays on the
  active-solution `DevEngine`. The inspect-vs-develop plane split is validated against the live
  journey env as the first implementation task (the one routing detail that depends on how the
  console relays the connection).

### 7b. Deferred (separate, larger — not a journey blocker)

True per-named-graph selection (several independently viewable named graphs in one env) needs a
graph selector added to the `cypher/*` wire (or a graph-scoped relay) **and** a viewer change to
send it. That is really the Graph Data Workbench's own later project; file as a follow-up.

## 8. Governance / ceilings

Materialization is server-internal to the tenant console, triggered by `graph/contribute`
(already gated on the dev env's connection authz). No new governed control-plane action is
required; graph *creation* governance is already handled by the `platform.graphs.create`
CreateGraph console-intent (shipped 2026-12-23, hosted-graph-create.md). Disposable
tenants/envs keep their lower ceilings.

## 9. Testing

- env-server unit: `NamedGraphEngineHost` composes a known package set and `MATCH (n)` returns
  its nodes/edges; empty graph returns zero rows; a second contribute re-materializes the union;
  compose error → InvalidParams with the catalog untouched.
- env-server integration: `graph/contribute` then a graph-scoped `cypher/query` returns the
  contributed nodes.
- plexus e2e: the journey spec (`apps/plexus/e2e/journey/journey-view.spec.ts`, with the local
  browser-IdP + GraphViewerService pre-warm harness fixes) — connect to the published graph and
  assert non-empty.
- Heavy builds/tests run on the hive laptop (dev-kit hive-run).

## 10. Non-goals

- Live graph-change push to the viewer (refresh stays manual; the inspect relay has no
  OnGraphChanged plane to the renderer — unchanged here).
- Multi-writer concurrency hardening on the dev catalog (unchanged last-writer-wins posture).
