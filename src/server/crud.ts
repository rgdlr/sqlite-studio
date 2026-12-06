import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type {
  CellValue,
  ColumnInfo,
  FilterOperator,
  RowFilter,
  RowsPage,
  RowsQuery,
  SerializedBigInt,
  SqlStatementResult,
  TableSchema,
} from '../shared/types.js';
import { ForbiddenError, HttpError } from './db-registry.js';
import { getSchemaSnapshot, getTableSchema } from './introspect.js';
import {
  decodeInputValue,
  quoteIdent,
  serializeValue,
  splitSqlStatements,
} from './sql-utils.js';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const FK_LOOKUP_LIMIT = 50;

const COMPARISON_OPERATORS = new Set<FilterOperator>([
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'LIKE',
  'NOT LIKE',
]);

const PREVIEW_COLUMN_RE =
  /^(name|title|label|slug|email|username|code|description)$/i;

type RowIdInfo =
  | { mode: 'rowid'; rowidExpr: string; pkColumns: ColumnInfo[] }
  | { mode: 'pk'; pkColumns: ColumnInfo[] }
  | { mode: 'none'; pkColumns: ColumnInfo[] };

interface QueryTarget {
  name: string;
  columns: ColumnInfo[];
  rowIdInfo: RowIdInfo;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function isGeneratedOrHiddenColumn(col: ColumnInfo): boolean {
  return col.hidden !== 0;
}

function getPkColumns(columns: ColumnInfo[]): ColumnInfo[] {
  return columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
}

function resolveRowIdInfo(
  db: DatabaseSync,
  tableName: string,
  columns: ColumnInfo[],
  withoutRowid: boolean,
): RowIdInfo {
  const pkColumns = getPkColumns(columns);
  if (!withoutRowid) {
    const colNamesLower = new Set(columns.map((c) => c.name.toLowerCase()));
    for (const candidate of ['rowid', '_rowid_', 'oid'] as const) {
      if (colNamesLower.has(candidate)) continue;
      try {
        db.prepare(
          `SELECT ${candidate} AS __chk FROM ${quoteIdent(tableName)} LIMIT 0`,
        );
        return { mode: 'rowid', rowidExpr: candidate, pkColumns };
      } catch {
        // Candidate rowid alias is not selectable on this table
      }
    }
  }

  if (pkColumns.length > 0) {
    return { mode: 'pk', pkColumns };
  }

  return { mode: 'none', pkColumns: [] };
}

function resolveQueryTarget(db: DatabaseSync, objectName: string): QueryTarget {
  try {
    const table = getTableSchema(db, objectName);
    return {
      name: table.name,
      columns: table.columns,
      rowIdInfo: resolveRowIdInfo(
        db,
        table.name,
        table.columns,
        table.withoutRowid,
      ),
    };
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

  return {
    name: view.name,
    columns: view.columns,
    rowIdInfo: { mode: 'none', pkColumns: [] },
  };
}

function requireColumn(columns: ColumnInfo[], name: string): ColumnInfo {
  const match = columns.find((c) => c.name === name);
  if (!match) {
    throw new HttpError(400, 'INVALID_COLUMN', `Unknown column: ${name}`);
  }
  return match;
}

function pickUniqueAlias(columns: ColumnInfo[], base: string): string {
  const namesLower = new Set(columns.map((c) => c.name.toLowerCase()));
  let alias = base;
  while (namesLower.has(alias.toLowerCase())) {
    alias += '_';
  }
  return alias;
}

function buildFilterClause(
  columns: ColumnInfo[],
  filter: RowFilter,
  params: SQLInputValue[],
): string {
  const col = requireColumn(columns, filter.column);
  const colSql = quoteIdent(col.name);

  if (filter.op === 'IS NULL' || filter.op === 'IS NOT NULL') {
    return `${colSql} ${filter.op}`;
  }

  if (COMPARISON_OPERATORS.has(filter.op)) {
    if (filter.value === undefined || Array.isArray(filter.value)) {
      throw new HttpError(
        400,
        'INVALID_FILTER',
        `Filter operator "${filter.op}" requires a scalar value`,
      );
    }
    params.push(String(filter.value));
    return `${colSql} ${filter.op} ?`;
  }

  if (filter.op === 'IN') {
    if (filter.value === undefined) {
      throw new HttpError(
        400,
        'INVALID_FILTER',
        'Filter operator "IN" requires a list of values',
      );
    }
    const items = Array.isArray(filter.value)
      ? filter.value.map(String)
      : String(filter.value)
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);

    if (items.length === 0) {
      return '1 = 0';
    }
    params.push(...items);
    return `${colSql} IN (${items.map(() => '?').join(', ')})`;
  }

  throw new HttpError(
    400,
    'INVALID_FILTER',
    `Unsupported filter operator: ${String(filter.op)}`,
  );
}

function buildWhereClause(
  columns: ColumnInfo[],
  query: RowsQuery,
): { whereSql: string; params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  if (query.search !== undefined && query.search.length > 0) {
    const searchable = columns.filter((c) => c.hidden !== 1);
    if (searchable.length > 0) {
      const pattern = `%${escapeLike(query.search)}%`;
      const orParts = searchable.map((col) => {
        params.push(pattern);
        const colSql = quoteIdent(col.name);
        return `CASE WHEN typeof(${colSql}) != 'blob' THEN CAST(${colSql} AS TEXT) LIKE ? ESCAPE '\\' ELSE 0 END`;
      });
      clauses.push(`(${orParts.join(' OR ')})`);
    }
  }

  if (query.filters) {
    for (const filter of query.filters) {
      clauses.push(buildFilterClause(columns, filter, params));
    }
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function decodeCellOrBadRequest(value: unknown): SQLInputValue {
  try {
    return decodeInputValue(value);
  } catch (err) {
    throw new HttpError(
      400,
      'INVALID_VALUE',
      err instanceof Error ? err.message : 'Invalid cell input value',
    );
  }
}

function buildRowKeyWhere(
  rowIdInfo: RowIdInfo,
  rowKey: Record<string, unknown>,
  tableName: string,
): { whereSql: string; params: SQLInputValue[] } {
  if (rowIdInfo.mode === 'none') {
    throw new HttpError(
      400,
      'NO_ROW_KEY',
      `Table "${tableName}" has neither rowid nor primary key`,
    );
  }

  if (!rowKey || typeof rowKey !== 'object') {
    throw new HttpError(400, 'INVALID_ROW_KEY', 'Row key must be an object');
  }

  if (rowIdInfo.mode === 'rowid') {
    if (!Object.hasOwn(rowKey, 'rowid') || rowKey.rowid == null) {
      throw new HttpError(
        400,
        'INVALID_ROW_KEY',
        'Row key must include "rowid"',
      );
    }
    return {
      whereSql: `${rowIdInfo.rowidExpr} = ?`,
      params: [decodeCellOrBadRequest(rowKey.rowid)],
    };
  }

  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  for (const pkCol of rowIdInfo.pkColumns) {
    if (!Object.hasOwn(rowKey, pkCol.name) || rowKey[pkCol.name] === undefined) {
      throw new HttpError(
        400,
        'INVALID_ROW_KEY',
        `Row key must include primary key column "${pkCol.name}"`,
      );
    }
    const decoded = decodeCellOrBadRequest(rowKey[pkCol.name]);
    if (decoded === null) {
      clauses.push(`${quoteIdent(pkCol.name)} IS NULL`);
    } else {
      clauses.push(`${quoteIdent(pkCol.name)} = ?`);
      params.push(decoded);
    }
  }

  return { whereSql: clauses.join(' AND '), params };
}

function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const started = !db.isTransaction;
  if (started) {
    db.exec('BEGIN;');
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
    throw err;
  }
}

function getWritableTable(
  db: DatabaseSync,
  tableName: string,
): { table: TableSchema; rowIdInfo: RowIdInfo } {
  const table = getTableSchema(db, tableName);
  const rowIdInfo = resolveRowIdInfo(
    db,
    table.name,
    table.columns,
    table.withoutRowid,
  );
  return { table, rowIdInfo };
}

function extractSqlKeywords(sql: string, limit: number): string[] {
  const keywords: string[] = [];
  let i = 0;

  while (i < sql.length && keywords.length < limit) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) {
      break;
    }
    let end = i + 1;
    while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end])) {
      end++;
    }
    keywords.push(sql.slice(i, end).toUpperCase());
    i = end;
  }

  return keywords;
}

function extractLeadingKeyword(sql: string): string {
  return extractSqlKeywords(sql, 1)[0] ?? '';
}

function extractEffectiveStatementKeyword(sql: string): string {
  const keywords = extractSqlKeywords(sql, 4);
  if (keywords[0] === 'EXPLAIN') {
    if (keywords[1] === 'QUERY' && keywords[2] === 'PLAN') {
      return keywords[3] ?? '';
    }
    return keywords[1] ?? '';
  }
  return keywords[0] ?? '';
}

/**
 * Query a table or view with pagination, sorting, quick search, and structured filters.
 */
export function queryRows(
  db: DatabaseSync,
  tableName: string,
  query: RowsQuery = {},
): RowsPage {
  const target = resolveQueryTarget(db, tableName);

  const rawPage = query.page ?? 1;
  const page = Math.max(
    1,
    Math.floor(Number.isFinite(rawPage) ? rawPage : 1),
  );
  const rawPageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
  const pageSize = Math.min(
    MAX_PAGE_SIZE,
    Math.max(
      1,
      Math.floor(
        Number.isFinite(rawPageSize) ? rawPageSize : DEFAULT_PAGE_SIZE,
      ),
    ),
  );

  let orderBySql = '';
  if (query.sortBy !== undefined && query.sortBy !== '') {
    const sortCol = requireColumn(target.columns, query.sortBy);
    if (
      query.sortDir !== undefined &&
      query.sortDir !== 'asc' &&
      query.sortDir !== 'desc'
    ) {
      throw new HttpError(
        400,
        'INVALID_SORT_DIR',
        `Invalid sort direction: ${String(query.sortDir)}`,
      );
    }
    const dir = query.sortDir === 'desc' ? 'DESC' : 'ASC';
    orderBySql = `ORDER BY ${quoteIdent(sortCol.name)} ${dir}`;
  }

  const { whereSql, params } = buildWhereClause(target.columns, query);
  const tableSql = quoteIdent(target.name);

  const countStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${tableSql} ${whereSql}`,
  );
  countStmt.setReadBigInts(true);
  const countRow = countStmt.get(...params) as { cnt: bigint } | undefined;
  const total = countRow ? Number(countRow.cnt) : 0;

  const rowIdInfo = target.rowIdInfo;
  const rowidAlias =
    rowIdInfo.mode === 'rowid'
      ? pickUniqueAlias(target.columns, '__sqlite_studio_rowid__')
      : null;

  const selectCols =
    rowIdInfo.mode === 'rowid' && rowidAlias
      ? `${rowIdInfo.rowidExpr} AS ${quoteIdent(rowidAlias)}, *`
      : '*';

  const offset = (page - 1) * pageSize;
  const dataStmt = db.prepare(
    `SELECT ${selectCols} FROM ${tableSql} ${whereSql} ${orderBySql} LIMIT ? OFFSET ?`,
  );
  dataStmt.setReadBigInts(true);
  const rawRows = dataStmt.all(...params, pageSize, offset) as Array<
    Record<string, unknown>
  >;

  const visibleCols = target.columns.filter((c) => c.hidden !== 1);
  const rows = rawRows.map((raw) => {
    const cells: Record<string, CellValue> = {};
    for (const col of visibleCols) {
      cells[col.name] = serializeValue(raw[col.name]);
    }

    const __rowKey: Record<string, CellValue> = {};
    if (target.rowIdInfo.mode === 'rowid' && rowidAlias) {
      __rowKey.rowid = serializeValue(raw[rowidAlias]);
    } else if (target.rowIdInfo.mode === 'pk') {
      for (const pkCol of target.rowIdInfo.pkColumns) {
        __rowKey[pkCol.name] = serializeValue(raw[pkCol.name]);
      }
    }

    return { __rowKey, cells };
  });

  return {
    columns: target.columns,
    rows,
    total,
    page,
    pageSize,
    rowIdMode: target.rowIdInfo.mode,
  };
}

/**
 * Insert a single row into a table and return its canonical row key.
 */
export function insertRow(
  db: DatabaseSync,
  tableName: string,
  values: Record<string, unknown>,
): { rowKey: Record<string, CellValue> } {
  const { table, rowIdInfo } = getWritableTable(db, tableName);
  if (rowIdInfo.mode === 'none') {
    throw new HttpError(
      400,
      'NO_ROW_KEY',
      `Table "${tableName}" has neither rowid nor primary key`,
    );
  }

  const colNames: string[] = [];
  const params: SQLInputValue[] = [];

  for (const [key, rawVal] of Object.entries(values ?? {})) {
    if (rawVal === undefined) continue;
    const col = requireColumn(table.columns, key);
    if (isGeneratedOrHiddenColumn(col)) {
      throw new HttpError(
        400,
        'GENERATED_COLUMN',
        `Cannot insert into generated or hidden column "${key}"`,
      );
    }
    colNames.push(quoteIdent(col.name));
    params.push(decodeCellOrBadRequest(rawVal));
  }

  const valuesSql =
    colNames.length > 0
      ? `(${colNames.join(', ')}) VALUES (${colNames.map(() => '?').join(', ')})`
      : 'DEFAULT VALUES';

  const rowidAlias =
    rowIdInfo.mode === 'rowid'
      ? pickUniqueAlias(table.columns, '__sqlite_studio_rowid__')
      : null;

  const returningSql =
    rowIdInfo.mode === 'rowid' && rowidAlias
      ? `${rowIdInfo.rowidExpr} AS ${quoteIdent(rowidAlias)}`
      : rowIdInfo.mode === 'pk'
        ? rowIdInfo.pkColumns.map((c) => quoteIdent(c.name)).join(', ')
        : '';

  const stmt = db.prepare(
    `INSERT INTO ${quoteIdent(table.name)} ${valuesSql} RETURNING ${returningSql}`,
  );
  stmt.setReadBigInts(true);
  const returned = stmt.get(...params) as Record<string, unknown> | undefined;

  const rowKey: Record<string, CellValue> = {};
  if (returned) {
    if (rowIdInfo.mode === 'rowid' && rowidAlias) {
      rowKey.rowid = serializeValue(returned[rowidAlias]);
    } else if (rowIdInfo.mode === 'pk') {
      for (const pkCol of rowIdInfo.pkColumns) {
        rowKey[pkCol.name] = serializeValue(returned[pkCol.name]);
      }
    }
  }

  return { rowKey };
}

/**
 * Update specific columns of a single row identified by its row key.
 */
export function updateRow(
  db: DatabaseSync,
  tableName: string,
  rowKey: Record<string, unknown>,
  changes: Record<string, unknown>,
): void {
  const { table, rowIdInfo } = getWritableTable(db, tableName);
  const { whereSql, params: whereParams } = buildRowKeyWhere(
    rowIdInfo,
    rowKey,
    table.name,
  );

  const setClauses: string[] = [];
  const setParams: SQLInputValue[] = [];

  for (const [key, rawVal] of Object.entries(changes ?? {})) {
    if (rawVal === undefined) continue;
    const col = requireColumn(table.columns, key);
    if (isGeneratedOrHiddenColumn(col)) {
      throw new HttpError(
        400,
        'GENERATED_COLUMN',
        `Cannot update generated or hidden column "${key}"`,
      );
    }
    setClauses.push(`${quoteIdent(col.name)} = ?`);
    setParams.push(decodeCellOrBadRequest(rawVal));
  }

  if (setClauses.length === 0) {
    throw new HttpError(400, 'INVALID_CHANGES', 'No column changes provided');
  }

  const stmt = db.prepare(
    `UPDATE ${quoteIdent(table.name)} SET ${setClauses.join(', ')} WHERE ${whereSql}`,
  );
  stmt.setReadBigInts(true);
  const res = stmt.run(...setParams, ...whereParams);

  if (Number(res.changes) === 0) {
    throw new HttpError(404, 'ROW_NOT_FOUND', 'Row not found');
  }
}

/**
 * Delete one or more rows identified by exact row keys inside a transaction.
 */
export function deleteRows(
  db: DatabaseSync,
  tableName: string,
  rowKeys: Array<Record<string, unknown>>,
): { deleted: number } {
  const { table, rowIdInfo } = getWritableTable(db, tableName);
  if (rowIdInfo.mode === 'none') {
    throw new HttpError(
      400,
      'NO_ROW_KEY',
      `Table "${tableName}" has neither rowid nor primary key`,
    );
  }

  if (rowKeys.length === 0) {
    return { deleted: 0 };
  }

  const compiledKeys = rowKeys.map((rk) =>
    buildRowKeyWhere(rowIdInfo, rk, table.name),
  );

  return withTransaction(db, () => {
    let deleted = 0;
    const tableSql = quoteIdent(table.name);
    for (const { whereSql, params } of compiledKeys) {
      const stmt = db.prepare(`DELETE FROM ${tableSql} WHERE ${whereSql}`);
      stmt.setReadBigInts(true);
      const res = stmt.run(...params);
      deleted += Number(res.changes);
    }
    return { deleted };
  });
}

/**
 * Read raw bytes for a BLOB cell identified by table, column, and row key.
 */
export function readBlobCell(
  db: DatabaseSync,
  tableName: string,
  column: string,
  rowKey: Record<string, unknown>,
): Uint8Array {
  const { table, rowIdInfo } = getWritableTable(db, tableName);
  const col = requireColumn(table.columns, column);
  const { whereSql, params } = buildRowKeyWhere(rowIdInfo, rowKey, table.name);

  const stmt = db.prepare(
    `SELECT ${quoteIdent(col.name)} AS val FROM ${quoteIdent(table.name)} WHERE ${whereSql} LIMIT 1`,
  );
  stmt.setReadBigInts(true);
  const row = stmt.get(...params) as { val: unknown } | undefined;

  if (!row) {
    throw new HttpError(404, 'ROW_NOT_FOUND', 'Row not found');
  }
  if (row.val === null) {
    throw new HttpError(
      404,
      'BLOB_NOT_FOUND',
      `Cell "${col.name}" is NULL`,
    );
  }
  if (row.val instanceof Uint8Array) {
    return row.val;
  }
  if (row.val instanceof ArrayBuffer) {
    return new Uint8Array(row.val);
  }
  throw new HttpError(
    400,
    'NOT_A_BLOB',
    `Cell "${col.name}" does not contain a BLOB value`,
  );
}

function formatCellPreview(val: CellValue): string {
  if (val === null) return 'NULL';
  if (typeof val === 'object') {
    if (val.__type === 'bigint') return val.value;
    return `[BLOB ${val.byteLength}B]`;
  }
  return String(val);
}

function pickPreviewColumns(
  parentCols: ColumnInfo[],
  fkToCol: ColumnInfo,
): ColumnInfo[] {
  const candidates = parentCols.filter(
    (c) => c.name !== fkToCol.name && c.hidden !== 1 && !/blob/i.test(c.type),
  );
  const named = candidates.filter((c) => PREVIEW_COLUMN_RE.test(c.name));
  if (named.length > 0) return named.slice(0, 2);

  const textCols = candidates.filter((c) => /text|char|clob/i.test(c.type));
  if (textCols.length > 0) return textCols.slice(0, 2);

  return candidates.slice(0, 1);
}

/**
 * Look up candidate parent rows for a foreign-key column, returning parent values and preview labels.
 */
export function lookupFkRows(
  db: DatabaseSync,
  tableName: string,
  column: string,
  q: string,
): Array<{ value: CellValue; label: string }> {
  const table = getTableSchema(db, tableName);
  const col = requireColumn(table.columns, column);

  const fk =
    table.foreignKeys.find((f) => f.from === col.name) ??
    table.foreignKeys.find(
      (f) => f.from.toLowerCase() === col.name.toLowerCase(),
    );

  if (!fk) {
    throw new HttpError(
      400,
      'NOT_A_FOREIGN_KEY',
      `Column "${col.name}" on table "${table.name}" is not a foreign key`,
    );
  }

  const parentTable = getTableSchema(db, fk.table);
  const fkToCol = fk.to
    ? (parentTable.columns.find((c) => c.name === fk.to) ??
      parentTable.columns.find(
        (c) => c.name.toLowerCase() === fk.to.toLowerCase(),
      ))
    : parentTable.columns.find((c) => c.pk > 0);

  if (!fkToCol) {
    throw new HttpError(
      400,
      'INVALID_FOREIGN_KEY',
      `Referenced column not found on parent table "${parentTable.name}"`,
    );
  }

  const previewCols = pickPreviewColumns(parentTable.columns, fkToCol);
  const selectCols = [fkToCol, ...previewCols];
  const selectSql = selectCols.map((c) => quoteIdent(c.name)).join(', ');

  const trimmed = q.trim();
  const params: SQLInputValue[] = [];
  let whereSql = '';

  if (trimmed.length > 0) {
    const pattern = `%${escapeLike(trimmed)}%`;
    const searchCols = [
      fkToCol,
      ...parentTable.columns.filter(
        (c) =>
          c.name !== fkToCol.name && c.hidden !== 1 && !/blob/i.test(c.type),
      ),
    ];
    const parts = searchCols.map((c) => {
      params.push(pattern);
      const cSql = quoteIdent(c.name);
      return `CASE WHEN typeof(${cSql}) != 'blob' THEN CAST(${cSql} AS TEXT) LIKE ? ESCAPE '\\' ELSE 0 END`;
    });
    whereSql = `WHERE (${parts.join(' OR ')})`;
  }

  const stmt = db.prepare(
    `SELECT ${selectSql} FROM ${quoteIdent(parentTable.name)} ${whereSql} ORDER BY ${quoteIdent(fkToCol.name)} ASC LIMIT ?`,
  );
  stmt.setReadBigInts(true);
  const rawRows = stmt.all(...params, FK_LOOKUP_LIMIT) as Array<
    Record<string, unknown>
  >;

  return rawRows.map((raw) => {
    const value = serializeValue(raw[fkToCol.name]);
    const valueText = formatCellPreview(value);
    const previewParts = previewCols
      .map((pc) => serializeValue(raw[pc.name]))
      .filter((v) => v !== null)
      .map((v) => formatCellPreview(v))
      .filter((s) => s.length > 0);

    const label =
      previewParts.length > 0
        ? `${valueText} — ${previewParts.join(' · ')}`
        : valueText;

    return { value, label };
  });
}

/**
 * Execute one or more SQL statements and return per-statement results with precision-safe values.
 */
export function executeSql(
  db: DatabaseSync,
  sql: string,
  opts?: { wrapInTransaction?: boolean; readonly?: boolean },
): SqlStatementResult[] {
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) {
    return [];
  }

  if (opts?.readonly) {
    for (const stmtSql of statements) {
      const keyword = extractEffectiveStatementKeyword(stmtSql);
      if (keyword === 'ATTACH' || keyword === 'DETACH') {
        throw new ForbiddenError(
          'ATTACH/DETACH is forbidden in --readonly mode',
          'READONLY_MODE',
        );
      }
    }
  }

  const runStatements = (): SqlStatementResult[] => {
    const results: SqlStatementResult[] = [];
    for (const stmtSql of statements) {
      const start = performance.now();
      const stmt = db.prepare(stmtSql);
      stmt.setReadBigInts(true);
      const colMeta = stmt.columns();

      if (colMeta.length > 0) {
        const columns = colMeta.map((c) => c.name);
        const rawRows = stmt.all() as Array<Record<string, unknown>>;
        const rows = rawRows.map((raw) => {
          const out: Record<string, CellValue> = {};
          for (const colName of columns) {
            out[colName] = serializeValue(raw[colName]);
          }
          return out;
        });
        const durationMs = Number((performance.now() - start).toFixed(3));
        results.push({
          sql: stmtSql,
          columns,
          rows,
          changes: 0,
          lastInsertRowid: null,
          durationMs,
        });
      } else {
        const info = stmt.run();
        const changes = Number(info.changes);
        const keyword = extractLeadingKeyword(stmtSql);
        const isInsert = keyword === 'INSERT' || keyword === 'REPLACE';
        const lastInsertRowid =
          isInsert && changes > 0
            ? (serializeValue(info.lastInsertRowid) as
                | number
                | SerializedBigInt)
            : null;
        const durationMs = Number((performance.now() - start).toFixed(3));
        results.push({
          sql: stmtSql,
          columns: [],
          rows: [],
          changes,
          lastInsertRowid,
          durationMs,
        });
      }
    }
    return results;
  };

  if (opts?.wrapInTransaction) {
    return withTransaction(db, runStatements);
  }
  return runStatements();
}
