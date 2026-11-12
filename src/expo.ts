/**
 * `@synclib-io/core/expo`: synclib on a phone, with expo-sqlite.
 *
 * A browser keeps synclib's database in sql.js and IndexedDB, neither of which
 * exists in React Native's Hermes. Here the database is a SQLite file on the
 * device, opened by expo-sqlite, and hashing uses the plain JavaScript hasher.
 * This entry point is separate so web bundles never include it, and expo-sqlite
 * is passed in rather than imported, so core doesn't depend on Expo:
 *
 *   import { openDatabaseSync } from 'expo-sqlite';
 *   import { openExpoDatabase } from '@synclib-io/core/expo';
 *   const db = openExpoDatabase(openDatabaseSync, { databaseName: 'app.db' });
 */
import { SynclibDatabase } from './database';
import { useJsHasher } from './synclib_hash';
import type { SqliteDriver } from './driver';
import type { SynclibConfig } from './types';

/** The part of expo-sqlite's SQLiteDatabase this uses (its *Sync calls). */
export interface ExpoSQLiteDatabaseLike {
  execSync(source: string): void;
  runSync(source: string, params: any[]): unknown;
  getAllSync<T = Record<string, any>>(source: string, params: any[]): T[];
  closeSync(): void;
}

/** expo-sqlite as a SqliteDriver. */
export function expoSqliteDriver(db: ExpoSQLiteDatabaseLike): SqliteDriver {
  // expo-sqlite binds string, number, boolean, null and Uint8Array; an
  // undefined parameter would throw, and sql.js binds it as NULL.
  const bind = (params?: unknown[]) => (params ?? []).map((p) => (p === undefined ? null : p));
  return {
    run(sql, params) {
      if (params && params.length > 0) db.runSync(sql, bind(params));
      else db.execSync(sql);
    },
    all(sql, params) {
      return db.getAllSync(sql, bind(params));
    },
    close() {
      db.closeSync();
    },
  };
}

/**
 * Open a synclib database on the device. `openDatabaseSync` is expo-sqlite's
 * own (pass it in). Also switches hashing to plain JavaScript, since Hermes
 * has no WebAssembly.
 */
export function openExpoDatabase(
  openDatabaseSync: (name: string) => ExpoSQLiteDatabaseLike,
  config: SynclibConfig
): SynclibDatabase {
  useJsHasher();
  return SynclibDatabase.openWith(expoSqliteDriver(openDatabaseSync(config.databaseName)), config);
}

export { SynclibDatabase };
export type { SqliteDriver };
