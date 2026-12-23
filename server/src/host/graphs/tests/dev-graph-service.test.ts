import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { IStorage, StorageEntry } from '@pragmatic-tech-ai/todl-runtime'
import type { ContributedPackageDto, GraphRefParamsDto, GraphSummaryDto } from '@pragmatic-tech-ai/pragmatic-protocol'
import { DevGraphStore, type DevGraphRow, type PackageRef } from '../dev-graph-store.js'
import type { EnvServerDatabase } from '../../../storage/env-server-database.js'
import { EnvServerRegistry } from '../../../storage/env-server-registry.js'
import { EnvironmentRecords } from '../../../storage/environment-records.js'
import { EnvServerTestDatabase } from '../../../storage/tests/env-server-test-database.js'
import { GraphPackageIngest } from '../graph-package-ingest.js'
import { GraphPackageReader } from '../graph-package-reader.js'
import { DevGraphService, GraphExistsError, GraphNameInvalidError, GraphNotFoundError, type IDevGraphMaterializer } from '../dev-graph-service.js'

/** Records the materialize/clear calls a contribute/delete makes (the dev loaded-graph host in production). */
class SpyMaterializer implements IDevGraphMaterializer
{
    public readonly Materialized: { name: string; packages: PackageRef[] }[] = []
    public readonly Cleared: string[] = []

    public async Materialize(graphName: string, packages: readonly PackageRef[]): Promise<void>
    {
        this.Materialized.push({ name: graphName, packages: packages.map(p => ({ id: p.id, version: p.version })) })
    }

    public async Clear(graphName: string): Promise<void>
    {
        this.Cleared.push(graphName)
    }
}

class MemoryStorage implements IStorage
{
    public readonly Root = 'mem'
    public readonly Files = new Map<string, string>()

    public async ReadText(path: string): Promise<string>
    {
        const text = this.Files.get(path)
        if (text === undefined) throw new Error('missing ' + path)
        return text
    }
    public async ReadBytes(path: string): Promise<Uint8Array> { return new TextEncoder().encode(await this.ReadText(path)) }
    public async WriteText(path: string, content: string): Promise<void> { this.Files.set(path, content) }
    public async WriteBytes(path: string, bytes: Uint8Array): Promise<void> { this.Files.set(path, new TextDecoder().decode(bytes)) }
    public async Exists(path: string): Promise<boolean> { return this.Files.has(path) }
    public async Delete(path: string): Promise<void> { this.Files.delete(path) }
    public async CreateDirectory(): Promise<void> {}
    public async Rename(from: string, to: string): Promise<void>
    {
        this.Files.set(to, await this.ReadText(from))
        this.Files.delete(from)
    }
    public async List(): Promise<readonly StorageEntry[]> { return [] }
}

class Fixture
{
    private static readonly GraphName = 'g1'
    private static readonly Environment = 'dev-1'

    public static Service(): DevGraphService
    {
        return Fixture.ServiceOver(EnvServerTestDatabase.Mem(), new MemoryStorage())
    }

    /** A service over the dev graph records of `graphs` (a fresh service over the same database is a restart). */
    public static ServiceOver(graphs: EnvServerDatabase, packages: MemoryStorage, materializer?: IDevGraphMaterializer): DevGraphService
    {
        const rows = new EnvironmentRecords<DevGraphRow>(graphs, EnvServerRegistry.DevGraphs, Fixture.Environment)
        return new DevGraphService(new DevGraphStore(rows), new GraphPackageIngest(packages), new GraphPackageReader(packages), materializer)
    }

    public static Pkg(id: string, version: string, modelJson: string = '{}'): ContributedPackageDto
    {
        return { id, version, modelJson }
    }

    public static Keys(packages: readonly { id: string, version: string }[]): string[]
    {
        return packages.map(p => p.id + '@' + p.version)
    }

    public static Create(service: DevGraphService, description: string): Promise<GraphSummaryDto>
    {
        return service.CreateGraph({ graphName: Fixture.GraphName, description })
    }

    public static Ref(): GraphRefParamsDto
    {
        return { graphName: Fixture.GraphName }
    }
}

test('CreateGraph persists a graph with an empty package list', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'first')
    const detail = await service.GetGraph(Fixture.Ref())
    assert.deepEqual(detail.packages, [])
    const list = await service.ListGraphs()
    assert.equal(list.length, 1)
    assert.equal(list[0].packageCount, 0)
    assert.equal(list[0].name, 'g1')
    assert.equal(list[0].description, 'first')
})

test('a duplicate graph name is rejected', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'a')
    await assert.rejects(Fixture.Create(service, 'b'), GraphExistsError)
})

test('an invalid graph name is rejected', async () =>
{
    const service = Fixture.Service()
    await assert.rejects(service.CreateGraph({ graphName: 'Bad Name', description: '' }), GraphNameInvalidError)
})

test('GetGraph/DeleteGraph on an absent graph reject GraphNotFoundError; after Delete the graph is gone', async () =>
{
    const service = Fixture.Service()
    await assert.rejects(service.DeleteGraph(Fixture.Ref()), GraphNotFoundError)
    await Fixture.Create(service, 'x')
    await service.DeleteGraph(Fixture.Ref())
    await assert.rejects(service.GetGraph(Fixture.Ref()), GraphNotFoundError)
})

test('contributing to a missing graph rejects GraphNotFoundError', async () =>
{
    const service = Fixture.Service()
    await assert.rejects(service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [] }), GraphNotFoundError)
})

test('a first contribution appears in the returned detail and in a fresh GetGraph', async () =>
{
    const graphs = EnvServerTestDatabase.Mem()
    const packages = new MemoryStorage()
    const service = Fixture.ServiceOver(graphs, packages)
    await Fixture.Create(service, 'd')
    const detail = await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1'), Fixture.Pkg('b', '1')] })
    assert.deepEqual(Fixture.Keys(detail.packages), ['a@1', 'b@1'])
    const fresh = await Fixture.ServiceOver(graphs, packages).GetGraph(Fixture.Ref())
    assert.deepEqual(Fixture.Keys(fresh.packages), ['a@1', 'b@1'])
    assert.ok(packages.Files.has('a/1/model.json'))
})

test('contributing materializes the graph\'s effective packages into the live read graph', async () =>
{
    const materializer = new SpyMaterializer()
    const service = Fixture.ServiceOver(EnvServerTestDatabase.Mem(), new MemoryStorage(), materializer)
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1')] })
    // a second solution's slice: the live graph is composed from the deduped UNION of all slices
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('b', '1')] })
    assert.equal(materializer.Materialized.length, 2)
    assert.equal(materializer.Materialized[0].name, 'g1')
    assert.deepEqual(Fixture.Keys(materializer.Materialized[0].packages), ['a@1'])
    assert.deepEqual(Fixture.Keys(materializer.Materialized[1].packages), ['a@1', 'b@1'])
})

test('deleting a graph clears it from the live read graph', async () =>
{
    const materializer = new SpyMaterializer()
    const service = Fixture.ServiceOver(EnvServerTestDatabase.Mem(), new MemoryStorage(), materializer)
    await Fixture.Create(service, 'd')
    await service.DeleteGraph(Fixture.Ref())
    assert.deepEqual(materializer.Cleared, ['g1'])
})

test('a second solution unions with the first, deduped, order stable', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1'), Fixture.Pkg('b', '1')] })
    const detail = await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('b', '1'), Fixture.Pkg('c', '1')] })
    assert.deepEqual(Fixture.Keys(detail.packages), ['a@1', 'b@1', 'c@1'])
})

test('re-contributing a solution with a dropped package shrinks the union', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1'), Fixture.Pkg('b', '1')] })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('c', '1')] })
    const detail = await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1')] })
    assert.deepEqual(Fixture.Keys(detail.packages), ['a@1', 'c@1'])
})

test('two solutions contributing identical id@version yield one union entry and packageCount reflects the union', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1', '{"k":1}')] })
    const detail = await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('a', '1', '{"k":1}'), Fixture.Pkg('b', '1')] })
    assert.deepEqual(Fixture.Keys(detail.packages), ['a@1', 'b@1'])
    const list = await service.ListGraphs()
    assert.equal(list[0].packageCount, 2)
})

test('re-contributing differing bytes for an existing id@version overwrites it (dev last-writer-wins) and updates the slice', async () =>
{
    const graphs = EnvServerTestDatabase.Mem()
    const packages = new MemoryStorage()
    const service = Fixture.ServiceOver(graphs, packages)
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1', '{"k":1}')] })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('z', '1')] })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('y', '1'), Fixture.Pkg('a', '1', '{"k":2}')] })
    const fresh = await Fixture.ServiceOver(graphs, packages).GetGraph(Fixture.Ref())
    assert.deepEqual(Fixture.Keys(fresh.packages), ['a@1', 'y@1'])
    assert.equal(packages.Files.get('a/1/model.json'), '{"k":2}')
    assert.equal(packages.Files.has('y/1/model.json'), true)
})

test('an empty contribution sets the slice to empty and the union reflects it', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1')] })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('b', '1')] })
    const detail = await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [] })
    assert.deepEqual(Fixture.Keys(detail.packages), ['b@1'])
})

test('ExportGraph returns the deduped union of a two-solution graph with content', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'd')
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's1', packages: [Fixture.Pkg('a', '1', '{"k":1}'), Fixture.Pkg('b', '1', '{"k":2}')] })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 's2', packages: [Fixture.Pkg('b', '1', '{"k":2}'), Fixture.Pkg('c', '1', '{"k":3}')] })
    const exported = await service.ExportGraph(Fixture.Ref())
    assert.equal(exported.name, 'g1')
    assert.deepEqual(exported.packages, [Fixture.Pkg('a', '1', '{"k":1}'), Fixture.Pkg('b', '1', '{"k":2}'), Fixture.Pkg('c', '1', '{"k":3}')])
})

test('ExportGraph on an empty graph returns no packages', async () =>
{
    const service = Fixture.Service()
    await Fixture.Create(service, 'd')
    assert.deepEqual(await service.ExportGraph(Fixture.Ref()), { name: 'g1', packages: [] })
})

test('ExportGraph on an unknown graph rejects GraphNotFoundError', async () =>
{
    await assert.rejects(Fixture.Service().ExportGraph(Fixture.Ref()), GraphNotFoundError)
})

test('ListSolutionIds derives the distinct solution ids from every graph record slice keys', async () =>
{
    const service = Fixture.Service()
    assert.deepEqual(await service.ListSolutionIds(), [])
    await service.CreateGraph({ graphName: 'g1', description: 'd' })
    await service.CreateGraph({ graphName: 'g2', description: 'd' })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 'sol-a', packages: [Fixture.Pkg('p', '1.0.0')] })
    await service.ContributeGraph({ graphName: 'g1', solutionId: 'sol-b', packages: [Fixture.Pkg('q', '1.0.0')] })
    await service.ContributeGraph({ graphName: 'g2', solutionId: 'sol-a', packages: [Fixture.Pkg('r', '1.0.0')] })
    assert.deepEqual((await service.ListSolutionIds()).sort(), ['sol-a', 'sol-b'])
})
