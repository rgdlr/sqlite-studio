import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseCliArgs } from '../src/cli/args.js';
import { checkNodeVersion, startStudio } from '../src/cli/index.js';

function createTempDir(prefix = 'sqlite-studio-cli-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedTestDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL
    );
    INSERT INTO items (name) VALUES ('alpha'), ('beta');
  `);
  db.close();
}

function createMockClientDir(dir: string): string {
  const clientDir = path.join(dir, 'client');
  fs.mkdirSync(clientDir, { recursive: true });
  fs.writeFileSync(path.join(clientDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
  return clientDir;
}

async function occupyPortPair(): Promise<{ blocker: net.Server; port: number }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = blocker.address() as net.AddressInfo;
    const port = addr.port;
    if (port >= 65535) {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      continue;
    }

    // Verify port + 1 is currently free
    const probe = net.createServer();
    const nextFree = await new Promise<boolean>((resolve) => {
      probe.once('error', () => resolve(false));
      probe.listen(port + 1, '127.0.0.1', () => {
        probe.close(() => resolve(true));
      });
    });

    if (nextFree) {
      return { blocker, port };
    }
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
  throw new Error('Could not find an available adjacent port pair');
}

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

describe('CLI argument parser', () => {
  it('parses positional path, port, readonly, and --no-open', () => {
    const opts = parseCliArgs(['./app.db', '--port', '4000', '--readonly', '--no-open']);
    assert.deepEqual(opts.dbPaths, ['./app.db']);
    assert.equal(opts.port, 4000);
    assert.equal(opts.portExplicit, true);
    assert.equal(opts.host, '127.0.0.1');
    assert.equal(opts.readonly, true);
    assert.equal(opts.create, false);
    assert.equal(opts.open, false);
    assert.equal(opts.help, false);
    assert.equal(opts.version, false);
  });

  it('parses repeatable --db, --host, --create, --help, --version, and defaults', () => {
    const defaults = parseCliArgs([]);
    assert.deepEqual(defaults.dbPaths, []);
    assert.equal(defaults.port, 4983);
    assert.equal(defaults.portExplicit, false);
    assert.equal(defaults.host, '127.0.0.1');
    assert.equal(defaults.readonly, false);
    assert.equal(defaults.create, false);
    assert.equal(defaults.open, true);
    assert.equal(defaults.help, false);
    assert.equal(defaults.version, false);

    const flags = parseCliArgs([
      '--db',
      'a.db',
      '--db',
      'b.db',
      '--host',
      '0.0.0.0',
      '--create',
      '--help',
      '--version',
    ]);
    assert.deepEqual(flags.dbPaths, ['a.db', 'b.db']);
    assert.equal(flags.host, '0.0.0.0');
    assert.equal(flags.create, true);
    assert.equal(flags.help, true);
    assert.equal(flags.version, true);

    const shortFlags = parseCliArgs(['-p', '5050', '-H', '::1', '-r', '-h', '-v', '-d', 'c.db']);
    assert.deepEqual(shortFlags.dbPaths, ['c.db']);
    assert.equal(shortFlags.port, 5050);
    assert.equal(shortFlags.portExplicit, true);
    assert.equal(shortFlags.host, '::1');
    assert.equal(shortFlags.readonly, true);
    assert.equal(shortFlags.help, true);
    assert.equal(shortFlags.version, true);
  });

  it('throws validation errors for invalid port or unknown flags', () => {
    assert.throws(() => parseCliArgs(['--port', 'abc']), /port/i);
    assert.throws(() => parseCliArgs(['--port', '0']), /port/i);
    assert.throws(() => parseCliArgs(['--port', '70000']), /port/i);
    assert.throws(() => parseCliArgs(['--port', '3.14']), /port/i);
    assert.throws(() => parseCliArgs(['--unknown-flag']));
    assert.throws(() => parseCliArgs(['one.db', 'two.db']));
  });
});

describe('Node version check', () => {
  it('rejects Node < 22.13.0 and accepts >= 22.13.0', () => {
    const old22 = checkNodeVersion('22.12.0');
    assert.equal(old22.ok, false);
    assert.match(old22.message ?? '', /22\.13\.0/);

    const old20 = checkNodeVersion('20.18.1');
    assert.equal(old20.ok, false);

    assert.deepEqual(checkNodeVersion('22.13.0'), { ok: true });
    assert.deepEqual(checkNodeVersion('24.22.2'), { ok: true });
    assert.deepEqual(checkNodeVersion('v22.13.0'), { ok: true });
  });

  it('does not statically import node:sqlite or server modules in src/cli/index.ts', () => {
    const cliSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/cli/index.ts'),
      'utf8',
    );
    assert.equal(/^\s*import\s+[^;]*['"]node:sqlite['"]/m.test(cliSource), false);
    assert.equal(/^\s*import\s+(?!type\b)[^;]*db-registry/m.test(cliSource), false);
    assert.equal(/^\s*import\s+(?!type\b)[^;]*['"]\.\.\/server\/http\.js['"]/m.test(cliSource), false);
  });
});

describe('startStudio port binding and lifecycle', () => {
  let tmpDir: string;
  let clientDir: string;

  beforeEach(() => {
    tmpDir = createTempDir();
    clientDir = createMockClientDir(tmpDir);
    seedTestDb(path.join(tmpDir, 'test.db'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('auto-increments port when default port is occupied and fails fast when --port is explicit', async () => {
    const { blocker, port } = await occupyPortPair();
    try {
      const studio = await startStudio(['--no-open'], {
        defaultPort: port,
        cwd: tmpDir,
        clientDir,
      });
      try {
        assert.equal(studio.url, `http://127.0.0.1:${port + 1}`);
        const res = await fetch(`${studio.url}/api/meta`);
        assert.equal(res.status, 200);
        const meta = (await res.json()) as { databases: Array<{ name: string }> };
        assert.equal(meta.databases.length, 1);
        assert.equal(meta.databases[0].name, 'test.db');
      } finally {
        await studio.close();
      }

      await assert.rejects(
        () =>
          startStudio(['--port', String(port), '--no-open'], {
            cwd: tmpDir,
            clientDir,
          }),
        /port|in use|EADDRINUSE/i,
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('close() shuts down HTTP server and closes database handles cleanly', async () => {
    const port = await getFreePort();
    const studio = await startStudio(['test.db', '--port', String(port), '--no-open'], {
      cwd: tmpDir,
      clientDir,
    });

    const res = await fetch(`${studio.url}/api/meta`);
    assert.equal(res.status, 200);

    await studio.close();
    // Idempotent second close() call
    await studio.close();

    await assert.rejects(() => fetch(`${studio.url}/api/meta`));
  });

  it('warns when bound to non-loopback host without --readonly', async () => {
    const port = await getFreePort();
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    let studio: { url: string; close: () => Promise<void> } | null = null;
    try {
      studio = await startStudio(['test.db', '--host', '0.0.0.0', '--port', String(port), '--no-open'], {
        cwd: tmpDir,
        clientDir,
      });
      assert.ok(warnings.some((w) => /non-loopback|readonly|warning/i.test(w)));
    } finally {
      console.warn = origWarn;
      if (studio) {
        await studio.close();
      }
    }
  });

  it('handles SIGINT in CLI subprocess and shuts down cleanly', async () => {
    const port = await getFreePort();
    const cliEntry = path.resolve(process.cwd(), 'src/cli/index.ts');
    const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');

    const child = spawn(tsxBin, [cliEntry, 'test.db', '--port', String(port), '--no-open'], {
      cwd: tmpDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: 'true' },
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`CLI subprocess did not become ready. stdout=${stdout} stderr=${stderr}`));
      }, 10000);

      const onData = () => {
        if (stdout.includes(`http://127.0.0.1:${port}`)) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`CLI exited prematurely with code ${code}. stdout=${stdout} stderr=${stderr}`));
      });
    });

    const exitPromise = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });

    child.kill('SIGINT');
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0, `Expected exit code 0 on SIGINT, got ${exitCode}. stderr=${stderr}`);
  });
});
