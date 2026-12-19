import { SynclibDatabase } from './database';
import { SynclibException } from './types';
import {
  isInitialized,
  buildSortedJson,
  rowHash as wasmRowHash,
  blockHash as wasmBlockHash,
  merkleRoot as wasmMerkleRoot,
  fallback,
} from './synclib_hash';

/**
 * Default number of rows per block for Merkle tree computation
 */
export const DEFAULT_BLOCK_SIZE = 100;

/**
 * Merkle tree info for a table
 */
export interface MerkleInfo {
  rootHash: string;
  blockCount: number;
  rowCount: number;
}

/**
 * Block hash result with row count
 */
export interface BlockHashResult {
  hash: string;
  rowCount: number;
}

/**
 * MerkleComputer - Computes Merkle tree hashes for database tables
 *
 * This class provides methods to compute row hashes, block hashes,
 * and Merkle roots for efficient sync integrity checking.
 *
 * Uses the shared synclib_hash library (WASM when available, fallback otherwise)
 * for cross-platform consistency with C, Elixir, and Dart implementations.
 *
 * Hash format: SHA256(row_id + '|' + sorted_json(row_data))
 */
export class MerkleComputer {
  private db: SynclibDatabase;

  /**
   * Columns to skip in hash computation.
   * row_hash: avoid circular dependency (hash including itself).
   */
  private skipColumns: string[];

  /**
   * Columns that store JSONB data and need parsing from strings to objects.
   * The C library recursively sorts JSON keys, so these must be objects (not strings)
   * to ensure cross-platform consistency.
   */
  private jsonbColumns: string[];
  private jsonbColumnsExplicit: boolean;

  // Same skip list as the server's pg_synclib_hash trigger (row_hash, seqnum).
  // With only row_hash skipped, every row's hash included its seqnum, which
  // the server leaves out, so every non-empty table mismatched on every check
  // and LWW repair re-sent all of it.
  constructor(db: SynclibDatabase, skipColumns: string[] = ['row_hash', 'seqnum'], jsonbColumns?: string[]) {
    this.db = db;
    this.skipColumns = skipColumns;
    this.jsonbColumnsExplicit = jsonbColumns !== undefined;
    this.jsonbColumns = jsonbColumns ?? ['document'];
  }

  /**
   * Parse JSONB string columns into objects so the C library can recursively sort keys.
   * When jsonbColumns was not explicitly passed, inspects PRAGMA table_info for
   * BLOB/JSONB columns (plus `document` if present) so columnar tables with
   * JSON/list columns hash identically without hardcoding `document`.
   */
  private parseJsonbColumns(row: Record<string, any>, tableName?: string): Record<string, any> {
    const cols = tableName ? this.jsonbColumnsFor(tableName) : this.jsonbColumns;
    if (cols.length === 0) return row;

    const result = { ...row };
    for (const col of cols) {
      const value = result[col];
      if (typeof value === 'string' && value.length > 0) {
        try {
          result[col] = JSON.parse(value);
        } catch {
          // If parsing fails, leave as-is
        }
      }
    }
    return result;
  }

  /**
   * Build sorted JSON from a row object using the shared hash library.
   */
  private columnCache = new Map<string, Set<string>>();
  private jsonbColumnCache = new Map<string, string[]>();

  invalidateColumnCache(): void {
    this.columnCache.clear();
    this.jsonbColumnCache.clear();
  }

  private jsonbColumnsFor(tableName: string): string[] {
    if (this.jsonbColumnsExplicit) return this.jsonbColumns;
    let cached = this.jsonbColumnCache.get(tableName);
    if (!cached) {
      const pragma = this.db.read(`PRAGMA table_info(${tableName})`);
      cached = pragma
        .filter((r: any) => {
          const name = String(r.name ?? '').toLowerCase();
          const type = String(r.type ?? '').toUpperCase();
          return name === 'document' || type.includes('JSON') || type.includes('BLOB');
        })
        .map((r: any) => String(r.name));
      this.jsonbColumnCache.set(tableName, cached);
    }
    return cached;
  }

  private localColumns(tableName: string): Set<string> {
    let cols = this.columnCache.get(tableName);
    if (!cols) {
      cols = new Set(this.db.read(`PRAGMA table_info(${tableName})`).map((r: any) => String(r.name)));
      this.columnCache.set(tableName, cols);
    }
    return cols;
  }

  private getSortedJson(row: Record<string, any>, tableName?: string): string {
    return buildSortedJson(this.parseJsonbColumns(row, tableName), this.skipColumns);
  }

  /**
   * Compute row hash using WASM or fallback.
   */
  private async computeRowHash(rowId: string, sortedJson: string): Promise<string> {
    if (isInitialized()) {
      return wasmRowHash(rowId, sortedJson);
    }
    return fallback.rowHash(rowId, sortedJson);
  }

  /**
   * Compute block hash using WASM or fallback.
   */
  private async computeBlockHash(rowHashes: string[]): Promise<string> {
    if (isInitialized()) {
      return wasmBlockHash(rowHashes);
    }
    return fallback.blockHash(rowHashes);
  }

  /**
   * Build merkle root using WASM or fallback.
   */
  private async computeMerkleRoot(blockHashes: string[]): Promise<string> {
    if (isInitialized()) {
      return wasmMerkleRoot(blockHashes);
    }
    return fallback.merkleRoot(blockHashes);
  }

  /**
   * Compute hash for a single row
   *
   * Format: SHA256(row_id + '|' + sorted_json(row_data))
   *
   * @param tableName - Name of the table
   * @param rowId - Primary key value of the row
   * @param primaryKeyColumn - Name of the primary key column (default: 'id')
   * @returns Hex-encoded SHA256 hash
   */
  async rowHash(
    tableName: string,
    rowId: string,
    primaryKeyColumn: string = 'id'
  ): Promise<string> {
    // Query the row
    const rows = this.db.read(
      `SELECT * FROM ${tableName} WHERE ${primaryKeyColumn} = '${rowId}'`
    );

    if (rows.length === 0) {
      throw new SynclibException(`Row not found: ${tableName}.${rowId}`);
    }

    const row = rows[0];
    const sortedJson = this.getSortedJson(row, tableName);
    return this.computeRowHash(rowId, sortedJson);
  }

  /**
   * Compute hash for a block of rows
   *
   * Rows are ordered by primary key and combined: SHA256(hash1 + hash2 + ...)
   *
   * @param tableName - Name of the table
   * @param blockIndex - Zero-based block index
   * @param blockSize - Number of rows per block
   * @param primaryKeyColumn - Name of the primary key column (default: 'id')
   * @returns Block hash result with hash and row count
   */
  async blockHash(
    tableName: string,
    blockIndex: number,
    blockSize: number = DEFAULT_BLOCK_SIZE,
    primaryKeyColumn: string = 'id',
    hashColumns?: string[],
    scopedRowIds?: string[]
  ): Promise<BlockHashResult> {
    const offset = blockIndex * blockSize;
    const scopeFilter = scopedRowIds != null
      ? `AND ${primaryKeyColumn} IN (${scopedRowIds.map(id => `'${id}'`).join(',') || "'__none__'"})`
      : '';

    // Fast path, same as the Dart client: hash the row_hash values the server
    // computed and sent with each row. The client never recomputes content,
    // so stripped (paywalled) documents, server-only columns (embeddings,
    // scope_ids) and number formatting can't cause a mismatch; a missing,
    // extra or stale row still does. NULL becomes the '' sentinel, as on the
    // server, so a row that never got a server hash triggers repair.
    try {
      const stored = this.db.read(
        `SELECT COALESCE(row_hash, '') AS row_hash FROM ${tableName} WHERE deleted_at IS NULL ${scopeFilter} ` +
          `ORDER BY ${primaryKeyColumn} LIMIT ${blockSize} OFFSET ${offset}`
      );
      if (stored.length > 0) {
        const hashes = stored.map((r) => String(r.row_hash ?? ''));
        return { hash: await this.computeBlockHash(hashes), rowCount: hashes.length };
      }
    } catch {
      // No row_hash column (an older local table): hash the row content.
    }

    // When hashColumns is set, SELECT only id + those columns (very fast)
    // Otherwise SELECT * (existing behavior)
    let selectSql: string;
    if (hashColumns) {
      // A hashed column this local table lacks (an app created before the
      // column existed) hashes as null instead of failing the whole table.
      const present = this.localColumns(tableName);
      const cols = [primaryKeyColumn, ...hashColumns]
        .map((c) => (present.has(c) ? c : `NULL AS ${c}`))
        .join(', ');
      selectSql = `SELECT ${cols} FROM ${tableName} WHERE deleted_at IS NULL ${scopeFilter} ORDER BY ${primaryKeyColumn} LIMIT ${blockSize} OFFSET ${offset}`;
    } else {
      selectSql = `SELECT * FROM ${tableName} WHERE deleted_at IS NULL ${scopeFilter} ORDER BY ${primaryKeyColumn} LIMIT ${blockSize} OFFSET ${offset}`;
    }

    const rows = this.db.read(selectSql);

    if (rows.length === 0) {
      return { hash: '', rowCount: 0 };
    }

    // Compute hash for each row
    const rowHashes: string[] = [];
    for (const row of rows) {
      const rowId = String(row[primaryKeyColumn]);
      // When using hashColumns, skip the skipColumns filter (row already has only the right columns)
      const parsed = this.parseJsonbColumns(row, tableName);
      const sortedJson = hashColumns ? buildSortedJson(parsed, []) : buildSortedJson(parsed, this.skipColumns);
      const hash = await this.computeRowHash(rowId, sortedJson);
      rowHashes.push(hash);
    }

    // Compute block hash from row hashes
    const hash = await this.computeBlockHash(rowHashes);
    return { hash, rowCount: rows.length };
  }

  /**
   * Compute Merkle root for a table
   *
   * @param tableName - Name of the table
   * @param blockSize - Number of rows per block (default: 100)
   * @param primaryKeyColumn - Name of the primary key column (default: 'id')
   * @returns Merkle info with root hash, block count, and row count
   */
  async merkleRoot(
    tableName: string,
    blockSize: number = DEFAULT_BLOCK_SIZE,
    primaryKeyColumn: string = 'id',
    hashColumns?: string[],
    scopedRowIds?: string[]
  ): Promise<MerkleInfo> {
    // Get total row count
    const scopeFilter = scopedRowIds != null
      ? `AND ${primaryKeyColumn} IN (${scopedRowIds.map(id => `'${id}'`).join(',') || "'__none__'"})`
      : '';
    const countResult = this.db.read(`SELECT COUNT(*) as count FROM ${tableName} WHERE deleted_at IS NULL ${scopeFilter}`);
    const rowCount = (countResult[0]?.count as number) || 0;

    if (rowCount === 0) {
      return {
        rootHash: '',
        blockCount: 0,
        rowCount: 0,
      };
    }

    // Calculate number of blocks
    const blockCount = Math.ceil(rowCount / blockSize);

    // Get all block hashes
    const blockHashes: string[] = [];
    for (let i = 0; i < blockCount; i++) {
      const result = await this.blockHash(tableName, i, blockSize, primaryKeyColumn, hashColumns, scopedRowIds);
      blockHashes.push(result.hash);
    }

    // Build Merkle root from block hashes
    const rootHash = await this.computeMerkleRoot(blockHashes);

    return {
      rootHash,
      blockCount,
      rowCount,
    };
  }

  /**
   * Get all block hashes for a table
   *
   * @param tableName - Name of the table
   * @param blockSize - Number of rows per block (default: 100)
   * @param primaryKeyColumn - Name of the primary key column (default: 'id')
   * @returns Array of block hashes
   */
  async merkleBlockHashes(
    tableName: string,
    blockSize: number = DEFAULT_BLOCK_SIZE,
    primaryKeyColumn: string = 'id',
    hashColumns?: string[],
    scopedRowIds?: string[]
  ): Promise<string[]> {
    // Get total row count
    const scopeFilter = scopedRowIds != null
      ? `AND ${primaryKeyColumn} IN (${scopedRowIds.map(id => `'${id}'`).join(',') || "'__none__'"})`
      : '';
    const countResult = this.db.read(`SELECT COUNT(*) as count FROM ${tableName} WHERE deleted_at IS NULL ${scopeFilter}`);
    const rowCount = (countResult[0]?.count as number) || 0;

    if (rowCount === 0) {
      return [];
    }

    // Calculate number of blocks
    const blockCount = Math.ceil(rowCount / blockSize);

    // Get all block hashes
    const blockHashes: string[] = [];
    for (let i = 0; i < blockCount; i++) {
      const result = await this.blockHash(tableName, i, blockSize, primaryKeyColumn, hashColumns, scopedRowIds);
      blockHashes.push(result.hash);
    }

    return blockHashes;
  }

  /**
   * Get row IDs in a specific block
   *
   * @param tableName - Name of the table
   * @param blockIndex - Zero-based block index
   * @param blockSize - Number of rows per block (default: 100)
   * @param primaryKeyColumn - Name of the primary key column (default: 'id')
   * @returns Array of row IDs
   */
  getBlockRowIds(
    tableName: string,
    blockIndex: number,
    blockSize: number = DEFAULT_BLOCK_SIZE,
    primaryKeyColumn: string = 'id',
    scopedRowIds?: string[]
  ): string[] {
    const offset = blockIndex * blockSize;
    const scopeFilter = scopedRowIds != null
      ? `AND ${primaryKeyColumn} IN (${scopedRowIds.map(id => `'${id}'`).join(',') || "'__none__'"})`
      : '';

    const rows = this.db.read(
      `SELECT ${primaryKeyColumn} FROM ${tableName} WHERE deleted_at IS NULL ${scopeFilter} ORDER BY ${primaryKeyColumn} LIMIT ${blockSize} OFFSET ${offset}`
    );

    return rows.map((row) => String(row[primaryKeyColumn]));
  }

  /**
   * Get all row IDs for a table (excluding soft-deleted).
   */
  getAllRowIds(
    tableName: string,
    primaryKeyColumn: string = 'id'
  ): string[] {
    const rows = this.db.read(
      `SELECT ${primaryKeyColumn} FROM ${tableName} WHERE deleted_at IS NULL ORDER BY ${primaryKeyColumn}`
    );
    return rows.map((row) => String(row[primaryKeyColumn]));
  }

  /**
   * Compare Merkle roots between local and remote
   *
   * @param tableName - Name of the table
   * @param remoteRootHash - Root hash from remote
   * @param blockSize - Number of rows per block
   * @returns True if roots match
   */
  async compareRoots(
    tableName: string,
    remoteRootHash: string,
    blockSize: number = DEFAULT_BLOCK_SIZE
  ): Promise<boolean> {
    const localInfo = await this.merkleRoot(tableName, blockSize);
    return localInfo.rootHash === remoteRootHash;
  }

  /**
   * Find differing blocks between local and remote
   *
   * @param tableName - Name of the table
   * @param remoteBlockHashes - Block hashes from remote
   * @param blockSize - Number of rows per block
   * @returns Array of block indices that differ
   */
  async findDifferingBlocks(
    tableName: string,
    remoteBlockHashes: string[],
    blockSize: number = DEFAULT_BLOCK_SIZE
  ): Promise<number[]> {
    const localBlockHashes = await this.merkleBlockHashes(tableName, blockSize);
    const differingBlocks: number[] = [];

    const maxBlocks = Math.max(localBlockHashes.length, remoteBlockHashes.length);

    for (let i = 0; i < maxBlocks; i++) {
      const localHash = localBlockHashes[i] || '';
      const remoteHash = remoteBlockHashes[i] || '';

      if (localHash !== remoteHash) {
        differingBlocks.push(i);
      }
    }

    return differingBlocks;
  }
}
