/**
 * synclib - TypeScript/JavaScript wrapper for SQLite with automatic change tracking
 *
 * This library provides a simple way to use SQLite in web applications with
 * automatic change tracking for syncing across devices/clients.
 *
 * @example
 * ```typescript
 * import { SynclibDatabase, SynclibOperation } from '@synclib-io/core';
 *
 * // Open a database
 * const db = await SynclibDatabase.open({
 *   databaseName: 'myapp.db'
 * });
 *
 * // Create a table
 * db.exec(`
 *   CREATE TABLE IF NOT EXISTS users (
 *     id TEXT PRIMARY KEY,
 *     name TEXT NOT NULL,
 *     email TEXT NOT NULL
 *   )
 * `);
 *
 * // Insert data with change tracking
 * await db.write({
 *   tableName: 'users',
 *   rowId: '123',
 *   operation: SynclibOperation.INSERT,
 *   sql: `INSERT INTO users (id, name, email) VALUES (?, ?, ?)`,
 *   params: ['123', 'John Doe', 'john@example.com'],
 *   data: JSON.stringify({ id: '123', name: 'John Doe', email: 'john@example.com' })
 * });
 *
 * // Get pending changes to sync
 * const changes = db.getPendingChanges();
 * console.log(changes);
 *
 * // Mark changes as synced
 * await db.markSynced(changes[changes.length - 1].seqnum);
 * ```
 */

export { SynclibDatabase } from './database';
export type { SqliteDriver } from './driver';
export {
  SynclibOperation,
  SynclibException,
  type Change,
  type SynclibConfig,
  type WriteOptions,
  type ApplyRemoteOptions,
} from './types';
export {
  MerkleComputer,
  DEFAULT_BLOCK_SIZE,
  type MerkleInfo,
  type BlockHashResult,
} from './merkle';

// Cross-platform hash functions (WASM, or plain JavaScript via useJsHasher)
export {
  initSynclibHash,
  useJsHasher,
  isInitialized,
  sha256Hex,
  buildSortedJson,
  rowHash,
  rowHashFromObject,
  blockHash,
  merkleRoot,
  fallback as hashFallback,
} from './synclib_hash';
