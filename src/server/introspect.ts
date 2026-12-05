import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ColumnInfo,
  DbDiagnostics,
  ForeignKeyInfo,
  IndexInfo,
  SchemaSnapshot,
  TableSchema,
  TriggerInfo,
  ViewInfo,
} from '../shared/types.js';
import { ForbiddenError, HttpError } from './db-registry.js';
import { quoteIdent } from './sql-utils.js';

export type MaintenanceAction =
  | 'vacuum'
  | 'analyze'
  | 'integrity_check'
  | 'wal_checkpoint'
  | 'journal_wal'
  | 'journal_delete';

const MUTATING_MAINTENANCE_ACTIONS = new Set<MaintenanceAction>([
  'vacuum',
  'analyze',
  'wal_checkpoint',
  'journal_wal',
  'journal_delete',
]);

interface SqliteMasterRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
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
  return isWordStart(ch) || (code >= 48 && code <= 57) || code === 36;
}

/**
 * Parse `WITHOUT ROWID` and `STRICT` table options from a `CREATE TABLE` statement,
 * ignoring quoted literals/identifiers, comments, and column definitions inside `(...)`.
 */
function parseTableOptions(sql: string | null): {
  withoutRowid: boolean;
  strict: boolean;
} {
  if (!sql) {
    return { withoutRowid: false, strict: false };
  }

  let i = 0;
  let parenDepth = 0;
  let sawTopLevelClosingParen = false;
  const headerTokens: string[] = [];
  const tailTokens: string[] = [];

  while (i < sql.length) {
    const ch = sql[i];

    // Skip single-quoted, double-quoted, and backtick-quoted spans
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Skip bracket-quoted identifiers
    if (ch === '[') {
      i++;
      while (i < sql.length && sql[i] !== ']') {
        i++;
      }
      if (i < sql.length) i++;
      continue;
    }

    // Skip line comments
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') {
        i++;
      }
      continue;
    }

    // Skip block comments
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }

    if (ch === ')') {
      if (parenDepth > 0) {
        parenDepth--;
        if (parenDepth === 0) {
          sawTopLevelClosingParen = true;
        }
      }
      i++;
      continue;
    }

    if (isWordStart(ch)) {
      let j = i + 1;
      while (j < sql.length && isWordContinue(sql[j])) {
        j++;
      }
      const word = sql.slice(i, j).toUpperCase();
      if (parenDepth === 0) {
        if (!sawTopLevelClosingParen) {
          if (word === 'AS') {
            // `CREATE TABLE ... AS SELECT ...` cannot carry table options
            return { withoutRowid: false, strict: false };
          }
          if (headerTokens.length < 3) {
            headerTokens.push(word);
          }
        } else {
          tailTokens.push(word);
        }
      }
      i = j;
      continue;
    }

    i++;
  }

  // Virtual tables do not use WITHOUT ROWID or STRICT table options
  if (headerTokens[0] === 'CREATE' && headerTokens[1] === 'VIRTUAL') {
    return { withoutRowid: false, strict: false };
  }

  const strict = tailTokens.includes('STRICT');
  let withoutRowid = false;
  for (let idx = 0; idx < tailTokens.length - 1; idx++) {
    if (tailTokens[idx] === 'WITHOUT' && tailTokens[idx + 1] === 'ROWID') {
      withoutRowid = true;
      break;
    }
  }

  return { withoutRowid, strict };
}

function readColumns(db: DatabaseSync, objectName: string): ColumnInfo[] {
  const rows = db
    .prepare(`PRAGMA table_xinfo(${quoteIdent(objectName)})`)
    .all() as Array<{
    cid: number | bigint;
    name: string;
    type: string | null;
    notnull: number | bigint;
    dflt_value: unknown;
    pk: number | bigint;
    hidden: number | bigint;
  }>;

  return rows.map((row) => ({
    cid: Number(row.cid),
    name: String(row.name),
    type: row.type == null ? '' : String(row.type),
    notnull: Number(row.notnull) !== 0,
    dfltValue: row.dflt_value == null ? null : String(row.dflt_value),
    pk: Number(row.pk),
    hidden: Number(row.hidden),
  }));
}

function readForeignKeys(db: DatabaseSync, tableName: string): ForeignKeyInfo[] {
  const rows = db
    .prepare(`PRAGMA foreign_key_list(${quoteIdent(tableName)})`)
    .all() as Array<{
    id: number | bigint;
    seq: number | bigint;
    table: string;
    from: string;
    to: string | null;
    on_update: string;
    on_delete: string;
  }>;

  return rows.map((row) => ({
    id: Number(row.id),
    seq: Number(row.seq),
    table: String(row.table),
    from: String(row.from),
    to: row.to == null ? '' : String(row.to),
    onUpdate: String(row.on_update),
    onDelete: String(row.on_delete),
  }));
}

function readIndexes(
  db: DatabaseSync,
  tableName: string,
  indexSqlMap: Map<string, string | null>,
): IndexInfo[] {
  const listRows = db
    .prepare(`PRAGMA index_list(${quoteIdent(tableName)})`)
    .all() as Array<{
    seq: number | bigint;
    name: string;
    unique: number | bigint;
    origin: string;
    partial: number | bigint;
  }>;

  return listRows.map((idx) => {
    const indexName = String(idx.name);
    const infoRows = db
      .prepare(`PRAGMA index_info(${quoteIdent(indexName)})`)
      .all() as Array<{
      seqno: number | bigint;
      cid: number | bigint;
      name: string | null;
    }>;

    infoRows.sort((a, b) => Number(a.seqno) - Number(b.seqno));
    const columns = infoRows.map((col) =>
      col.name == null ? '' : String(col.name),
    );

    return {
      name: indexName,
      unique: Number(idx.unique) !== 0,
      origin: String(idx.origin),
      partial: Number(idx.partial) !== 0,
      columns,
      sql: indexSqlMap.get(indexName) ?? null,
    };
  });
}

function readRowCount(db: DatabaseSync, tableName: string): number {
  const stmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${quoteIdent(tableName)}`,
  );
  stmt.setReadBigInts(true);
  const row = stmt.get() as { cnt: bigint } | undefined;
  return row ? Number(row.cnt) : 0;
}

function buildTableSchema(
  db: DatabaseSync,
  name: string,
  sql: string | null,
  indexSqlMap: Map<string, string | null>,
  triggers: TriggerInfo[],
): TableSchema {
  const { withoutRowid, strict } = parseTableOptions(sql);
  return {
    name,
    type: 'table',
    sql,
    withoutRowid,
    strict,
    rowCount: readRowCount(db, name),
    columns: readColumns(db, name),
    foreignKeys: readForeignKeys(db, name),
    indexes: readIndexes(db, name, indexSqlMap),
    triggers,
  };
}

/**
 * Introspect the full database schema (tables, views, triggers, indexes, FKs, and row counts).
 * Excludes internal `sqlite_*` tables/views unless `includeInternal` is true.
 */
export function getSchemaSnapshot(
  db: DatabaseSync,
  includeInternal = false,
): SchemaSnapshot {
  const masterRows = db
    .prepare(
      'SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IS NOT NULL ORDER BY name',
    )
    .all() as unknown as SqliteMasterRow[];

  const indexSqlMap = new Map<string, string | null>();
  const triggers: TriggerInfo[] = [];
  const triggersByTable = new Map<string, TriggerInfo[]>();
  const tableRows: SqliteMasterRow[] = [];
  const viewRows: SqliteMasterRow[] = [];

  for (const row of masterRows) {
    if (row.type === 'index') {
      indexSqlMap.set(row.name, row.sql);
    } else if (row.type === 'trigger') {
      const trigger: TriggerInfo = {
        name: row.name,
        tableName: row.tbl_name,
        sql: row.sql,
      };
      triggers.push(trigger);
      const list = triggersByTable.get(row.tbl_name);
      if (list) {
        list.push(trigger);
      } else {
        triggersByTable.set(row.tbl_name, [trigger]);
      }
    } else if (row.type === 'table') {
      if (includeInternal || !row.name.startsWith('sqlite_')) {
        tableRows.push(row);
      }
    } else if (row.type === 'view') {
      if (includeInternal || !row.name.startsWith('sqlite_')) {
        viewRows.push(row);
      }
    }
  }

  const tables: TableSchema[] = tableRows.map((row) =>
    buildTableSchema(
      db,
      row.name,
      row.sql,
      indexSqlMap,
      triggersByTable.get(row.name) ?? [],
    ),
  );

  const views: ViewInfo[] = viewRows.map((row) => {
    let columns: ColumnInfo[] = [];
    try {
      columns = readColumns(db, row.name);
    } catch {
      // Invalid views (e.g., referencing a dropped table) still appear with empty columns
      columns = [];
    }
    return {
      name: row.name,
      type: 'view',
      sql: row.sql,
      columns,
    };
  });

  return { tables, views, triggers };
}

/**
 * Introspect a single table's full schema, throwing a 404 HttpError if the table does not exist.
 */
export function getTableSchema(
  db: DatabaseSync,
  tableName: string,
): TableSchema {
  const tableRow = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(tableName) as unknown as SqliteMasterRow | undefined;

  if (!tableRow) {
    throw new HttpError(
      404,
      'TABLE_NOT_FOUND',
      `Table not found: ${tableName}`,
    );
  }

  const indexRows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?",
    )
    .all(tableName) as Array<{ name: string; sql: string | null }>;

  const indexSqlMap = new Map<string, string | null>();
  for (const idx of indexRows) {
    indexSqlMap.set(idx.name, idx.sql);
  }

  const triggerRows = db
    .prepare(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name",
    )
    .all(tableName) as Array<{
    name: string;
    tbl_name: string;
    sql: string | null;
  }>;

  const triggers: TriggerInfo[] = triggerRows.map((tr) => ({
    name: tr.name,
    tableName: tr.tbl_name,
    sql: tr.sql,
  }));

  return buildTableSchema(db, tableRow.name, tableRow.sql, indexSqlMap, triggers);
}

function statSizeOrNull(filePath: string): number | null {
  if (!filePath || filePath === ':memory:') {
    return null;
  }
  try {
    return fs.statSync(filePath).size;
  } catch {
    return null;
  }
}

function readPragmaValue(
  db: DatabaseSync,
  pragmaName: string,
  useBigInts = false,
): unknown {
  const stmt = db.prepare(`PRAGMA ${pragmaName}`);
  if (useBigInts) {
    stmt.setReadBigInts(true);
  }
  const row = stmt.get() as Record<string, unknown> | undefined;
  return row?.[pragmaName];
}

/**
 * Collect database file sizes and SQLite PRAGMA diagnostic metrics.
 */
export function getDbDiagnostics(
  db: DatabaseSync,
  dbPath: string,
): DbDiagnostics {
  const fileSize = statSizeOrNull(dbPath) ?? 0;
  const walSize =
    dbPath && dbPath !== ':memory:' ? statSizeOrNull(`${dbPath}-wal`) : null;
  const shmSize =
    dbPath && dbPath !== ':memory:' ? statSizeOrNull(`${dbPath}-shm`) : null;

  return {
    path: dbPath,
    fileSize,
    walSize,
    shmSize,
    journalMode: String(readPragmaValue(db, 'journal_mode') ?? ''),
    pageSize: Number(readPragmaValue(db, 'page_size', true) ?? 0),
    pageCount: Number(readPragmaValue(db, 'page_count', true) ?? 0),
    freelistCount: Number(readPragmaValue(db, 'freelist_count', true) ?? 0),
    encoding: String(readPragmaValue(db, 'encoding') ?? ''),
    foreignKeys: Number(readPragmaValue(db, 'foreign_keys') ?? 0) !== 0,
    autoVacuum: Number(readPragmaValue(db, 'auto_vacuum') ?? 0),
  };
}

/**
 * Execute a database maintenance or diagnostic PRAGMA action.
 * Mutating actions are rejected with `ForbiddenError` when `readonly` is true.
 */
export function runMaintenance(
  db: DatabaseSync,
  action: MaintenanceAction,
  readonly: boolean,
): { ok: boolean; detail: string } {
  const validAction =
    action === 'integrity_check' || MUTATING_MAINTENANCE_ACTIONS.has(action);
  if (!validAction) {
    throw new HttpError(
      400,
      'INVALID_ACTION',
      `Unsupported maintenance action: ${String(action)}`,
    );
  }

  if (readonly && MUTATING_MAINTENANCE_ACTIONS.has(action)) {
    throw new ForbiddenError(
      `Maintenance action '${action}' is forbidden in --readonly mode`,
      'READONLY_MODE',
    );
  }

  switch (action) {
    case 'integrity_check': {
      const rows = db.prepare('PRAGMA integrity_check').all() as Array<{
        integrity_check: string;
      }>;
      const lines = rows.map((r) => String(r.integrity_check));
      const ok = lines.length === 1 && lines[0] === 'ok';
      return { ok, detail: lines.join('\n') || 'unknown' };
    }

    case 'vacuum': {
      db.exec('VACUUM;');
      return { ok: true, detail: 'VACUUM completed' };
    }

    case 'analyze': {
      db.exec('ANALYZE;');
      return { ok: true, detail: 'ANALYZE completed' };
    }

    case 'wal_checkpoint': {
      const stmt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
      stmt.setReadBigInts(true);
      const row = stmt.get() as
        | { busy: bigint; log: bigint; checkpointed: bigint }
        | undefined;
      const busy = Number(row?.busy ?? 0);
      const log = Number(row?.log ?? 0);
      const checkpointed = Number(row?.checkpointed ?? 0);
      return {
        ok: busy === 0,
        detail: `busy=${busy}, log=${log}, checkpointed=${checkpointed}`,
      };
    }

    case 'journal_wal':
    case 'journal_delete': {
      const targetMode = action === 'journal_wal' ? 'wal' : 'delete';
      const row = db
        .prepare(`PRAGMA journal_mode = ${targetMode.toUpperCase()}`)
        .get() as { journal_mode: string } | undefined;
      const mode = String(row?.journal_mode ?? '');
      return {
        ok: mode.toLowerCase() === targetMode,
        detail: mode,
      };
    }
  }
}
