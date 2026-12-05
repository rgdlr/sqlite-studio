import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteIdent,
  quoteLiteral,
  splitSqlStatements,
  serializeValue,
  decodeInputValue,
} from '../src/server/sql-utils.js';

describe('quoteIdent', () => {
  it('escapes double quotes and wraps in double quotes', () => {
    assert.equal(quoteIdent('users'), '"users"');
    assert.equal(quoteIdent('user"data'), '"user""data"');
    assert.equal(quoteIdent('a""b'), '"a""""b"');
  });

  it('rejects null bytes', () => {
    assert.throws(() => quoteIdent('bad\0name'), /null/i);
  });
});

describe('quoteLiteral', () => {
  it('escapes single quotes and wraps in single quotes', () => {
    assert.equal(quoteLiteral('hello'), "'hello'");
    assert.equal(quoteLiteral("O'Reilly"), "'O''Reilly'");
  });
});

describe('splitSqlStatements', () => {
  it('splits statements without splitting inside quotes, comments, or BEGIN...END trigger blocks', () => {
    const sql =
      "SELECT 1; SELECT 'a;b'; -- comment;\n/* ; */ CREATE TRIGGER t AFTER INSERT ON u BEGIN INSERT INTO log VALUES (1); UPDATE u SET x=2; END; SELECT 2;";
    const statements = splitSqlStatements(sql);
    assert.deepEqual(statements, [
      'SELECT 1',
      "SELECT 'a;b'",
      '-- comment;\n/* ; */ CREATE TRIGGER t AFTER INSERT ON u BEGIN INSERT INTO log VALUES (1); UPDATE u SET x=2; END',
      'SELECT 2',
    ]);
  });

  it('handles double-quoted, backtick-quoted, and bracket-quoted identifiers containing semicolons', () => {
    const sql = 'SELECT "a;b", `c;d`, [e;f] FROM t; SELECT 2;';
    assert.deepEqual(splitSqlStatements(sql), [
      'SELECT "a;b", `c;d`, [e;f] FROM t',
      'SELECT 2',
    ]);
  });

  it('handles CASE...END inside CREATE TRIGGER without prematurely ending BEGIN...END', () => {
    const sql =
      'CREATE TEMP TRIGGER tr AFTER INSERT ON u BEGIN SELECT CASE WHEN NEW.x > 0 THEN 1 ELSE 0 END; INSERT INTO log VALUES (1); END; SELECT 99;';
    assert.deepEqual(splitSqlStatements(sql), [
      'CREATE TEMP TRIGGER tr AFTER INSERT ON u BEGIN SELECT CASE WHEN NEW.x > 0 THEN 1 ELSE 0 END; INSERT INTO log VALUES (1); END',
      'SELECT 99',
    ]);
  });

  it('splits standalone BEGIN TRANSACTION statements', () => {
    const sql = 'BEGIN TRANSACTION; INSERT INTO t VALUES (1); COMMIT;';
    assert.deepEqual(splitSqlStatements(sql), [
      'BEGIN TRANSACTION',
      'INSERT INTO t VALUES (1)',
      'COMMIT',
    ]);
  });

  it('ignores trailing whitespace and comment-only segments', () => {
    assert.deepEqual(splitSqlStatements('  -- only comment\n/* block */  '), []);
    assert.deepEqual(splitSqlStatements('SELECT 1;  -- trailing\n'), ['SELECT 1']);
  });
});

describe('serializeValue', () => {
  it('serializes unsafe bigints as SerializedBigInt and safe bigints as number', () => {
    assert.deepEqual(serializeValue(9007199254740993n), {
      __type: 'bigint',
      value: '9007199254740993',
    });
    assert.deepEqual(serializeValue(-9007199254740992n), {
      __type: 'bigint',
      value: '-9007199254740992',
    });
    assert.equal(serializeValue(42n), 42);
    assert.equal(serializeValue(9007199254740991n), 9007199254740991);
  });

  it('serializes Uint8Array blobs with hexPreview and inline base64 up to 65536 bytes', () => {
    assert.deepEqual(serializeValue(new Uint8Array([0, 255])), {
      __type: 'blob',
      byteLength: 2,
      hexPreview: '00ff',
      base64: 'AP8=',
    });
    assert.deepEqual(serializeValue(new Uint8Array([])), {
      __type: 'blob',
      byteLength: 0,
      hexPreview: '',
      base64: '',
    });

    const atLimit = new Uint8Array(65536).fill(0xab);
    const serializedAtLimit = serializeValue(atLimit);
    assert.equal(typeof serializedAtLimit, 'object');
    assert.ok(serializedAtLimit !== null && serializedAtLimit.__type === 'blob');
    assert.equal(serializedAtLimit.byteLength, 65536);
    assert.equal(serializedAtLimit.hexPreview, 'ab'.repeat(32));
    assert.equal(typeof serializedAtLimit.base64, 'string');

    const overLimit = new Uint8Array(65537).fill(0xcd);
    const serializedOverLimit = serializeValue(overLimit);
    assert.ok(serializedOverLimit !== null && typeof serializedOverLimit === 'object' && serializedOverLimit.__type === 'blob');
    assert.equal(serializedOverLimit.byteLength, 65537);
    assert.equal(serializedOverLimit.hexPreview, 'cd'.repeat(32));
    assert.equal('base64' in serializedOverLimit, false);
  });

  it('serializes primitives and null/undefined', () => {
    assert.equal(serializeValue(null), null);
    assert.equal(serializeValue(undefined), null);
    assert.equal(serializeValue('abc'), 'abc');
    assert.equal(serializeValue(123.5), 123.5);
    assert.equal(serializeValue(true), true);
  });
});

describe('decodeInputValue', () => {
  it('decodes SerializedBigInt and SerializedBlob back to native values', () => {
    assert.equal(
      decodeInputValue({ __type: 'bigint', value: '9007199254740993' }),
      9007199254740993n
    );
    assert.deepEqual(
      decodeInputValue({ __type: 'blob', base64: 'AP8=' }),
      new Uint8Array([0, 255])
    );
  });

  it('passes through null, strings, numbers, bigints, and Uint8Array', () => {
    assert.equal(decodeInputValue(null), null);
    assert.equal(decodeInputValue(undefined), null);
    assert.equal(decodeInputValue('hello'), 'hello');
    assert.equal(decodeInputValue(42), 42);
    assert.equal(decodeInputValue(7n), 7n);
    assert.equal(decodeInputValue(true), 1);
    assert.equal(decodeInputValue(false), 0);
    const bytes = new Uint8Array([1, 2, 3]);
    assert.deepEqual(decodeInputValue(bytes), bytes);
  });

  it('rejects malformed typed inputs', () => {
    assert.throws(() => decodeInputValue({ __type: 'blob' }), /base64/i);
    assert.throws(() => decodeInputValue({ __type: 'bigint', value: 'not-a-num' }));
    assert.throws(() => decodeInputValue({ __type: 'bigint', value: '' }));
  });
});
