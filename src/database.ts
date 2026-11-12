import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import type { SqliteDriver } from './driver';
import type {
  Change,
  SynclibConfig,
  SynclibOperation,
  WriteOptions,
  ApplyRemoteOptions,
} from './types';
import { SynclibException } from './types';

/**
 * SynclibDatabase - SQLite database with automatic change tracking
 *
 * This class provides a wrapper around sql.js that automatically tracks
 * all write operations for syncing across devices/clients.
 */
export class SynclibDatabase {
  // The SQLite underneath: sql.js in a browser (open), or any synchronous
  // SQLite through a driver (openWith), such as expo-sqlite on a phone.
  private db: SqliteDriver | null = null;
  // Only the sql.js database lives in memory and is saved to IndexedDB; a
  // driver's database is already durable (a file on the device).
  private persistToIndexedDB = false;
  private config: SynclibConfig;
  private inBulkMode = false;
  private static sqlJsInstance: any = null;

  // Local change listeners for reactive notifications
  private localChangeListeners = new Set<(change: Change) => void>();

  // Debounced IndexedDB persistence. `saveToIndexedDB()` serializes the ENTIRE
  // database (`db.export()`) and rewrites the whole IDB blob — O(db size). Doing
  // that after EVERY write (every applyRemote, every endBulkRemote batch) made a
  // streaming sync stall the main thread progressively worse as the local DB
  // grew: 60 sector batches meant 60 full-DB serializations, each bigger than
  // the last. Now a burst of writes coalesces into a single save shortly after.
  // Durability is relaxed by at most `SAVE_DEBOUNCE_MS`; for server-applied rows
  // that is safe (they re-pull), and `flushSave()` drains synchronously on close
  // and on page-hide so an exit can't strand a pending write.
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveDirty = false;
  private onHide?: () => void;
  private static readonly SAVE_DEBOUNCE_MS = 750;

  private constructor(config: SynclibConfig) {
    this.config = config;
  }

  /**
   * Open a database connection
   *
   * @param config - Database configuration
   * @returns Promise resolving to a SynclibDatabase instance
   */
  static async open(config: SynclibConfig): Promise<SynclibDatabase> {
    const instance = new SynclibDatabase(config);
    await instance.initialize();
    return instance;
  }

  /**
   * Open on a SQLite of your own: anything with the synchronous SqliteDriver
   * calls (see `@synclib-io/core/expo` for expo-sqlite). Nothing is saved to
   * IndexedDB; the driver's database is its own storage.
   */
  static openWith(driver: SqliteDriver, config: SynclibConfig): SynclibDatabase {
    const instance = new SynclibDatabase(config);
    instance.db = driver;
    instance.createSynclibTables();
    return instance;
  }

  /**
   * Initialize the database and create required tables
   */
  private async initialize(): Promise<void> {
    // Initialize sql.js if not already done
    if (!SynclibDatabase.sqlJsInstance) {
      SynclibDatabase.sqlJsInstance = await initSqlJs({
        locateFile: (file) => {
          if (this.config.wasmUrl) {
            return this.config.wasmUrl;
          }
          return `https://sql.js.org/dist/${file}`;
        },
      });
    }

    // Try to load existing database from IndexedDB
    const savedDb = await this.loadFromIndexedDB();

    const sqlJsDb: SqlJsDatabase = savedDb
      ? new SynclibDatabase.sqlJsInstance.Database(savedDb)
      : new SynclibDatabase.sqlJsInstance.Database();
    this.db = sqlJsDriver(sqlJsDb);
    this.persistToIndexedDB = true;

    this.createSynclibTables();

    // Save to IndexedDB after initialization
    this.scheduleSave();
  }

  /** The change log and metadata tables, created if they don't exist. */
  private createSynclibTables(): void {
    // Create synclib tables if they don't exist
    // Note: Using table_name instead of "table" to avoid SQLite reserved keyword issues
    this.exec(`
      CREATE TABLE IF NOT EXISTS _synclib_changes (
        seqnum INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT NOT NULL,
        rowId TEXT NOT NULL,
        operation TEXT NOT NULL,
        data TEXT,
        synced INTEGER DEFAULT 0
      )
    `);

    this.exec(`
      CREATE TABLE IF NOT EXISTS _synclib_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
  }

  /**
   * Load database from IndexedDB
   */
  private async loadFromIndexedDB(): Promise<Uint8Array | null> {
    if (typeof window === 'undefined' || !window.indexedDB) {
      return null;
    }

    return new Promise((resolve, reject) => {
      const request = indexedDB.open('synclib_databases', 1);

      request.onerror = () => reject(request.error);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains('databases')) {
          db.createObjectStore('databases');
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction(['databases'], 'readonly');
        const store = transaction.objectStore('databases');
        const getRequest = store.get(this.config.databaseName);

        getRequest.onsuccess = () => {
          resolve(getRequest.result || null);
        };

        getRequest.onerror = () => reject(getRequest.error);
      };
    });
  }

  /**
   * Save database to IndexedDB
   */
  private async saveToIndexedDB(): Promise<void> {
    if (typeof window === 'undefined' || !window.indexedDB || !this.db || !this.db.export) {
      return;
    }

    const data = this.db.export();

    return new Promise((resolve, reject) => {
      const request = indexedDB.open('synclib_databases', 1);

      request.onerror = () => reject(request.error);

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains('databases')) {
          db.createObjectStore('databases');
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction(['databases'], 'readwrite');
        const store = transaction.objectStore('databases');
        const putRequest = store.put(data, this.config.databaseName);

        putRequest.onsuccess = () => resolve();
        putRequest.onerror = () => reject(putRequest.error);
      };
    });
  }

  /**
   * Ensure database is open
   */
  private ensureOpen(): void {
    if (!this.db) {
      throw new SynclibException('Database is not open');
    }
  }

  /**
   * Coalesced persistence: schedule ONE `saveToIndexedDB()` per burst of writes
   * instead of running it on every write. See the field docs for why. A no-op
   * outside the browser (Node has no IndexedDB); the in-memory DB already holds
   * the data, so callers never need to await the save.
   */
  private scheduleSave(): void {
    if (!this.persistToIndexedDB) return;
    if (typeof window === 'undefined' || !window.indexedDB) return;
    this.saveDirty = true;
    if (this.saveTimer !== null) return; // a save is already scheduled — coalesce

    // Register a page-hide flush once, so a debounced write can't be lost when
    // the tab is backgrounded or closed inside the debounce window.
    if (!this.onHide && typeof document !== 'undefined') {
      this.onHide = () => {
        if (document.visibilityState === 'hidden') void this.flushSave();
      };
      document.addEventListener('visibilitychange', this.onHide);
    }

    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.saveDirty) return;
      this.saveDirty = false;
      void this.saveToIndexedDB().catch((e) => {
        this.saveDirty = true; // let the next write reschedule
        console.warn('[synclib] debounced save failed:', e);
      });
    }, SynclibDatabase.SAVE_DEBOUNCE_MS);
  }

  /**
   * Run any pending debounced save immediately. Call before closing the DB or
   * on page unload so a coalesced write is durable before the handle goes away.
   */
  async flushSave(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.saveDirty) {
      this.saveDirty = false;
      await this.saveToIndexedDB();
    }
  }

  /**
   * Execute SQL without change tracking (for DDL, schema changes, etc.)
   *
   * @param sql - SQL statement to execute
   */
  exec(sql: string): void {
    this.ensureOpen();
    try {
      this.db!.run(sql);
    } catch (error) {
      throw new SynclibException(`Exec failed: ${error}`);
    }
  }

  /**
   * Execute a read query
   *
   * @param sql - SQL SELECT statement
   * @param params - Optional bind parameters for the query
   * @returns Array of result rows
   */
  read(sql: string, params?: any[]): Array<Record<string, any>> {
    this.ensureOpen();
    try {
      return this.db!.all(sql, params);
    } catch (error) {
      throw new SynclibException(`Read failed: ${error}`);
    }
  }

  /**
   * Execute a write operation with change tracking
   *
   * @param options - Write operation options
   */
  async write(options: WriteOptions): Promise<void> {
    this.ensureOpen();

    const { tableName, rowId, operation, sql, params, data } = options;

    try {
      // Execute the SQL
      if (params && params.length > 0) {
        this.db!.run(sql, params);
      } else {
        this.db!.run(sql);
      }

      // Record the change
      this.db!.run(
        `INSERT INTO _synclib_changes (table_name, rowId, operation, data, synced)
         VALUES (?, ?, ?, ?, 0)`,
        [tableName, rowId, operation, data || null]
      );

      // Save to IndexedDB
      this.scheduleSave();

      // Notify listeners of the local change
      const change: Change = {
        seqnum: 0, // Actual seqnum assigned by SQLite, not easily retrievable here
        tableName,
        rowId,
        operation,
        data: data ?? null,
      };
      for (const listener of this.localChangeListeners) {
        listener(change);
      }
    } catch (error) {
      throw new SynclibException(`Write failed: ${error}`);
    }
  }

  /**
   * Apply a remote change without creating a local change record
   *
   * @param options - Apply remote options
   */
  async applyRemote(options: ApplyRemoteOptions): Promise<void> {
    this.ensureOpen();

    const { sql, params } = options;

    try {
      // Execute the SQL without tracking
      if (params && params.length > 0) {
        this.db!.run(sql, params);
      } else {
        this.db!.run(sql);
      }

      // Save to IndexedDB
      this.scheduleSave();
    } catch (error) {
      throw new SynclibException(`Apply remote failed: ${error}`);
    }
  }

  /**
   * Get pending changes that haven't been synced
   *
   * @param limit - Maximum number of changes to retrieve (default: 100)
   * @returns Array of pending changes
   */
  getPendingChanges(limit: number = 100): Change[] {
    this.ensureOpen();

    try {
      const results = this.read(
        `SELECT seqnum, table_name as tableName, rowId, operation, data
         FROM _synclib_changes
         WHERE synced = 0
         ORDER BY seqnum ASC
         LIMIT ${limit}`
      );

      return results.map((row) => ({
        seqnum: row.seqnum as number,
        tableName: row.tableName as string,
        rowId: row.rowId as string,
        operation: row.operation as SynclibOperation,
        data: row.data as string | null,
      }));
    } catch (error) {
      throw new SynclibException(`Get pending changes failed: ${error}`);
    }
  }

  /**
   * Mark changes as synced up to the given sequence number
   *
   * @param seqnum - Sequence number up to and including which to mark as synced
   */
  async markSynced(seqnum: number): Promise<void> {
    this.ensureOpen();

    try {
      this.db!.run(
        `UPDATE _synclib_changes SET synced = 1 WHERE seqnum <= ?`,
        [seqnum]
      );

      // Save to IndexedDB
      this.scheduleSave();
    } catch (error) {
      throw new SynclibException(`Mark synced failed: ${error}`);
    }
  }

  /**
   * Delete a specific change by sequence number.
   * Use this for precise cleanup after server acknowledgment.
   *
   * @param seqnum - Sequence number of the change to delete
   */
  async deleteChange(seqnum: number): Promise<void> {
    this.ensureOpen();

    try {
      this.db!.run(
        `DELETE FROM _synclib_changes WHERE seqnum = ?`,
        [seqnum]
      );

      // Save to IndexedDB
      this.scheduleSave();
    } catch (error) {
      throw new SynclibException(`Delete change failed: ${error}`);
    }
  }

  /**
   * Subscribe to local change notifications.
   * Listener is called immediately when write operations occur.
   *
   * @param listener - Callback function receiving the change
   * @returns Unsubscribe function
   */
  onLocalChange(listener: (change: Change) => void): () => void {
    this.localChangeListeners.add(listener);
    return () => this.localChangeListeners.delete(listener);
  }

  /**
   * Begin bulk remote operation mode (transaction)
   */
  beginBulkRemote(): void {
    this.ensureOpen();
    if (this.inBulkMode) {
      throw new SynclibException('Already in bulk mode');
    }

    this.exec('BEGIN TRANSACTION');
    this.inBulkMode = true;
  }

  /**
   * Execute SQL in bulk remote mode
   *
   * @param sql - SQL statement to execute
   */
  execBulkRemote(sql: string): void {
    this.ensureOpen();
    if (!this.inBulkMode) {
      throw new SynclibException('Not in bulk mode. Call beginBulkRemote() first.');
    }

    this.exec(sql);
  }

  /**
   * End bulk remote mode
   *
   * @param rollback - If true, rollback instead of commit
   */
  async endBulkRemote(rollback: boolean = false): Promise<void> {
    this.ensureOpen();
    if (!this.inBulkMode) {
      throw new SynclibException('Not in bulk mode');
    }

    try {
      if (rollback) {
        this.exec('ROLLBACK');
      } else {
        this.exec('COMMIT');
        this.scheduleSave();
      }
    } finally {
      this.inBulkMode = false;
    }
  }

  /**
   * Get current schema version
   *
   * @returns Schema version number
   */
  getSchemaVersion(): number {
    this.ensureOpen();

    try {
      const results = this.read(
        `SELECT value FROM _synclib_metadata WHERE key = 'schema_version'`
      );

      if (results.length === 0) {
        return 0;
      }

      return parseInt(results[0].value as string, 10) || 0;
    } catch (error) {
      throw new SynclibException(`Get schema version failed: ${error}`);
    }
  }

  /**
   * Set schema version
   *
   * @param version - Version number to set
   */
  async setSchemaVersion(version: number): Promise<void> {
    this.ensureOpen();

    try {
      this.db!.run(
        `INSERT OR REPLACE INTO _synclib_metadata (key, value) VALUES ('schema_version', ?)`,
        [version.toString()]
      );

      this.scheduleSave();
    } catch (error) {
      throw new SynclibException(`Set schema version failed: ${error}`);
    }
  }

  /**
   * Get metadata value by key
   *
   * @param key - Metadata key
   * @returns Value or null if not found
   */
  getMetadata(key: string): string | null {
    this.ensureOpen();

    try {
      const results = this.read(
        `SELECT value FROM _synclib_metadata WHERE key = ?`,
        [key]
      );

      if (results.length === 0) {
        return null;
      }

      return results[0].value as string;
    } catch (error) {
      throw new SynclibException(`Get metadata failed: ${error}`);
    }
  }

  /**
   * Set metadata value
   *
   * @param key - Metadata key
   * @param value - Value to set
   */
  async setMetadata(key: string, value: string): Promise<void> {
    this.ensureOpen();

    try {
      this.db!.run(
        `INSERT OR REPLACE INTO _synclib_metadata (key, value) VALUES (?, ?)`,
        [key, value]
      );

      this.scheduleSave();
    } catch (error) {
      throw new SynclibException(`Set metadata failed: ${error}`);
    }
  }

  /**
   * Export database as Uint8Array (for backup/export)
   *
   * @returns Database as binary data
   */
  export(): Uint8Array {
    this.ensureOpen();
    if (!this.db!.export) {
      throw new SynclibException('This database has no export: it is stored by its driver');
    }
    return this.db!.export();
  }

  /**
   * Close the database connection
   */
  async close(): Promise<void> {
    if (this.db) {
      // Drain any pending debounced save BEFORE the handle closes — a scheduled
      // save firing after `db.close()` would export a closed database.
      await this.flushSave();
      if (this.onHide && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', this.onHide);
        this.onHide = undefined;
      }
      this.db.close();
      this.db = null;
    }
  }

  /**
   * Check if database is open
   */
  get isOpen(): boolean {
    return this.db !== null;
  }
}

/**
 * sql.js as a SqliteDriver. `run` with no parameters runs every statement in
 * the string (sql.js `run`), as `exec` callers rely on; reads go through a
 * prepared statement, one object per row.
 */
function sqlJsDriver(db: SqlJsDatabase): SqliteDriver {
  return {
    run(sql, params) {
      if (params && params.length > 0) db.run(sql, params as any);
      else db.run(sql);
    },
    all(sql, params) {
      const rows: Array<Record<string, any>> = [];
      const stmt = db.prepare(sql);
      try {
        if (params && params.length > 0) stmt.bind(params as any);
        while (stmt.step()) rows.push(stmt.getAsObject());
      } finally {
        stmt.free();
      }
      return rows;
    },
    close() {
      db.close();
    },
    export() {
      return db.export();
    },
  };
}
