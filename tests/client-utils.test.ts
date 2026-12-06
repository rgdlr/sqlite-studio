import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeSql } from '../src/client/lib/sql-highlight.js';
import { parseCsvPreview } from '../src/client/lib/csv.js';
import {
  formatCellDisplay,
  formatFilterSummary,
  parseCellEditInput,
} from '../src/client/lib/filter-utils.js';

describe('tokenizeSql', () => {
  it('preserves exact source characters and classifies keywords, strings, comments, numbers, and identifiers', () => {
    const sql = "SELECT 'hi' -- note\nFROM users WHERE id = 1";
    const tokens = tokenizeSql(sql);

    assert.equal(tokens.map((t) => t.text).join(''), sql);

    const nonWs = tokens.filter((t) => t.type !== 'whitespace');
    assert.deepEqual(nonWs, [
      { type: 'keyword', text: 'SELECT' },
      { type: 'string', text: "'hi'" },
      { type: 'comment', text: '-- note' },
      { type: 'keyword', text: 'FROM' },
      { type: 'identifier', text: 'users' },
      { type: 'keyword', text: 'WHERE' },
      { type: 'identifier', text: 'id' },
      { type: 'operator', text: '=' },
      { type: 'number', text: '1' },
    ]);
  });

  it('handles escaped quotes, quoted identifiers, block comments, and floats', () => {
    const sql =
      '/* block\ncomment */ SELECT "my""col", [bracket], `bt`, x\'CAFE\', 3.14e2, \'it\'\'s\'';
    const tokens = tokenizeSql(sql);

    assert.equal(tokens.map((t) => t.text).join(''), sql);
    assert.equal(tokens[0].type, 'comment');
    assert.ok(
      tokens.some((t) => t.type === 'identifier' && t.text === '"my""col"'),
    );
    assert.ok(
      tokens.some((t) => t.type === 'identifier' && t.text === '[bracket]'),
    );
    assert.ok(tokens.some((t) => t.type === 'identifier' && t.text === '`bt`'));
    assert.ok(tokens.some((t) => t.type === 'string' && t.text === "x'CAFE'"));
    assert.ok(tokens.some((t) => t.type === 'number' && t.text === '3.14e2'));
    assert.ok(tokens.some((t) => t.type === 'string' && t.text === "'it''s'"));
  });

  it('returns empty array for empty input', () => {
    assert.deepEqual(tokenizeSql(''), []);
  });
});

describe('parseCsvPreview', () => {
  it('extracts headers and rows cleanly with quoted commas, escaped quotes, and embedded newlines', () => {
    const csv =
      'id,name,bio\r\n1,"Ada, Lovelace","Line 1\nLine ""2"""\r\n2,Bob,Simple\r\n';
    const result = parseCsvPreview(csv);

    assert.deepEqual(result.headers, ['id', 'name', 'bio']);
    assert.equal(result.totalRows, 2);
    assert.deepEqual(result.rows, [
      ['1', 'Ada, Lovelace', 'Line 1\nLine "2"'],
      ['2', 'Bob', 'Simple'],
    ]);
  });

  it('caps preview rows to maxRows while preserving totalRows', () => {
    const csv = 'a,b\n1,x\n2,y\n3,z\n4,w';
    const result = parseCsvPreview(csv, 2);

    assert.deepEqual(result.headers, ['a', 'b']);
    assert.equal(result.totalRows, 4);
    assert.deepEqual(result.rows, [
      ['1', 'x'],
      ['2', 'y'],
    ]);
  });

  it('returns empty structure for empty input', () => {
    assert.deepEqual(parseCsvPreview('   \n '), {
      headers: [],
      rows: [],
      totalRows: 0,
    });
  });
});

describe('formatFilterSummary', () => {
  it('formats comparison, null-check, and IN filters concisely', () => {
    assert.equal(
      formatFilterSummary({ column: 'id', op: '=', value: '42' }),
      'id = 42',
    );
    assert.equal(
      formatFilterSummary({ column: 'deleted_at', op: 'IS NULL' }),
      'deleted_at IS NULL',
    );
    assert.equal(
      formatFilterSummary({ column: 'email', op: 'IS NOT NULL' }),
      'email IS NOT NULL',
    );
    assert.equal(
      formatFilterSummary({ column: 'name', op: 'LIKE', value: '%ada%' }),
      'name LIKE %ada%',
    );
    assert.equal(
      formatFilterSummary({ column: 'role', op: 'IN', value: ['admin', 'ops'] }),
      'role IN (admin, ops)',
    );
  });
});

describe('formatCellDisplay & parseCellEditInput', () => {
  it('formats NULL, BLOB, BigInt, JSON, and scalar values cleanly', () => {
    assert.deepEqual(formatCellDisplay(null), {
      text: 'NULL',
      fullText: 'NULL',
      kind: 'null',
    });
    assert.deepEqual(
      formatCellDisplay({ __type: 'bigint', value: '9007199254740993' }),
      {
        text: '9007199254740993',
        fullText: '9007199254740993',
        kind: 'bigint',
      },
    );
    assert.deepEqual(
      formatCellDisplay({ __type: 'blob', byteLength: 4, hexPreview: 'deadbeef' }),
      {
        text: 'BLOB · 4 B (deadbeef)',
        fullText: 'BLOB · 4 B (deadbeef)',
        kind: 'blob',
      },
    );
    assert.equal(formatCellDisplay('{"a":1}').kind, 'json');
    assert.equal(formatCellDisplay('hello').kind, 'text');
    assert.equal(formatCellDisplay(123).kind, 'number');
  });

  it('distinguishes NULL toggle, empty string "", literal "NULL", and bigint strings', () => {
    assert.equal(parseCellEditInput('', true, 'abc', 'TEXT'), null);
    assert.equal(parseCellEditInput('NULL', true, 'abc', 'TEXT'), null);

    assert.equal(parseCellEditInput('', false, null, 'TEXT'), '');
    assert.equal(parseCellEditInput('NULL', false, null, 'TEXT'), 'NULL');

    assert.deepEqual(
      parseCellEditInput(
        '9007199254740993',
        false,
        { __type: 'bigint', value: '9007199254740992' },
        'INTEGER',
      ),
      { __type: 'bigint', value: '9007199254740993' },
    );
    assert.deepEqual(
      parseCellEditInput('-9223372036854775808', false, null, 'INTEGER'),
      { __type: 'bigint', value: '-9223372036854775808' },
    );

    assert.equal(parseCellEditInput('42', false, 10, 'INTEGER'), 42);
    assert.equal(parseCellEditInput('3.5', false, 1.5, 'REAL'), 3.5);
    assert.equal(parseCellEditInput('007', false, '001', 'TEXT'), '007');
  });
});
