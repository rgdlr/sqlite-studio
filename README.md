# sqlite-studio

Zero-dependency SQLite CLI and web UI powered by Node.js built-in `node:sqlite`.

Requires **Node.js `>=22.13.0`**.

## Quick Start

```bash
npx sqlite-studio ./app.db
```

Open multiple databases or run in read-only mode:

```bash
npx sqlite-studio -d ./app.db -d ./analytics.db --port 4983 --readonly
```

## Capabilities

- **Data Browser** — Paginated grid, quick search, structured filters, sorting, inline editing, row insertion, bulk delete, foreign-key lookup, and BLOB/JSON inspection.
- **Schema & DDL** — Create/drop tables and views, manage columns and indexes, inspect foreign keys, and view generated DDL.
- **SQL Console** — Multi-tab editor with syntax highlighting, autocomplete, query history, and tabular/JSON results.
- **Import & Export** — Import CSV/JSON with column mapping and preview; export tables or query results as CSV, JSON, or SQL.
- **Diagnostics** — Inspect file/WAL sizes and `PRAGMA` settings; run `integrity_check`, `VACUUM`, `ANALYZE`, and WAL checkpoints.

## CLI Options

```text
npx sqlite-studio [path] [options]
```

<details>
<summary>All CLI flags and defaults</summary>

| Flag | Description | Default |
| --- | --- | --- |
| `-d, --db <path>` | SQLite database file to open (repeatable) | — |
| `-p, --port <number>` | Port to listen on | `4983` |
| `-H, --host <address>` | Bind address | `127.0.0.1` |
| `-r, --readonly` | Open databases in read-only mode | `false` |
| `--create` | Create missing database files passed via `[path]` or `--db` | `false` |
| `--no-open` | Do not automatically open the browser | `false` |
| `-h, --help` | Show help message | — |
| `-v, --version` | Show version number | — |

</details>

## Links & License

[Website](https://rgdlr.github.io/sqlite-studio/) · [npm](https://www.npmjs.com/package/sqlite-studio) · [Issues](https://github.com/rgdlr/sqlite-studio/issues) · [MIT License](./LICENSE)
