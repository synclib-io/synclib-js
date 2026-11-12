/**
 * `@synclib-io/core/expo`: the calls expo-sqlite gets, and that opening a
 * database there switches hashing to plain JavaScript (Hermes has no WASM).
 */
import { describe, it, expect } from 'vitest';
import { expoSqliteDriver, openExpoDatabase, type ExpoSQLiteDatabaseLike } from './expo';
import { isInitialized } from './synclib_hash';

function recorder() {
  const calls: Array<[string, string, any[]?]> = [];
  const db: ExpoSQLiteDatabaseLike = {
    execSync: (s) => void calls.push(['exec', s]),
    runSync: (s, p) => void calls.push(['run', s, p]),
    getAllSync: (s, p) => (calls.push(['all', s, p]), [] as any[]),
    closeSync: () => void calls.push(['close', '']),
  };
  return { db, calls };
}

describe('expoSqliteDriver', () => {
  it('statements without parameters go to execSync, with them to runSync; undefined binds as null', () => {
    const { db, calls } = recorder();
    const d = expoSqliteDriver(db);
    d.run('BEGIN TRANSACTION');
    d.run('INSERT INTO t VALUES (?, ?)', ['a', undefined]);
    d.all('SELECT * FROM t WHERE id = ?', ['a']);
    d.all('SELECT 1');
    d.close();
    expect(calls).toEqual([
      ['exec', 'BEGIN TRANSACTION'],
      ['run', 'INSERT INTO t VALUES (?, ?)', ['a', null]],
      ['all', 'SELECT * FROM t WHERE id = ?', ['a']],
      ['all', 'SELECT 1', []],
      ['close', ''],
    ]);
  });
});

describe('openExpoDatabase', () => {
  it('opens the named database, creates synclib\'s tables, and hashes in JavaScript', () => {
    const { db, calls } = recorder();
    const names: string[] = [];
    expect(isInitialized()).toBe(false);
    const opened = openExpoDatabase((name) => (names.push(name), db), { databaseName: 'app_shop_prod.db' });
    expect(opened.isOpen).toBe(true);
    expect(names).toEqual(['app_shop_prod.db']);
    expect(calls.filter(([k]) => k === 'exec').map(([, s]) => s.trim().split('\n')[0])).toEqual([
      'CREATE TABLE IF NOT EXISTS _synclib_changes (',
      'CREATE TABLE IF NOT EXISTS _synclib_metadata (',
    ]);
    expect(isInitialized()).toBe(true);
  });
});
