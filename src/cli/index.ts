#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatHelp, parseCliArgs } from './args.js';

const MIN_NODE_VERSION: readonly [number, number, number] = [22, 13, 0];
const MAX_PORT_RETRIES = 20;

export interface NodeVersionCheck {
  ok: boolean;
  message?: string;
}

export interface StartStudioOptions {
  defaultPort?: number;
  cwd?: string;
  clientDir?: string;
}

export interface StudioInstance {
  url: string;
  close: () => Promise<void>;
}

/**
 * Verify that the Node.js runtime meets the minimum `>=22.13.0` requirement
 * before any module imports `node:sqlite`.
 */
export function checkNodeVersion(versionStr: string): NodeVersionCheck {
  const cleaned = versionStr.trim().replace(/^v/i, '');
  const parts = cleaned.split('.');
  if (parts.length < 2) {
    return {
      ok: false,
      message: `sqlite-studio requires Node.js >= 22.13.0 (found "${versionStr}"). Please upgrade Node.js.`,
    };
  }

  const major = Number.parseInt(parts[0], 10);
  const minor = Number.parseInt(parts[1], 10);
  const patch = parts[2] !== undefined ? Number.parseInt(parts[2], 10) : 0;

  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return {
      ok: false,
      message: `sqlite-studio requires Node.js >= 22.13.0 (found "${versionStr}"). Please upgrade Node.js.`,
    };
  }

  const [reqMajor, reqMinor, reqPatch] = MIN_NODE_VERSION;
  const isSupported =
    major > reqMajor ||
    (major === reqMajor && (minor > reqMinor || (minor === reqMinor && patch >= reqPatch)));

  if (!isSupported) {
    return {
      ok: false,
      message: `sqlite-studio requires Node.js >= 22.13.0 (found ${versionStr}) for built-in node:sqlite support. Please upgrade Node.js.`,
    };
  }

  return { ok: true };
}

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function resolveClientDir(override?: string): string {
  if (override) {
    return path.resolve(override);
  }
  const builtSibling = fileURLToPath(new URL('../client', import.meta.url));
  if (fs.existsSync(path.join(builtSibling, 'assets'))) {
    return builtSibling;
  }
  return fileURLToPath(new URL('../../dist/client', import.meta.url));
}

function formatStudioUrl(host: string, port: number): string {
  const normalized = host.trim();
  const displayHost =
    normalized === '0.0.0.0' || normalized === '::'
      ? '127.0.0.1'
      : normalized.includes(':') && !normalized.startsWith('[')
        ? `[${normalized}]`
        : normalized;
  return `http://${displayHost}:${port}`;
}

function isHeadlessCi(): boolean {
  if (process.env.CI) {
    return true;
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return true;
  }
  return false;
}

function openBrowser(url: string): void {
  if (isHeadlessCi()) {
    return;
  }
  let command: string;
  let args: string[];

  if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }

  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: process.platform === 'win32',
    });
    child.on('error', () => {
      // Ignore browser launch failures so the server remains usable via printed URL
    });
    child.unref();
  } catch {
    // Ignore synchronous spawn errors
  }
}

function listenOnPort(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address() as AddressInfo | null;
      resolve(addr?.port ?? port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Start the SQLite Studio server programmatically or from CLI arguments.
 */
export async function startStudio(
  argv: string[] = [],
  opts?: StartStudioOptions,
): Promise<StudioInstance> {
  const nodeCheck = checkNodeVersion(process.versions.node);
  if (!nodeCheck.ok) {
    throw new Error(nodeCheck.message);
  }

  const options = parseCliArgs(argv);
  const [{ DatabaseManager, isLoopbackHost }, { createStudioServer }] = await Promise.all([
    import('../server/db-registry.js'),
    import('../server/http.js'),
  ]);

  const manager = new DatabaseManager({
    cwd: opts?.cwd ?? process.cwd(),
    initialPaths: options.dbPaths,
    readonly: options.readonly,
    create: options.create,
    host: options.host,
  });
  manager.init();

  const clientDir = resolveClientDir(opts?.clientDir);
  const startPort = options.portExplicit ? options.port : (opts?.defaultPort ?? options.port);
  const maxPort = options.portExplicit ? startPort : Math.min(65535, startPort + MAX_PORT_RETRIES);

  let server: http.Server | null = null;
  let boundPort = startPort;

  try {
    for (let candidatePort = startPort; candidatePort <= maxPort; candidatePort++) {
      const candidateServer = createStudioServer({
        manager,
        clientDir,
        boundHost: options.host,
        boundPort: candidatePort,
      });

      try {
        boundPort = await listenOnPort(candidateServer, candidatePort, options.host);
        server = candidateServer;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        candidateServer.close();
        if (code === 'EADDRINUSE') {
          if (options.portExplicit) {
            throw new Error(
              `Port ${candidatePort} is already in use on ${options.host}. Pass another port with --port <number>.`,
            );
          }
          if (candidatePort === maxPort) {
            throw new Error(
              `No available port found in range ${startPort}-${maxPort} on ${options.host}.`,
            );
          }
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    manager.closeAll();
    throw err;
  }

  if (!server) {
    manager.closeAll();
    throw new Error(`Failed to bind server on ${options.host}`);
  }

  if (!isLoopbackHost(options.host) && !options.readonly) {
    console.warn(
      [
        '',
        'WARNING: sqlite-studio is bound to a non-loopback address without --readonly.',
        `Listening on ${options.host}:${boundPort} exposes read/write database access over the network.`,
        'Consider passing --readonly (-r) or binding to 127.0.0.1.',
        '',
      ].join('\n'),
    );
  }

  const url = formatStudioUrl(options.host, boundPort);

  if (options.open) {
    openBrowser(url);
  }

  let closePromise: Promise<void> | null = null;
  const boundServer = server;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve, reject) => {
      boundServer.closeAllConnections?.();
      boundServer.close((err) => {
        manager.closeAll();
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    return closePromise;
  };

  return { url, close };
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const nodeCheck = checkNodeVersion(process.versions.node);
  if (!nodeCheck.ok) {
    console.error(nodeCheck.message);
    process.exitCode = 1;
    return;
  }

  const argv = process.argv.slice(2);
  const options = parseCliArgs(argv);

  if (options.help) {
    console.log(formatHelp());
    return;
  }

  if (options.version) {
    console.log(readPackageVersion());
    return;
  }

  const studio = await startStudio(argv);
  console.log(`sqlite-studio listening at ${studio.url}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    try {
      await studio.close();
      process.exit(0);
    } catch (err) {
      console.error('Error during shutdown:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  };

  const onSigint = () => {
    void shutdown();
  };
  const onSigterm = () => {
    void shutdown();
  };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
}

if (isMainEntry()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
