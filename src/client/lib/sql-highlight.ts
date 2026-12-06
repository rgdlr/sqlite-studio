export type SqlTokenType =
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'identifier'
  | 'operator'
  | 'whitespace';

export interface SqlToken {
  type: SqlTokenType;
  text: string;
}

const SQLITE_KEYWORDS = new Set([
  'ABORT',
  'ACTION',
  'ADD',
  'AFTER',
  'ALL',
  'ALTER',
  'ALWAYS',
  'ANALYZE',
  'AND',
  'AS',
  'ASC',
  'ATTACH',
  'AUTOINCREMENT',
  'BEFORE',
  'BEGIN',
  'BETWEEN',
  'BY',
  'CASCADE',
  'CASE',
  'CAST',
  'CHECK',
  'COLLATE',
  'COLUMN',
  'COMMIT',
  'CONFLICT',
  'CONSTRAINT',
  'CREATE',
  'CROSS',
  'CURRENT',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'DATABASE',
  'DEFAULT',
  'DEFERRABLE',
  'DEFERRED',
  'DELETE',
  'DESC',
  'DETACH',
  'DISTINCT',
  'DO',
  'DROP',
  'EACH',
  'ELSE',
  'END',
  'ESCAPE',
  'EXCEPT',
  'EXCLUDE',
  'EXCLUSIVE',
  'EXISTS',
  'EXPLAIN',
  'FAIL',
  'FALSE',
  'FILTER',
  'FIRST',
  'FOLLOWING',
  'FOR',
  'FOREIGN',
  'FROM',
  'FULL',
  'GENERATED',
  'GLOB',
  'GROUP',
  'GROUPS',
  'HAVING',
  'IF',
  'IGNORE',
  'IMMEDIATE',
  'IN',
  'INDEX',
  'INDEXED',
  'INITIALLY',
  'INNER',
  'INSERT',
  'INSTEAD',
  'INTERSECT',
  'INTO',
  'IS',
  'ISNULL',
  'JOIN',
  'KEY',
  'LAST',
  'LEFT',
  'LIKE',
  'LIMIT',
  'MATCH',
  'MATERIALIZED',
  'NATURAL',
  'NO',
  'NOT',
  'NOTHING',
  'NOTNULL',
  'NULL',
  'NULLS',
  'OF',
  'OFFSET',
  'ON',
  'OR',
  'ORDER',
  'OTHERS',
  'OUTER',
  'OVER',
  'PARTITION',
  'PLAN',
  'PRAGMA',
  'PRECEDING',
  'PRIMARY',
  'QUERY',
  'RAISE',
  'RANGE',
  'RECURSIVE',
  'REFERENCES',
  'REGEXP',
  'REINDEX',
  'RELEASE',
  'RENAME',
  'REPLACE',
  'RESTRICT',
  'RETURNING',
  'RIGHT',
  'ROLLBACK',
  'ROW',
  'ROWID',
  'ROWS',
  'SAVEPOINT',
  'SELECT',
  'SET',
  'STRICT',
  'TABLE',
  'TEMP',
  'TEMPORARY',
  'THEN',
  'TIES',
  'TO',
  'TRANSACTION',
  'TRIGGER',
  'TRUE',
  'UNBOUNDED',
  'UNION',
  'UNIQUE',
  'UPDATE',
  'USING',
  'VACUUM',
  'VALUES',
  'VIEW',
  'VIRTUAL',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
  'WITHOUT',
]);

function readQuoted(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return i;
}

/**
 * Tokenize SQL text into exact non-overlapping spans preserving every character
 * so a transparent textarea overlay aligns 1:1 with the highlighted layer.
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];

    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /\s/.test(sql[j])) j++;
      tokens.push({ type: 'whitespace', text: sql.slice(i, j) });
      i = j;
      continue;
    }

    if (ch === '-' && sql[i + 1] === '-') {
      let j = i + 2;
      while (j < sql.length && sql[j] !== '\n') j++;
      tokens.push({ type: 'comment', text: sql.slice(i, j) });
      i = j;
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      let j = i + 2;
      while (j < sql.length && !(sql[j] === '*' && sql[j + 1] === '/')) j++;
      j = Math.min(sql.length, j + 2);
      tokens.push({ type: 'comment', text: sql.slice(i, j) });
      i = j;
      continue;
    }

    if ((ch === 'x' || ch === 'X') && sql[i + 1] === "'") {
      const end = readQuoted(sql, i + 1, "'");
      tokens.push({ type: 'string', text: sql.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === "'") {
      const end = readQuoted(sql, i, "'");
      tokens.push({ type: 'string', text: sql.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '"' || ch === '`') {
      const end = readQuoted(sql, i, ch);
      tokens.push({ type: 'identifier', text: sql.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === '[') {
      let j = i + 1;
      while (j < sql.length && sql[j] !== ']') j++;
      if (j < sql.length) j++;
      tokens.push({ type: 'identifier', text: sql.slice(i, j) });
      i = j;
      continue;
    }

    if (
      /[0-9]/.test(ch) ||
      (ch === '.' && i + 1 < sql.length && /[0-9]/.test(sql[i + 1]))
    ) {
      let j = i;
      if (ch === '0' && (sql[i + 1] === 'x' || sql[i + 1] === 'X')) {
        j += 2;
        while (j < sql.length && /[0-9a-fA-F]/.test(sql[j])) j++;
      } else {
        while (j < sql.length && /[0-9]/.test(sql[j])) j++;
        if (sql[j] === '.') {
          j++;
          while (j < sql.length && /[0-9]/.test(sql[j])) j++;
        }
        if (sql[j] === 'e' || sql[j] === 'E') {
          j++;
          if (sql[j] === '+' || sql[j] === '-') j++;
          while (j < sql.length && /[0-9]/.test(sql[j])) j++;
        }
      }
      tokens.push({ type: 'number', text: sql.slice(i, j) });
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      const text = sql.slice(i, j);
      const type: SqlTokenType = SQLITE_KEYWORDS.has(text.toUpperCase())
        ? 'keyword'
        : 'identifier';
      tokens.push({ type, text });
      i = j;
      continue;
    }

    tokens.push({ type: 'operator', text: ch });
    i++;
  }

  return tokens;
}

/** Map a SQL token type to an inline CSS color style string. */
export function sqlTokenStyle(type: SqlTokenType): string {
  switch (type) {
    case 'keyword':
      return 'color: var(--tok-kw); font-weight: 600;';
    case 'string':
      return 'color: var(--tok-str);';
    case 'number':
      return 'color: var(--tok-num);';
    case 'comment':
      return 'color: var(--tok-cmt); font-style: italic;';
    case 'operator':
      return 'color: var(--muted);';
    default:
      return '';
  }
}
