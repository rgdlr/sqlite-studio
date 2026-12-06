import type {
  CellValue,
  RowFilter,
  SerializedBigInt,
  SerializedBlob,
} from '../../shared/types.js';

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const INT_RE = /^-?\d+$/;
const FLOAT_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function isBlobValue(value: CellValue): value is SerializedBlob {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__type' in value &&
    value.__type === 'blob'
  );
}

export function isBigIntValue(value: CellValue): value is SerializedBigInt {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__type' in value &&
    value.__type === 'bigint'
  );
}

export function isJsonLike(value: CellValue): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (
    !(
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    )
  ) {
    return false;
  }
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function formatJsonPretty(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

/** Format a single structured RowFilter into a compact human-readable chip label. */
export function formatFilterSummary(filter: RowFilter): string {
  if (filter.op === 'IS NULL' || filter.op === 'IS NOT NULL') {
    return `${filter.column} ${filter.op}`;
  }
  if (filter.op === 'IN') {
    const items = Array.isArray(filter.value)
      ? filter.value
      : String(filter.value ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    return `${filter.column} IN (${items.join(', ')})`;
  }
  return `${filter.column} ${filter.op} ${String(filter.value ?? '')}`;
}

export type CellDisplayKind =
  | 'null'
  | 'blob'
  | 'bigint'
  | 'boolean'
  | 'number'
  | 'json'
  | 'text';

export interface CellDisplay {
  text: string;
  fullText: string;
  kind: CellDisplayKind;
}

/** Format a CellValue for grid display with type-aware badges and truncated previews. */
export function formatCellDisplay(value: CellValue, maxChars = 120): CellDisplay {
  if (value === null) {
    return { text: 'NULL', fullText: 'NULL', kind: 'null' };
  }
  if (isBlobValue(value)) {
    const preview = value.hexPreview ? ` (${value.hexPreview})` : '';
    const text = `BLOB · ${value.byteLength} B${preview}`;
    return { text, fullText: text, kind: 'blob' };
  }
  if (isBigIntValue(value)) {
    return { text: value.value, fullText: value.value, kind: 'bigint' };
  }
  if (typeof value === 'boolean') {
    const s = value ? 'true' : 'false';
    return { text: s, fullText: s, kind: 'boolean' };
  }
  if (typeof value === 'number') {
    const s = String(value);
    return { text: s, fullText: s, kind: 'number' };
  }
  const kind: CellDisplayKind = isJsonLike(value) ? 'json' : 'text';
  const truncated =
    value.length > maxChars ? `${value.slice(0, maxChars)}…` : value;
  return { text: truncated, fullText: value, kind };
}

/** Convert a CellValue to its initial editable string representation. */
export function cellValueToEditString(value: CellValue): string {
  if (value === null) return '';
  if (isBigIntValue(value)) return value.value;
  if (isBlobValue(value)) return value.hexPreview;
  return String(value);
}

/**
 * Convert an inline cell or row-form input into a JSON-safe CellValue.
 * Preserves the distinction between SQL NULL (`isNull`), empty string `""`,
 * literal string `"NULL"`, and precision-safe `bigint` envelopes.
 */
export function parseCellEditInput(
  rawText: string,
  isNull: boolean,
  originalValue: CellValue,
  columnType = '',
): CellValue {
  if (isNull) {
    return null;
  }

  if (rawText === '') {
    return '';
  }

  const upperType = columnType.toUpperCase();
  const trimmed = rawText.trim();
  const isIntCol = upperType.includes('INT');
  const isNumericCol =
    isIntCol ||
    upperType.includes('REAL') ||
    upperType.includes('FLOA') ||
    upperType.includes('DOUB') ||
    upperType.includes('NUM') ||
    upperType.includes('DEC');
  const wasNumeric =
    typeof originalValue === 'number' || isBigIntValue(originalValue);

  if (INT_RE.test(trimmed) && (isIntCol || wasNumeric)) {
    const big = BigInt(trimmed);
    if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) {
      return { __type: 'bigint', value: big.toString() };
    }
    return Number(big);
  }

  if (
    FLOAT_RE.test(trimmed) &&
    (isNumericCol || typeof originalValue === 'number') &&
    !upperType.includes('TEXT') &&
    !upperType.includes('CHAR') &&
    !upperType.includes('CLOB')
  ) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return num;
    }
  }

  return rawText;
}

/** Convert a CellValue to a scalar string suitable for FK jump filters. */
export function cellValueToFilterString(value: CellValue): string {
  if (value === null) return '';
  if (isBigIntValue(value)) return value.value;
  if (isBlobValue(value)) return value.hexPreview;
  return String(value);
}
