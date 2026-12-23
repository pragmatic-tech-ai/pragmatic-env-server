import { GraphEngine, StorageKind, type ISchemaDescription, type ISignal, type ISubscription } from '@pragmatic-tech-ai/pragmatic-graph'
import { StoragePackageSource } from '@pragmatic-tech-ai/todl'
import { DeliveryChannel, EngineCellMapper, EnvironmentCatalogComposer, SystemNames, type IEnvironmentCatalog, type IPackageDelivery } from '@pragmatic-tech-ai/todl/engine'
import { type IDisposable, type IServiceProvider, type IStorage } from '@pragmatic-tech-ai/todl-runtime'
import { StructuredLogger, type ILogger } from '@pragmatic-tech-ai/pragmatic-observability'
import { AsyncMutex } from '../cypher/async-mutex.js'
import { EngineHostChanged } from '../engine/engine-host-changed.js'
import type { IEngineSnapshot, IGraphEngineHost } from '../engine/graph-engine-host.js'
import { LazyExternalConnector } from '../engine/lazy-external-connector.js'
import type { PackageRef } from './dev-graph-store.js'
import type { DevLoadedGraphStore } from './dev-loaded-graph-store.js'

/** The engine opened on the loaded graph: the engine, the snapshot it runs and its external connectors (for reset). */
class OpenedLoadedGraph
{
    public constructor(
        public readonly Engine: GraphEngine,
        public readonly Snapshot: IEngineSnapshot,
        public readonly Connectors: readonly LazyExternalConnector[],
    )
    {
    }

    public ResetConnectors(): void
    {
        for (const connector of this.Connectors) connector.Reset()
    }

    public async dispose(): Promise<void>
    {
        await this.Engine.dispose()
    }
}

/**
 * The development environment's live READ graph (the dev analogue of the runtime promote engine). While no graph has
 * been contributed into it, every read delegates to the `fallback` host (the active solution's {@link DevGraphEngineHost}),
 * so authoring is unchanged. Once `Materialize` runs (a `graph/contribute`, ruling-S4 style), it composes the named
 * graph's effective packages through {@link EnvironmentCatalogComposer} + `StoragePackageSource` and opens a memory
 * {@link GraphEngine} over the resulting description; the composition replaces the previous one. The pointer is persisted
 * in {@link DevLoadedGraphStore}, so a restart recomposes the same set on first use.
 *
 * It is the ONE engine side the dev `cypher/query` read plane serves (the Plexus graph viewer reads it over the inspect
 * relay). Writes/model-view stay on the active solution engine; this host is read-only materialization.
 */
export class DevLoadedGraphHost implements IGraphEngineHost, IDisposable
{
    public static readonly PrepareTimeoutMs = 30000
    private static readonly NoIdentityMessage = 'invariant: a loaded dev graph with external connector plans has no external identity'
    private static readonly DisposedMessage = 'The dev loaded-graph host has been disposed'
    // Logged by error NAME only: a compose failure's message can carry a package path, which must not reach the log.
    private static readonly MaterializeFailedMessage = 'dev loaded graph kept its previous composition; the contributed graph did not compose: '
    private static readonly UnknownErrorName = 'UnknownError'

    public readonly Changed: ISignal<void>

    private readonly changed = new EngineHostChanged()
    private readonly mutex = new AsyncMutex()
    private readonly fallbackSubscription: ISubscription
    private opened: OpenedLoadedGraph | undefined
    /** The loaded graph's name + effective refs, read from the store on first use; null once known to be absent. */
    private state: { name: string; refs: readonly PackageRef[] } | null | undefined
    private disposing: Promise<void> | undefined

    public constructor(
        private readonly packages: IStorage,
        /** The active-solution engine served while no graph is loaded. */
        private readonly fallback: IGraphEngineHost,
        private readonly store: DevLoadedGraphStore,
        /** Resolves the `DataSourceAdapterCatalog` and the services external connectors open with. */
        private readonly services: () => IServiceProvider,
        private readonly logger: ILogger = StructuredLogger.ToStdout(),
    )
    {
        this.Changed = this.changed
        // while no graph is loaded the viewer reads the active solution, so forward its upgrades too
        this.fallbackSubscription = this.fallback.Changed.Subscribe(() => this.changed.Raise())
    }

    /** True when a graph has been contributed into the live read plane (so reads serve it, not the active solution). */
    public async HasLoaded(): Promise<boolean>
    {
        return (await this.State()) !== null
    }

    public async Engine(): Promise<GraphEngine>
    {
        const state = await this.State()
        if (state === null) return this.fallback.Engine()
        return (await this.Current(state)).Engine
    }

    public async Snapshot(): Promise<IEngineSnapshot>
    {
        const state = await this.State()
        if (state === null) return this.fallback.Snapshot()
        return (await this.Current(state)).Snapshot
    }

    public async Description(): Promise<ISchemaDescription>
    {
        return (await this.Snapshot()).Description
    }

    public ResetConnectors(): void
    {
        if (this.disposing !== undefined) return
        if (this.opened !== undefined) this.opened.ResetConnectors()
        else this.fallback.ResetConnectors()
    }

    /**
     * Materializes `graphName`'s effective packages as the live read graph (compose + open), persists the pointer, and
     * raises `Changed`. Replaces any previous composition. An {@link EnvironmentCatalogError} (or any compose failure)
     * propagates and leaves the previous live graph in place.
     */
    public async Materialize(graphName: string, refs: readonly PackageRef[]): Promise<void>
    {
        const materialized = await this.mutex.Run(async () =>
        {
            if (this.disposing !== undefined) throw new Error(DevLoadedGraphHost.DisposedMessage)
            const copied = refs.map(ref => ({ id: ref.id, version: ref.version }))
            let opened: OpenedLoadedGraph | undefined
            try
            {
                // Compose + open FIRST, then persist the pointer and swap it in.
                opened = await this.Open({ name: graphName, refs: copied })
                await this.store.Save({ name: graphName, packages: copied, loadedAt: new Date().toISOString() })
                const previous = this.opened
                this.opened = opened
                this.state = { name: graphName, refs: copied }
                if (previous !== undefined) await previous.dispose()
                return true
            }
            catch (error)
            {
                // A contributed graph that does not compose (e.g. a malformed or empty package) must never crash the
                // contribute or corrupt the live read plane: keep the previous composition (the viewer keeps serving
                // the active solution until a composable graph is contributed) and persist nothing. Mirrors
                // DevGraphEngineHost's non-fatal CatalogFailed posture; logged by error name only so no path leaks.
                if (opened !== undefined && opened !== this.opened) await opened.dispose().catch(() => undefined)
                this.logger.Error(DevLoadedGraphHost.MaterializeFailedMessage + DevLoadedGraphHost.NameOf(error))
                return false
            }
        })
        if (materialized) this.changed.Raise()
    }

    /** The error's name only (its message can carry a package path, which must not reach the log). */
    private static NameOf(error: unknown): string
    {
        return error instanceof Error ? error.name : DevLoadedGraphHost.UnknownErrorName
    }

    /** Drops `graphName` from the live read plane (reads fall back to the active solution) when it is the loaded one. */
    public async Clear(graphName: string): Promise<void>
    {
        const cleared = await this.mutex.Run(async () =>
        {
            if (this.disposing !== undefined) return false
            const state = await this.State()
            if (state === null || state.name !== graphName) return false
            await this.store.Clear()
            const previous = this.opened
            this.opened = undefined
            this.state = null
            if (previous !== undefined) await previous.dispose()
            return true
        })
        if (cleared) this.changed.Raise()
    }

    public dispose(): Promise<void>
    {
        this.disposing ??= this.Teardown()
        return this.disposing
    }

    private async Teardown(): Promise<void>
    {
        this.fallbackSubscription.dispose()
        const opened = this.opened
        this.opened = undefined
        await opened?.dispose()
    }

    /** The loaded pointer, read from the store once and memoized (null when no graph is loaded). */
    private async State(): Promise<{ name: string; refs: readonly PackageRef[] } | null>
    {
        if (this.disposing !== undefined) throw new Error(DevLoadedGraphHost.DisposedMessage)
        if (this.state === undefined)
        {
            const record = await this.store.Read()
            this.state = record === null ? null : { name: record.name, refs: record.packages }
        }
        return this.state
    }

    /** The engine for `state`, opened on first use (composed from its refs). */
    private async Current(state: { name: string; refs: readonly PackageRef[] }): Promise<OpenedLoadedGraph>
    {
        const running = this.opened
        if (running !== undefined) return running
        return this.mutex.Run(async () =>
        {
            if (this.disposing !== undefined) throw new Error(DevLoadedGraphHost.DisposedMessage)
            const opened = this.opened ?? await this.Open(state)
            this.opened = opened
            return opened
        })
    }

    private async Open(state: { name: string; refs: readonly PackageRef[] }): Promise<OpenedLoadedGraph>
    {
        const catalog = await this.Compose(state.name, state.refs)
        const connectors = this.Connectors(catalog)
        const engine = await GraphEngine.Open({
            Description: catalog.Description,
            Storage: { Kind: StorageKind.Memory },
            Connectors: connectors,
            PrepareTimeoutMs: DevLoadedGraphHost.PrepareTimeoutMs,
        })
        return new OpenedLoadedGraph(engine, DevLoadedGraphHost.SnapshotOf(catalog), connectors)
    }

    private Compose(graphName: string, refs: readonly PackageRef[]): Promise<IEnvironmentCatalog>
    {
        const deliveries: IPackageDelivery[] = refs.length === 0
            ? []
            : [{ Channel: DeliveryChannel.Promote, Name: graphName, Packages: refs.map(ref => ({ model: ref.id, version: ref.version })) }]
        return EnvironmentCatalogComposer.Compose({ Deliveries: deliveries, Packages: new StoragePackageSource(this.packages) })
    }

    private Connectors(catalog: IEnvironmentCatalog): LazyExternalConnector[]
    {
        if (catalog.Connectors.length === 0) return []
        const identity = catalog.Identity
        if (identity === undefined) throw new Error(DevLoadedGraphHost.NoIdentityMessage)
        return catalog.Connectors.map(plan => new LazyExternalConnector(plan, this.services, identity))
    }

    private static SnapshotOf(catalog: IEnvironmentCatalog): IEngineSnapshot
    {
        return {
            Description: catalog.Description,
            CellMapper: new EngineCellMapper(catalog.Snapshot),
            Models: catalog.Packages.map(ref => ref.model).filter(model => model !== SystemNames.Model).sort(),
            Connectors: catalog.Connectors,
            Identity: catalog.Identity,
        }
    }
}
