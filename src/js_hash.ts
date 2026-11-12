/**
 * synclib_hash in plain JavaScript, for runtimes without WebAssembly (React
 * Native's Hermes). It produces exactly what the C library (the WASM build
 * browsers load) produces:
 *
 * - SHA-256 over the UTF-8 bytes, lowercase hex.
 * - Canonical JSON: the object goes through JSON.stringify first (as the WASM
 *   wrapper does), then keys are sorted by their UTF-8 bytes (C's strcmp, not
 *   JavaScript's UTF-16 order); skip keys apply at the top level only.
 * - Strings escape `"`, `\`, \b \f \n \r \t, other control characters as
 *   lowercase \u00xx; everything else stays raw. A string stops at its first
 *   NUL, as a C string does.
 * - Whole numbers within +/-2^53 print as integers; every other number as C's
 *   `%g`: six significant digits, ties to even, trailing zeros dropped,
 *   exponents of at least two digits (1e-05, 1.23457e+06).
 *
 * Synchronous, and uses nothing beyond the language (no TextEncoder, no
 * crypto.subtle), so it runs anywhere.
 */

// ---------------------------------------------------------------------------
// UTF-8 and SHA-256
// ---------------------------------------------------------------------------

/** UTF-8 bytes of a string; a lone surrogate becomes U+FFFD, as TextEncoder does. */
export function utf8(str: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      } else {
        c = 0xfffd;
      }
    } else if (c >= 0xd800 && c <= 0xdfff) {
      c = 0xfffd;
    }

    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** SHA-256 of a byte array, lowercase hex. */
export function sha256Bytes(bytes: number[]): string {
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = bytes.length * 8;
  const msg = bytes.slice();
  msg.push(0x80);
  while (msg.length % 64 !== 56) msg.push(0);
  // 64-bit big-endian length; lengths here fit in 53 bits.
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  msg.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);

  const w = new Array<number>(64);
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = (msg[off + 4 * i] << 24) | (msg[off + 4 * i + 1] << 16) | (msg[off + 4 * i + 2] << 8) | msg[off + 4 * i + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
    h[5] = (h[5] + f) | 0;
    h[6] = (h[6] + g) | 0;
    h[7] = (h[7] + hh) | 0;
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256Hex(data: string): string {
  return sha256Bytes(utf8(data));
}

// ---------------------------------------------------------------------------
// Numbers: C's integer test, then %g
// ---------------------------------------------------------------------------

const TWO_53 = 9007199254740992;

export function formatNumber(v: number): string {
  if (!Number.isFinite(v)) return 'null'; // JSON.stringify turns these into null first
  if (Number.isInteger(v) && v >= -TWO_53 && v <= TWO_53) return Object.is(v, -0) ? '0' : String(v);
  return formatG(v);
}

/** C's printf("%g", v) for a finite, non-zero-or-fractional double. */
export function formatG(v: number): string {
  if (v === 0) return Object.is(v, -0) ? '-0' : '0';
  const neg = v < 0;
  const { digits, pointPos } = exactDecimal(Math.abs(v));
  // Round the exact digits to 6 significant, ties to even.
  let { sig, exp } = roundSig(digits, pointPos, 6);
  // %g: P = 6; X = exponent of the rounded value in %e form.
  const X = exp;
  let out: string;
  if (X < -4 || X >= 6) {
    let mant = sig[0] + (sig.length > 1 ? '.' + sig.slice(1) : '');
    mant = stripZeros(mant);
    const e = Math.abs(X);
    out = `${mant}e${X < 0 ? '-' : '+'}${e < 10 ? '0' + e : e}`;
  } else {
    // %f with precision P - 1 - X, then trailing zeros dropped.
    let s: string;
    if (X >= 0) {
      const intPart = sig.slice(0, X + 1).padEnd(X + 1, '0');
      const frac = sig.slice(X + 1);
      s = frac ? `${intPart}.${frac}` : intPart;
    } else {
      s = `0.${'0'.repeat(-X - 1)}${sig}`;
    }
    out = stripZeros(s);
  }
  return neg ? '-' + out : out;
}

function stripZeros(s: string): string {
  if (s.indexOf('.') < 0) return s;
  s = s.replace(/0+$/, '');
  return s.endsWith('.') ? s.slice(0, -1) : s;
}

/**
 * The exact decimal value of a positive finite double: `digits` (no leading
 * zeros) with the decimal point `pointPos` places from the left (may be
 * negative or past the end).
 */
function exactDecimal(x: number): { digits: string; pointPos: number } {
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x);
  const hi = buf.getUint32(0);
  const lo = buf.getUint32(4);
  const biasedExp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e2: number;
  if (biasedExp === 0) {
    e2 = -1074; // subnormal
  } else {
    mant |= 1n << 52n;
    e2 = biasedExp - 1075;
  }

  let digits: string;
  let pointPos: number;
  if (e2 >= 0) {
    digits = (mant << BigInt(e2)).toString();
    pointPos = digits.length;
  } else {
    // mant / 2^k == mant * 5^k / 10^k
    const k = -e2;
    digits = (mant * 5n ** BigInt(k)).toString();
    pointPos = digits.length - k;
  }
  // Drop leading zeros (none for these forms) and trailing zeros (don't change the value).
  const trimmed = digits.replace(/0+$/, '');
  return { digits: trimmed || '0', pointPos };
}

/**
 * Round a digit string (value = 0.d1d2... * 10^pointPos) to `n` significant
 * digits, ties to even. Returns the `n`-digit significand (no trailing-zero
 * stripping) and the exponent X for d.ddd * 10^X.
 */
function roundSig(digits: string, pointPos: number, n: number): { sig: string; exp: number } {
  let exp = pointPos - 1;
  if (digits.length <= n) return { sig: digits.padEnd(n, '0'), exp };

  const head = digits.slice(0, n);
  const next = digits.charCodeAt(n) - 48;
  const rest = digits.slice(n + 1);
  const restNonZero = /[1-9]/.test(rest);
  let up = false;
  if (next > 5) up = true;
  else if (next === 5) up = restNonZero || (head.charCodeAt(n - 1) - 48) % 2 === 1;

  if (!up) return { sig: head, exp };
  // Add one at the last place.
  const bumped = (BigInt(head) + 1n).toString();
  if (bumped.length > n) {
    // 999999 -> 1000000: one more digit, so the exponent grows.
    return { sig: bumped.slice(0, n), exp: exp + 1 };
  }
  return { sig: bumped, exp };
}

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

function escapeString(s: string): string {
  const nul = s.indexOf('\u0000');
  if (nul >= 0) s = s.slice(0, nul);
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    switch (c) {
      case 0x22: out += '\\"'; break;
      case 0x5c: out += '\\\\'; break;
      case 0x08: out += '\\b'; break;
      case 0x0c: out += '\\f'; break;
      case 0x0a: out += '\\n'; break;
      case 0x0d: out += '\\r'; break;
      case 0x09: out += '\\t'; break;
      default:
        out += c < 0x20 ? '\\u' + c.toString(16).padStart(4, '0') : s[i];
    }
  }
  return out + '"';
}

/** strcmp on UTF-8 bytes. */
function compareUtf8(a: string, b: string): number {
  const x = utf8(a);
  const y = utf8(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

function encodeValue(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return formatNumber(v);
  if (typeof v === 'string') return escapeString(v);
  if (Array.isArray(v)) return '[' + v.map(encodeValue).join(',') + ']';
  if (typeof v === 'object') return encodeObject(v as Record<string, unknown>, null);
  return 'null';
}

function encodeObject(obj: Record<string, unknown>, skip: Set<string> | null): string {
  // C compares keys as C strings, which also end at a NUL.
  const keys = Object.keys(obj)
    .filter((k) => !skip || !skip.has(k))
    .sort(compareUtf8);
  return '{' + keys.map((k) => escapeString(k) + ':' + encodeValue(obj[k])).join(',') + '}';
}

/** Canonical JSON of a row, as synclib_build_sorted_json_from_json gives. */
export function buildSortedJson(obj: Record<string, any>, skipKeys: string[] = []): string {
  // The WASM wrapper hands C JSON.stringify(obj); doing the same normalizes
  // undefined, Dates (toJSON), NaN and Infinity identically.
  const normal = JSON.parse(JSON.stringify(obj));
  if (normal === null || typeof normal !== 'object' || Array.isArray(normal)) return 'null';
  return encodeObject(normal, new Set(skipKeys));
}

export function rowHash(rowId: string, sortedJson: string): string {
  return sha256Hex(`${rowId}|${sortedJson}`);
}

export function rowHashFromObject(rowId: string, rowData: Record<string, any>, skipKeys: string[] = []): string {
  return rowHash(rowId, buildSortedJson(rowData, skipKeys));
}

export function blockHash(rowHashes: string[]): string {
  return sha256Hex(rowHashes.join(''));
}

export function merkleRoot(blockHashes: string[]): string {
  if (blockHashes.length === 0) return '';
  let level = blockHashes.slice();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? sha256Hex(level[i] + level[i + 1]) : level[i]);
    }
    level = next;
  }
  return level[0];
}
