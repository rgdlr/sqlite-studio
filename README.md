# sqlite-studio

Ultra-lightweight, zero-runtime-dependency SQLite studio CLI and web UI powered by Node.js built-in `node:sqlite`.

## Features

- **Data Browser**: Paginated grid, quick search, structured filters, sorting, inline editing, row insertion, bulk delete, foreign-key lookup, and BLOB/JSON inspection.
- **Schema & Structure**: Create/drop tables and views, add/edit/drop columns, manage indexes, inspect foreign keys, and view generated DDL.
- **SQL Console**: Multi-tab SQL editor with syntax highlighting, autocomplete, query history, and tabular/JSON results.
- **Import & Export**: Import CSV/JSON into existing or new tables with column mapping and preview; export tables or query results as CSV, JSON, or SQL.
- **Database Diagnostics**: Inspect file/WAL sizes, `PRAGMA` settings, and run `integrity_check`, `VACUUM`, `ANALYZE`, or WAL checkpoints.

## Requirements

- Node.js `>=22.13.0`

## Usage

```bash
npx sqlite-studio [path] [options]
```

### Options

- `-d, --db <path>`: SQLite database file to open (repeatable)
- `-p, --port <number>`: Port to listen on (default: `4983`)
- `-H, --host <address>`: Bind address (default: `127.0.0.1`)
- `-r, --readonly`: Open database(s) in read-only mode
- `--create`: Create missing database file when path is specified
- `--no-open`: Do not open the browser automatically
- `-h, --help`: Show help
- `-v, --version`: Show version
