import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  MUPDF_WASM, MUPDF_WASM_SHA256, PDFJS_WASM, PARAGRAPH_WASM, PARAGRAPH_WASM_SHA256,
  assertShippableSource, unexpectedReleasePaths, verifyVendoredMupdfWasm, verifyParagraphRuntime,
  RECOMPOSITION_WASM, RECOMPOSITION_WASM_SHA256, verifyRecompositionRuntime,
  LATEX_WASM, LATEX_MANIFEST_SHA256, verifyLatexRuntime,
  sourceReleasePathspec, archiveCommittedSource,
} from './package-release.mjs';
import { assertChromeLoaderExecuted, CHROME_TEST } from './assert-browser-pdf-executed.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8');

test('the exact BusyTeX asset profile is included without accepting arbitrary wasm',()=>{
  const proof=verifyLatexRuntime(root);
  assert.equal(proof.manifestSha256,LATEX_MANIFEST_SHA256);
  assert.equal(proof.files,7);
  assert.equal(proof.lua.files,3);assert.ok(proof.lua.bytes<500000);assert.equal(proof.lua.manifestSha256.length,64);
  assert.deepEqual(unexpectedReleasePaths([LATEX_WASM]),[]);
  assertShippableSource([LATEX_WASM],root);
  assert.throws(()=>assertShippableSource(['app/dist/latex-compiler-vendor/extra.wasm'],root),/Unexpected private/);
});

test('recomposition compiler, font assets and notices survive source packaging', () => {
  const proof = verifyRecompositionRuntime(root);
  assert.equal(proof.wasmSha256, RECOMPOSITION_WASM_SHA256);
  assert.equal(proof.fonts, 12);
  assert.deepEqual(unexpectedReleasePaths([RECOMPOSITION_WASM]), []);
  assertShippableSource([RECOMPOSITION_WASM], root);
  assert.throws(() => assertShippableSource(['app/dist/recomposition-vendor/arbitrary.wasm'], root), /Unexpected private/);
});

test('pinned MuPDF 1.28.1 wasm matches the vendor manifest and NOTICE', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'app/dist/browser-pdf-vendor/manifest.json'), 'utf8'));
  const bytes = readFileSync(join(root, MUPDF_WASM));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha256, MUPDF_WASM_SHA256);
  assert.equal(manifest.files['mupdf-wasm.wasm'].sha256, MUPDF_WASM_SHA256);
  assert.equal(manifest.version, '1.28.1');
  assert.deepEqual(verifyVendoredMupdfWasm(root), {
    version: '1.28.1', license: 'AGPL-3.0-or-later', sha256: MUPDF_WASM_SHA256, bytes: bytes.length,
  });
});

test('release paths allow only PDF.js wasm plus the one pinned MuPDF wasm', () => {
  const tracked = [...PDFJS_WASM, MUPDF_WASM, 'app/dist/index.html', 'experiments/selfplay_codex.py'];
  assert.deepEqual(unexpectedReleasePaths(tracked), []);
  assertShippableSource(tracked, root);
  for (const extra of [
    'app/dist/browser-pdf-vendor/other.wasm',
    'app/dist/private.wasm',
    'notes/sample.pdf',
    'app/dist/vendor/wasm/extra.wasm',
    'tmp/build.wasm',
  ]) {
    assert.throws(() => assertShippableSource([...tracked, extra], root), /Unexpected private\/binary paths/);
  }
});

test('a mismatched manifest, digest, or NOTICE is not allowlisted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'falsify-pack-'));
  try {
    const vendor = join(dir, 'app/dist/browser-pdf-vendor');
    mkdirSync(vendor, { recursive: true });
    writeFileSync(join(dir, 'LICENSE'), 'GNU AFFERO GENERAL PUBLIC LICENSE\n');
    const wasm = Buffer.from('not-the-pinned-runtime');
    writeFileSync(join(vendor, 'mupdf-wasm.wasm'), wasm);
    const notice = '# MuPDF.js 1.28.1\nAGPL mupdf-wasm.wasm\n';
    writeFileSync(join(vendor, 'NOTICE.md'), notice);
    const base = {
      schema: 'falsify.browser-pdf.vendor.v1', engine: 'mupdf.js', version: '1.28.1', license: 'AGPL-3.0-or-later',
      npm: 'https://www.npmjs.com/package/mupdf/v/1.28.1',
      source: 'https://github.com/ArtifexSoftware/mupdf/releases/tag/1.28.1',
      correspondingSource: 'https://cgit.ghostscript.com/mupdf.git/tag/?h=1.28.1',
      files: { 'mupdf-wasm.wasm': { sha256: MUPDF_WASM_SHA256, bytes: 10409826 } },
    };
    writeFileSync(join(vendor, 'manifest.json'), JSON.stringify(base));
    assert.throws(() => verifyVendoredMupdfWasm(dir), /pinned 1\.28\.1 manifest digest/);
    base.files['mupdf-wasm.wasm'] = { sha256: createHash('sha256').update(wasm).digest('hex'), bytes: wasm.length };
    writeFileSync(join(vendor, 'manifest.json'), JSON.stringify(base));
    assert.throws(() => verifyVendoredMupdfWasm(dir), /not the pinned 1\.28\.1/);
    base.version = '1.28.0';
    writeFileSync(join(vendor, 'manifest.json'), JSON.stringify(base));
    assert.throws(() => verifyVendoredMupdfWasm(dir), /1\.28\.1 AGPL-3\.0-or-later/);
    base.version = '1.28.1';
    base.license = 'MIT';
    writeFileSync(join(vendor, 'manifest.json'), JSON.stringify(base));
    assert.throws(() => verifyVendoredMupdfWasm(dir), /AGPL-3\.0-or-later/);
    base.license = 'AGPL-3.0-or-later';
    base.files['mupdf-wasm.wasm'] = { sha256: MUPDF_WASM_SHA256, bytes: 10409826 };
    writeFileSync(join(vendor, 'manifest.json'), JSON.stringify(base));
    writeFileSync(join(vendor, 'NOTICE.md'), '# MuPDF.js 1.28.1\nno license name\n');
    assert.throws(() => verifyVendoredMupdfWasm(dir), /NOTICE\.md/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only both exact paragraph runtime files with matching notices are shippable', () => {
  const result = verifyParagraphRuntime(root);
  assert.equal(result.wasmSha256, PARAGRAPH_WASM_SHA256);
  assert.equal(result.sourceBuildVerified, false);
  const vendorManifest = JSON.parse(readFileSync(join(root, 'app/dist/paragraph-vendor/manifest.json'), 'utf8'));
  const overlay = JSON.parse(readFileSync(join(root, 'app/src/paragraph-vendor/overlay.json'), 'utf8'));
  assert.equal(vendorManifest.sourceBuildVerified, false);
  assert.equal(vendorManifest.sourceModuleBase, '8f3bef68aa50364aec79fb19d07887dfed7addee');
  assert.deepEqual(vendorManifest.sourceModuleOverlay, overlay);
  assert.equal(createHash('sha256').update(readFileSync(join(root, 'app/src/paragraph-vendor', overlay.patch))).digest('hex'), overlay.patchSha256);
  assertShippableSource([...PARAGRAPH_WASM], root);
  assert.throws(() => assertShippableSource([PARAGRAPH_WASM[0]], root), /both source and shipped/);
  assert.throws(() => assertShippableSource([...PARAGRAPH_WASM, 'app/dist/paragraph-vendor/unknown.wasm'], root), /Unexpected private\/binary/);
});

test('this tree is shippable with the tracked MuPDF wasm and without other binaries', () => {
  const tracked = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.equal(tracked.includes(MUPDF_WASM), true);
  assert.equal(unexpectedReleasePaths(tracked).length, 0);
  verifyVendoredMupdfWasm(root);
});

test('only the pinned synthetic paragraph fixture is shippable', () => {
  const fixture = 'app/tests/fixtures/paragraph-audit-synthetic.pdf';
  assert.deepEqual(unexpectedReleasePaths([fixture]), []);
  assertShippableSource([fixture], root);
  const dir = mkdtempSync(join(tmpdir(), 'falsify-fixture-'));
  try {
    mkdirSync(join(dir, 'app/tests/fixtures'), {recursive: true});
    writeFileSync(join(dir, fixture), 'changed fixture');
    assert.throws(() => assertShippableSource([fixture], dir), /Synthetic paragraph fixture digest mismatch/);
    assert.throws(() => assertShippableSource(['app/tests/fixtures/another.pdf'], root), /Unexpected private/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('workflow_dispatch verifies feature branches and deploys only main', () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /push:\s*\n\s*branches:\s*\[main\]/);
  const deploy = workflow.slice(workflow.indexOf('\n  deploy:'));
  assert.match(deploy, /if:\s*github\.ref == 'refs\/heads\/main'/);
  assert.match(deploy, /needs:\s*\[verify, verify-windows-launcher, verify-macos-arm, verify-macos-intel\]/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf('\n  deploy:')), /if:\s*github\.ref == 'refs\/heads\/main'/);
  assert.equal((workflow.match(/actions\/deploy-pages@v4/g) || []).length, 1);
});

test('macOS jobs run portable connection tests and do not invent a handler-bundle pass', () => {
  assert.match(workflow, /verify-macos-arm:[\s\S]*runs-on:\s*macos-15\n/);
  assert.match(workflow, /Verify ARM64 runner\s*\n\s*run: test "\$\(uname -m\)" = arm64/);
  assert.match(workflow, /verify-macos-intel:[\s\S]*runs-on:\s*macos-15-intel\n/);
  assert.equal((workflow.match(/bash scripts\/test-posix-connection\.sh/g) || []).length, 2);
  assert.equal((workflow.match(/node-version:\s*'24'/g) || []).length, 4);
  assert.equal((workflow.match(/python-version:\s*'3\.12'/g) || []).length, 4);
  assert.match(workflow, /shell:\s*pwsh/);
  assert.match(workflow, /shell:\s*powershell/);
  assert.match(workflow, /Windows PowerShell 5\.1/);
  assert.equal((workflow.match(/bash scripts\/test-macos-handler\.sh/g) || []).length, 2);
  assert.doesNotMatch(workflow, /handler bundle passed|bundle test: PASS/i);
});

test('MuPDF browser CI installs dependencies before the test and rejects a skip', () => {
  const mupdf = workflow.slice(workflow.indexOf('Browser PDF MuPDF contracts'));
  const npmCi = workflow.indexOf('npm ci --ignore-scripts');
  assert.ok(npmCi >= 0 && npmCi < workflow.indexOf('run: npm test'));
  assert.ok(npmCi < workflow.indexOf('tests/browser-pdf.spec.mjs'));
  assert.match(workflow, /playwright install (?:--with-deps )?chromium\b/);
  assert.match(workflow, /Isolated visual workflow browser dependencies\s*\n\s*timeout-minutes: 5/);
  assert.match(mupdf, /FALSIFY_CHROME_EXECUTABLE/);
  assert.match(mupdf, /assert-browser-pdf-executed\.mjs/);
  assert.throws(() => assertChromeLoaderExecuted(`ok 1 - ${CHROME_TEST} # SKIP playwright is not installed\n`), /skip is not a pass/);
  assert.throws(() => assertChromeLoaderExecuted('ok 1 - something else\n'), /did not run/);
  assert.equal(assertChromeLoaderExecuted(`ok 4 - ${CHROME_TEST}\n`), 1);
  assert.throws(() => assertChromeLoaderExecuted(`not ok 4 - ${CHROME_TEST}\n`), /failed/);
});


test('Pages deploys the verified dist and requires the produced ZIP acceptance', () => {
  const deploy = workflow.slice(workflow.indexOf('\n  deploy:'));
  const verify = workflow.slice(0, workflow.indexOf('  verify-windows-launcher:'));
  const artifactName = 'verified-app-dist-${{ github.run_attempt }}';
  assert.ok(verify.includes('pages_artifact: ' + artifactName));
  assert.ok(verify.includes('name: ' + artifactName));
  assert.match(verify, /test_packaged_harness\.py[\s\S]*actions\/upload-pages-artifact@v3[\s\S]*path: app\/dist/);
  assert.match(deploy, /artifact_name: \$\{\{ needs\.verify\.outputs\.pages_artifact \}\}/);
  assert.doesNotMatch(deploy, /actions\/(?:checkout|upload-pages-artifact)/);
  assert.match(workflow, /git worktree add --detach [^\n]+\$GITHUB_SHA/);
  assert.match(workflow, /FALSIFY_RELEASE_ZIP=[^\n]+test_packaged_harness\.py/);
  assert.match(readFileSync(join(root, 'scripts/test-macos-native.sh'), 'utf8'), /FALSIFY_RELEASE_ZIP=[^\n]+test_packaged_harness\.py/);
});

test('test discovery rejects an unregistered spec', () => {
  const dir = mkdtempSync(join(tmpdir(), 'falsify-discovery-'));
  try {
    mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'tests'));
    const runner = readFileSync(join(root, 'app/scripts/test.mjs'));
    writeFileSync(join(dir, 'scripts/test.mjs'), runner);
    for (const name of readdirSync(join(root, 'app/tests'))) {
      if (/\.(?:spec|test)\.(?:mjs|cjs)$/.test(name)) writeFileSync(join(dir, 'tests', name), '');
    }
    execFileSync(process.execPath, [join(dir, 'scripts/test.mjs'), '--check-registration']);
    writeFileSync(join(dir, 'tests/unregistered.spec.mjs'), '');
    assert.throws(() => execFileSync(process.execPath, [join(dir, 'scripts/test.mjs'), '--check-registration'], {stdio: 'pipe'}), /Test registration mismatch/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

function zipNames(file) {
  const data = readFileSync(file);
  const eocd = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('ZIP end record missing');
  const count = data.readUInt16LE(eocd + 8);
  if (count === 0xffff) throw new Error('ZIP64 listing is not used for this fixture');
  let offset = data.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i += 1) {
    if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP central header missing');
    const nameLen = data.readUInt16LE(offset + 28);
    const extraLen = data.readUInt16LE(offset + 30);
    const commentLen = data.readUInt16LE(offset + 32);
    names.push(data.subarray(offset + 46, offset + 46 + nameLen).toString('utf8'));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test('source release ZIP archives the committed tree', () => {
  assert.deepEqual(sourceReleasePathspec(), ['.']);
  const dir = mkdtempSync(join(tmpdir(), 'falsify-source-pack-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', windowsHide: true});
    git('init', '-b', 'main');
    mkdirSync(join(dir, 'app/dist'), {recursive: true});
    writeFileSync(join(dir, 'README'), 'keep\n');
    writeFileSync(join(dir, 'app/dist/index.html'), '<html>default</html>\n');
    git('add', '.');
    git('-c', 'user.name=source-pack', '-c', 'user.email=source-pack@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
    const archive = join(dir, 'release.zip');
    archiveCommittedSource(dir, git('rev-parse', 'HEAD').trim(), archive, '0.0.0-test');
    const names = zipNames(archive);
    assert.equal(names.some(name => name.endsWith('README')), true);
    assert.equal(names.some(name => name.endsWith('app/dist/index.html')), true);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('workbench.html versions blind-pdf.js by the modules it loads at run time', () => {
  const dist = name => readFileSync(join(root, 'app/dist', name), 'utf8');
  const hash = createHash('sha256');
  for (const name of ['blind-pdf.js', 'blind-pdf-worker.mjs', 'blind-pdf.mjs']) hash.update(dist(name));
  const version = dist('workbench.html').match(/<script src="blind-pdf\.js\?v=([0-9a-f]{12})" defer>/);
  assert.ok(version, 'workbench.html loads blind-pdf.js with a 12-hex version');
  assert.equal(version[1], hash.digest('hex').slice(0, 12));
});
