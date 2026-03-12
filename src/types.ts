/**
 * Operation types for database changes
 */
export enum SynclibOperation {
  INSERT = 'insert',
  UPDATE = 'update',
  DELETE = 'delete',
}

/**
 * Represents a tracked database change
 */
export interface Change {
  seqnum: number;
  tableName: string;
  rowId: string;
  operation: SynclibOperation;
  data?: string | null;
}

/**
 * Configuration options for opening a database
 */
export interface SynclibConfig {
  /**
   * Name of the database (used for IndexedDB storage in browsers)
   */
  databaseName: string;

  /**
   * Optional: URL to sqlite3.wasm file
   * If not provided, will use sql.js default
   */
  wasmUrl?: string;
}

/**
 * Exception thrown when a synclib operation fails
 */
export class SynclibException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SynclibException';
  }
}

/**
 * Options for write operations
 */
export interface WriteOptions {
  tableName: string;
  rowId: string;
  operation: SynclibOperation;
  sql: string;
  params?: any[];
  data?: string | null;
}

/**
 * Options for applying remote changes
 */
export interface ApplyRemoteOptions {
  tableName: string;
  rowId: string;
  operation: SynclibOperation;
  sql: string;
  params?: any[];
  data?: string | null;
}
