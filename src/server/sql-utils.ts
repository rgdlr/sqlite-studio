import type {
  CellValue,
  SerializedBigInt,
  SerializedBlob,
} from '../shared/types.js';

const MAX_INLINE_BLOB_BYTES = 65536;
const HEX_PREVIEW_BYTES = 32;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

type LexerState =
  | 'normal'
  | 'single'
  | 'double'
  | 'backtick'
  | 'bracket'
  | 'line_comment'
  | 'block_comment';

/** Quote a SQLite identifier safely using double quotes, rejecting NUL bytes. */
export function quoteIdent(name: string): string {
  if (name.includes('\0')) {
    throw new Error('SQLite identifier cannot contain null bytes');
  }
  return `"${name.replace(/"/g, '""')}"`;
}

/** Quote a SQLite string literal safely using single quotes. */
export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code > 0x7f
  );
}

function isWordContinue(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    isWordStart(ch) ||
    (code >= 48 && code <= 57) ||
    code === 36
  );
}

function isTriggerHeader(tokens: string[]): boolean {
  if (tokens[0] !== 'CREATE') return false;
  if (tokens[1] === 'TRIGGER') return true;
  return (
    (tokens[1] === 'TEMP' || tokens[1] === 'TEMPORARY') &&
    tokens[2] === 'TRIGGER'
  );
}

const QUOTE_CHAR_BY_STATE = {
  single: "'",
  double: '"',
  backtick: '`',
} as const;

/**
 * Split a SQL script into individual statements using a lexer state machine.
 * Preserves semicolons inside quotes, comments, and `CREATE TRIGGER ... BEGIN ... END` blocks,
 * and omits empty or comment-only trailing segments.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  let state: LexerState = 'normal';
  let hasCode = false;
  let headerTokens: string[] = [];
  let isTriggerStmt = false;
  let blockStack: Array<'BEGIN' | 'CASE'> = [];
  let prevTokenWasDot = false;

  while (i < sql.length) {
    const ch = sql[i];

    if (state === 'single' || state === 'double' || state === 'backtick') {
      const quote = QUOTE_CHAR_BY_STATE[state];
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          i += 2;
          continue;
        }
        state = 'normal';
      }
      i++;
      continue;
    }

    if (state === 'bracket') {
      if (ch === ']') {
        state = 'normal';
      }
      i++;
      continue;
    }

    if (state === 'line_comment') {
      if (ch === '\n') {
        state = 'normal';
      }
      i++;
      continue;
    }

    if (state === 'block_comment') {
      if (ch === '*' && sql[i + 1] === '/') {
        state = 'normal';
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === '-' && sql[i + 1] === '-') {
      state = 'line_comment';
      i += 2;
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      state = 'block_comment';
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      hasCode = true;
      prevTokenWasDot = false;
      state =
        ch === "'"
          ? 'single'
          : ch === '"'
            ? 'double'
            : ch === '`'
              ? 'backtick'
              : 'bracket';
      i++;
      continue;
    }

    if (ch === ';') {
      if (blockStack.length === 0) {
        const segment = sql.slice(start, i).trim();
        if (hasCode && segment.length > 0) {
          statements.push(segment);
        }
        start = i + 1;
        hasCode = false;
        headerTokens = [];
        isTriggerStmt = false;
        blockStack = [];
        prevTokenWasDot = false;
      }
      i++;
      continue;
    }

    if (isWordStart(ch)) {
      hasCode = true;
      let j = i + 1;
      while (j < sql.length && isWordContinue(sql[j])) {
        j++;
      }
      const word = sql.slice(i, j).toUpperCase();

      if (!prevTokenWasDot) {
        if (headerTokens.length < 3) {
          headerTokens.push(word);
          if (isTriggerHeader(headerTokens)) {
            isTriggerStmt = true;
          }
        }
        if (isTriggerStmt) {
          if (word === 'BEGIN') {
            blockStack.push('BEGIN');
          } else if (word === 'CASE') {
            blockStack.push('CASE');
          } else if (word === 'END' && blockStack.length > 0) {
            blockStack.pop();
          }
        }
      }

      prevTokenWasDot = false;
      i = j;
      continue;
    }

    hasCode = true;
    prevTokenWasDot = ch === '.';
    i++;
  }

  if (hasCode) {
    const tail = sql.slice(start).trim();
    if (tail.length > 0) {
      statements.push(tail);
    }
  }

  return statements;
}

function serializeBlob(bytes: Uint8Array): SerializedBlob {
  const previewLen = Math.min(bytes.byteLength, HEX_PREVIEW_BYTES);
  const hexPreview = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    previewLen
  ).toString('hex');

  const blob: SerializedBlob = {
    __type: 'blob',
    byteLength: bytes.byteLength,
    hexPreview,
  };

  if (bytes.byteLength <= MAX_INLINE_BLOB_BYTES) {
    blob.base64 = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength
    ).toString('base64');
  }

  return blob;
}

/** Serialize a raw SQLite cell value into a JSON-safe `CellValue`, preserving large bigints and BLOBs. */
export function serializeValue(raw: unknown): CellValue {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return raw;
  }
  if (typeof raw === 'bigint') {
    if (raw >= MIN_SAFE_BIGINT && raw <= MAX_SAFE_BIGINT) {
      return Number(raw);
    }
    const serialized: SerializedBigInt = {
      __type: 'bigint',
      value: raw.toString(),
    };
    return serialized;
  }
  if (raw instanceof Uint8Array) {
    return serializeBlob(raw);
  }
  if (raw instanceof ArrayBuffer) {
    return serializeBlob(new Uint8Array(raw));
  }
  return String(raw);
}

/** Decode a JSON cell input (including serialized bigint/blob envelopes) into a SQLite parameter value. */
export function decodeInputValue(
  input: unknown
): null | string | number | bigint | Uint8Array {
  if (input === null || input === undefined) {
    return null;
  }
  if (
    typeof input === 'string' ||
    typeof input === 'number' ||
    typeof input === 'bigint'
  ) {
    return input;
  }
  if (typeof input === 'boolean') {
    return input ? 1 : 0;
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  if (typeof input === 'object') {
    const tagged = input as { __type?: unknown; value?: unknown; base64?: unknown };
    if (tagged.__type === 'bigint') {
      if (
        (typeof tagged.value !== 'string' && typeof tagged.value !== 'number') ||
        String(tagged.value).trim().length === 0
      ) {
        throw new Error('Serialized bigint input must include a non-empty value');
      }
      return BigInt(tagged.value);
    }
    if (tagged.__type === 'blob') {
      if (typeof tagged.base64 !== 'string') {
        throw new Error('Serialized blob input must include base64 data');
      }
      return new Uint8Array(Buffer.from(tagged.base64, 'base64'));
    }
  }
  throw new Error('Unsupported cell input value');
}
