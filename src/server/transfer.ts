import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import type {
  CellValue,
  ColumnDraft,
  ColumnInfo,
  TableSchema,
  ViewInfo,
} from '../shared/types.js';
import { HttpError } from './db-registry.js';
import { createTable } from './ddl.js';
import { getSchemaSnapshot, getTableSchema } from './introspect.js';
import {
  decodeInputValue,
  quoteIdent,
  quoteLiteral,
  serializeValue,
} from './sql-utils.js';

export interface CsvParseResult {
  headers: string[];
  rows: string[][];
}

export interface ExportTableResult {
  contentType: string;
  filename: string;
  body: string;
}

export interface ExportQueryResult {
  contentType: string;
  body: string;
}

export interface ImportDataOptions {
  targetTable: string;
  format: 'csv' | 'json';
  content: string;
  createTable?: boolean;
  columnMap?: Record<string, string>;
  emptyStringAsNull?: boolean;
}

export interface ImportDataResult {
  inserted: number;
  table: string;
}

const CANONICAL_INT_RE = /^(?:0|-?[1-9]\d*)$/;
const CANONICAL_REAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

function toImportHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) {
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/foreign key/i.test(message)) {
    return new HttpError(409, 'FOREIGN_KEY_VIOLATION', message);
  }
  if (/NOT NULL|UNIQUE|CHECK|constraint failed/i.test(message)) {
    return new HttpError(409, 'CONSTRAINT_VIOLATION', message);
  }
  if (/datatype mismatch|cannot store/i.test(message)) {
    return new HttpError(400, 'TYPE_MISMATCH', message);
  }
  return new HttpError(400, 'IMPORT_ERROR', message);
}

/**
 * Parse RFC 4180 CSV text using a streaming state machine.
 * Strips an optional leading UTF-8 BOM and supports CRLF, LF, quoted fields,
 * doubled quotes, and embedded newlines inside quoted fields.
 */
export function parseCsv(text: string): CsvParseResult {
  if (typeof text !== 'string') {
    throw new HttpError(400, 'INVALID_CSV', 'CSV content must be a string');
  }

  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (input.length === 0) {
    return { headers: [], rows: [] };
  }

  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;
  let justClosedQuote = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        justClosedQuote = true;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    if (justClosedQuote) {
      if (ch === ',') {
        row.push(field);
        field = '';
        atFieldStart = true;
        justClosedQuote = false;
        i++;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && input[i + 1] === '\n') {
          i += 2;
        } else {
          i++;
        }
        row.push(field);
        records.push(row);
        row = [];
        field = '';
        atFieldStart = true;
        justClosedQuote = false;
        continue;
      }
      throw new HttpError(
        400,
        'INVALID_CSV',
        'Unexpected character after closing quote in CSV',
      );
    }

    if (ch === '"') {
      if (!atFieldStart) {
        throw new HttpError(
          400,
          'INVALID_CSV',
          'Unexpected quote inside unquoted CSV field',
        );
      }
      inQuotes = true;
      atFieldStart = false;
      i++;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      atFieldStart = true;
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') {
        i += 2;
      } else {
        i++;
      }
      row.push(field);
      records.push(row);
      row = [];
      field = '';
      atFieldStart = true;
      continue;
    }

    field += ch;
    atFieldStart = false;
    i++;
  }

  if (inQuotes) {
    throw new HttpError(400, 'INVALID_CSV', 'Unterminated quoted field in CSV');
  }

  if (!atFieldStart || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  if (records.length === 0) {
    return { headers: [], rows: [] };
  }

  const [headers, ...rows] = records;
  return { headers, rows };
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function formatCsvCell(value: CellValue | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return escapeCsvField(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'object') {
    if (value.__type === 'bigint') {
      return value.value;
    }
    if (value.__type === 'blob') {
      return value.base64 !== undefined
        ? value.base64
        : `0x${value.hexPreview}`;
    }
  }
  return escapeCsvField(String(value));
}

/**
 * Format columns and serialized `CellValue` rows as RFC 4180 CSV with CRLF line endings.
 * `NULL` values are formatted as empty fields.
 */
export function formatCsv(
  columns: string[],
  rows: Array<Record<string, CellValue>>,
): string {
  if (columns.length === 0) {
    return '';
  }

  const lines: string[] = [columns.map(escapeCsvField).join(',')];
  for (const row of rows) {
    lines.push(columns.map((col) => formatCsvCell(row[col])).join(','));
  }
  return lines.join('\r\n');
}

/**
 * Export an in-memory query result (`columns` + `rows`) as CSV or JSON.
 */
export function exportQueryResult(
  columns: string[],
  rows: Array<Record<string, CellValue>>,
  format: 'csv' | 'json',
): ExportQueryResult {
  if (format === 'csv') {
    return {
      contentType: 'text/csv; charset=utf-8',
      body: formatCsv(columns, rows),
    };
  }

  if (format === 'json') {
    const projected = rows.map((row) => {
      const record: Record<string, CellValue> = {};
      for (const col of columns) {
        const val = Object.hasOwn(row, col) ? row[col] : null;
        record[col] = val === undefined ? null : val;
      }
      return record;
    });
    return {
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(projected, null, 2),
    };
  }

  throw new HttpError(
    400,
    'INVALID_FORMAT',
    `Unsupported query export format: ${String(format)}`,
  );
}

function resolveExportTarget(
  db: DatabaseSync,
  objectName: string,
): TableSchema | ViewInfo {
  try {
    return getTableSchema(db, objectName);
  } catch (err) {
    if (!(err instanceof HttpError) || err.code !== 'TABLE_NOT_FOUND') {
      throw err;
    }
  }

  const snapshot = getSchemaSnapshot(db, true);
  const view = snapshot.views.find((v) => v.name === objectName);
  if (!view) {
    throw new HttpError(
      404,
      'TABLE_NOT_FOUND',
      `Table or view not found: ${objectName}`,
    );
  }
  return view;
}

function makeExportFilename(tableName: string, ext: string): string {
  const safeBase = tableName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'export';
  return `${safeBase}.${ext}`;
}

function ensureTrailingSemicolon(sql: string): string {
  return `${sql.trim().replace(/;+$/, '')};`;
}

function formatSqlLiteral(raw: unknown): string {
  if (raw === null || raw === undefined) {
    return 'NULL';
  }
  if (typeof raw === 'bigint') {
    return raw.toString();
  }
  if (typeof raw === 'number') {
    if (Number.isNaN(raw)) {
      return 'NULL';
    }
    if (!Number.isFinite(raw)) {
      return raw > 0 ? '9e999' : '-9e999';
    }
    return Object.is(raw, -0) ? '0' : String(raw);
  }
  if (typeof raw === 'boolean') {
    return raw ? '1' : '0';
  }
  if (raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
    const hex = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      .toString('hex')
      .toUpperCase();
    return `X'${hex}'`;
  }
  return quoteLiteral(String(raw));
}

function selectRawRows(
  db: DatabaseSync,
  objectName: string,
  columns: ColumnInfo[],
): Array<Record<string, unknown>> {
  if (columns.length === 0) {
    return [];
  }
  const selectSql = `SELECT ${columns.map((c) => quoteIdent(c.name)).join(', ')} FROM ${quoteIdent(objectName)}`;
  const stmt = db.prepare(selectSql);
  stmt.setReadBigInts(true);
  return stmt.all() as Array<Record<string, unknown>>;
}

/**
 * Export a table or view in `'csv'`, `'json'`, or `'sql'` format.
 * SQL exports emit complete `X'...'` hex BLOB literals, exact bigints,
 * exclude generated columns (`hidden !== 0`) from `INSERT INTO` lists,
 * and include user-created indexes and triggers.
 */
export function exportTable(
  db: DatabaseSync,
  tableName: string,
  format: 'csv' | 'json' | 'sql',
): ExportTableResult {
  if (format !== 'csv' && format !== 'json' && format !== 'sql') {
    throw new HttpError(
      400,
      'INVALID_FORMAT',
      `Unsupported table export format: ${String(format)}`,
    );
  }

  const target = resolveExportTarget(db, tableName);
  const filename = makeExportFilename(target.name, format);

  if (format === 'csv' || format === 'json') {
    const visibleCols = target.columns.filter((c) => c.hidden !== 1);
    const colNames = visibleCols.map((c) => c.name);
    const rawRows = selectRawRows(db, target.name, visibleCols);
    const serializedRows: Array<Record<string, CellValue>> = rawRows.map(
      (rawRow) => {
        const record: Record<string, CellValue> = {};
        for (const colName of colNames) {
          record[colName] = serializeValue(rawRow[colName]);
        }
        return record;
      },
    );
    const exported = exportQueryResult(colNames, serializedRows, format);
    return {
      contentType: exported.contentType,
      filename,
      body: exported.body,
    };
  }

  // SQL export
  if (target.type === 'view') {
    if (!target.sql) {
      throw new HttpError(
        400,
        'EXPORT_ERROR',
        `View "${target.name}" has no SQL definition`,
      );
    }
    return {
      contentType: 'application/sql; charset=utf-8',
      filename,
      body: ensureTrailingSemicolon(target.sql),
    };
  }

  const statements: string[] = [];
  if (target.sql) {
    statements.push(ensureTrailingSemicolon(target.sql));
  }

  const insertCols = target.columns.filter((c) => c.hidden === 0);
  if (insertCols.length > 0) {
    const rawRows = selectRawRows(db, target.name, insertCols);
    const colListSql = insertCols.map((c) => quoteIdent(c.name)).join(', ');
    const insertPrefix = `INSERT INTO ${quoteIdent(target.name)} (${colListSql}) VALUES (`;

    for (const rawRow of rawRows) {
      const valueLiterals = insertCols.map((col) =>
        formatSqlLiteral(rawRow[col.name]),
      );
      statements.push(`${insertPrefix}${valueLiterals.join(', ')});`);
    }
  }

  for (const idx of target.indexes) {
    if (idx.sql) {
      statements.push(ensureTrailingSemicolon(idx.sql));
    }
  }

  for (const trig of target.triggers) {
    if (trig.sql) {
      statements.push(ensureTrailingSemicolon(trig.sql));
    }
  }

  return {
    contentType: 'application/sql; charset=utf-8',
    filename,
    body: statements.join('\n'),
  };
}

interface ColumnMapping {
  sourceCol: string;
  targetCol: string;
}

function buildColumnMappings(
  sourceCols: string[],
  columnMap?: Record<string, string>,
): ColumnMapping[] {
  const mappings: ColumnMapping[] = [];
  const seenTargets = new Set<string>();

  for (const sourceCol of sourceCols) {
    let targetCol = sourceCol;
    if (columnMap && Object.hasOwn(columnMap, sourceCol)) {
      const mapped = columnMap[sourceCol];
      if (typeof mapped !== 'string') {
        throw new HttpError(
          400,
          'INVALID_COLUMN',
          `Mapped column name for "${sourceCol}" must be a string`,
        );
      }
      if (mapped.trim() === '') {
        continue;
      }
      targetCol = mapped.trim();
    }

    if (targetCol.trim().length === 0) {
      throw new HttpError(
        400,
        'INVALID_COLUMN',
        'Imported column name cannot be empty',
      );
    }
    if (targetCol.includes('\0')) {
      throw new HttpError(
        400,
        'INVALID_COLUMN',
        'Imported column name cannot contain null bytes',
      );
    }

    const key = targetCol.toLowerCase();
    if (seenTargets.has(key)) {
      throw new HttpError(
        400,
        'DUPLICATE_COLUMN',
        `Duplicate target column in import: "${targetCol}"`,
      );
    }
    seenTargets.add(key);
    mappings.push({ sourceCol, targetCol });
  }

  return mappings;
}

function isCanonicalInt64String(value: string): boolean {
  if (!CANONICAL_INT_RE.test(value)) {
    return false;
  }
  const n = BigInt(value);
  return n >= MIN_INT64 && n <= MAX_INT64;
}

function inferCsvColumnType(values: Array<string | null>): string {
  let hasNonNull = false;
  let allInt = true;
  let allReal = true;

  for (const val of values) {
    if (val === null) continue;
    hasNonNull = true;
    if (val === '') {
      return 'TEXT';
    }
    if (allInt && !isCanonicalInt64String(val)) {
      allInt = false;
    }
    if (
      allReal &&
      (!CANONICAL_REAL_RE.test(val) || !Number.isFinite(Number(val)))
    ) {
      allReal = false;
    }
    if (!allInt && !allReal) {
      return 'TEXT';
    }
  }

  if (!hasNonNull) return 'TEXT';
  if (allInt) return 'INTEGER';
  if (allReal) return 'REAL';
  return 'TEXT';
}

function inferJsonColumnType(values: SQLInputValue[]): string {
  let hasNonNull = false;
  let allInt = true;
  let allReal = true;
  let allBlob = true;

  for (const val of values) {
    if (val === null) continue;
    hasNonNull = true;
    if (val instanceof Uint8Array) {
      allInt = false;
      allReal = false;
      continue;
    }
    allBlob = false;
    if (typeof val === 'bigint') {
      continue;
    }
    if (typeof val === 'number') {
      if (!Number.isInteger(val)) {
        allInt = false;
      }
      continue;
    }
    return 'TEXT';
  }

  if (!hasNonNull) return 'TEXT';
  if (allBlob) return 'BLOB';
  if (allInt) return 'INTEGER';
  if (allReal) return 'REAL';
  return 'TEXT';
}

function coerceCsvValueForStrictColumn(
  value: string | null,
  columnType: string,
): SQLInputValue {
  if (value === null) {
    return null;
  }
  const upperType = columnType.trim().toUpperCase();
  if (upperType === 'INT' || upperType === 'INTEGER') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const n = BigInt(trimmed);
      if (n >= MIN_INT64 && n <= MAX_INT64) {
        return n;
      }
    }
    return value;
  }
  if (upperType === 'REAL') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return num;
      }
    }
  }
  return value;
}

function decodeJsonCell(rawVal: unknown, emptyStringAsNull: boolean): SQLInputValue {
  if (emptyStringAsNull && rawVal === '') {
    return null;
  }
  try {
    return decodeInputValue(rawVal);
  } catch (err) {
    throw new HttpError(
      400,
      'INVALID_VALUE',
      err instanceof Error ? err.message : 'Invalid JSON cell value',
    );
  }
}

function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const started = !db.isTransaction;
  if (started) {
    db.exec('BEGIN IMMEDIATE;');
  }
  try {
    const result = fn();
    if (started && db.isTransaction) {
      db.exec('COMMIT;');
    }
    return result;
  } catch (err) {
    if (started && db.isTransaction) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure while propagating original error
      }
    }
    throw toImportHttpError(err);
  }
}

function resolveImportColumns(
  schema: TableSchema,
  mappings: ColumnMapping[],
): Array<{ sourceCol: string; column: ColumnInfo }> {
  const colByLower = new Map<string, ColumnInfo>();
  for (const col of schema.columns) {
    colByLower.set(col.name.toLowerCase(), col);
  }

  const activeCols: Array<{ sourceCol: string; column: ColumnInfo }> = [];
  for (const m of mappings) {
    const col = colByLower.get(m.targetCol.toLowerCase());
    if (!col) {
      throw new HttpError(
        400,
        'INVALID_COLUMN',
        `Unknown column "${m.targetCol}" in table "${schema.name}"`,
      );
    }
    if (col.hidden !== 0) {
      continue;
    }
    activeCols.push({ sourceCol: m.sourceCol, column: col });
  }

  if (mappings.length > 0 && activeCols.length === 0) {
    throw new HttpError(
      400,
      'GENERATED_COLUMN',
      `No writable columns found for import into "${schema.name}"`,
    );
  }

  return activeCols;
}

function importCsvRows(
  db: DatabaseSync,
  opts: ImportDataOptions,
  targetTable: string,
  emptyStringAsNull: boolean,
): ImportDataResult {
  const { headers, rows } = parseCsv(opts.content);
  if (headers.length === 0) {
    throw new HttpError(400, 'EMPTY_IMPORT', 'CSV content has no header row');
  }

  const seenHeaders = new Set<string>();
  for (const h of headers) {
    if (seenHeaders.has(h)) {
      throw new HttpError(
        400,
        'DUPLICATE_COLUMN',
        `Duplicate CSV header column: "${h}"`,
      );
    }
    seenHeaders.add(h);
  }

  for (let idx = 0; idx < rows.length; idx++) {
    if (rows[idx].length !== headers.length) {
      throw new HttpError(
        400,
        'INVALID_CSV',
        `CSV row ${idx + 1} has ${rows[idx].length} columns, expected ${headers.length}`,
      );
    }
  }

  const mappings = buildColumnMappings(headers, opts.columnMap);
  const headerIndex = new Map<string, number>();
  headers.forEach((h, idx) => headerIndex.set(h, idx));

  return withImmediateTransaction(db, () => {
    if (opts.createTable) {
      if (mappings.length === 0) {
        throw new HttpError(
          400,
          'EMPTY_IMPORT',
          'Cannot create table without at least one mapped column',
        );
      }
      const inferredCols: ColumnDraft[] = mappings.map((m) => {
        const colIdx = headerIndex.get(m.sourceCol)!;
        const colValues = rows.map((r) => {
          const cell = r[colIdx];
          return emptyStringAsNull && cell === '' ? null : cell;
        });
        return {
          name: m.targetCol,
          type: inferCsvColumnType(colValues),
        };
      });
      createTable(db, { name: targetTable, columns: inferredCols });
    }

    const schema = getTableSchema(db, targetTable);
    const activeCols = resolveImportColumns(schema, mappings).map(
      ({ sourceCol, column }) => ({
        sourceIdx: headerIndex.get(sourceCol)!,
        column,
      }),
    );

    if (rows.length === 0 || activeCols.length === 0) {
      return { inserted: 0, table: schema.name };
    }

    const colSql = activeCols
      .map((c) => quoteIdent(c.column.name))
      .join(', ');
    const placeholders = activeCols.map(() => '?').join(', ');
    const stmt = db.prepare(
      `INSERT INTO ${quoteIdent(schema.name)} (${colSql}) VALUES (${placeholders})`,
    );

    let inserted = 0;
    for (const row of rows) {
      const params: SQLInputValue[] = activeCols.map(({ sourceIdx, column }) => {
        const raw = row[sourceIdx];
        const normalized = emptyStringAsNull && raw === '' ? null : raw;
        return schema.strict
          ? coerceCsvValueForStrictColumn(normalized, column.type)
          : normalized;
      });
      stmt.run(...params);
      inserted++;
    }

    return { inserted, table: schema.name };
  });
}

function importJsonRows(
  db: DatabaseSync,
  opts: ImportDataOptions,
  targetTable: string,
  emptyStringAsNull: boolean,
): ImportDataResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(opts.content);
  } catch (err) {
    throw new HttpError(
      400,
      'INVALID_JSON',
      err instanceof Error ? err.message : 'Invalid JSON import content',
    );
  }

  if (!Array.isArray(parsed)) {
    throw new HttpError(
      400,
      'INVALID_JSON',
      'JSON import content must be an array of row objects',
    );
  }

  const rawObjects: Array<Record<string, unknown>> = [];
  const sourceColSet = new Set<string>();
  for (let idx = 0; idx < parsed.length; idx++) {
    const item = parsed[idx];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HttpError(
        400,
        'INVALID_JSON',
        `JSON import item at index ${idx} must be an object`,
      );
    }
    const obj = item as Record<string, unknown>;
    rawObjects.push(obj);
    for (const key of Object.keys(obj)) {
      sourceColSet.add(key);
    }
  }

  const mappings = buildColumnMappings(Array.from(sourceColSet), opts.columnMap);

  return withImmediateTransaction(db, () => {
    if (opts.createTable) {
      if (mappings.length === 0) {
        throw new HttpError(
          400,
          'EMPTY_IMPORT',
          'Cannot create table from empty JSON array or empty column mapping',
        );
      }
      const inferredCols: ColumnDraft[] = mappings.map((m) => {
        const decodedValues = rawObjects.map((obj) =>
          Object.hasOwn(obj, m.sourceCol) && obj[m.sourceCol] !== undefined
            ? decodeJsonCell(obj[m.sourceCol], emptyStringAsNull)
            : null,
        );
        return {
          name: m.targetCol,
          type: inferJsonColumnType(decodedValues),
        };
      });
      createTable(db, { name: targetTable, columns: inferredCols });
    }

    const schema = getTableSchema(db, targetTable);
    const activeCols = resolveImportColumns(schema, mappings);

    if (rawObjects.length === 0) {
      return { inserted: 0, table: schema.name };
    }

    const stmtCache = new Map<string, StatementSync>();
    let inserted = 0;

    for (const obj of rawObjects) {
      const rowCols: ColumnInfo[] = [];
      const params: SQLInputValue[] = [];
      for (const { sourceCol, column } of activeCols) {
        if (!Object.hasOwn(obj, sourceCol) || obj[sourceCol] === undefined) {
          continue;
        }
        rowCols.push(column);
        params.push(decodeJsonCell(obj[sourceCol], emptyStringAsNull));
      }

      const signature = rowCols.map((c) => c.name).join('\0');
      let stmt = stmtCache.get(signature);
      if (!stmt) {
        const insertSql =
          rowCols.length > 0
            ? `INSERT INTO ${quoteIdent(schema.name)} (${rowCols.map((c) => quoteIdent(c.name)).join(', ')}) VALUES (${rowCols.map(() => '?').join(', ')})`
            : `INSERT INTO ${quoteIdent(schema.name)} DEFAULT VALUES`;
        stmt = db.prepare(insertSql);
        stmtCache.set(signature, stmt);
      }

      stmt.run(...params);
      inserted++;
    }

    return { inserted, table: schema.name };
  });
}

/**
 * Import CSV or JSON rows into an existing table or a newly inferred table
 * inside a `BEGIN IMMEDIATE ... COMMIT` transaction (rolling back on any error).
 * Excludes generated/hidden columns (`hidden !== 0`) from `INSERT INTO` lists.
 */
export function importData(
  db: DatabaseSync,
  opts: ImportDataOptions,
): ImportDataResult {
  if (
    typeof opts.targetTable !== 'string' ||
    opts.targetTable.trim().length === 0 ||
    opts.targetTable.includes('\0')
  ) {
    throw new HttpError(
      400,
      'INVALID_TABLE_NAME',
      'Target table name must be a non-empty valid string',
    );
  }
  const targetTable = opts.targetTable.trim();

  if (opts.format !== 'csv' && opts.format !== 'json') {
    throw new HttpError(
      400,
      'INVALID_FORMAT',
      `Unsupported import format: ${String(opts.format)}`,
    );
  }
  if (typeof opts.content !== 'string') {
    throw new HttpError(400, 'INVALID_CONTENT', 'Import content must be a string');
  }

  const emptyStringAsNull = Boolean(opts.emptyStringAsNull);
  return opts.format === 'csv'
    ? importCsvRows(db, opts, targetTable, emptyStringAsNull)
    : importJsonRows(db, opts, targetTable, emptyStringAsNull);
}
