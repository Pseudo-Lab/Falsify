// Assemble the standalone workbench page: its shell, the assets it loads, and the two engine mounts.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const path = name => fileURLToPath(new URL(name, import.meta.url));
const read = name => readFileSync(path(name), 'utf8');
const paperApi = 'https://falsify-w8-papers.ai-gongbu.workers.dev';
const teamApi = 'https://falsify-cloud-api-staging.ai-gongbu.workers.dev';
const shell = read('workbench-shell.html')
  .replace('{{PAPER_SEARCH_API}}', paperApi)
  .replace('{{TEAM_API}}', teamApi);
const index = read('../app/dist/index.html');
const csp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' https://falsify-cloud-api.ai-gongbu.workers.dev " + paperApi + ' ' + teamApi + "; object-src 'none'; base-uri 'none'; form-action 'none'";
const styleFiles = ['styles.css', 'document-red.css', 'experiment-ledger.css', 'hosted-ai.css', 'paper-workspace.css', 'external-blue-ui.css', 'blue-defect-sensor.css', 'event-theme.css', 'booth.css', 'booth-recipe.css', 'booth-myai.css', 'booth-pageedit.css', 'blue-paper-reader.css', 'w8-workbench.css', 'w8-doe.css'];
const scriptFiles = [
  // Paper engine
  'cloud-config', 'document-import', 'document-preview', 'paper-edits', 'blue-defect-sensor-core', 'external-proposals', 'blind-pdf', 'external-red', 'paper-anchors', 'external-exchange', 'browser-pdf', 'paragraph-pdf', 'paper-workspace', 'prompt-instructions',
  // Workbench and booth UI
  'booth-edits', 'w8-search', 'booth-recipe', 'booth-myai', 'booth-pageedit', 'w8-paper', 'w8-paper-links', 'w8-matcher', 'w8-blue', 'w8-csv', 'w8-red-key', 'w8-team', 'w8-paper-sync', 'w8-library', 'w8-history', 'w8-grading', 'blue-paper-reader', 'w8-doe-core', 'w8-doe-analytics', 'w8-doe-analytics-ui', 'w8-doe-ui', 'w8-workbench'
];
// A script's version also covers the modules it loads at run time.
const dependencies = {
  'blind-pdf': ['blind-pdf-worker.mjs', 'blind-pdf.mjs'],
  'browser-pdf': ['browser-pdf-worker.mjs', 'browser-pdf.mjs'],
  'paragraph-pdf': ['paragraph-pdf-worker.mjs', 'paragraph-pdf.mjs']
};
function assetUrl(file, dependencies = []) {
  const hash = createHash('sha256');
  for (const name of [file, ...dependencies]) hash.update(read('../app/dist/' + name));
  return file + '?v=' + hash.digest('hex').slice(0, 12);
}
// index.html stays the single source of the page metadata and the paper workspace markup.
function fromIndex(pattern, what) {
  const found = index.match(pattern) || [];
  if (found.length !== 1) throw new Error('index.html must contain exactly one ' + what + ', found ' + found.length);
  return found[0];
}
const head = [
  fromIndex(/^ *<meta charset=[^\n]*/gm, 'charset meta'),
  fromIndex(/^ *<meta name="viewport"[^\n]*/gm, 'viewport meta'),
  fromIndex(/^ *<meta name="description"[^\n]*/gm, 'description meta'),
  '  <meta http-equiv="Content-Security-Policy" content="' + csp + '">',
  fromIndex(/^ *<title>[^\n]*/gm, 'title'),
  fromIndex(/^ *<link rel="icon"[^\n]*/gm, 'icon link'),
  '  <meta name="color-scheme" content="only light">',
  ...styleFiles.map(name => '  <link rel="stylesheet" href="' + assetUrl(name) + '">'),
  ...scriptFiles.map(name => '  <script src="' + assetUrl(name + '.js', dependencies[name]) + '" defer></script>')
].join('\n');
// paper-workspace.js refuses to start without these two mounts.
const mounts = [
  fromIndex(/<input type="file" id="paper-file"[^>]*>/g, '#paper-file input'),
  fromIndex(/^( *)<section id="paper-workspace"[\s\S]*?\n\1<\/section>/gm, '#paper-workspace section')
].join('\n');
const html = '<!doctype html>\n<html lang="ko" data-w8-workbench>\n<head>\n' + head + '\n</head>\n<body>\n' + shell
  + '\n<div hidden id="w8-engine-mounts">\n' + mounts + '\n</div>\n</body>\n</html>\n';
const output = '../app/dist/workbench.html';
if (process.argv.includes('--check')) {
  if (read(output) !== html) throw new Error('Regenerate the workbench with node scripts/build-workbench-page.mjs');
} else {
  writeFileSync(path(output), html);
}
