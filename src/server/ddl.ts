import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ColumnDraft,
  TableAlterInput,
  TableCreateInput,
  TableSchema,
} from '../shared/types.js';
import { HttpError } from './db-registry.js';
import { getTableSchema } from './introspect.js';
import { quoteIdent, quoteLiteral, splitSqlStatements } from './sql-utils.js';

const VALID_FK_ACTIONS = new Set([
  'NO ACTION',
  'RESTRICT',
  'SET NULL',
  'SET DEFAULT',
  'CASCADE',
]);

const DEFAULT_LITERAL_KEYWORDS = new Set([
  'NULL',
  'TRUE',
  'FALSE',
  'CURRENT_TIME',
  'CURRENT_DATE',
  'CURRENT_TIMESTAMP',
]);

const SINGLE_QUOTED_RE = /^'(?:[^']|'')*'$/;
const BLOB_LITERAL_RE = /^[xX]'[0-9a-fA-F]*'$/;
const SIGNED_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const EXPRESSION_CHAR_RE = /[()+\-*/%|=<>!&~]/;

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HttpError(400, 'INVALID_DDL', `${label} must be a non-empty string`);
  }
  if (value.includes('\0')) {
    throw new HttpError(400, 'INVALID_DDL', `${label} cannot contain null bytes`);
  }
  return value.trim();
}

function assertOptionalString(value: unknown, label: string): void {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new HttpError(400, 'INVALID_DDL', `${label} must be a string`);
  }
  if (typeof value === 'string' && value.includes('\0')) {
    throw new HttpError(400, 'INVALID_DDL', `${label} cannot contain null bytes`);
  }
}

function validateColumnDraft(raw: unknown): asserts raw is ColumnDraft {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'INVALID_DDL', 'Column definition must be an object');
  }
  const col = raw as Record<string, unknown>;
  assertNonEmptyString(col.name, 'Column name');
  assertOptionalString(col.originalName, 'Original column name');
  if (col.type !== undefined && typeof col.type !== 'string') {
    throw new HttpError(400, 'INVALID_DDL', 'Column type must be a string');
  }
  if (typeof col.type === 'string' && col.type.includes('\0')) {
    throw new HttpError(400, 'INVALID_DDL', 'Column type cannot contain null bytes');
  }
  assertOptionalString(col.dfltValue, 'Column default value');
  assertOptionalString(col.check, 'Column check constraint');
  if (col.references !== undefined && col.references !== null) {
    if (typeof col.references !== 'object' || Array.isArray(col.references)) {
      throw new HttpError(400, 'INVALID_DDL', 'Column references must be an object or null');
    }
    const ref = col.references as Record<string, unknown>;
    assertNonEmptyString(ref.table, 'Referenced table');
    assertOptionalString(ref.column, 'Referenced column');
    assertOptionalString(ref.onUpdate, 'Foreign key ON UPDATE action');
    assertOptionalString(ref.onDelete, 'Foreign key ON DELETE action');
  }
}

function toDdlHttpError(err: unknown): HttpError {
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
  if (/already exists/i.test(message)) {
    return new HttpError(409, 'OBJECT_EXISTS', message);
  }
  return new HttpError(400, 'DDL_ERROR', message);
}

/**
 * Return true if `expr` is enclosed in a single outer pair of balanced parentheses,
 * ignoring parentheses inside single- or double-quoted SQLite tokens.
 */
function hasOuterParens(expr: string): boolean {
  if (!expr.startsWith('(') || !expr.endsWith(')')) {
    return false;
  }
  let depth = 0;
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < expr.length) {
        if (expr[i] === quote) {
          if (expr[i + 1] === quote) {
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
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0 && i < expr.length - 1) {
        return false;
      }
      if (depth < 0) {
        return false;
      }
    }
    i++;
  }
  return depth === 0;
}

function formatDefaultValue(raw: string): string {
  const trimmed = raw.trim();
  if (SINGLE_QUOTED_RE.test(trimmed) || BLOB_LITERAL_RE.test(trimmed)) {
    return trimmed;
  }
  if (SIGNED_NUMBER_RE.test(trimmed)) {
    return trimmed;
  }
  const upper = trimmed.toUpperCase();
  if (DEFAULT_LITERAL_KEYWORDS.has(upper)) {
    return upper;
  }
  if (hasOuterParens(trimmed)) {
    return trimmed;
  }
  if (EXPRESSION_CHAR_RE.test(trimmed)) {
    return `(${trimmed})`;
  }
  return quoteLiteral(trimmed);
}

function isNonConstantDefault(raw: string): boolean {
  const formatted = formatDefaultValue(raw);
  if (formatted.startsWith('(')) {
    return true;
  }
  const upper = formatted.toUpperCase();
  return (
    upper === 'CURRENT_TIME' ||
    upper === 'CURRENT_DATE' ||
    upper === 'CURRENT_TIMESTAMP'
  );
}

function formatCheckClause(expr: string): string {
  const trimmed = expr.trim();
  return hasOuterParens(trimmed) ? `CHECK ${trimmed}` : `CHECK (${trimmed})`;
}

function normalizeFkAction(action: string | undefined, kind: string): string | null {
  if (!action || action.trim().length === 0) {
    return null;
  }
  const normalized = action.trim().replace(/\s+/g, ' ').toUpperCase();
  if (!VALID_FK_ACTIONS.has(normalized)) {
    throw new HttpError(400, 'INVALID_DDL', `Invalid ON ${kind} action: ${action}`);
  }
  return normalized;
}

function buildColumnDefinition(
  col: ColumnDraft,
  opts: { inlinePk: boolean; inlineAutoinc: boolean },
): string {
  const colName = assertNonEmptyString(col.name, 'Column name');
  const parts: string[] = [quoteIdent(colName)];

  const colType = typeof col.type === 'string' ? col.type.trim() : '';
  if (colType.length > 0) {
    parts.push(colType);
  }

  if (opts.inlinePk) {
    parts.push('PRIMARY KEY');
    if (opts.inlineAutoinc) {
      parts.push('AUTOINCREMENT');
    }
  }

  if (col.notnull) {
    parts.push('NOT NULL');
  }

  if (col.unique) {
    parts.push('UNIQUE');
  }

  if (col.dfltValue !== undefined && col.dfltValue !== null && col.dfltValue.trim() !== '') {
    parts.push(`DEFAULT ${formatDefaultValue(col.dfltValue)}`);
  }

  if (col.check && col.check.trim().length > 0) {
    parts.push(formatCheckClause(col.check));
  }

  if (col.references) {
    const refTable = assertNonEmptyString(col.references.table, 'Referenced table');
    const refCol =
      col.references.column && col.references.column.trim().length > 0
        ? `(${quoteIdent(assertNonEmptyString(col.references.column, 'Referenced column'))})`
        : '';
    let fkClause = `REFERENCES ${quoteIdent(refTable)}${refCol}`;
    const onUpdate = normalizeFkAction(col.references.onUpdate, 'UPDATE');
    const onDelete = normalizeFkAction(col.references.onDelete, 'DELETE');
    if (onUpdate) {
      fkClause += ` ON UPDATE ${onUpdate}`;
    }
    if (onDelete) {
      fkClause += ` ON DELETE ${onDelete}`;
    }
    parts.push(fkClause);
  }

  return parts.join(' ');
}

interface CreateTableSqlOptions {
  tableName: string;
  columns: ColumnDraft[];
  withoutRowid?: boolean;
  strict?: boolean;
  checks?: string[];
  extraConstraints?: string[];
  pkOrder?: Map<string, number>;
  rawColumnDefs?: Map<string, string>;
}

function buildCreateTableSql(opts: CreateTableSqlOptions): string {
  const tableName = assertNonEmptyString(opts.tableName, 'Table name');
  if (!Array.isArray(opts.columns) || opts.columns.length === 0) {
    throw new HttpError(400, 'INVALID_DDL', 'Table must define at least one column');
  }

  const seenNames = new Set<string>();
  for (const col of opts.columns) {
    validateColumnDraft(col);
    const colName = col.name.trim();
    const key = colName.toLowerCase();
    if (seenNames.has(key)) {
      throw new HttpError(400, 'INVALID_DDL', `Duplicate column name: ${colName}`);
    }
    seenNames.add(key);
  }

  const pkCols = opts.columns.filter((c) => Boolean(c.pk));
  if (opts.pkOrder && pkCols.length > 1) {
    pkCols.sort((a, b) => {
      const oa = opts.pkOrder!.get(a.name.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      const ob = opts.pkOrder!.get(b.name.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
      return oa - ob;
    });
  }
  const autoincCols = opts.columns.filter((c) => Boolean(c.autoincrement));

  if (autoincCols.length > 0) {
    if (opts.withoutRowid) {
      throw new HttpError(
        400,
        'INVALID_DDL',
        'AUTOINCREMENT cannot be used with WITHOUT ROWID',
      );
    }
    if (pkCols.length !== 1 || autoincCols.length !== 1 || autoincCols[0] !== pkCols[0]) {
      throw new HttpError(
        400,
        'INVALID_DDL',
        'AUTOINCREMENT requires a single-column PRIMARY KEY',
      );
    }
    if ((autoincCols[0].type ?? '').trim().toUpperCase() !== 'INTEGER') {
      throw new HttpError(
        400,
        'INVALID_DDL',
        'AUTOINCREMENT requires an INTEGER PRIMARY KEY column',
      );
    }
  }

  if (opts.withoutRowid && pkCols.length === 0) {
    throw new HttpError(400, 'INVALID_DDL', 'WITHOUT ROWID tables require a PRIMARY KEY');
  }

  const singlePkCol = pkCols.length === 1 ? pkCols[0] : null;
  const definitions: string[] = opts.columns.map((col) => {
    const rawDef = opts.rawColumnDefs?.get(col.name.trim().toLowerCase());
    if (rawDef) {
      return rawDef;
    }
    return buildColumnDefinition(col, {
      inlinePk: singlePkCol === col,
      inlineAutoinc: singlePkCol === col && Boolean(col.autoincrement),
    });
  });

  if (pkCols.length > 1) {
    const pkList = pkCols.map((c) => quoteIdent(c.name.trim())).join(', ');
    definitions.push(`PRIMARY KEY (${pkList})`);
  }

  if (opts.checks !== undefined) {
    if (!Array.isArray(opts.checks)) {
      throw new HttpError(400, 'INVALID_DDL', 'Table checks must be an array of strings');
    }
    for (const checkExpr of opts.checks) {
      if (typeof checkExpr !== 'string') {
        throw new HttpError(400, 'INVALID_DDL', 'Table check constraint must be a string');
      }
      if (checkExpr.includes('\0')) {
        throw new HttpError(400, 'INVALID_DDL', 'Table check constraint cannot contain null bytes');
      }
      if (checkExpr.trim().length > 0) {
        definitions.push(formatCheckClause(checkExpr));
      }
    }
  }

  if (opts.extraConstraints) {
    for (const constraint of opts.extraConstraints) {
      if (constraint.trim().length > 0) {
        definitions.push(constraint.trim());
      }
    }
  }

  const tableOptions: string[] = [];
  if (opts.withoutRowid) {
    tableOptions.push('WITHOUT ROWID');
  }
  if (opts.strict) {
    tableOptions.push('STRICT');
  }
  const suffix = tableOptions.length > 0 ? ` ${tableOptions.join(', ')}` : '';

  return `CREATE TABLE ${quoteIdent(tableName)} (\n  ${definitions.join(',\n  ')}\n)${suffix};`;
}

/**
 * Create a new table, or preview the generated `CREATE TABLE` DDL without mutating the database.
 */
export function createTable(
  db: DatabaseSync,
  input: TableCreateInput,
  preview = false,
): { sql: string; executed: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_DDL', 'Table definition must be an object');
  }
  const sql = buildCreateTableSql({
    tableName: input.name,
    columns: input.columns,
    withoutRowid: input.withoutRowid,
    strict: input.strict,
    checks: input.checks,
  });

  if (preview) {
    return { sql, executed: false };
  }

  try {
    db.exec(sql);
  } catch (err) {
    throw toDdlHttpError(err);
  }
  return { sql, executed: true };
}

interface SqlToken {
  raw: string;
  kind: 'word' | 'ident' | 'punct' | 'trivia' | 'string';
  identValue?: string;
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /\s/.test(sql[j])) j++;
      tokens.push({ raw: sql.slice(i, j), kind: 'trivia' });
      i = j;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      tokens.push({ raw: sql.slice(i, end), kind: 'trivia' });
      i = end;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2);
      const end = close === -1 ? sql.length : close + 2;
      tokens.push({ raw: sql.slice(i, end), kind: 'trivia' });
      i = end;
      continue;
    }
    if (ch === "'") {
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ raw: sql.slice(start, i), kind: 'string' });
      continue;
    }
    if (ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i++;
      let identValue = '';
      while (i < sql.length) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          identValue += quote;
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i++;
          break;
        }
        identValue += sql[i];
        i++;
      }
      tokens.push({ raw: sql.slice(start, i), kind: 'ident', identValue });
      continue;
    }
    if (ch === '[') {
      const start = i;
      i++;
      const close = sql.indexOf(']', i);
      const identValue = close === -1 ? sql.slice(i) : sql.slice(i, close);
      const end = close === -1 ? sql.length : close + 1;
      tokens.push({ raw: sql.slice(start, end), kind: 'ident', identValue });
      i = end;
      continue;
    }
    if (/[A-Za-z_\x80-\uffff]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$\x80-\uffff]/.test(sql[j])) j++;
      const raw = sql.slice(i, j);
      tokens.push({ raw, kind: 'word', identValue: raw });
      i = j;
      continue;
    }
    tokens.push({ raw: ch, kind: 'punct' });
    i++;
  }
  return tokens;
}

/**
 * Check whether an identifier appears as a standalone token in a SQL snippet
 * (outside quoted literals and comments).
 */
function sqlMentionsIdentifier(sql: string, ident: string): boolean {
  const targetLower = ident.toLowerCase();
  return tokenizeSql(sql).some(
    (tok) =>
      (tok.kind === 'word' || tok.kind === 'ident') &&
      tok.identValue?.toLowerCase() === targetLower,
  );
}

/**
 * Rewrite table and column references in a `CREATE INDEX` statement when
 * the owning table or its columns were renamed during a rebuild.
 */
function rewriteIndexSql(
  sql: string,
  oldTable: string,
  newTable: string,
  colRenames: Map<string, string>,
): string {
  if (oldTable === newTable && colRenames.size === 0) {
    return sql;
  }
  const tokens = tokenizeSql(sql);
  let sawOn = false;
  let replacedTable = false;

  return tokens
    .map((tok) => {
      if (tok.kind === 'trivia' || tok.kind === 'string' || tok.kind === 'punct') {
        return tok.raw;
      }
      if (!sawOn) {
        if (tok.kind === 'word' && tok.raw.toUpperCase() === 'ON') {
          sawOn = true;
        }
        return tok.raw;
      }
      if (!replacedTable) {
        replacedTable = true;
        if (tok.identValue?.toLowerCase() === oldTable.toLowerCase() && newTable !== oldTable) {
          return quoteIdent(newTable);
        }
        return tok.raw;
      }
      const mapped = tok.identValue ? colRenames.get(tok.identValue.toLowerCase()) : undefined;
      return mapped ? quoteIdent(mapped) : tok.raw;
    })
    .join('');
}

/**
 * Rewrite `ON <table>`, `UPDATE OF <col>`, and `OLD.<col>` / `NEW.<col>` references
 * in a `CREATE TRIGGER` statement when the table or columns were renamed during a rebuild.
 */
function rewriteTriggerSql(
  sql: string,
  oldTable: string,
  newTable: string,
  colRenames: Map<string, string>,
): string {
  if (oldTable === newTable && colRenames.size === 0) {
    return sql;
  }
  const tokens = tokenizeSql(sql);
  let inBody = false;
  let inUpdateOf = false;
  let prevSig1: SqlToken | null = null;
  let prevSig2: SqlToken | null = null;

  return tokens
    .map((tok) => {
      if (tok.kind === 'trivia') {
        return tok.raw;
      }
      let out = tok.raw;

      if (!inBody) {
        if (tok.kind === 'word' && tok.raw.toUpperCase() === 'BEGIN') {
          inBody = true;
          inUpdateOf = false;
        } else if (
          tok.kind === 'word' &&
          tok.raw.toUpperCase() === 'OF' &&
          prevSig1?.kind === 'word' &&
          prevSig1.raw.toUpperCase() === 'UPDATE'
        ) {
          inUpdateOf = true;
        } else if (tok.kind === 'word' && tok.raw.toUpperCase() === 'ON') {
          inUpdateOf = false;
        } else if (
          prevSig1?.kind === 'word' &&
          prevSig1.raw.toUpperCase() === 'ON' &&
          (tok.kind === 'word' || tok.kind === 'ident') &&
          tok.identValue?.toLowerCase() === oldTable.toLowerCase() &&
          newTable !== oldTable
        ) {
          out = quoteIdent(newTable);
      } else if (
        inUpdateOf &&
        (tok.kind === 'word' || tok.kind === 'ident') &&
        tok.identValue
      ) {
        const mapped = colRenames.get(tok.identValue.toLowerCase());
        if (mapped) {
          out = quoteIdent(mapped);
        }
      }
    }

    if (
      (tok.kind === 'word' || tok.kind === 'ident') &&
      prevSig1?.kind === 'punct' &&
      prevSig1.raw === '.' &&
      prevSig2?.kind === 'word' &&
      (prevSig2.raw.toUpperCase() === 'OLD' || prevSig2.raw.toUpperCase() === 'NEW') &&
      tok.identValue
    ) {
      const mapped = colRenames.get(tok.identValue.toLowerCase());
      if (mapped) {
        out = quoteIdent(mapped);
      }
    }

    prevSig2 = prevSig1;
    prevSig1 = tok;
    return out;
  })
  .join('');
}

const TABLE_CONSTRAINT_KEYWORDS = new Set([
  'CONSTRAINT',
  'PRIMARY',
  'UNIQUE',
  'CHECK',
  'FOREIGN',
]);

interface ParsedCreateTableClauses {
  rawColumnDefs: Map<string, string>;
  columnChecks: Map<string, string[]>;
  tableChecks: string[];
}

function extractCheckClausesFromTokens(tokens: SqlToken[]): string[] {
  const checks: string[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'punct') {
      if (tok.raw === '(') depth++;
      else if (tok.raw === ')' && depth > 0) depth--;
      continue;
    }
    if (depth === 0 && tok.kind === 'word' && tok.raw.toUpperCase() === 'CHECK') {
      let j = i + 1;
      while (j < tokens.length && tokens[j].kind === 'trivia') j++;
      if (j < tokens.length && tokens[j].kind === 'punct' && tokens[j].raw === '(') {
        let pDepth = 0;
        let expr = '';
        for (let k = j; k < tokens.length; k++) {
          const inner = tokens[k];
          expr += inner.raw;
          if (inner.kind === 'punct') {
            if (inner.raw === '(') pDepth++;
            else if (inner.raw === ')') {
              pDepth--;
              if (pDepth === 0) {
                i = k;
                break;
              }
            }
          }
        }
        if (expr.trim().length > 0) {
          checks.push(expr.trim());
        }
      }
    }
  }
  return checks;
}

/**
 * Parse top-level column items and `CHECK` constraints from an existing `CREATE TABLE` DDL.
 */
function parseCreateTableClauses(sql: string | null): ParsedCreateTableClauses {
  const rawColumnDefs = new Map<string, string>();
  const columnChecks = new Map<string, string[]>();
  const tableChecks: string[] = [];

  if (!sql) {
    return { rawColumnDefs, columnChecks, tableChecks };
  }

  const tokens = tokenizeSql(sql);
  const openIdx = tokens.findIndex((t) => t.kind === 'punct' && t.raw === '(');
  if (openIdx === -1) {
    return { rawColumnDefs, columnChecks, tableChecks };
  }

  const items: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;

  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'punct' && tok.raw === '(') {
      depth++;
      if (depth === 1) continue;
    } else if (tok.kind === 'punct' && tok.raw === ')') {
      depth--;
      if (depth === 0) {
        if (current.some((t) => t.kind !== 'trivia')) {
          items.push(current);
        }
        break;
      }
    } else if (depth === 1 && tok.kind === 'punct' && tok.raw === ',') {
      if (current.some((t) => t.kind !== 'trivia')) {
        items.push(current);
      }
      current = [];
      continue;
    }
    if (depth >= 1) {
      current.push(tok);
    }
  }

  for (const itemTokens of items) {
    const first = itemTokens.find((t) => t.kind !== 'trivia');
    if (!first) continue;

    const itemText = itemTokens.map((t) => t.raw).join('').trim();

    if (first.kind === 'word' && TABLE_CONSTRAINT_KEYWORDS.has(first.raw.toUpperCase())) {
      const upperFirst = first.raw.toUpperCase();
      if (upperFirst === 'CHECK') {
        tableChecks.push(itemText);
      } else if (upperFirst === 'CONSTRAINT') {
        const hasCheck = itemTokens.some(
          (t, idx) =>
            idx > 0 && t.kind === 'word' && t.raw.toUpperCase() === 'CHECK',
        );
        if (hasCheck) {
          tableChecks.push(itemText);
        }
      }
      continue;
    }

    if ((first.kind === 'word' || first.kind === 'ident') && first.identValue) {
      const colLower = first.identValue.toLowerCase();
      rawColumnDefs.set(colLower, itemText);
      const colChecks = extractCheckClausesFromTokens(itemTokens);
      if (colChecks.length > 0) {
        columnChecks.set(colLower, colChecks);
      }
    }
  }

  return { rawColumnDefs, columnChecks, tableChecks };
}

function rewriteSqlIdentifiers(sql: string, colRenames: Map<string, string>): string {
  if (colRenames.size === 0) {
    return sql;
  }
  const tokens = tokenizeSql(sql);
  const nextNonTrivia: Array<SqlToken | null> = new Array(tokens.length).fill(null);
  let nextSig: SqlToken | null = null;
  for (let i = tokens.length - 1; i >= 0; i--) {
    nextNonTrivia[i] = nextSig;
    if (tokens[i].kind !== 'trivia') {
      nextSig = tokens[i];
    }
  }

  return tokens
    .map((tok, i) => {
      if ((tok.kind === 'word' || tok.kind === 'ident') && tok.identValue) {
        const mapped = colRenames.get(tok.identValue.toLowerCase());
        const nextTok = nextNonTrivia[i];
        if (mapped && !(nextTok?.kind === 'punct' && nextTok.raw === '(')) {
          return quoteIdent(mapped);
        }
      }
      return tok.raw;
    })
    .join('');
}

function buildDraftFromSchema(
  schema: TableSchema,
  options: {
    dropColumn?: string;
    appendColumn?: ColumnDraft;
    replaceColumn?: { originalName: string; column: ColumnDraft };
  },
): {
  columns: ColumnDraft[];
  extraConstraints: string[];
  pkOrder: Map<string, number>;
  rawColumnDefs: Map<string, string>;
} {
  const dropLower = options.dropColumn?.toLowerCase() ?? null;
  const replaceLower = options.replaceColumn?.originalName.toLowerCase() ?? null;
  const colRenames = new Map<string, string>();
  if (options.replaceColumn) {
    const origName = options.replaceColumn.originalName;
    const newName = options.replaceColumn.column.name.trim();
    if (origName !== newName) {
      colRenames.set(origName.toLowerCase(), newName);
    }
  }
  const mapColName = (name: string): string => colRenames.get(name.toLowerCase()) ?? name;

  const remainingCols = schema.columns.filter(
    (c) => (c.hidden === 0 || c.hidden === 2 || c.hidden === 3) && c.name.toLowerCase() !== dropLower,
  );

  const parsedClauses = parseCreateTableClauses(schema.sql);
  const rawColumnDefs = new Map<string, string>();
  const pkOrder = new Map<string, number>();

  // Group FKs by id so single-column FKs attach to ColumnDraft and composite FKs stay table-level
  const fkGroups = new Map<number, typeof schema.foreignKeys>();
  for (const fk of schema.foreignKeys) {
    const group = fkGroups.get(fk.id);
    if (group) {
      group.push(fk);
    } else {
      fkGroups.set(fk.id, [fk]);
    }
  }

  const singleFkByCol = new Map<string, (typeof schema.foreignKeys)[number]>();
  const extraConstraints: string[] = [];

  for (const group of fkGroups.values()) {
    group.sort((a, b) => a.seq - b.seq);
    if (group.some((g) => g.from.toLowerCase() === dropLower)) {
      continue;
    }
    if (group.length === 1) {
      singleFkByCol.set(group[0].from.toLowerCase(), group[0]);
    } else {
      const fromList = group.map((g) => quoteIdent(mapColName(g.from))).join(', ');
      const isSelfRef = group[0].table.toLowerCase() === schema.name.toLowerCase();
      const toList = group.every((g) => g.to.length > 0)
        ? `(${group.map((g) => quoteIdent(isSelfRef ? mapColName(g.to) : g.to)).join(', ')})`
        : '';
      let fkSql = `FOREIGN KEY (${fromList}) REFERENCES ${quoteIdent(group[0].table)}${toList}`;
      if (group[0].onUpdate && group[0].onUpdate !== 'NO ACTION') {
        fkSql += ` ON UPDATE ${group[0].onUpdate}`;
      }
      if (group[0].onDelete && group[0].onDelete !== 'NO ACTION') {
        fkSql += ` ON DELETE ${group[0].onDelete}`;
      }
      extraConstraints.push(fkSql);
    }
  }

  const singleUniqueCols = new Set<string>();
  for (const idx of schema.indexes) {
    if (idx.origin !== 'u' || idx.sql !== null) continue;
    if (idx.columns.some((c) => c.toLowerCase() === dropLower)) continue;
    if (idx.columns.length === 1) {
      singleUniqueCols.add(idx.columns[0].toLowerCase());
    } else if (idx.columns.length > 1) {
      extraConstraints.push(
        `UNIQUE (${idx.columns.map((c) => quoteIdent(mapColName(c))).join(', ')})`,
      );
    }
  }

  const resultingPkCount =
    remainingCols.reduce((count, col) => {
      const colLower = col.name.toLowerCase();
      if (colLower === replaceLower && options.replaceColumn) {
        return count + (options.replaceColumn.column.pk ? 1 : 0);
      }
      return count + (col.pk > 0 ? 1 : 0);
    }, 0) + (options.appendColumn?.pk ? 1 : 0);
  const hasAutoincInSql = /\bAUTOINCREMENT\b/i.test(schema.sql ?? '');

  const columns: ColumnDraft[] = remainingCols.map((col) => {
    const colLower = col.name.toLowerCase();

    if (colLower === replaceLower && options.replaceColumn) {
      const rep = options.replaceColumn.column;
      const repName = assertNonEmptyString(rep.name, 'Column name');
      const repLower = repName.toLowerCase();
      if (col.pk > 0 && rep.pk) {
        pkOrder.set(repLower, col.pk);
      }

      const fk = singleFkByCol.get(colLower);
      const colChecks = parsedClauses.columnChecks.get(colLower) ?? [];

      let resolvedCheck: string | null;
      if (rep.check !== undefined) {
        resolvedCheck = rep.check;
      } else {
        resolvedCheck = colChecks[0] ? rewriteSqlIdentifiers(colChecks[0], colRenames) : null;
        for (let i = 1; i < colChecks.length; i++) {
          extraConstraints.push(
            formatCheckClause(rewriteSqlIdentifiers(colChecks[i], colRenames)),
          );
        }
      }

      const isSelfRefFk = fk && fk.table.toLowerCase() === schema.name.toLowerCase();
      const resolvedReferences =
        rep.references !== undefined
          ? rep.references
          : fk
            ? {
                table: fk.table,
                column: isSelfRefFk ? mapColName(fk.to) : fk.to,
                onUpdate: fk.onUpdate,
                onDelete: fk.onDelete,
              }
            : null;

      return {
        name: repName,
        originalName: col.name,
        type: typeof rep.type === 'string' ? rep.type.trim() : '',
        notnull: Boolean(rep.notnull),
        dfltValue: rep.dfltValue ?? null,
        pk: Boolean(rep.pk),
        autoincrement: Boolean(rep.autoincrement),
        unique: Boolean(rep.unique),
        check: resolvedCheck,
        references: resolvedReferences,
      };
    }

    if (col.pk > 0) {
      pkOrder.set(colLower, col.pk);
    }

    if (col.hidden === 2 || col.hidden === 3) {
      const rawGenDef = parsedClauses.rawColumnDefs.get(colLower);
      if (rawGenDef) {
        rawColumnDefs.set(colLower, rewriteSqlIdentifiers(rawGenDef, colRenames));
      }
      return {
        name: col.name,
        type: col.type,
        notnull: col.notnull,
        pk: col.pk > 0,
      };
    }

    const fk = singleFkByCol.get(colLower);
    const isSingleIntPk =
      col.pk > 0 &&
      resultingPkCount === 1 &&
      col.type.trim().toUpperCase() === 'INTEGER' &&
      hasAutoincInSql;

    const colChecks = parsedClauses.columnChecks.get(colLower) ?? [];
    for (let i = 1; i < colChecks.length; i++) {
      extraConstraints.push(formatCheckClause(rewriteSqlIdentifiers(colChecks[i], colRenames)));
    }

    const isSelfRefFk = fk && fk.table.toLowerCase() === schema.name.toLowerCase();

    return {
      name: col.name,
      type: col.type,
      notnull: col.notnull,
      dfltValue: col.dfltValue,
      pk: col.pk > 0,
      autoincrement: isSingleIntPk,
      unique: singleUniqueCols.has(colLower),
      check: colChecks[0] ? rewriteSqlIdentifiers(colChecks[0], colRenames) : null,
      references: fk
        ? {
            table: fk.table,
            column: isSelfRefFk ? mapColName(fk.to) : fk.to,
            onUpdate: fk.onUpdate,
            onDelete: fk.onDelete,
          }
        : null,
    };
  });

  for (const tblCheck of parsedClauses.tableChecks) {
    if (options.dropColumn && sqlMentionsIdentifier(tblCheck, options.dropColumn)) {
      continue;
    }
    extraConstraints.push(rewriteSqlIdentifiers(tblCheck, colRenames));
  }

  if (options.appendColumn) {
    columns.push(options.appendColumn);
  }

  return { columns, extraConstraints, pkOrder, rawColumnDefs };
}

function executeSafeRebuild(
  db: DatabaseSync,
  schema: TableSchema,
  opts: {
    newName?: string;
    columns: ColumnDraft[];
    withoutRowid?: boolean;
    strict?: boolean;
    checks?: string[];
    extraConstraints?: string[];
    pkOrder?: Map<string, number>;
    rawColumnDefs?: Map<string, string>;
  },
  preview: boolean,
): { sql: string; executed: boolean; rebuilt: true } {
  const targetName =
    opts.newName !== undefined && opts.newName !== null
      ? assertNonEmptyString(opts.newName, 'New table name')
      : schema.name;
  const withoutRowid = opts.withoutRowid ?? schema.withoutRowid;
  const strict = opts.strict ?? schema.strict;
  const tempName = `__sqlite_studio_tmp_${crypto.randomUUID().replace(/-/g, '')}`;

  const createTempSql = buildCreateTableSql({
    tableName: tempName,
    columns: opts.columns,
    withoutRowid,
    strict,
    checks: opts.checks,
    extraConstraints: opts.extraConstraints,
    pkOrder: opts.pkOrder,
    rawColumnDefs: opts.rawColumnDefs,
  });

  // Map surviving normal (non-generated) columns for INSERT INTO ... SELECT ...
  const existingColsByLower = new Map<string, string>();
  for (const col of schema.columns) {
    if (col.hidden === 0) {
      existingColsByLower.set(col.name.toLowerCase(), col.name);
    }
  }

  const destCols: string[] = [];
  const srcCols: string[] = [];
  const survivingOldLower = new Set<string>();
  const colRenames = new Map<string, string>();

  for (const col of opts.columns) {
    const newColName = col.name.trim();
    const lookupName = (col.originalName ?? newColName).trim();
    const lookupLower = lookupName.toLowerCase();
    const oldExactName = existingColsByLower.get(lookupLower);
    if (oldExactName) {
      destCols.push(quoteIdent(newColName));
      srcCols.push(quoteIdent(oldExactName));
      survivingOldLower.add(lookupLower);
      if (oldExactName !== newColName) {
        colRenames.set(lookupLower, newColName);
      }
    }
  }

  const droppedOldCols = schema.columns
    .filter((c) => c.hidden === 0 && !survivingOldLower.has(c.name.toLowerCase()))
    .map((c) => c.name);

  const copySql =
    destCols.length > 0
      ? `INSERT INTO ${quoteIdent(tempName)} (${destCols.join(', ')}) SELECT ${srcCols.join(', ')} FROM ${quoteIdent(schema.name)};`
      : null;

  const dropOldSql = `DROP TABLE ${quoteIdent(schema.name)};`;
  const renameTempSql = `ALTER TABLE ${quoteIdent(tempName)} RENAME TO ${quoteIdent(targetName)};`;

  // Preserve explicit user indexes whose columns still exist in the rebuilt table
  const indexSqls: string[] = [];
  for (const idx of schema.indexes) {
    if (idx.sql === null) continue;
    const hasExprCol = idx.columns.some((c) => c === '');
    const usesDroppedCol =
      idx.columns.some((c) => c !== '' && !survivingOldLower.has(c.toLowerCase())) ||
      ((idx.partial || hasExprCol) &&
        droppedOldCols.some((dc) => sqlMentionsIdentifier(idx.sql!, dc)));
    if (usesDroppedCol) continue;

    const rewritten = rewriteIndexSql(idx.sql, schema.name, targetName, colRenames).replace(
      /;+\s*$/,
      '',
    );
    indexSqls.push(`${rewritten};`);
  }

  // Preserve triggers defined on the rebuilt table
  const triggerSqls: string[] = [];
  for (const trig of schema.triggers) {
    if (trig.sql === null) continue;
    const rewritten = rewriteTriggerSql(trig.sql, schema.name, targetName, colRenames).replace(
      /;+\s*$/,
      '',
    );
    triggerSqls.push(`${rewritten};`);
  }

  const scriptParts: string[] = [
    'PRAGMA foreign_keys = OFF;',
    'BEGIN IMMEDIATE;',
    createTempSql,
    ...(copySql ? [copySql] : []),
    dropOldSql,
    renameTempSql,
    ...indexSqls,
    ...triggerSqls,
    'PRAGMA foreign_key_check;',
    'COMMIT;',
    'PRAGMA foreign_keys = ON;',
  ];
  const fullSql = scriptParts.join('\n');

  if (preview) {
    return { sql: fullSql, executed: false, rebuilt: true };
  }

  let inTransaction = false;
  try {
    // SQLite ignores changes to foreign_keys inside an active transaction
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE;');
    inTransaction = true;

    db.exec(createTempSql);
    if (copySql) {
      db.exec(copySql);
    }
    db.exec(dropOldSql);
    db.exec(renameTempSql);

    for (const idxSql of indexSqls) {
      db.exec(idxSql);
    }
    for (const trigSql of triggerSqls) {
      db.exec(trigSql);
    }

    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new HttpError(
        409,
        'FOREIGN_KEY_VIOLATION',
        `Foreign key check failed after rebuilding '${targetName}' (${fkViolations.length} violation(s))`,
      );
    }

    db.exec('COMMIT;');
    inTransaction = false;
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore if transaction was already rolled back by SQLite
      }
    }
    throw toDdlHttpError(err);
  } finally {
    try {
      db.exec('PRAGMA foreign_keys = ON;');
    } catch {
      // Ignore if database connection is closed
    }
  }

  return { sql: fullSql, executed: true, rebuilt: true };
}

function canUseNativeDropColumn(schema: TableSchema, columnName: string): boolean {
  const targetLower = columnName.toLowerCase();
  const col = schema.columns.find((c) => c.name.toLowerCase() === targetLower);
  if (!col) {
    throw new HttpError(404, 'COLUMN_NOT_FOUND', `Column not found: ${columnName}`);
  }
  if (col.pk > 0) return false;
  if (
    schema.indexes.some(
      (idx) =>
        idx.columns.some((c) => c.toLowerCase() === targetLower) ||
        (idx.partial && idx.sql !== null && sqlMentionsIdentifier(idx.sql, col.name)),
    )
  ) {
    return false;
  }
  if (schema.foreignKeys.some((fk) => fk.from.toLowerCase() === targetLower)) {
    return false;
  }
  if (schema.triggers.some((trig) => trig.sql !== null && sqlMentionsIdentifier(trig.sql, col.name))) {
    return false;
  }
  // Check constraints or generated columns in CREATE TABLE SQL also block native DROP COLUMN
  if (schema.columns.some((c) => c.hidden === 2 || c.hidden === 3)) {
    return false;
  }
  if (schema.sql && /\bCHECK\b/i.test(schema.sql)) {
    return false;
  }
  return true;
}

function canUseNativeAddColumn(col: ColumnDraft): boolean {
  if (col.pk || col.unique || col.autoincrement) {
    return false;
  }
  if (col.dfltValue && col.dfltValue.trim().length > 0 && isNonConstantDefault(col.dfltValue)) {
    return false;
  }
  return true;
}

/**
 * Alter an existing table using native `ALTER TABLE` when possible, or the 12-step safe
 * table rebuild when structural constraints require it.
 */
export function alterTable(
  db: DatabaseSync,
  tableName: string,
  input: TableAlterInput,
  preview = false,
): { sql: string; executed: boolean; rebuilt: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'INVALID_DDL', 'Alter table payload must be an object');
  }
  const schema = getTableSchema(db, assertNonEmptyString(tableName, 'Table name'));

  switch (input.action) {
    case 'renameTable': {
      const newName = assertNonEmptyString(input.newName, 'New table name');
      const sql = `ALTER TABLE ${quoteIdent(schema.name)} RENAME TO ${quoteIdent(newName)};`;
      if (!preview) {
        try {
          db.exec(sql);
        } catch (err) {
          throw toDdlHttpError(err);
        }
      }
      return { sql, executed: !preview, rebuilt: false };
    }

    case 'addColumn': {
      validateColumnDraft(input.column);
      const colName = input.column.name.trim();
      if (schema.columns.some((c) => c.name.toLowerCase() === colName.toLowerCase())) {
        throw new HttpError(409, 'COLUMN_EXISTS', `Column already exists: ${colName}`);
      }
      if (canUseNativeAddColumn(input.column)) {
        const colDef = buildColumnDefinition(input.column, {
          inlinePk: false,
          inlineAutoinc: false,
        });
        const sql = `ALTER TABLE ${quoteIdent(schema.name)} ADD COLUMN ${colDef};`;
        if (!preview) {
          try {
            db.exec(sql);
          } catch (err) {
            throw toDdlHttpError(err);
          }
        }
        return { sql, executed: !preview, rebuilt: false };
      }

      const draft = buildDraftFromSchema(schema, { appendColumn: input.column });
      return executeSafeRebuild(
        db,
        schema,
        {
          columns: draft.columns,
          extraConstraints: draft.extraConstraints,
          pkOrder: draft.pkOrder,
          rawColumnDefs: draft.rawColumnDefs,
        },
        preview,
      );
    }

    case 'renameColumn': {
      const oldName = assertNonEmptyString(input.oldName, 'Old column name');
      const newName = assertNonEmptyString(input.newName, 'New column name');
      if (!schema.columns.some((c) => c.name.toLowerCase() === oldName.toLowerCase())) {
        throw new HttpError(404, 'COLUMN_NOT_FOUND', `Column not found: ${oldName}`);
      }
      if (
        oldName.toLowerCase() !== newName.toLowerCase() &&
        schema.columns.some((c) => c.name.toLowerCase() === newName.toLowerCase())
      ) {
        throw new HttpError(409, 'COLUMN_EXISTS', `Column already exists: ${newName}`);
      }
      const sql = `ALTER TABLE ${quoteIdent(schema.name)} RENAME COLUMN ${quoteIdent(oldName)} TO ${quoteIdent(newName)};`;
      if (!preview) {
        try {
          db.exec(sql);
        } catch (err) {
          throw toDdlHttpError(err);
        }
      }
      return { sql, executed: !preview, rebuilt: false };
    }

    case 'dropColumn': {
      const columnName = assertNonEmptyString(input.columnName, 'Column name');
      const normalCols = schema.columns.filter((c) => c.hidden === 0);
      if (normalCols.length <= 1) {
        throw new HttpError(400, 'INVALID_DDL', 'Cannot drop the only remaining column of a table');
      }

      if (canUseNativeDropColumn(schema, columnName)) {
        const sql = `ALTER TABLE ${quoteIdent(schema.name)} DROP COLUMN ${quoteIdent(columnName)};`;
        if (!preview) {
          try {
            db.exec(sql);
          } catch (err) {
            throw toDdlHttpError(err);
          }
        }
        return { sql, executed: !preview, rebuilt: false };
      }

      const draft = buildDraftFromSchema(schema, { dropColumn: columnName });
      return executeSafeRebuild(
        db,
        schema,
        {
          columns: draft.columns,
          extraConstraints: draft.extraConstraints,
          pkOrder: draft.pkOrder,
          rawColumnDefs: draft.rawColumnDefs,
        },
        preview,
      );
    }

    case 'alterColumn': {
      const originalName = assertNonEmptyString(input.originalName, 'Original column name');
      validateColumnDraft(input.column);
      const newName = input.column.name.trim();
      const origCol = schema.columns.find(
        (c) => c.name.toLowerCase() === originalName.toLowerCase(),
      );
      if (!origCol) {
        throw new HttpError(404, 'COLUMN_NOT_FOUND', `Column not found: ${originalName}`);
      }
      if (
        origCol.name.toLowerCase() !== newName.toLowerCase() &&
        schema.columns.some((c) => c.name.toLowerCase() === newName.toLowerCase())
      ) {
        throw new HttpError(409, 'COLUMN_EXISTS', `Column already exists: ${newName}`);
      }
      if (origCol.hidden !== 0) {
        throw new HttpError(
          400,
          'INVALID_DDL',
          `Cannot alter generated or hidden column: ${origCol.name}`,
        );
      }

      const draft = buildDraftFromSchema(schema, {
        replaceColumn: { originalName: origCol.name, column: input.column },
      });
      return executeSafeRebuild(
        db,
        schema,
        {
          columns: draft.columns,
          extraConstraints: draft.extraConstraints,
          pkOrder: draft.pkOrder,
          rawColumnDefs: draft.rawColumnDefs,
        },
        preview,
      );
    }

    case 'rebuild': {
      return executeSafeRebuild(
        db,
        schema,
        {
          newName: input.newName,
          columns: input.columns,
          withoutRowid: input.withoutRowid,
          strict: input.strict,
          checks: input.checks,
        },
        preview,
      );
    }

    default:
      throw new HttpError(
        400,
        'INVALID_ACTION',
        `Unsupported alterTable action: ${String((input as { action: unknown }).action)}`,
      );
  }
}

/**
 * Drop an existing table or view by name.
 */
export function dropObject(
  db: DatabaseSync,
  type: 'table' | 'view',
  name: string,
): { sql: string } {
  if (type !== 'table' && type !== 'view') {
    throw new HttpError(400, 'INVALID_DDL', `Unsupported object type: ${String(type)}`);
  }
  const objectName = assertNonEmptyString(name, `${type} name`);
  if (objectName.startsWith('sqlite_')) {
    throw new HttpError(400, 'INVALID_DDL', `Cannot drop internal SQLite object: ${objectName}`);
  }

  const row = db
    .prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?')
    .get(type, objectName) as { name: string } | undefined;
  if (!row) {
    throw new HttpError(
      404,
      type === 'table' ? 'TABLE_NOT_FOUND' : 'VIEW_NOT_FOUND',
      `${type === 'table' ? 'Table' : 'View'} not found: ${objectName}`,
    );
  }

  const keyword = type === 'table' ? 'TABLE' : 'VIEW';
  const sql = `DROP ${keyword} ${quoteIdent(objectName)};`;
  try {
    db.exec(sql);
  } catch (err) {
    throw toDdlHttpError(err);
  }
  return { sql };
}

/**
 * Create a new index (optionally UNIQUE and/or partial with a WHERE clause).
 */
export function createIndex(
  db: DatabaseSync,
  input: { name: string; table: string; columns: string[]; unique?: boolean; where?: string },
): { sql: string } {
  const indexName = assertNonEmptyString(input.name, 'Index name');
  const tableName = assertNonEmptyString(input.table, 'Table name');
  if (!Array.isArray(input.columns) || input.columns.length === 0) {
    throw new HttpError(400, 'INVALID_DDL', 'Index must specify at least one column');
  }
  const cols = input.columns.map((c) => quoteIdent(assertNonEmptyString(c, 'Index column')));

  getTableSchema(db, tableName);

  const uniquePart = input.unique ? 'UNIQUE ' : '';
  const wherePart =
    input.where && input.where.trim().length > 0 ? ` WHERE ${input.where.trim()}` : '';
  const sql = `CREATE ${uniquePart}INDEX ${quoteIdent(indexName)} ON ${quoteIdent(tableName)} (${cols.join(', ')})${wherePart};`;

  try {
    db.exec(sql);
  } catch (err) {
    throw toDdlHttpError(err);
  }
  return { sql };
}

/**
 * Drop a user-created index by name.
 */
export function dropIndex(db: DatabaseSync, name: string): { sql: string } {
  const indexName = assertNonEmptyString(name, 'Index name');
  if (indexName.startsWith('sqlite_autoindex_')) {
    throw new HttpError(400, 'INVALID_DDL', `Cannot drop internal index: ${indexName}`);
  }

  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(indexName) as { name: string } | undefined;
  if (!row) {
    throw new HttpError(404, 'INDEX_NOT_FOUND', `Index not found: ${indexName}`);
  }

  const sql = `DROP INDEX ${quoteIdent(indexName)};`;
  try {
    db.exec(sql);
  } catch (err) {
    throw toDdlHttpError(err);
  }
  return { sql };
}

/**
 * Create (or transactionally replace) a SQLite view from a SELECT statement.
 */
export function createView(
  db: DatabaseSync,
  input: { name: string; selectSql: string; replace?: boolean },
): { sql: string } {
  const viewName = assertNonEmptyString(input.name, 'View name');
  const rawSelect = assertNonEmptyString(input.selectSql, 'View SELECT SQL');
  const statements = splitSqlStatements(rawSelect);
  if (statements.length !== 1) {
    throw new HttpError(
      400,
      'INVALID_DDL',
      'View definition must contain exactly one SQL query statement',
    );
  }
  const selectBody = statements[0].replace(/;+\s*$/, '');
  const createSql = `CREATE VIEW ${quoteIdent(viewName)} AS ${selectBody};`;

  if (!input.replace) {
    try {
      db.exec(createSql);
    } catch (err) {
      throw toDdlHttpError(err);
    }
    return { sql: createSql };
  }

  const dropSql = `DROP VIEW IF EXISTS ${quoteIdent(viewName)};`;
  const combinedSql = `${dropSql}\n${createSql}`;
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE;');
    inTransaction = true;
    db.exec(dropSql);
    db.exec(createSql);
    db.exec('COMMIT;');
    inTransaction = false;
  } catch (err) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
    }
    throw toDdlHttpError(err);
  }
  return { sql: combinedSql };
}
