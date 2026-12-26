import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// N-gram scoring and reliability formulas adapted from ELD (Efficient Language
// Detector); Copyright 2023-2025 Nito T.M. Apache-2.0; see THIRD_PARTY_NOTICES.md
// and licenses/ELD-Apache-2.0.txt.

const BASE_NGRAM_SCORE = 53;
const SCORE_SCALE = 25;
const DEFAULT_RELIABILITY_RATIO = 0.75;
const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

interface EldHelpers {
  avgScore: Record<string, number>;
  dictionary: string[];
  separators: RegExp;
}

export interface CompactNgramTable {
  readonly type: string;
  readonly languages: readonly string[];
  readonly keyCount: number;
  readonly pairCount: number;
  lookup(key: string): Array<[number, number]>;
}

export interface CompactEldDetector {
  readonly table: CompactNgramTable;
  detect(text: string): { language: string; isReliable(): boolean };
}

function nextPowerOfTwo(value: number): number {
  let size = 1;
  while (size < value) size <<= 1;
  return size;
}

function fnv1aString(text: string): number {
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i++)
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME);
  return hash >>> 0;
}

function fnv1aSlice(bytes: Uint8Array, offset: number, length: number): number {
  let hash = FNV_OFFSET;
  for (let i = 0; i < length; i++)
    hash = Math.imul(hash ^ bytes[offset + i]!, FNV_PRIME);
  return hash >>> 0;
}

function skipWs(raw: string, pos: number): number {
  while (pos < raw.length && raw.charCodeAt(pos) <= 32) pos++;
  return pos;
}

function readJsString(
  raw: string,
  pos: number,
  outBytes?: Uint8Array,
  outOffset = 0,
): { end: number; length: number } {
  const quote = raw.charCodeAt(pos++);
  let length = 0;
  while (pos < raw.length) {
    let code = raw.charCodeAt(pos++);
    if (code === quote) return { end: pos, length };
    if (code === 92) {
      const esc = raw.charCodeAt(pos++);
      if (esc === 110) code = 10;
      else if (esc === 114) code = 13;
      else if (esc === 116) code = 9;
      else if (esc === 120) {
        code = parseInt(raw.slice(pos, pos + 2), 16);
        pos += 2;
      } else if (esc === 117) {
        code = parseInt(raw.slice(pos, pos + 4), 16);
        pos += 4;
      } else code = esc;
    }
    if (code > 255) throw new Error('eld_non_latin1_ngram_key');
    if (outBytes) outBytes[outOffset + length] = code;
    length++;
  }
  throw new Error('eld_unterminated_ngram_key');
}

function readKey(
  raw: string,
  pos: number,
  outBytes?: Uint8Array,
  outOffset = 0,
): { end: number; length: number } {
  const first = raw.charCodeAt(pos);
  if (first === 39 || first === 34)
    return readJsString(raw, pos, outBytes, outOffset);
  let length = 0;
  while (pos < raw.length) {
    const code = raw.charCodeAt(pos);
    if (code === 58 || code <= 32) break;
    if (code > 255) throw new Error('eld_non_latin1_ngram_key');
    if (outBytes) outBytes[outOffset + length] = code;
    length++;
    pos++;
  }
  return { end: pos, length };
}

function readUint(raw: string, pos: number): { value: number; end: number } {
  let value = 0;
  const start = pos;
  while (pos < raw.length) {
    const digit = raw.charCodeAt(pos) - 48;
    if (digit < 0 || digit > 9) break;
    value = value * 10 + digit;
    pos++;
  }
  if (pos === start) throw new Error('eld_expected_integer');
  return { value, end: pos };
}

function parseHeader(raw: string): {
  type: string;
  languages: string[];
  ngramsStart: number;
} {
  const typeMatch = /type:\s*'([^']+)'/.exec(raw);
  const langMatch = /languages:\s*\{([^}]+)\}/.exec(raw);
  const ngramsMatch = /ngrams:\s*\{/.exec(raw);
  if (!typeMatch || !langMatch || !ngramsMatch)
    throw new Error('eld_invalid_database_header');
  const languages: string[] = [];
  for (const match of langMatch[1]!.matchAll(/(\d+)\s*:\s*'([^']+)'/g))
    languages[Number(match[1])] = match[2]!;
  if (!languages.length || languages.some((l) => !l))
    throw new Error('eld_invalid_languages_table');
  return {
    type: typeMatch[1]!,
    languages,
    ngramsStart: ngramsMatch.index + ngramsMatch[0].length,
  };
}

class FlatNgramTable implements CompactNgramTable {
  private readonly mask: number;
  private readonly slotKeyMeta: Uint32Array;
  private readonly slotPairMeta: Uint32Array;
  private readonly keyBytes: Uint8Array;
  private readonly pairLangs: Uint8Array;
  private readonly pairScores: Uint16Array;
  readonly keyCount: number;
  readonly pairCount: number;

  constructor(
    readonly type: string,
    readonly languages: readonly string[],
    raw: string,
    ngramsStart: number,
  ) {
    let keyCount = 0,
      totalKeyBytes = 0,
      pairCount = 0;
    let pos = skipWs(raw, ngramsStart);
    while (pos < raw.length && raw.charCodeAt(pos) !== 125) {
      const key = readKey(raw, pos);
      if (key.length > 15) throw new Error('eld_key_length_overflow');
      keyCount++;
      totalKeyBytes += key.length;
      pos = skipWs(raw, key.end);
      if (raw.charCodeAt(pos++) !== 58) throw new Error('eld_expected_colon');
      pos = skipWs(raw, pos);
      if (raw.charCodeAt(pos++) !== 123) throw new Error('eld_expected_brace');
      pos = skipWs(raw, pos);
      while (pos < raw.length && raw.charCodeAt(pos) !== 125) {
        pos = skipWs(raw, readUint(raw, pos).end);
        if (raw.charCodeAt(pos++) !== 58)
          throw new Error('eld_expected_score_colon');
        pos = skipWs(raw, readUint(raw, skipWs(raw, pos)).end);
        pairCount++;
        if (raw.charCodeAt(pos) === 44) pos = skipWs(raw, pos + 1);
      }
      pos = skipWs(raw, pos + 1);
      if (raw.charCodeAt(pos) === 44) pos = skipWs(raw, pos + 1);
    }

    this.keyCount = keyCount;
    this.pairCount = pairCount;
    const tableSize = nextPowerOfTwo(Math.max(16, keyCount * 2));
    this.mask = tableSize - 1;
    this.slotKeyMeta = new Uint32Array(tableSize);
    this.slotPairMeta = new Uint32Array(tableSize);
    this.keyBytes = new Uint8Array(totalKeyBytes);
    this.pairLangs = new Uint8Array(pairCount);
    this.pairScores = new Uint16Array(pairCount);

    let keyOffset = 0,
      pairOffset = 0;
    pos = skipWs(raw, ngramsStart);
    while (pos < raw.length && raw.charCodeAt(pos) !== 125) {
      const startKeyOffset = keyOffset;
      const key = readKey(raw, pos, this.keyBytes, startKeyOffset);
      keyOffset += key.length;
      pos = skipWs(raw, skipWs(raw, key.end) + 1) + 1;
      pos = skipWs(raw, pos);
      const startPairOffset = pairOffset;
      while (pos < raw.length && raw.charCodeAt(pos) !== 125) {
        const lang = readUint(raw, pos);
        const score = readUint(raw, skipWs(raw, skipWs(raw, lang.end) + 1));
        if (lang.value > 255 || score.value > 65535)
          throw new Error('eld_pair_value_overflow');
        this.pairLangs[pairOffset] = lang.value;
        this.pairScores[pairOffset] = score.value;
        pairOffset++;
        pos = skipWs(raw, score.end);
        if (raw.charCodeAt(pos) === 44) pos = skipWs(raw, pos + 1);
      }
      const count = pairOffset - startPairOffset;
      if (count > 255) throw new Error('eld_pair_count_overflow');
      let slot =
        fnv1aSlice(this.keyBytes, startKeyOffset, key.length) & this.mask;
      while (this.slotKeyMeta[slot] !== 0) slot = (slot + 1) & this.mask;
      this.slotKeyMeta[slot] = ((startKeyOffset + 1) << 4) | key.length;
      this.slotPairMeta[slot] = (startPairOffset << 8) | count;
      pos = skipWs(raw, pos + 1);
      if (raw.charCodeAt(pos) === 44) pos = skipWs(raw, pos + 1);
    }
  }

  private findSlot(key: string): number {
    const length = key.length;
    if (length === 0 || length > 15) return -1;
    let slot = fnv1aString(key) & this.mask;
    while (true) {
      const meta = this.slotKeyMeta[slot]!;
      if (meta === 0) return -1;
      if ((meta & 0xf) === length) {
        const offset = (meta >>> 4) - 1;
        let matched = true;
        for (let i = 0; i < length; i++) {
          if (this.keyBytes[offset + i] !== key.charCodeAt(i)) {
            matched = false;
            break;
          }
        }
        if (matched) return slot;
      }
      slot = (slot + 1) & this.mask;
    }
  }

  accumulate(key: string, scores: Uint32Array): void {
    const slot = this.findSlot(key);
    if (slot === -1) return;
    const pairMeta = this.slotPairMeta[slot]!;
    const offset = pairMeta >>> 8;
    const count = pairMeta & 0xff;
    for (let i = 0; i < count; i++) {
      const idx = offset + i;
      const langIdx = this.pairLangs[idx]!;
      scores[langIdx] =
        scores[langIdx]! + this.pairScores[idx]! + BASE_NGRAM_SCORE;
    }
  }

  lookup(key: string): Array<[number, number]> {
    const slot = this.findSlot(key);
    if (slot === -1) return [];
    const pairMeta = this.slotPairMeta[slot]!;
    const offset = pairMeta >>> 8;
    const count = pairMeta & 0xff;
    const out: Array<[number, number]> = [];
    for (let i = 0; i < count; i++) {
      const idx = offset + i;
      out.push([this.pairLangs[idx]!, this.pairScores[idx]!]);
    }
    return out;
  }
}

function strToUtf8Bytes(str: string, dictionary: string[]): string[] {
  let encoded = '',
    countBytes = 0;
  const words: string[] = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      if (code === 32) {
        if (encoded !== '') {
          words.push(encoded);
          encoded = '';
        }
        if (countBytes > 350) break;
      } else encoded += str[i];
      countBytes++;
    } else if (code < 0x800) {
      encoded +=
        dictionary[0xc0 | (code >> 6)]! + dictionary[0x80 | (code & 0x3f)]!;
      countBytes += 2;
    } else if (code < 0xd800 || code >= 0xe000) {
      encoded +=
        dictionary[0xe0 | (code >> 12)]! +
        dictionary[0x80 | ((code >> 6) & 0x3f)]! +
        dictionary[0x80 | (code & 0x3f)]!;
      countBytes += 3;
    } else {
      i++;
      code = 0x10000 + (((code & 0x3ff) << 10) | (str.charCodeAt(i) & 0x3ff));
      encoded +=
        dictionary[0xf0 | (code >> 18)]! +
        dictionary[0x80 | ((code >> 12) & 0x3f)]! +
        dictionary[0x80 | ((code >> 6) & 0x3f)]! +
        dictionary[0x80 | (code & 0x3f)]!;
      countBytes += 4;
    }
    if (countBytes > 380) break;
  }
  if (encoded !== '') words.push(encoded);
  return words;
}

function getByteNgrams(words: string[]): Set<string> {
  const byteNgrams = new Set<string>();
  for (const word of words) {
    const len = word.length > 70 ? 70 : word.length;
    let j = 0;
    for (; j + 4 < len; j += 3)
      byteNgrams.add((j === 0 ? ' ' : '') + word.substring(j, j + 4));
    byteNgrams.add(
      (j === 0 ? ' ' : '') + word.substring(len !== 3 ? len - 4 : 0) + ' ',
    );
  }
  return byteNgrams;
}

function resolveEldSrcDir(): string {
  return join(dirname(fileURLToPath(import.meta.resolve('eld'))), '..');
}

async function loadEldHelpers(srcDir: string): Promise<EldHelpers> {
  const [{ avgScore }, { dictionary }, { separators }] = await Promise.all([
    import(pathToFileURL(join(srcDir, 'avgScore.js')).href) as Promise<{
      avgScore: Record<string, number>;
    }>,
    import(pathToFileURL(join(srcDir, 'dictionary.js')).href) as Promise<{
      dictionary: string[];
    }>,
    import(pathToFileURL(join(srcDir, 'regexPatterns.js')).href) as Promise<{
      separators: RegExp;
    }>,
  ]);
  return { avgScore, dictionary, separators };
}

export function loadCompactNgramTable(database: string): FlatNgramTable {
  if (!/^[A-Za-z0-9._-]+$/.test(database) || database.includes('..'))
    throw new Error('eld_invalid_database_name');
  const raw = readFileSync(
    join(resolveEldSrcDir(), 'ngrams', `${database}.js`),
    'utf8',
  );
  const { type, languages, ngramsStart } = parseHeader(raw);
  return new FlatNgramTable(type, languages, raw, ngramsStart);
}

/**
 * Loads the pinned ELD n-gram corpus into flat typed arrays (~3 MiB) instead of
 * importing the 1.9 MB JS literal into V8 (~96 MiB RSS), preserving exact ELD
 * detection and reliability parity.
 */
export async function createCompactEldDetector(
  database: string,
): Promise<CompactEldDetector> {
  const helpers = await loadEldHelpers(resolveEldSrcDir());
  const table = loadCompactNgramTable(database);
  const scores = new Uint32Array(table.languages.length);

  return {
    table,
    detect(text: string) {
      if (typeof text !== 'string')
        return { language: '', isReliable: () => false };
      const cleaned = text
        .substring(0, 1000)
        .replace(helpers.separators, ' ')
        .trim()
        .toLowerCase();
      const byteNgrams = getByteNgrams(
        strToUtf8Bytes(cleaned, helpers.dictionary),
      );
      scores.fill(0);
      for (const ngram of byteNgrams) table.accumulate(ngram, scores);

      let maxLang = -1,
        maxVal = 0;
      for (let i = 0; i < scores.length; i++) {
        const val = scores[i]!;
        if (val > 0 && val > maxVal) {
          maxVal = val;
          maxLang = i;
        }
      }
      if (maxLang === -1) return { language: '', isReliable: () => false };

      const language = table.languages[maxLang]!;
      const numNgrams = byteNgrams.size;
      let top1 = 0,
        top2 = 0;
      for (let i = 0; i < scores.length; i++) {
        const val = scores[i]!;
        if (val <= 0) continue;
        const mean = val / numNgrams;
        const scaled = mean / (mean + SCORE_SCALE);
        if (scaled > top1) {
          top2 = top1;
          top1 = scaled;
        } else if (scaled > top2) top2 = scaled;
      }
      const avg = helpers.avgScore[language]!;
      return {
        language,
        isReliable(thresholdRatio = DEFAULT_RELIABILITY_RATIO) {
          if (numNgrams < 3 || top1 === 0) return false;
          return !(avg * thresholdRatio > top1 || 0.01 > Math.abs(top1 - top2));
        },
      };
    },
  };
}
