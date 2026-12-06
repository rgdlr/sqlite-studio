import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  parseCsv,
  formatCsv,
  exportTable,
  exportQueryResult,
  importData,
} from '../src/server/transfer.js';
import { HttpError } from '../src/server/db-registry.js';
import type { CellValue } from '../src/shared/types.js';

describe('transfer', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
  });

  describe('parseCsv', () => {
    it('strips UTF-8 BOM, handles CRLF & LF, quoted commas, doubled quotes, and embedded newlines', () => {
      const input =
        '\uFEFFid,name,bio\r\n' +
        '1,"Doe, Jane","She said ""Hello""\r\nLine 2"\r\n' +
        '2,"Smith, Bob","Single\nNewline"\n' +
        '3,Plain,\n';

      const parsed = parseCsv(input);
      assert.deepEqual(parsed.headers, ['id', 'name', 'bio']);
      assert.deepEqual(parsed.rows, [
        ['1', 'Doe, Jane', 'She said "Hello"\r\nLine 2'],
        ['2', 'Smith, Bob', 'Single\nNewline'],
        ['3', 'Plain', ''],
      ]);
    });

    it('handles trailing comma at EOF and empty quoted string without trailing newline', () => {
      const parsed = parseCsv('a,b,c\n1,"",');
      assert.deepEqual(parsed.headers, ['a', 'b', 'c']);
      assert.deepEqual(parsed.rows, [['1', '', '']]);
    });

    it('returns empty headers and rows for empty or BOM-only input', () => {
      assert.deepEqual(parseCsv(''), { headers: [], rows: [] });
      assert.deepEqual(parseCsv('\uFEFF'), { headers: [], rows: [] });
    });

    it('throws 400 HttpError on malformed quotes', () => {
      assert.throws(
        () => parseCsv('a,b\n1,"unterminated'),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
      assert.throws(
        () => parseCsv('a,b\n"bad"trailing,2'),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
      assert.throws(
        () => parseCsv('a,b\nfoo"bar,2'),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
    });
  });

  describe('formatCsv', () => {
    it('escapes quotes, commas, and newlines per RFC 4180 and formats NULL as empty field', () => {
      const columns = ['id', 'note,extra', 'empty', 'nil', 'big', 'raw'];
      const rows: Array<Record<string, CellValue>> = [
        {
          id: 1,
          'note,extra': 'a, "b"\nc',
          empty: '',
          nil: null,
          big: { __type: 'bigint', value: '9007199254740993' },
          raw: {
            __type: 'blob',
            byteLength: 2,
            hexPreview: 'dead',
            base64: '3q0=',
          },
        },
      ];

      const csv = formatCsv(columns, rows);
      assert.equal(
        csv,
        'id,"note,extra",empty,nil,big,raw\r\n1,"a, ""b""\nc",,,9007199254740993,3q0=',
      );

      const roundTrip = parseCsv(csv);
      assert.deepEqual(roundTrip.headers, columns);
      assert.deepEqual(roundTrip.rows, [
        ['1', 'a, "b"\nc', '', '', '9007199254740993', '3q0='],
      ]);
    });
  });

  describe('exportQueryResult', () => {
    it('exports CSV and JSON while preserving empty string vs null distinction in JSON', () => {
      const columns = ['id', 'empty_str', 'null_val', 'big'];
      const rows: Array<Record<string, CellValue>> = [
        {
          id: 1,
          empty_str: '',
          null_val: null,
          big: { __type: 'bigint', value: '9007199254740995' },
        },
      ];

      const csvRes = exportQueryResult(columns, rows, 'csv');
      assert.equal(csvRes.contentType, 'text/csv; charset=utf-8');
      assert.equal(
        csvRes.body,
        'id,empty_str,null_val,big\r\n1,,,9007199254740995',
      );

      const jsonRes = exportQueryResult(columns, rows, 'json');
      assert.equal(jsonRes.contentType, 'application/json; charset=utf-8');
      const parsed = JSON.parse(jsonRes.body) as Array<Record<string, unknown>>;
      assert.deepEqual(parsed, [
        {
          id: 1,
          empty_str: '',
          null_val: null,
          big: { __type: 'bigint', value: '9007199254740995' },
        },
      ]);
    });
  });

  describe('exportTable', () => {
    beforeEach(() => {
      db.exec(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY,
          label TEXT,
          qty INTEGER,
          price REAL,
          doubled REAL GENERATED ALWAYS AS (price * 2) STORED,
          payload BLOB
        );
        CREATE INDEX idx_items_label ON items (label);
      `);

      const largeBlob = new Uint8Array(64);
      for (let i = 0; i < largeBlob.length; i++) {
        largeBlob[i] = i;
      }

      const stmt = db.prepare(
        'INSERT INTO items (id, label, qty, price, payload) VALUES (?, ?, ?, ?, ?)',
      );
      stmt.run(1n, '', 9007199254740995n, 12.5, largeBlob);
      stmt.run(2n, "O'Reilly", null, -3.25, new Uint8Array(0));

      db.exec(`
        CREATE VIEW v_items AS
          SELECT id, label, qty FROM items ORDER BY id;
      `);
    });

    it('exports JSON preserving empty string vs null, bigints, and blobs', () => {
      const res = exportTable(db, 'items', 'json');
      assert.equal(res.contentType, 'application/json; charset=utf-8');
      assert.equal(res.filename, 'items.json');
      const rows = JSON.parse(res.body) as Array<Record<string, unknown>>;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].label, '');
      assert.equal(rows[1].qty, null);
      assert.deepEqual(rows[0].qty, {
        __type: 'bigint',
        value: '9007199254740995',
      });
      assert.equal(rows[0].doubled, 25);
    });

    it('exports SQL with full >32B BLOB hex literals, unquoted bigints, generated columns excluded, and user indexes that replay cleanly', () => {
      const res = exportTable(db, 'items', 'sql');
      assert.equal(res.contentType, 'application/sql; charset=utf-8');
      assert.equal(res.filename, 'items.sql');

      assert.match(res.body, /CREATE TABLE items/i);
      assert.match(res.body, /CREATE INDEX idx_items_label/i);
      assert.doesNotMatch(res.body, /"doubled"/);
      assert.match(res.body, /9007199254740995/);

      const expectedHex = Buffer.from(
        Array.from({ length: 64 }, (_, i) => i),
      )
        .toString('hex')
        .toUpperCase();
      assert.ok(
        res.body.toUpperCase().includes(`X'${expectedHex}'`),
        'SQL export must emit full untruncated X\'...\' hex literal for >32 byte BLOBs',
      );
      assert.ok(res.body.includes("X''"), 'SQL export must emit X\'\' for empty BLOB');

      // Replay in a fresh :memory: database
      const freshDb = new DatabaseSync(':memory:');
      try {
        freshDb.exec(res.body);
        const sel = freshDb.prepare(
          'SELECT id, label, qty, price, doubled, payload FROM items ORDER BY id',
        );
        sel.setReadBigInts(true);
        const replayed = sel.all() as Array<{
          id: bigint;
          label: string | null;
          qty: bigint | null;
          price: number | null;
          doubled: number | null;
          payload: Uint8Array | null;
        }>;
        assert.equal(replayed.length, 2);
        assert.equal(replayed[0].label, '');
        assert.equal(replayed[0].qty, 9007199254740995n);
        assert.equal(replayed[0].price, 12.5);
        assert.equal(replayed[0].doubled, 25);
        assert.equal(replayed[0].payload?.byteLength, 64);
        assert.equal(replayed[0].payload?.[63], 63);
        assert.equal(replayed[1].label, "O'Reilly");
        assert.equal(replayed[1].qty, null);
        assert.equal(replayed[1].price, -3.25);
        assert.equal(replayed[1].payload?.byteLength, 0);

        const idxRow = freshDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_items_label'",
          )
          .get() as { name: string } | undefined;
        assert.equal(idxRow?.name, 'idx_items_label');
      } finally {
        freshDb.close();
      }
    });

    it('supports exporting views in csv, json, and sql formats', () => {
      const csvRes = exportTable(db, 'v_items', 'csv');
      assert.equal(csvRes.filename, 'v_items.csv');
      assert.deepEqual(parseCsv(csvRes.body).headers, ['id', 'label', 'qty']);

      const jsonRes = exportTable(db, 'v_items', 'json');
      assert.equal(jsonRes.filename, 'v_items.json');
      const jsonRows = JSON.parse(jsonRes.body) as Array<Record<string, unknown>>;
      assert.equal(jsonRows.length, 2);

      const sqlRes = exportTable(db, 'v_items', 'sql');
      assert.equal(sqlRes.filename, 'v_items.sql');
      assert.match(sqlRes.body, /CREATE VIEW v_items/i);
    });

    it('throws 404 TABLE_NOT_FOUND for unknown table', () => {
      assert.throws(
        () => exportTable(db, 'nonexistent', 'csv'),
        (err: unknown) =>
          err instanceof HttpError &&
          err.status === 404 &&
          err.code === 'TABLE_NOT_FOUND',
      );
    });
  });

  describe('importData', () => {
    it('imports CSV into existing table with columnMap and emptyStringAsNull', () => {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT,
          bio TEXT
        );
      `);

      const csv =
        '\uFEFFfull_name,mail,ignored_col,bio\r\n' +
        'Alice,alice@example.com,x,\r\n' +
        'Bob,bob@example.com,y,"Hello, ""world"""\r\n';

      const res = importData(db, {
        targetTable: 'users',
        format: 'csv',
        content: csv,
        columnMap: {
          full_name: 'name',
          mail: 'email',
          ignored_col: '',
        },
        emptyStringAsNull: true,
      });

      assert.deepEqual(res, { inserted: 2, table: 'users' });

      const rows = db
        .prepare('SELECT name, email, bio FROM users ORDER BY id')
        .all() as Array<{ name: string; email: string | null; bio: string | null }>;
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [
          { name: 'Alice', email: 'alice@example.com', bio: null },
          { name: 'Bob', email: 'bob@example.com', bio: 'Hello, "world"' },
        ],
      );
    });

    it('imports JSON into existing table preserving empty strings vs null and serialized envelopes', () => {
      db.exec(`
        CREATE TABLE records (
          id INTEGER PRIMARY KEY,
          label TEXT,
          big INTEGER,
          data BLOB,
          computed INTEGER GENERATED ALWAYS AS (id * 10) STORED
        );
      `);

      const payload = [
        {
          id: 1,
          label: '',
          big: { __type: 'bigint', value: '9007199254740999' },
          data: { __type: 'blob', base64: Buffer.from([1, 2, 3]).toString('base64') },
          computed: 999, // generated column should be excluded from INSERT INTO
        },
        {
          id: 2,
          label: null,
          big: 42,
          data: null,
          computed: 999,
        },
      ];

      const res = importData(db, {
        targetTable: 'records',
        format: 'json',
        content: JSON.stringify(payload),
      });
      assert.deepEqual(res, { inserted: 2, table: 'records' });

      const stmt = db.prepare(
        'SELECT id, label, big, data, computed FROM records ORDER BY id',
      );
      stmt.setReadBigInts(true);
      const rows = stmt.all() as Array<{
        id: bigint;
        label: string | null;
        big: bigint;
        data: Uint8Array | null;
        computed: bigint;
      }>;
      assert.equal(rows[0].label, '');
      assert.equal(rows[0].big, 9007199254740999n);
      assert.deepEqual(Array.from(rows[0].data ?? []), [1, 2, 3]);
      assert.equal(rows[0].computed, 10n);
      assert.equal(rows[1].label, null);
      assert.equal(rows[1].computed, 20n);
    });

    it('rolls back all rows if row 3 fails a constraint', () => {
      db.exec(`
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY,
          email TEXT NOT NULL UNIQUE
        );
      `);

      const csv =
        'id,email\n' +
        '1,a@example.com\n' +
        '2,b@example.com\n' +
        '3,a@example.com\n';

      assert.throws(
        () =>
          importData(db, {
            targetTable: 'accounts',
            format: 'csv',
            content: csv,
          }),
        (err: unknown) => err instanceof HttpError && err.status === 409,
      );

      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM accounts')
        .get() as { cnt: number };
      assert.equal(countRow.cnt, 0);
      assert.equal(db.isTransaction, false);
    });

    it('creates a new table with inferred column types when createTable is true', () => {
      const csv =
        'id,score,zip,note\n' +
        '1,95.5,00123,first\n' +
        '2,88,00456,\n';

      const res = importData(db, {
        targetTable: 'imported_scores',
        format: 'csv',
        content: csv,
        createTable: true,
        emptyStringAsNull: true,
      });
      assert.deepEqual(res, { inserted: 2, table: 'imported_scores' });

      const cols = db
        .prepare('PRAGMA table_info("imported_scores")')
        .all() as Array<{ name: string; type: string }>;
      assert.deepEqual(
        cols.map((c) => ({ name: c.name, type: c.type })),
        [
          { name: 'id', type: 'INTEGER' },
          { name: 'score', type: 'REAL' },
          { name: 'zip', type: 'TEXT' },
          { name: 'note', type: 'TEXT' },
        ],
      );

      const rows = db
        .prepare('SELECT id, score, zip, note FROM imported_scores ORDER BY id')
        .all() as Array<{ id: number; score: number; zip: string; note: string | null }>;
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [
          { id: 1, score: 95.5, zip: '00123', note: 'first' },
          { id: 2, score: 88, zip: '00456', note: null },
        ],
      );
    });

    it('supports CSV import into STRICT tables and rolls back created table on later error', () => {
      db.exec(`
        CREATE TABLE strict_metrics (
          id INTEGER PRIMARY KEY,
          score REAL NOT NULL,
          label TEXT NOT NULL
        ) STRICT;
      `);

      const res = importData(db, {
        targetTable: 'strict_metrics',
        format: 'csv',
        content: 'id,score,label\n1,99.5,ok\n2,80,warn\n',
      });
      assert.deepEqual(res, { inserted: 2, table: 'strict_metrics' });

      const metrics = db
        .prepare('SELECT id, score, label FROM strict_metrics ORDER BY id')
        .all() as Array<{ id: number; score: number; label: string }>;
      assert.deepEqual(
        metrics.map((m) => ({ ...m })),
        [
          { id: 1, score: 99.5, label: 'ok' },
          { id: 2, score: 80, label: 'warn' },
        ],
      );

      // Creating a new table via JSON where row 2 has an invalid blob envelope should roll back table creation too
      assert.throws(
        () =>
          importData(db, {
            targetTable: 'rolled_back_tbl',
            format: 'json',
            createTable: true,
            content: JSON.stringify([
              { id: 1, name: 'ok' },
              { id: 2, name: { __type: 'blob' } },
            ]),
          }),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );

      const exists = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='rolled_back_tbl'",
        )
        .get();
      assert.equal(exists, undefined);
    });

    it('creates a new table from JSON with inferred types including BLOB', () => {
      const json = JSON.stringify([
        {
          id: 1,
          ratio: 0.75,
          title: 'alpha',
          raw: { __type: 'blob', base64: Buffer.from('hi').toString('base64') },
        },
        {
          id: 2,
          ratio: 1,
          title: null,
          raw: null,
        },
      ]);

      const res = importData(db, {
        targetTable: 'json_created',
        format: 'json',
        content: json,
        createTable: true,
      });
      assert.deepEqual(res, { inserted: 2, table: 'json_created' });

      const cols = db
        .prepare('PRAGMA table_info("json_created")')
        .all() as Array<{ name: string; type: string }>;
      assert.deepEqual(
        cols.map((c) => ({ name: c.name, type: c.type })),
        [
          { name: 'id', type: 'INTEGER' },
          { name: 'ratio', type: 'REAL' },
          { name: 'title', type: 'TEXT' },
          { name: 'raw', type: 'BLOB' },
        ],
      );
    });
  });
});
