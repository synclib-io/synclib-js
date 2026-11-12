/**
 * The JavaScript hasher against the C library browsers run (the WASM build in
 * wasm/, the same file every app template ships): the shared test vectors,
 * hand-picked edge cases, and thousands of generated rows, byte for byte.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as js from './js_hash';
import * as wasm from './synclib_hash';

const require = createRequire(import.meta.url);
const root = join(__dirname, '..');
const vectors = JSON.parse(readFileSync(join(root, '..', 'synclib_hash', 'test_vectors.json'), 'utf8'));

beforeAll(async () => {
  const factory = require(join(root, 'wasm', 'synclib_hash.js'));
  await wasm.initSynclibHash(() => factory({ locateFile: (f: string) => join(root, 'wasm', f) }));
});

describe('shared test vectors (synclib_hash/test_vectors.json)', () => {
  it('sha256', () => {
    for (const v of vectors.sha256) expect(js.sha256Hex(v.input)).toBe(v.expected);
  });
  it('sorted json', () => {
    for (const v of vectors.sorted_json) expect(js.buildSortedJson(v.input, v.skip_keys)).toBe(v.expected);
  });
  it('row, block and merkle hashes', () => {
    for (const v of vectors.row_hash) expect(js.rowHash(v.row_id, v.sorted_json)).toBe(v.expected);
    for (const v of vectors.block_hash) expect(js.blockHash(v.row_hashes ?? v.input)).toBe(v.expected);
    for (const v of vectors.merkle_root) expect(js.merkleRoot(v.block_hashes ?? v.input)).toBe(v.expected);
  });
  it('end to end', () => {
    const e = vectors.end_to_end;
    const rows = e.rows.map((r: any) => js.rowHashFromObject(r.id, r, e.skip_columns));
    expect(rows).toEqual(e.expected_row_hashes);
    const blocks: string[] = [];
    for (let i = 0; i < rows.length; i += e.block_size) blocks.push(js.blockHash(rows.slice(i, i + e.block_size)));
    expect(blocks).toEqual(e.expected_block_hashes);
    expect(js.merkleRoot(blocks)).toBe(e.expected_merkle_root);
  });
});

describe('the same as the WASM build', () => {
  const same = (obj: Record<string, any>, skip: string[] = []) =>
    expect(js.buildSortedJson(obj, skip)).toBe(wasm.buildSortedJson(obj, skip));

  it('numbers: integers, the 2^53 edge, %g ranges, ties to even', () => {
    const nums = [
      0, -0, 1, -1, 42, 2 ** 53, -(2 ** 53), 2 ** 53 + 2, -(2 ** 53) - 2, 1e21, 1e300, 5e-324,
      0.1, 0.5, 1.5, 2.5, 123456.5, 1234565, 12345.65, 0.000123456789, 0.0001, 0.00001, 1e-5,
      123456, 1234567.5, 999999.5, 9999995, 0.99999949, 0.9999995, 3.14159265358979, -2.718281828,
      1.7976931348623157e308, 2.2250738585072014e-308, 100.25, 1.0000005, 65536.5, 0.000015258789062,
    ];
    for (const n of nums) same({ n });
  });

  it('strings: escapes, control characters, unicode, NUL', () => {
    const strs = [
      '', 'plain', 'quote " back \\ slash', 'tab\tnl\ncr\rbs\bff\f', '\u0001\u001f\u007f',
      'emoji 😀 and ñ é 中文', 'a\u0000b', '/slash/', '  ', 'key=value&x=1',
    ];
    for (const s of strs) same({ s, [s || 'empty']: 1 });
  });

  it('keys sort by UTF-8 bytes, not UTF-16', () => {
    same({ 'z': 1, 'é': 2, '😀': 3, '￿': 4, 'A': 5, 'a': 6, '_': 7, '': 8 });
  });

  it('nested objects, arrays, null, booleans, undefined, dates, skip keys at the top only', () => {
    same(
      {
        id: 'r1', document: { b: 1, a: [3, { y: null, x: true }] }, skip: 'gone',
        list: [1, 'two', null, false, [], {}], undef: undefined, when: new Date(0), nan: NaN, inf: -Infinity,
      },
      ['skip', 'b'],
    );
  });

  it('thousands of generated rows', () => {
    let seed = 20261112;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const chars = ['a', 'Z', '0', ' ', '"', '\\', '\n', '\t', '\u0002', 'é', '中', '😀', '/', ' ', '￯'];
    const str = () => Array.from({ length: Math.floor(rand() * 8) }, () => pick(chars)).join('');
    const num = () =>
      pick([
        () => Math.floor(rand() * 2e6) - 1e6,
        () => (rand() - 0.5) * 10 ** Math.floor(rand() * 40 - 20),
        () => Math.round((rand() - 0.5) * 2e7) / 2,
        () => Math.round(rand() * 1e9) / 1e3,
        () => 2 ** Math.floor(rand() * 70) * (rand() < 0.5 ? -1 : 1),
      ])();
    const value = (depth: number): any => {
      const r = rand();
      if (depth > 2 || r < 0.35) return num();
      if (r < 0.6) return str();
      if (r < 0.7) return pick([true, false, null]);
      if (r < 0.85) return Array.from({ length: Math.floor(rand() * 4) }, () => value(depth + 1));
      return obj(depth + 1);
    };
    const obj = (depth: number) => {
      const o: Record<string, any> = {};
      for (let i = 0; i < Math.floor(rand() * 6); i++) o[str()] = value(depth);
      return o;
    };
    for (let i = 0; i < 5000; i++) {
      const row = obj(0);
      expect(js.buildSortedJson(row, ['document'])).toBe(wasm.buildSortedJson(row, ['document']));
      const id = str();
      expect(js.rowHashFromObject(id, row)).toBe(wasm.rowHashFromObject(id, row));
    }
  });

  it('block hashes and merkle roots of any count', () => {
    const hashes = Array.from({ length: 37 }, (_, i) => js.sha256Hex(String(i)));
    for (let n = 0; n <= hashes.length; n++) {
      expect(js.blockHash(hashes.slice(0, n))).toBe(wasm.blockHash(hashes.slice(0, n)));
      expect(js.merkleRoot(hashes.slice(0, n))).toBe(wasm.merkleRoot(hashes.slice(0, n)));
    }
  });
});

describe('useJsHasher', () => {
  it('switches the exported hash functions to the JavaScript hasher, with the same results', async () => {
    const row = { id: 'r', price: 123456.5, name: 'é😀' };
    const before = wasm.rowHashFromObject('r', row);
    wasm.useJsHasher();
    expect(wasm.isInitialized()).toBe(true);
    expect(wasm.rowHashFromObject('r', row)).toBe(before);
  });
});
