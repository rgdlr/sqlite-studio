import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAX_GZIP_BYTES = 65 * 1024; // 66,560 bytes hard ceiling

const rootDir = path.resolve(import.meta.dirname, '..');
const clientDir = path.join(rootDir, 'dist', 'client');
const assetsDir = path.join(clientDir, 'assets');
const indexHtmlPath = path.join(clientDir, 'index.html');

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function gzipSize(filePath) {
  const buf = fs.readFileSync(filePath);
  return zlib.gzipSync(buf).length;
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

if (!fs.existsSync(clientDir)) {
  console.error(`Error: Client build directory not found: ${clientDir}`);
  process.exit(1);
}

const assetFiles = walkFiles(assetsDir).filter((file) => {
  const ext = path.extname(file).toLowerCase();
  return ext === '.js' || ext === '.css';
});

if (assetFiles.length === 0) {
  console.error(`Error: No .js or .css assets found in ${assetsDir}`);
  process.exit(1);
}

let totalGzipBytes = 0;

console.log('Client bundle gzip sizes:');

if (fs.existsSync(indexHtmlPath)) {
  const htmlGzip = gzipSize(indexHtmlPath);
  console.log(`  index.html: ${formatKb(htmlGzip)} (${htmlGzip} B) [informational]`);
}

for (const file of assetFiles) {
  const rel = path.relative(clientDir, file);
  const gz = gzipSize(file);
  totalGzipBytes += gz;
  console.log(`  ${rel}: ${formatKb(gz)} (${gz} B)`);
}

console.log(
  `Total JS+CSS gzipped: ${formatKb(totalGzipBytes)} (${totalGzipBytes} B / ${MAX_GZIP_BYTES} B limit)`,
);

if (totalGzipBytes > MAX_GZIP_BYTES) {
  console.error(
    `FAIL: Gzipped JS+CSS bundle (${totalGzipBytes} B) exceeds ${MAX_GZIP_BYTES} B (65 KB) ceiling.`,
  );
  process.exit(1);
}

console.log('PASS: Bundle size is within the 65 KB gzipped ceiling.');
