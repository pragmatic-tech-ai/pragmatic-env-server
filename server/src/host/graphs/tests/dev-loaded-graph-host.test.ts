import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AccessScope, Cypher } from '@pragmatic-tech-ai/pragmatic-graph'
import { ServiceProvider } from '@pragmatic-tech-ai/todl-runtime'
import { NodeFsStorage } from '@pragmatic-tech-ai/todl-runtime/node'
import { EngineHostChanged } from '../../engine/engine-host-changed.js'
import type { IEngineSnapshot, IGraphEngineHost } from '../../engine/graph-engine-host.js'
import { EnvironmentFixture } from '../../environment/tests/environment-fixture.js'
import { EnvServerRegistry } from '../../../storage/env-server-registry.js'
import { DevLoadedGraphHost } from '../dev-loaded-graph-host.js'
import { DevLoadedGraphStore, type DevLoadedGraphRow } from '../dev-loaded-graph-store.js'

const CrmTodl = 'namespace crm {\n  concept Account { name : string?; }\n  model Crm : crm { }\n}\n'
const SentinelMessage = 'fallback engine should not be reached once a graph is loaded'

/** The active-solution engine while no graph is loaded; its reads are the sentinel so a test can prove delegation. */
class SentinelFallback implements IGraphEngineHost
{
    public readonly Changed = new EngineHostChanged()
    public Resets = 0

    public Engine(): never
    {
        throw new Error(SentinelMessage)
    }

    public Snapshot(): Promise<IEngineSnapshot>
    {
        return Promise.reject(new Error(SentinelMessage))
    }

    public Description(): never
    {
        throw new Error(SentinelMessage)
    }

    public ResetConnectors(): void
    {
        this.Resets += 1
    }
}

function store(fx: EnvironmentFixture): DevLoadedGraphStore
{
    return new DevLoadedGraphStore(fx.Records<DevLoadedGraphRow>(EnvServerRegistry.DevLoadedGraph))
}

function host(fx: EnvironmentFixture, fallback: IGraphEngineHost): DevLoadedGraphHost
{
    return new DevLoadedGraphHost(new NodeFsStorage(fx.PackagesDir), fallback, store(fx), () => new ServiceProvider())
}

test('while nothing is loaded the host delegates reads to the active-solution fallback', async () =>
{
    const fx = new EnvironmentFixture()
    try
    {
        const loaded = host(fx, new SentinelFallback())
        assert.equal(await loaded.HasLoaded(), false)
        await assert.rejects(loaded.Engine(), /fallback engine should not be reached/)
        await loaded.dispose()
    }
    finally
    {
        fx.Dispose()
    }
})

test('materializing a contributed package makes it the live, queryable graph', async () =>
{
    const fx = new EnvironmentFixture()
    try
    {
        await fx.Package('crm', '1.0.0', CrmTodl)
        const loaded = host(fx, new SentinelFallback())
        await loaded.Materialize('g1', [{ id: 'crm', version: '1.0.0' }])

        assert.equal(await loaded.HasLoaded(), true)
        const snapshot = await loaded.Snapshot()
        assert.ok(snapshot.Models.length >= 1, 'the composed graph carries the contributed model')
        // the engine is live and queryable (the viewer's whole-graph read runs against it)
        await new Cypher.CypherEngine(await loaded.Engine()).Execute(AccessScope.System, 'MATCH (n) RETURN n')
        await loaded.dispose()
    }
    finally
    {
        fx.Dispose()
    }
})

test('clearing the loaded graph falls back to the active solution again', async () =>
{
    const fx = new EnvironmentFixture()
    try
    {
        await fx.Package('crm', '1.0.0', CrmTodl)
        const loaded = host(fx, new SentinelFallback())
        await loaded.Materialize('g1', [{ id: 'crm', version: '1.0.0' }])
        await loaded.Clear('g1')
        assert.equal(await loaded.HasLoaded(), false)
        await assert.rejects(loaded.Engine(), /fallback engine should not be reached/)
        await loaded.dispose()
    }
    finally
    {
        fx.Dispose()
    }
})

test('the loaded pointer survives a restart (a fresh host recomposes from the store)', async () =>
{
    const fx = new EnvironmentFixture()
    try
    {
        await fx.Package('crm', '1.0.0', CrmTodl)
        const first = host(fx, new SentinelFallback())
        await first.Materialize('g1', [{ id: 'crm', version: '1.0.0' }])
        await first.dispose()

        const restarted = host(fx, new SentinelFallback())
        assert.equal(await restarted.HasLoaded(), true)
        assert.ok((await restarted.Snapshot()).Models.length >= 1)
        await restarted.dispose()
    }
    finally
    {
        fx.Dispose()
    }
})
