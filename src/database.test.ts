import { describe, it, expect, beforeEach } from 'vitest';
import { join } from 'path';
import initSqlJs from 'sql.js';
import { SynclibDatabase } from './database';
import { openExpoDatabase, type ExpoSQLiteDatabaseLike } from './expo';
import { SynclibOperation, SynclibException } from './types';

// sql.js's own WASM, from node_modules (its default is a URL Node can't open).
const sqlWasm = join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');

/** The web path: sql.js, saved to IndexedDB where there is one. */
const openWeb = (name: string) => SynclibDatabase.open({ databaseName: name, wasmUrl: sqlWasm });

/**
 * The phone path: a driver over an object shaped like expo-sqlite's
 * SQLiteDatabase (execSync, runSync, getAllSync, closeSync), backed here by
 * sql.js so it runs in Node.
 */
async function openExpoShaped(name: string): Promise<SynclibDatabase> {
  const SQL = await initSqlJs({ locateFile: () => sqlWasm });
  const raw = new SQL.Database();
  const like: ExpoSQLiteDatabaseLike = {
    execSync: (source) => void raw.exec(source),
    runSync: (source, params) => raw.run(source, params as any),
    getAllSync: (source, params) => {
      const stmt = raw.prepare(source);
      const rows: any[] = [];
      try {
        if (params.length > 0) stmt.bind(params as any);
        while (stmt.step()) rows.push(stmt.getAsObject());
      } finally {
        stmt.free();
      }
      return rows;
    },
    closeSync: () => raw.close(),
  };
  return openExpoDatabase(() => like, { databaseName: name });
}

describe.each([
  ['sql.js (web)', openWeb],
  ['a driver, as on a phone', openExpoShaped],
] as const)('SynclibDatabase on %s', (_engine, open) => {
  let db: SynclibDatabase;

  beforeEach(async () => {
    // Create a new database for each test
    db = await open(`test-${Date.now()}.db`);
  });

  it('should create a database and initialize tables', async () => {
    expect(db.isOpen).toBe(true);

    // Check if synclib tables exist
    const tables = db.read(`
      SELECT name FROM sqlite_master
      WHERE type='table' AND name LIKE '_synclib%'
    `);

    expect(tables.length).toBe(2);
    expect(tables.some((t) => t.name === '_synclib_changes')).toBe(true);
    expect(tables.some((t) => t.name === '_synclib_metadata')).toBe(true);
  });

  it('should execute DDL statements', () => {
    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL
      )
    `);

    const tables = db.read(`
      SELECT name FROM sqlite_master
      WHERE type='table' AND name='users'
    `);

    expect(tables.length).toBe(1);
  });

  it('should write data and track changes', async () => {
    // Create table
    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL
      )
    `);

    // Insert with tracking
    await db.write({
      tableName: 'users',
      rowId: '1',
      operation: SynclibOperation.INSERT,
      sql: `INSERT INTO users (id, name) VALUES (?, ?)`,
      params: ['1', 'John'],
      data: JSON.stringify({ id: '1', name: 'John' }),
    });

    // Verify data was inserted
    const users = db.read('SELECT * FROM users');
    expect(users.length).toBe(1);
    expect(users[0].name).toBe('John');

    // Verify change was tracked
    const changes = db.getPendingChanges();
    expect(changes.length).toBe(1);
    expect(changes[0].tableName).toBe('users');
    expect(changes[0].operation).toBe(SynclibOperation.INSERT);
  });

  it('should read data', () => {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)
    `);
    db.exec(`INSERT INTO users (id, name) VALUES ('1', 'Alice')`);
    db.exec(`INSERT INTO users (id, name) VALUES ('2', 'Bob')`);

    const users = db.read('SELECT * FROM users ORDER BY name');
    expect(users.length).toBe(2);
    expect(users[0].name).toBe('Alice');
    expect(users[1].name).toBe('Bob');
  });

  it('should mark changes as synced', async () => {
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)`);

    await db.write({
      tableName: 'users',
      rowId: '1',
      operation: SynclibOperation.INSERT,
      sql: `INSERT INTO users (id, name) VALUES ('1', 'John')`,
    });

    await db.write({
      tableName: 'users',
      rowId: '2',
      operation: SynclibOperation.INSERT,
      sql: `INSERT INTO users (id, name) VALUES ('2', 'Jane')`,
    });

    let changes = db.getPendingChanges();
    expect(changes.length).toBe(2);

    // Mark first change as synced
    await db.markSynced(changes[0].seqnum);

    changes = db.getPendingChanges();
    expect(changes.length).toBe(1);
    expect(changes[0].rowId).toBe('2');
  });

  it('should apply remote changes without tracking', async () => {
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)`);

    // Apply remote change (should not be tracked)
    await db.applyRemote({
      tableName: 'users',
      rowId: '1',
      operation: SynclibOperation.INSERT,
      sql: `INSERT INTO users (id, name) VALUES ('1', 'Remote User')`,
    });

    // Verify data was inserted
    const users = db.read('SELECT * FROM users');
    expect(users.length).toBe(1);

    // Verify no change was tracked
    const changes = db.getPendingChanges();
    expect(changes.length).toBe(0);
  });

  it('should handle schema versioning', async () => {
    // Initial version should be 0
    let version = db.getSchemaVersion();
    expect(version).toBe(0);

    // Set version
    await db.setSchemaVersion(1);
    version = db.getSchemaVersion();
    expect(version).toBe(1);

    // Update version
    await db.setSchemaVersion(5);
    version = db.getSchemaVersion();
    expect(version).toBe(5);
  });

  it('should handle bulk remote operations', async () => {
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)`);

    db.beginBulkRemote();

    db.execBulkRemote(`INSERT INTO users (id, name) VALUES ('1', 'User1')`);
    db.execBulkRemote(`INSERT INTO users (id, name) VALUES ('2', 'User2')`);
    db.execBulkRemote(`INSERT INTO users (id, name) VALUES ('3', 'User3')`);

    await db.endBulkRemote();

    const users = db.read('SELECT * FROM users');
    expect(users.length).toBe(3);

    // Bulk operations should not create change records
    const changes = db.getPendingChanges();
    expect(changes.length).toBe(0);
  });

  it('should rollback bulk operations', async () => {
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)`);

    db.beginBulkRemote();

    db.execBulkRemote(`INSERT INTO users (id, name) VALUES ('1', 'User1')`);
    db.execBulkRemote(`INSERT INTO users (id, name) VALUES ('2', 'User2')`);

    await db.endBulkRemote(true); // rollback

    const users = db.read('SELECT * FROM users');
    expect(users.length).toBe(0);
  });

  it('should export database', async () => {
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)`);
    db.exec(`INSERT INTO users (id, name) VALUES ('1', 'Test')`);

    if (open === openWeb) {
      const exported = db.export();
      expect(exported).toBeInstanceOf(Uint8Array);
      expect(exported.length).toBeGreaterThan(0);
    } else {
      // A driver's database is a file it keeps itself; there is nothing to export.
      expect(() => db.export()).toThrow(/stored by its driver/);
    }
  });

  it('should throw exception for operations on closed database', async () => {
    await db.close();

    expect(() => db.exec('SELECT 1')).toThrow(SynclibException);
    expect(() => db.read('SELECT 1')).toThrow(SynclibException);
  });
});
