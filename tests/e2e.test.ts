import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const BUILT_CLI = path.join(ROOT_DIR, 'dist', 'cli', 'index.js');

async function getFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function seedE2eDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT DEFAULT 'member',
      dept_id INTEGER REFERENCES departments(id)
    );
    INSERT INTO departments (name) VALUES ('Engineering'), ('Design');
    INSERT INTO employees (name, role, dept_id) VALUES ('Alice', 'Lead', 1);
  `);
  db.close();
}

function waitForListeningUrl(
  child: ChildProcess,
  timeoutMs = 10000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for CLI to listen.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = /sqlite-studio listening at (http:\/\/[^\s]+)/.exec(stdout);
      if (match) {
        cleanup();
        resolve(match[1]);
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `CLI exited prematurely (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    }

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

describe('E2E smoke test (compiled dist/cli + dist/client)', () => {
  const tempDirs: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    children.length = 0;

    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('serves built UI, executes CRUD/DDL/SQL/export APIs, and shuts down cleanly on SIGTERM', async () => {
    assert.equal(
      fs.existsSync(BUILT_CLI),
      true,
      `Expected built CLI entrypoint at ${BUILT_CLI}`,
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-studio-e2e-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'studio.db');
    seedE2eDb(dbPath);

    const port = await getFreePort();
    const child = spawn(
      process.execPath,
      [BUILT_CLI, dbPath, '--port', String(port), '--no-open'],
      {
        cwd: ROOT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);

    const baseUrl = await waitForListeningUrl(child);
    assert.equal(baseUrl, `http://127.0.0.1:${port}`);

    // 1. Static SPA HTML + mounted script/style assets
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /<div id="app"><\/div>/);
    const scriptMatch = /src="(?:\.)?(\/assets\/[^"]+\.js)"/.exec(html);
    const cssMatch = /href="(?:\.)?(\/assets\/[^"]+\.css)"/.exec(html);
    assert.ok(scriptMatch, 'Expected built JS asset link in index.html');
    assert.ok(cssMatch, 'Expected built CSS asset link in index.html');

    const jsRes = await fetch(`${baseUrl}${scriptMatch[1]}`);
    assert.equal(jsRes.status, 200);
    const jsBundle = await jsRes.text();
    assert.doesNotMatch(jsBundle, /ready to be mounted in Task 11/);
    assert.match(jsBundle, /VACUUM/);
    assert.match(jsBundle, /Add Column/);
    assert.match(jsBundle, /Create Table/);

    const cssRes = await fetch(`${baseUrl}${cssMatch[1]}`);
    assert.equal(cssRes.status, 200);

    // 2. GET /api/meta & GET /api/schema
    const metaRes = await fetch(`${baseUrl}/api/meta`);
    assert.equal(metaRes.status, 200);
    const meta = (await metaRes.json()) as { activePath: string; readonly: boolean };
    assert.equal(meta.activePath, fs.realpathSync(dbPath));
    assert.equal(meta.readonly, false);

    const schemaRes = await fetch(`${baseUrl}/api/schema`);
    assert.equal(schemaRes.status, 200);
    const schema = (await schemaRes.json()) as {
      tables: Array<{ name: string; rowCount: number }>;
    };
    assert.deepEqual(
      schema.tables.map((t) => t.name).sort(),
      ['departments', 'employees'],
    );

    // 3. POST /api/tables/:name/rows
    const insertRes = await fetch(`${baseUrl}/api/tables/employees/rows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        values: { name: 'Bob', role: 'Engineer', dept_id: 1 },
      }),
    });
    assert.equal(insertRes.status, 200);
    const inserted = (await insertRes.json()) as { rowKey: Record<string, unknown> };
    assert.ok(inserted.rowKey);

    // 4. PATCH /api/schema/tables/:name (safe rebuild)
    const rebuildRes = await fetch(`${baseUrl}/api/schema/tables/employees`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'rebuild',
        columns: [
          { name: 'id', originalName: 'id', type: 'INTEGER', pk: true, autoincrement: true },
          { name: 'name', originalName: 'name', type: 'TEXT', notnull: true },
          { name: 'role', originalName: 'role', type: 'TEXT', notnull: true, dfltValue: "'staff'" },
          {
            name: 'dept_id',
            originalName: 'dept_id',
            type: 'INTEGER',
            references: { table: 'departments', column: 'id' },
          },
        ],
      }),
    });
    assert.equal(rebuildRes.status, 200);
    const rebuildPayload = (await rebuildRes.json()) as {
      executed: boolean;
      rebuilt: boolean;
      sql: string;
    };
    assert.equal(rebuildPayload.executed, true);
    assert.equal(rebuildPayload.rebuilt, true);

    // 4b. PATCH /api/schema/tables/:name (alterColumn preview + execute)
    const alterPreviewRes = await fetch(`${baseUrl}/api/schema/tables/employees?preview=true`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'alterColumn',
        originalName: 'role',
        column: {
          name: 'role',
          originalName: 'role',
          type: 'TEXT',
          notnull: true,
          dfltValue: "'engineer'",
        },
      }),
    });
    assert.equal(alterPreviewRes.status, 200);
    const alterPreviewPayload = (await alterPreviewRes.json()) as {
      executed: boolean;
      rebuilt: boolean;
      sql: string;
    };
    assert.equal(alterPreviewPayload.executed, false);
    assert.equal(alterPreviewPayload.rebuilt, true);

    const alterRes = await fetch(`${baseUrl}/api/schema/tables/employees`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'alterColumn',
        originalName: 'role',
        column: {
          name: 'role',
          originalName: 'role',
          type: 'TEXT',
          notnull: true,
          dfltValue: "'engineer'",
        },
      }),
    });
    assert.equal(alterRes.status, 200);
    const alterPayload = (await alterRes.json()) as {
      executed: boolean;
      rebuilt: boolean;
      sql: string;
    };
    assert.equal(alterPayload.executed, true);
    assert.equal(alterPayload.rebuilt, true);

    const afterAlterSchemaRes = await fetch(`${baseUrl}/api/schema`);
    assert.equal(afterAlterSchemaRes.status, 200);
    const afterAlterSchema = (await afterAlterSchemaRes.json()) as {
      tables: Array<{
        name: string;
        columns: Array<{ name: string; dfltValue: string | null }>;
        foreignKeys: Array<{ from: string; table: string; to: string }>;
      }>;
    };
    const empTable = afterAlterSchema.tables.find((t) => t.name === 'employees');
    assert.ok(empTable);
    assert.equal(empTable.columns.find((c) => c.name === 'role')?.dfltValue, "'engineer'");
    assert.equal(empTable.foreignKeys.length, 1);
    assert.equal(empTable.foreignKeys[0].from, 'dept_id');

    // 5. POST /api/query
    const queryRes = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sql: 'SELECT name, role FROM employees ORDER BY id ASC;',
      }),
    });
    assert.equal(queryRes.status, 200);
    const queryPayload = (await queryRes.json()) as {
      results: Array<{ rows: Array<{ name: string; role: string }> }>;
    };
    assert.equal(queryPayload.results[0].rows.length, 2);
    assert.equal(queryPayload.results[0].rows[1].name, 'Bob');

    // 6. GET /api/export/:name?format=csv
    const exportRes = await fetch(`${baseUrl}/api/export/employees?format=csv`);
    assert.equal(exportRes.status, 200);
    const csvText = await exportRes.text();
    assert.match(csvText, /id,name,role,dept_id/);
    assert.match(csvText, /1,Alice,Lead,1/);
    assert.match(csvText, /2,Bob,Engineer,1/);

    // 7. SIGTERM -> clean exit code 0
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    child.kill('SIGTERM');
    const exit = await exitPromise;
    assert.equal(exit.code, 0);
  });
});
