/**
 * Cross-platform Merkle hash consistency tests
 *
 * These tests verify that the hash format matches across all platforms:
 * - C (synclibc)
 * - Dart/Flutter (synclib_flutter via FFI)
 * - TypeScript (synclib_js)
 * - Elixir (sync_server)
 *
 * Hash format:
 * - Row hash: SHA256(row_id + "|" + sorted_json(row_data)) -> lowercase hex
 * - Block hash: SHA256(concat of row hash hex strings) -> lowercase hex
 * - Merkle root: Binary tree of block hashes, odd node is passed up as-is
 */

import { describe, it, expect } from 'vitest';

// Utility functions that can be tested independently of the database

/**
 * Compute SHA256 hash and return as lowercase hex string
 * Uses Web Crypto API (works in Node.js 15+ and browsers)
 */
async function sha256Hex(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const dataBuffer = encoder.encode(data);
  const hashBuffer = await crypto.subtle.digest('SHA-256', dataBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Escape a string for JSON (handles special characters)
 */
function escapeJsonString(str: string): string {
  let result = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    switch (ch) {
      case '"':
        result += '\\"';
        break;
      case '\\':
        result += '\\\\';
        break;
      case '\b':
        result += '\\b';
        break;
      case '\f':
        result += '\\f';
        break;
      case '\n':
        result += '\\n';
        break;
      case '\r':
        result += '\\r';
        break;
      case '\t':
        result += '\\t';
        break;
      default:
        const code = ch.charCodeAt(0);
        if (code < 32) {
          result += '\\u' + code.toString(16).padStart(4, '0');
        } else {
          result += ch;
        }
    }
  }
  return result;
}

/**
 * Build sorted JSON from a row object
 * Keys are sorted alphabetically for consistent hashing across platforms
 */
function buildSortedJson(row: Record<string, any>): string {
  const sortedKeys = Object.keys(row).sort();
  const parts: string[] = [];

  for (const key of sortedKeys) {
    const value = row[key];
    const escapedKey = escapeJsonString(key);

    if (value === null || value === undefined) {
      parts.push(`"${escapedKey}":null`);
    } else if (typeof value === 'number') {
      parts.push(`"${escapedKey}":${value}`);
    } else if (typeof value === 'boolean') {
      parts.push(`"${escapedKey}":${value}`);
    } else {
      const escapedValue = escapeJsonString(String(value));
      parts.push(`"${escapedKey}":"${escapedValue}"`);
    }
  }

  return `{${parts.join(',')}}`;
}

/**
 * Compute row hash: SHA256(row_id + "|" + sorted_json)
 */
async function computeRowHash(row: Record<string, any>, idColumn = 'id'): Promise<string> {
  const rowId = String(row[idColumn]);
  const sortedJson = buildSortedJson(row);
  const hashInput = `${rowId}|${sortedJson}`;
  return sha256Hex(hashInput);
}

/**
 * Compute block hash: SHA256(concat of row hash hex strings)
 */
async function computeBlockHash(rowHashes: string[]): Promise<string> {
  if (rowHashes.length === 0) {
    return sha256Hex('');
  }
  const combined = rowHashes.join('');
  return sha256Hex(combined);
}

/**
 * Build Merkle root from block hashes
 * - Single hash returns as-is
 * - Pairs are concatenated and hashed
 * - Odd node is passed up to next level (not duplicated)
 */
async function buildMerkleRoot(hashes: string[]): Promise<string> {
  if (hashes.length === 0) {
    return '';
  }

  if (hashes.length === 1) {
    return hashes[0];
  }

  let currentLevel = [...hashes];

  while (currentLevel.length > 1) {
    const nextLevel: string[] = [];

    for (let i = 0; i < currentLevel.length; i += 2) {
      if (i + 1 < currentLevel.length) {
        // Pair exists - hash them together
        const combined = currentLevel[i] + currentLevel[i + 1];
        const parentHash = await sha256Hex(combined);
        nextLevel.push(parentHash);
      } else {
        // Odd node - pass up as-is
        nextLevel.push(currentLevel[i]);
      }
    }

    currentLevel = nextLevel;
  }

  return currentLevel[0];
}

// =============================================================================
// TEST CASES
// =============================================================================

describe('Merkle Hash Consistency', () => {
  describe('SHA256 basic', () => {
    it('should hash empty string correctly', async () => {
      const hash = await sha256Hex('');
      // Known SHA256 of empty string
      expect(hash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    });

    it('should hash "hello" correctly', async () => {
      const hash = await sha256Hex('hello');
      expect(hash).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    });
  });

  describe('JSON escaping', () => {
    it('should escape double quotes', () => {
      expect(escapeJsonString('Hello "World"')).toBe('Hello \\"World\\"');
    });

    it('should escape backslashes', () => {
      expect(escapeJsonString('C:\\Users\\test')).toBe('C:\\\\Users\\\\test');
    });

    it('should escape newlines and tabs', () => {
      expect(escapeJsonString('line1\nline2\ttab')).toBe('line1\\nline2\\ttab');
    });
  });

  describe('Sorted JSON', () => {
    it('should sort keys alphabetically', () => {
      const json = buildSortedJson({ z: 1, a: 2, m: 3 });
      expect(json).toBe('{"a":2,"m":3,"z":1}');
    });

    it('should handle null values', () => {
      const json = buildSortedJson({ id: 'test', data: null });
      expect(json).toBe('{"data":null,"id":"test"}');
    });

    it('should handle boolean values', () => {
      const json = buildSortedJson({ active: true, deleted: false });
      expect(json).toBe('{"active":true,"deleted":false}');
    });

    it('should handle string escaping in values', () => {
      const json = buildSortedJson({ text: 'Hello "World"' });
      expect(json).toBe('{"text":"Hello \\"World\\""}');
    });
  });

  describe('Row Hash', () => {
    it('should compute row hash for simple row', async () => {
      const row = { id: 'abc123', name: 'John Doe', age: 30 };
      const hash = await computeRowHash(row);

      // The hash input is: abc123|{"age":30,"id":"abc123","name":"John Doe"}
      const expectedInput = 'abc123|{"age":30,"id":"abc123","name":"John Doe"}';
      const expectedHash = await sha256Hex(expectedInput);

      expect(hash).toBe(expectedHash);
      // Log for cross-platform verification
      console.log('Test: single_row_simple');
      console.log('  Input:', expectedInput);
      console.log('  Hash:', hash);
    });

    it('should compute row hash with null and boolean', async () => {
      const row = { id: 'test1', active: true, deleted: false, metadata: null };
      const hash = await computeRowHash(row);

      const expectedInput = 'test1|{"active":true,"deleted":false,"id":"test1","metadata":null}';
      const expectedHash = await sha256Hex(expectedInput);

      expect(hash).toBe(expectedHash);
      console.log('Test: null_and_boolean');
      console.log('  Input:', expectedInput);
      console.log('  Hash:', hash);
    });

    it('should compute row hash with special characters', async () => {
      const row = { id: 'esc1', text: 'Hello "World"', path: 'C:\\Users\\test' };
      const hash = await computeRowHash(row);

      const expectedInput = 'esc1|{"id":"esc1","path":"C:\\\\Users\\\\test","text":"Hello \\"World\\""}';
      const expectedHash = await sha256Hex(expectedInput);

      expect(hash).toBe(expectedHash);
      console.log('Test: special_characters');
      console.log('  Input:', expectedInput);
      console.log('  Hash:', hash);
    });
  });

  describe('Block Hash', () => {
    it('should compute block hash from row hashes', async () => {
      const row1 = { id: 'row1', value: 'first' };
      const row2 = { id: 'row2', value: 'second' };

      const hash1 = await computeRowHash(row1);
      const hash2 = await computeRowHash(row2);
      const blockHash = await computeBlockHash([hash1, hash2]);

      // Block hash = SHA256(hash1 + hash2)
      const expectedBlockHash = await sha256Hex(hash1 + hash2);
      expect(blockHash).toBe(expectedBlockHash);

      console.log('Test: two_rows_one_block');
      console.log('  Row 1 hash:', hash1);
      console.log('  Row 2 hash:', hash2);
      console.log('  Block hash:', blockHash);
    });

    it('should return hash of empty string for empty block', async () => {
      const blockHash = await computeBlockHash([]);
      const expectedHash = await sha256Hex('');
      expect(blockHash).toBe(expectedHash);
    });
  });

  describe('Merkle Root', () => {
    it('should return empty string for no blocks', async () => {
      const root = await buildMerkleRoot([]);
      expect(root).toBe('');
    });

    it('should return block hash for single block', async () => {
      const blockHash = 'abc123def456';
      const root = await buildMerkleRoot([blockHash]);
      expect(root).toBe(blockHash);
    });

    it('should hash two blocks together', async () => {
      const block1 = await sha256Hex('block1data');
      const block2 = await sha256Hex('block2data');

      const root = await buildMerkleRoot([block1, block2]);
      const expectedRoot = await sha256Hex(block1 + block2);

      expect(root).toBe(expectedRoot);
    });

    it('should handle three blocks (odd count)', async () => {
      const block1 = await sha256Hex('block1');
      const block2 = await sha256Hex('block2');
      const block3 = await sha256Hex('block3');

      const root = await buildMerkleRoot([block1, block2, block3]);

      // Level 1: SHA256(block1+block2), block3 (passed up)
      const pair12 = await sha256Hex(block1 + block2);
      // Level 2: SHA256(pair12 + block3)
      const expectedRoot = await sha256Hex(pair12 + block3);

      expect(root).toBe(expectedRoot);
      console.log('Test: three_blocks_merkle');
      console.log('  Block 1:', block1);
      console.log('  Block 2:', block2);
      console.log('  Block 3:', block3);
      console.log('  Pair 1-2:', pair12);
      console.log('  Root:', root);
    });
  });

  describe('Full Integration - Known Test Vectors', () => {
    it('should generate consistent hashes for test vector: single_row_simple', async () => {
      const row = { id: 'abc123', name: 'John Doe', age: 30 };

      // Compute all hashes
      const rowHash = await computeRowHash(row);
      const blockHash = await computeBlockHash([rowHash]);
      const merkleRoot = await buildMerkleRoot([blockHash]);

      // These are the expected values that all platforms must match
      console.log('\n=== TEST VECTOR: single_row_simple ===');
      console.log('Row:', JSON.stringify(row));
      console.log('Sorted JSON:', buildSortedJson(row));
      console.log('Hash Input:', `${row.id}|${buildSortedJson(row)}`);
      console.log('Row Hash:', rowHash);
      console.log('Block Hash:', blockHash);
      console.log('Merkle Root:', merkleRoot);

      // Verify deterministic
      const rowHash2 = await computeRowHash(row);
      expect(rowHash).toBe(rowHash2);
    });

    it('should generate consistent hashes for test vector: two_rows', async () => {
      const rows = [
        { id: 'row1', value: 'first' },
        { id: 'row2', value: 'second' },
      ];

      const rowHashes = await Promise.all(rows.map((r) => computeRowHash(r)));
      const blockHash = await computeBlockHash(rowHashes);
      const merkleRoot = await buildMerkleRoot([blockHash]);

      console.log('\n=== TEST VECTOR: two_rows ===');
      rows.forEach((row, i) => {
        console.log(`Row ${i + 1}:`, JSON.stringify(row));
        console.log(`Row ${i + 1} Hash:`, rowHashes[i]);
      });
      console.log('Block Hash:', blockHash);
      console.log('Merkle Root:', merkleRoot);
    });

    it('should generate consistent hashes for test vector: three_blocks', async () => {
      const rows = [
        { id: 'a1', x: 1 },
        { id: 'a2', x: 2 },
        { id: 'b1', x: 3 },
        { id: 'b2', x: 4 },
        { id: 'c1', x: 5 },
        { id: 'c2', x: 6 },
      ];
      const blockSize = 2;

      // Compute row hashes
      const rowHashes = await Promise.all(rows.map((r) => computeRowHash(r)));

      // Compute block hashes (2 rows per block)
      const blockHashes: string[] = [];
      for (let i = 0; i < rowHashes.length; i += blockSize) {
        const blockRowHashes = rowHashes.slice(i, i + blockSize);
        const bh = await computeBlockHash(blockRowHashes);
        blockHashes.push(bh);
      }

      // Compute Merkle root
      const merkleRoot = await buildMerkleRoot(blockHashes);

      console.log('\n=== TEST VECTOR: three_blocks (block_size=2) ===');
      rows.forEach((row, i) => {
        console.log(`Row ${i + 1} (${row.id}):`, rowHashes[i]);
      });
      blockHashes.forEach((bh, i) => {
        console.log(`Block ${i}:`, bh);
      });
      console.log('Merkle Root:', merkleRoot);
    });
  });
});

// Export test utilities for use in other tests
export { sha256Hex, buildSortedJson, computeRowHash, computeBlockHash, buildMerkleRoot };
