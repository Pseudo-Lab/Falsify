import {PdfEngine} from './paragraph-vendor/engine/core.js';
import {hex} from './paragraph-pdf-crypto.mjs';
import overlay from './paragraph-vendor/overlay.json' with {type: 'json'};

export const RUNTIME = Object.freeze({
  engine: 'BentoPDF/PDFium', license: 'AGPL-3.0-only',
  bentopdfCommit: '3a5f146d1b89d54dc7ca576aa6797c8bd3e42b97',
  engineCommit: '813903c93c758dfb8df46dbd34ace3b7f7a8538b',
  moduleCommit: 'cd4ba2cdd68ae7e51198f615bd4ac6130206b162',
  moduleOverlayCommit: overlay.commit,
  jsSha256: 'cbef240d8893fd9624c08eadbb1ffb405a583c96878d6a14d11d8e9816c0832b',
  wasmSha256: '4345d87aabe33929afd914931fffc12794a42decd1dbdb24eb5de22397dff889',
  sourceBuildVerified: false, trust: 'locally-supplied-hash-verified-artifacts',
});

export async function hexAsync(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const buf = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf), x => x.toString(16).padStart(2, '0')).join('');
  }
  return hex(bytes);
}

let runtime;
export async function loadRuntime() {
  if (!runtime) runtime = initialize().catch(error => { runtime = null; throw error; });
  return runtime;
}

async function initialize() {
  // Only fixed same-origin runtime resources are fetched. PDF bytes never leave
  // the worker. Hash the glue before importing it, and WASM before instantiation.
  const asset = name => {
    const url = new URL('./paragraph-vendor/' + name, import.meta.url);
    url.searchParams.set('sha256', name.endsWith('.wasm') ? RUNTIME.wasmSha256 : RUNTIME.jsSha256);
    return url;
  };
  const fetchBytes = async name => {
    const response = await fetch(asset(name), {credentials: 'same-origin'});
    if (!response.ok) throw new Error('Paragraph runtime resource unavailable: ' + name);
    return new Uint8Array(await response.arrayBuffer());
  };
  const [js, wasm] = await Promise.all([fetchBytes('editcore.js'), fetchBytes('editcore.wasm')]);
  const [jsDigest, wasmDigest] = await Promise.all([hexAsync(js), hexAsync(wasm)]);
  if (jsDigest !== RUNTIME.jsSha256 || wasmDigest !== RUNTIME.wasmSha256) {
    throw Object.assign(new Error('Paragraph runtime digest mismatch'), {code: 'runtime-hash-mismatch'});
  }
  const compiled = await WebAssembly.compile(wasm);
  const {default: createModule} = await import(/* @vite-ignore */ asset('editcore.js').href);
  const freeModules = [];
  const createSlot = async () => {
    let aborted = false;
    // editcore.js has no async failure path for instantiateWasm; reject here so a failed instantiation cannot hang.
    const M = await new Promise((resolve, reject) => {
      createModule({onAbort() { aborted = true; }, instantiateWasm(info, receive) {
        WebAssembly.instantiate(compiled, info).then(instance => receive(instance, compiled), reject);
        return {};
      }, print() {}, printErr() {}}).then(resolve, reject);
    });
    const cfg = M._malloc(48);
    M.HEAPU8.fill(0, cfg, cfg + 48);
    M.HEAPU32[cfg >> 2] = 2;
    M._FPDF_InitLibraryWithConfig(cfg);
    M._free(cfg);
    return {M, isAborted: () => aborted};
  };
  const engineFactory = async (bytes, fontSnapshot = null) => {
    const slot = freeModules.pop() || await createSlot();
    const engine = wrapPooledEngine(new PdfEngine(slot.M, fontSnapshot), slot, freeModules);
    try { if (bytes) engine.open(new Uint8Array(bytes)); }
    catch (error) { engine.close(); throw error; }
    return engine;
  };
  return {engineFactory, info: RUNTIME};
}

// Up to two idle WASM modules are reused. Each engine is a fresh PdfEngine, and its
// module returns to the pool only after a clean close with its per-engine allocations freed.
export function wrapPooledEngine(engine, slot, freeModules) {
  const {M} = slot, origOpen = engine.open.bind(engine), origClose = engine.close.bind(engine);
  let inOpen = false, released = false, poisoned = false;
  engine.open = (...args) => {
    inOpen = true;
    try { return origOpen(...args); }
    catch (error) { poisoned = true; throw error; }
    finally { inOpen = false; }
  };
  engine.close = () => {
    // PdfEngine.open() closes the previous document itself; that close keeps the module.
    if (!inOpen && released) return;
    let closeErr;
    try { origClose(); } catch (err) { poisoned = true; closeErr = err; }
    if (!inOpen) {
      released = true;
      if (!slot.isAborted()) {
        try {
          if (engine._providerPtr) { M.removeFunction(engine._providerPtr); engine._providerPtr = 0; }
          if (engine._boundsScratch) { M._free(engine._boundsScratch); engine._boundsScratch = 0; }
        } catch { poisoned = true; }
        if (!poisoned && freeModules.length < 2) freeModules.push(slot);
      }
    }
    if (closeErr) throw closeErr;
  };
  return engine;
}
