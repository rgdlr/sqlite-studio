# sqlite-studio

Ultra-lightweight, zero-runtime-dependency SQLite studio CLI and web UI powered by Node.js built-in `node:sqlite`.

## Requirements

- Node.js `>=22.13.0`

## Usage

```bash
npx sqlite-studio [path] [options]
```

### Options

- `--db <path>`: SQLite database file to open (repeatable)
- `-p, --port <number>`: Port to listen on (default: `4983`)
- `-H, --host <address>`: Bind address (default: `127.0.0.1`)
- `-r, --readonly`: Open database(s) in read-only mode
- `--create`: Create missing database file when path is specified
- `--no-open`: Do not open the browser automatically
- `-h, --help`: Show help
- `-v, --version`: Show version
