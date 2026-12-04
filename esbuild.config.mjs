import { build } from 'esbuild';
import { cpSync, mkdirSync, existsSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { thirdPartyNotices } from './scripts/third-party-notices.mjs';
import { writeIpaTable } from './scripts/build-ipa-dict.mjs';
import { writeKanaTable } from './scripts/build-kana-dict.mjs';
import { writeJyutpingTable } from './scripts/build-jyutping-dict.mjs';
import { darkCodeTheme } from './scripts/scope-css.mjs';

import { DRIVE_SCOPES } from './src/lib/drive/config.js';

// Clean dist first so stale files (e.g. dropped .ttf/.woff fonts) never linger.
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

// Production builds (Chrome Web Store) minify; local dev builds stay readable.
const PROD = process.argv.includes('--prod') || process.env.NODE_ENV === 'production';

let creds = {};
try { creds = JSON.parse(readFileSync('.drive-credentials.json', 'utf8')); } catch { /* contributors without creds: Drive sync simply stays unconfigured */ }
if (creds.clientSecret) {
  throw new Error('.drive-credentials.json must not contain clientSecret — remove it; OWL-Note never bundles OAuth client secrets');
}
const chromeClientId = String(creds.chromeClientId || '').trim();
const webClientId = String(creds.webClientId || creds.clientId || '').trim();

// @huggingface/transformers' web build statically imports `onnxruntime-node` (it
// picks node vs web at runtime via apis.IS_NODE_ENV, which is false in our
// worker). Left alone, esbuild would try to bundle that native Node addon and
// fail. It's dead code in the browser, so we resolve it to an empty module. Only
// the embed-worker entry ever reaches this import; app.js never imports
// transformers, so this plugin is a no-op for the app bundle.
const stubOnnxNode = {
  name: 'stub-onnxruntime-node',
  setup(b) {
    b.onResolve({ filter: /^onnxruntime-node$/ }, () => ({ path: 'onnxruntime-node', namespace: 'stub-onnx-node' }));
    b.onLoad({ filter: /.*/, namespace: 'stub-onnx-node' }, () => ({ contents: 'export default {};', loader: 'js' }));
  },
};

// Transformers includes a browser fallback that points ONNX Runtime at
// jsDelivr. OWL-Note always sets wasmPaths to the packaged extension root, but
// Chrome Web Store's Blue Argon review also rejects dormant remote-code paths.
// Rewrite that fallback to the same local directory and fail loudly if an
// upstream update changes the source so this protection cannot silently rot.
const forceLocalOnnxRuntime = {
  name: 'force-local-onnx-runtime',
  setup(b) {
    b.onLoad({ filter: /[\\/]@huggingface[\\/]transformers[\\/](?:src[\\/]backends[\\/]onnx|dist[\\/]transformers\.web)\.js$/ }, (args) => {
      const contents = readFileSync(args.path, 'utf8');
      const remoteFallback = 'const wasmPathPrefix = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ONNX_ENV.versions.web}/dist/`;';
      if (!contents.includes(remoteFallback)) {
        throw new Error('Transformers ONNX fallback changed; verify that all runtime files remain packaged locally');
      }
      return { contents: contents.replace(remoteFallback, "const wasmPathPrefix = './';"), loader: 'js' };
    });
  },
};

await build({
  // embed-worker.js is a SECOND, self-contained iife entry (M9): only it imports
  // @huggingface/transformers, keeping the ~1MB lib out of app.js. iife format
  // means no code-splitting, so each entry stays a single standalone file.
  entryPoints: {
    app: 'src/app/app.js',
    // A few lines that run in the page's head, before the stylesheets, so a dark page
    // never flashes white. An extension page cannot carry them inline.
    'theme-boot': 'src/app/theme-boot.js',
    'service-worker': 'src/background/service-worker.js',
    'embed-worker': 'src/workers/embed-worker.js',
    // Transcription: Chrome's native on-device Web Speech engine runs in the
    // offscreen document; the other entries provide its page overlay and
    // one-time permission/language-resource setup.
    offscreen: 'src/offscreen/offscreen.js',
    overlay: 'src/content/overlay.js',
    enable: 'src/permission/enable.js',
  },
  bundle: true,
  format: 'iife',
  outdir: 'dist',
  target: 'chrome120',
  define: {
    __OWL_DRIVE_CHROME_CLIENT_ID__: JSON.stringify(chromeClientId),
    __OWL_DRIVE_CLIENT_ID__: JSON.stringify(webClientId),
  },
  plugins: [stubOnnxNode, forceLocalOnnxRuntime],
  minify: PROD,
  logLevel: 'info',
});

// Ship the ONE ONNX Runtime WASM binary the embed worker requests at runtime.
// onnxruntime-web@1.26 (via @huggingface/transformers' `onnxruntime-web/webgpu`
// import -> ort.webgpu.bundle.min.mjs) hardcodes locateFile('ort-wasm-simd-
// threaded.asyncify.wasm', ...), so that exact single-threaded SIMD (Asyncify)
// artifact must live at the extension root where env...wasm.wasmPaths points.
// The threaded/jsep/jspi variants need COOP/COEP or WebGPU we don't ship.
const ortWasm = 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm';
if (existsSync(ortWasm)) cpSync(ortWasm, 'dist/ort-wasm-simd-threaded.asyncify.wasm');
else throw new Error(`Missing ORT WASM artifact: ${ortWasm}`);
// The .wasm alone is NOT enough: ORT's wasm backend dynamically imports this
// companion .mjs loader from wasmPaths at runtime. Shipping only the .wasm dies
// with "no available backend found … Failed to fetch dynamically imported module:
// …/ort-wasm-simd-threaded.asyncify.mjs" — caught by the live V2 smoke (weights
// downloaded fine, then ORT couldn't bootstrap). Both artifacts ship together.
const ortMjs = 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs';
if (existsSync(ortMjs)) cpSync(ortMjs, 'dist/ort-wasm-simd-threaded.asyncify.mjs');
else throw new Error(`Missing ORT WASM loader: ${ortMjs}`);

// Phonetics reader (M10): bake the reading tables the app fetches the first time a reader
// turns annotations on — IPA for English, hiragana for Japanese kanji, Jyutping for
// Chinese characters read in Cantonese. Generated, never committed — the sources are
// devDependencies, or vendored data (vendor/rime-cantonese), so nothing of them reaches the
// bundle. One file per language, because a note is fetched only in its own language.
await writeIpaTable('dist/ipa-en.tsv.gz');
await writeKanaTable('dist/kana-ja.tsv.gz');
await writeJyutpingTable('dist/jyutping-yue.tsv.gz');

cpSync('src/app/app.html', 'dist/app.html');
cpSync('src/app/app.css', 'dist/app.css');
cpSync('src/offscreen/offscreen.html', 'dist/offscreen.html');
cpSync('src/permission/enable.html', 'dist/enable.html');
if (chromeClientId) {
  const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
  manifest.oauth2 = { client_id: chromeClientId, scopes: DRIVE_SCOPES };
  writeFileSync('dist/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
} else {
  cpSync('manifest.json', 'dist/manifest.json');
}
// The manifest's name and description are messages. Each folder here is also what lets the
// Web Store take a listing in that language.
cpSync('_locales', 'dist/_locales', { recursive: true });
const theme = 'node_modules/highlight.js/styles/github.css';
if (existsSync(theme)) cpSync(theme, 'dist/github.css');
// Code colours for the dark theme: highlight.js's own dark sheet, with every rule placed
// under the dark root so it does nothing while the app is light.
const darkTheme = 'node_modules/highlight.js/styles/github-dark.css';
if (existsSync(darkTheme)) writeFileSync('dist/github-dark.css', darkCodeTheme(readFileSync(darkTheme, 'utf8')));
else throw new Error(`Missing highlight.js dark theme: ${darkTheme}`);

// KaTeX stylesheet + web fonts must ship locally — a Chrome extension can't pull
// them from a CDN, and the math glyphs won't render without the bundled fonts.
const katexCss = 'node_modules/katex/dist/katex.min.css';
if (existsSync(katexCss)) cpSync(katexCss, 'dist/katex.css');
const katexFonts = 'node_modules/katex/dist/fonts';
// Ship only WOFF2 — every modern Chromium supports it, so the .ttf/.woff copies are
// dead weight (~800 KB). KaTeX's @font-face lists woff2 first, so the browser never
// requests the omitted fallbacks.
if (existsSync(katexFonts)) cpSync(katexFonts, 'dist/fonts', { recursive: true, filter: (src) => !/\.(ttf|woff)$/.test(src) });

// mammoth (DOCX import) ships as a separate OFFICIAL file, NOT bundled into app.js —
// keeps it a hash-matchable library for review and isolates its bluebird `new Function`
// from our minified business logic. app.html loads it (window.mammoth) before app.js.
const mammothBrowser = 'node_modules/mammoth/mammoth.browser.min.js';
if (existsSync(mammothBrowser)) cpSync(mammothBrowser, 'dist/mammoth.browser.min.js');

// PDF capture follows the same review-friendly vendor rule as Mammoth: copy the
// official minified browser artifact byte-for-byte instead of mixing it into
// app.js. The release audit verifies this exact copy before packaging.
const html2canvasBrowser = 'node_modules/html2canvas/dist/html2canvas.min.js';
if (existsSync(html2canvasBrowser)) cpSync(html2canvasBrowser, 'dist/html2canvas.min.js');
else throw new Error(`Missing html2canvas browser artifact: ${html2canvasBrowser}`);

// Mermaid diagrams follow the same rule, using Mermaid's official ES-module build: an
// entry point plus one chunk per diagram type, copied byte-for-byte into dist/mermaid/
// with their relative layout intact, so the entry's imports resolve. app.js imports it
// on first use (src/lib/mermaid-render.js), so a note with no diagram never parses it.
// Source maps stay behind: the release audit refuses them.
const mermaidDist = 'node_modules/mermaid/dist';
if (!existsSync(`${mermaidDist}/mermaid.esm.min.mjs`)) throw new Error(`Missing Mermaid ES-module build: ${mermaidDist}`);
cpSync(`${mermaidDist}/mermaid.esm.min.mjs`, 'dist/mermaid/mermaid.esm.min.mjs');
cpSync(`${mermaidDist}/chunks/mermaid.esm.min`, 'dist/mermaid/chunks/mermaid.esm.min', {
  recursive: true,
  filter: (src) => !src.endsWith('.map'),
});
// Mermaid's licence, and those of the code it bundles, must travel with the copy.
const mermaidNotices = thirdPartyNotices(process.cwd(), 'mermaid');
writeFileSync('dist/mermaid/THIRD_PARTY_NOTICES.txt', mermaidNotices.text);
console.log(`Mermaid notices -> dist/mermaid/THIRD_PARTY_NOTICES.txt (${mermaidNotices.count} packages)`);

console.log('Build complete -> dist/');
