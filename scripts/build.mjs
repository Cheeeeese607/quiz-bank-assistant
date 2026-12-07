import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const ROOT = process.cwd();
const DIST = path.join(ROOT, 'dist');

// Simplified Chinese + Traditional Chinese + Identity/UCS2 CMaps (drops Japanese/Korean CMaps to save space)
const ZH_CMAP_RE =
  /^(?:GB|UniGB|Adobe-GB1|B5|CNS|UniCNS|Adobe-CNS1|ETen|HKscs|Identity|Adobe-Identity|UCS2)/i;

function cleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function copyDir(src, dest, filterFn = null) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (filterFn && !filterFn(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath, filterFn);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function getDirTotalBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += getDirTotalBytes(full);
    } else {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

async function main() {
  cleanDir(DIST);

  // 1. Content script -> strictly self-contained IIFE (zero ESM imports)
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'content', 'index.ts')],
    outfile: path.join(DIST, 'content.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome116'],
    minify: true,
    legalComments: 'none',
    loader: { '.css': 'text' }
  });

  // 2. Background Service Worker -> ESM module
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'background', 'index.ts')],
    outfile: path.join(DIST, 'background.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome116'],
    minify: true,
    legalComments: 'none'
  });

  // 3. Side Panel UI -> ESM module (contains pdfjs-dist, jszip, cfb)
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'sidepanel', 'main.ts')],
    outfile: path.join(DIST, 'sidepanel.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome116'],
    minify: true,
    legalComments: 'none',
    define: {
      'process.env.NODE_ENV': '"production"'
    }
  });

  // 4. Copy static manifest, icons, sidepanel html/css
  copyFile(path.join(ROOT, 'public', 'manifest.json'), path.join(DIST, 'manifest.json'));
  copyDir(path.join(ROOT, 'public', 'icons'), path.join(DIST, 'icons'));
  copyFile(
    path.join(ROOT, 'src', 'sidepanel', 'index.html'),
    path.join(DIST, 'sidepanel.html')
  );
  copyFile(
    path.join(ROOT, 'src', 'sidepanel', 'styles.css'),
    path.join(DIST, 'sidepanel.css')
  );

  // 5. Copy modern pdfjs-dist worker + pruned Chinese/Identity CMaps (omit standard_fonts & tesseract)
  copyFile(
    path.join(ROOT, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs'),
    path.join(DIST, 'pdf.worker.min.mjs')
  );
  copyDir(
    path.join(ROOT, 'node_modules', 'pdfjs-dist', 'cmaps'),
    path.join(DIST, 'cmaps'),
    (name) => ZH_CMAP_RE.test(name)
  );

  // 6. Build sanity checks
  const required = [
    'manifest.json',
    'background.js',
    'content.js',
    'sidepanel.html',
    'sidepanel.css',
    'sidepanel.js',
    'pdf.worker.min.mjs',
    'icons/icon-16.png',
    'icons/icon-48.png',
    'icons/icon-128.png'
  ];

  for (const rel of required) {
    const p = path.join(DIST, rel);
    if (!fs.existsSync(p)) {
      throw new Error(`Build verification failed: missing ${rel}`);
    }
  }

  const cmapFiles = fs.readdirSync(path.join(DIST, 'cmaps'));
  if (cmapFiles.length < 50) {
    throw new Error(`Build verification failed: expected >= 50 CMap files, got ${cmapFiles.length}`);
  }

  const contentCode = fs.readFileSync(path.join(DIST, 'content.js'), 'utf8');
  if (/^\s*(?:import|export)\s/m.test(contentCode)) {
    throw new Error('Build verification failed: content.js contains top-level ESM import/export');
  }

  const totalBytes = getDirTotalBytes(DIST);
  const sidepanelStats = fs.statSync(path.join(DIST, 'sidepanel.js'));
  const contentStats = fs.statSync(path.join(DIST, 'content.js'));
  const bgStats = fs.statSync(path.join(DIST, 'background.js'));
  console.log(`Build succeeded! Total dist size: ${(totalBytes / (1024 * 1024)).toFixed(2)} MB (${(totalBytes / 1024).toFixed(1)} KB)`);
  console.log(`- dist/content.js: ${(contentStats.size / 1024).toFixed(1)} KB`);
  console.log(`- dist/background.js: ${(bgStats.size / 1024).toFixed(1)} KB`);
  console.log(`- dist/sidepanel.js: ${(sidepanelStats.size / 1024).toFixed(1)} KB`);
  console.log(`- dist/cmaps: ${cmapFiles.length} files`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
