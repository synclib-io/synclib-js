/**
 * The SQLite a SynclibDatabase runs on. All calls are synchronous, as sql.js
 * and expo-sqlite's *Sync API are.
 */
export interface SqliteDriver {
  /**
   * Run SQL. With parameters it's one statement; without, the string may
   * hold several (DDL, BEGIN/COMMIT), and every one runs.
   */
  run(sql: string, params?: unknown[]): void;
  /** Run a query and return every row as an object keyed by column name. */
  all(sql: string, params?: unknown[]): Array<Record<string, any>>;
  close(): void;
  /** The whole database as bytes. Only in-memory engines (sql.js) have it. */
  export?(): Uint8Array;
}
