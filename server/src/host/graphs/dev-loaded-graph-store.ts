import type { EnvironmentRecords } from '../../storage/environment-records.js'
import type { PackageRef } from './dev-graph-store.js'

/** The development environment's live graph: which named graph was materialized and the effective package refs it was composed from. */
export type DevLoadedGraphRecord = { name: string; packages: PackageRef[]; loadedAt: string }

/** One row in the dev loaded-graph registry (a single record per environment). */
export type DevLoadedGraphRow = { id: string; loaded: DevLoadedGraphRecord }

/**
 * The dev environment's live-graph pointer: one record in the env server database (registry `env_dev_loaded_graph`),
 * the named graph currently materialized into the dev read engine and the effective package refs it was composed from.
 * It is the dev analogue of {@link PromoteRecordStore} (the runtime promote record): it survives a restart, so the
 * engine recomposes the same set on the next open, and a re-contribute replaces it in one write.
 */
export class DevLoadedGraphStore
{
    /** The key of the environment's one loaded-graph record. */
    public static readonly RecordKey = 'loaded'

    public constructor(private readonly records: EnvironmentRecords<DevLoadedGraphRow>)
    {
    }

    public async Save(record: DevLoadedGraphRecord): Promise<void>
    {
        await this.records.Put({ id: DevLoadedGraphStore.RecordKey, loaded: DevLoadedGraphStore.Copy(record) })
    }

    /** The persisted record, or null when nothing was ever contributed into the live graph. */
    public async Read(): Promise<DevLoadedGraphRecord | null>
    {
        const record = (await this.records.Get(DevLoadedGraphStore.RecordKey))?.loaded
        return record === undefined ? null : DevLoadedGraphStore.Copy(record)
    }

    /** Drops the pointer (the live graph becomes the active solution again); true when a record existed. */
    public async Clear(): Promise<boolean>
    {
        return this.records.Delete(DevLoadedGraphStore.RecordKey)
    }

    private static Copy(record: DevLoadedGraphRecord): DevLoadedGraphRecord
    {
        return { name: record.name, packages: record.packages.map(p => ({ id: p.id, version: p.version })), loadedAt: record.loadedAt }
    }
}
