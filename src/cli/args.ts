import { parseArgs } from 'node:util';

export const DEFAULT_PORT = 4983;
export const DEFAULT_HOST = '127.0.0.1';

export interface CliOptions {
  dbPaths: string[];
  port: number;
  portExplicit: boolean;
  host: string;
  readonly: boolean;
  create: boolean;
  open: boolean;
  help: boolean;
  version: boolean;
}

/**
 * Parse and validate command-line arguments for `sqlite-studio`.
 */
export function parseCliArgs(argv: string[]): CliOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      db: { type: 'string', multiple: true, short: 'd' },
      port: { type: 'string', short: 'p' },
      host: { type: 'string', short: 'H' },
      readonly: { type: 'boolean', short: 'r', default: false },
      create: { type: 'boolean', default: false },
      open: { type: 'boolean', default: true },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
    strict: true,
    allowPositionals: true,
    allowNegative: true,
  });

  if (positionals.length > 1) {
    throw new Error(
      `Unexpected positional argument "${positionals[1]}". Pass a single [path] or use --db <path> multiple times.`,
    );
  }

  const dbPaths = [...positionals, ...(values.db ?? [])];
  for (const dbPath of dbPaths) {
    if (dbPath.trim() === '') {
      throw new Error('Invalid database path: path must not be empty');
    }
  }

  let port = DEFAULT_PORT;
  let portExplicit = false;
  if (values.port !== undefined) {
    portExplicit = true;
    if (!/^\d+$/.test(values.port)) {
      throw new Error(`Invalid port "${values.port}": must be an integer between 1 and 65535`);
    }
    const parsedPort = Number(values.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(`Invalid port "${values.port}": must be an integer between 1 and 65535`);
    }
    port = parsedPort;
  }

  const host = values.host ?? DEFAULT_HOST;
  if (host.trim() === '') {
    throw new Error('Invalid host: address must not be empty');
  }

  return {
    dbPaths,
    port,
    portExplicit,
    host,
    readonly: Boolean(values.readonly),
    create: Boolean(values.create),
    open: values.open !== false,
    help: Boolean(values.help),
    version: Boolean(values.version),
  };
}

/**
 * Format CLI usage and flag documentation.
 */
export function formatHelp(): string {
  return [
    'Usage: sqlite-studio [path] [options]',
    '',
    'Options:',
    '  -d, --db <path>      SQLite database file to open (repeatable)',
    `  -p, --port <number>  Port to listen on (default: ${DEFAULT_PORT})`,
    `  -H, --host <address> Host address to bind (default: ${DEFAULT_HOST})`,
    '  -r, --readonly       Open databases in read-only mode',
    '      --create         Create missing database files passed via [path]/--db',
    '      --no-open        Do not automatically open the browser',
    '  -h, --help           Show this help message',
    '  -v, --version        Show version number',
  ].join('\n');
}
