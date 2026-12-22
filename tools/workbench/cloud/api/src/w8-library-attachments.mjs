// Authenticated W8 team library PDF attachments (GET /v1/w8/paper-attachments).
// Lists and streams only PDFs attached directly to the configured Confluence library root
// page (same configuration as w8-paper-sync.mjs). Reuses caller's sealed Confluence OAuth
// session, existing API scopes, and confluenceInternal.downloadAttachment redirect controls.
import {
  SITE_URL,
  SPACE_KEY,
  MAX_ARCHIVE_BYTES,
  GatewayError,
  confluenceInternal,
} from './confluence.mjs';
import { paperSyncConfig } from './w8-paper-sync.mjs';
import { AiError, atlassianOwner } from './ai-identity.mjs';
import { gradeRuntime } from './ai-runtime-client.mjs';

const CURSOR_PURPOSE = 'falsify.w8-library-attachments.cursor.v1';
const PROMPT_CURSOR_PURPOSE = 'falsify.w8-blue-prompts.cursor.v1';
const ATTACHMENT_ID = /^(?:att)?([0-9]{1,20})$/;
const UPSTREAM_CURSOR = /^[A-Za-z0-9_=-]{1,512}$/;
const CLIENT_CURSOR = /^[A-Za-z0-9_-]{1,2048}$/;
const UNSAFE_SINGLELINE = /[\u0000-\u001f\u007f]/;
const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
const PROMPT_MEDIA_TYPES = new Set(['text/plain', 'text/markdown']);
const PROMPT_EXTENSION = /\.(?:txt|md)$/i;
const MAX_SEALED = 8192;
const MAX_TITLE_CHARS = 500;
const PAGE_LIMIT = 25;
export const MAX_BLUE_PROMPT_BYTES = 64 * 1024;
const ANSWER_KEY_TITLE = /^answer-key-[A-Za-z0-9_-]+\.json$/i;
const FILE_HASH_RE = /^[0-9a-f]{64}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ANSWER_KEY_BYTES = 512 * 1024;
const MAX_ANSWER_KEY_PAGES = 4;
const ANSWER_KEY_CONCURRENCY = 5;
const ANSWER_KEY_COMMENT = /^sha256:([0-9a-f]{64})$/;
const MAX_GRADE_BODY_BYTES = 256 * 1024;
const GRADE_OWNER_ID = 'w8:grade';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const fail = (status, code, headers = {}, extra = null) => {
  throw new GatewayError(status, code, headers, extra);
};

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    },
  });
}

function base64ToBytes(text) {
  if (typeof text !== 'string' || !text || text.length > MAX_SEALED) return null;
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pad)) return null;
  const raw = atob(pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function openSealed(key, purpose, token) {
  if (typeof token !== 'string' || token.length < 24 || token.length > MAX_SEALED) return null;
  const bytes = base64ToBytes(token);
  if (!bytes || bytes.length < 29) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encoder.encode(purpose) },
      key,
      bytes.slice(12),
    );
    const parsed = JSON.parse(decoder.decode(new Uint8Array(plain)));
    return parsed && typeof parsed === 'object' && parsed.purpose === purpose ? parsed : null;
  } catch {
    return null;
  }
}

function baseMediaType(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().split(';')[0].trim() : '';
}

function hasPdfMagic(bytes) {
  if (!bytes || bytes.byteLength < PDF_MAGIC.length) return false;
  for (let i = 0; i < PDF_MAGIC.length; i++) {
    if (bytes[i] !== PDF_MAGIC[i]) return false;
  }
  return true;
}

function validTitle(title) {
  if (typeof title !== 'string') return null;
  const trimmed = title.trim();
  if (!trimmed || trimmed.length > MAX_TITLE_CHARS || UNSAFE_SINGLELINE.test(trimmed)) return null;
  return trimmed;
}

export function parseAttachmentId(raw) {
  if (typeof raw !== 'string') fail(400, 'invalid_request');
  const match = ATTACHMENT_ID.exec(raw);
  if (!match) fail(400, 'invalid_request');
  return {
    raw,
    digits: match[1],
    v2Id: `att${match[1]}`,
    hasPrefix: raw.startsWith('att'),
  };
}

function alternateAttachmentId(id) {
  return id.startsWith('att') ? id.slice(3) : `att${id}`;
}

function sameAttachmentDigits(metaId, expectedDigits) {
  const text = typeof metaId === 'string' || typeof metaId === 'number' ? String(metaId) : '';
  const match = ATTACHMENT_ID.exec(text);
  return match !== null && match[1] === expectedDigits;
}

export const MAX_LIBRARY_PDF_BYTES = 16 * 1024 * 1024;

function resolveMaxPdfBytes(env) {
  let limit = MAX_LIBRARY_PDF_BYTES;
  for (const raw of [env?.W8_PDF_LINK_MAX_BYTES, env?.AI_MAX_UPLOAD_BYTES]) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0 && n < limit) limit = n;
  }
  return limit;
}

function parseQueryParams(url) {
  const params = url.searchParams;
  for (const key of params.keys()) {
    if (key !== 'cursor' && key !== 'attachmentId') fail(400, 'invalid_request');
  }
  const cursors = params.getAll('cursor');
  const ids = params.getAll('attachmentId');
  if (cursors.length > 1 || ids.length > 1 || (cursors.length && ids.length)) {
    fail(400, 'invalid_request');
  }
  if (ids.length === 1) return { mode: 'download', attachmentId: ids[0] };
  return { mode: 'list', cursor: cursors.length === 1 ? cursors[0] : null };
}

async function openListCursor(cursor, key, cloudId, parentPageId, purpose = CURSOR_PURPOSE) {
  if (cursor === null) return null;
  if (!CLIENT_CURSOR.test(cursor)) fail(400, 'invalid_cursor');
  const opened = await openSealed(key, purpose, cursor);
  const valid = opened &&
    opened.cloudId === cloudId &&
    opened.parent === parentPageId &&
    typeof opened.cursor === 'string' &&
    UPSTREAM_CURSOR.test(opened.cursor);
  if (!valid) fail(400, 'invalid_cursor');
  return opened.cursor;
}

function cursorFromNext(next, cloudId, parentPageId) {
  if (!next) return null;
  if (typeof next !== 'string' || next.startsWith('//')) fail(502, 'upstream_invalid');
  let parsed;
  try { parsed = new URL(next, 'https://api.atlassian.com'); } catch { fail(502, 'upstream_invalid'); }
  const v2Path = `/wiki/api/v2/pages/${parentPageId}/attachments`;
  const cloudPath = `/ex/confluence/${cloudId}${v2Path}`;
  const pathOk = parsed.pathname === cloudPath || parsed.pathname === v2Path;
  if (parsed.origin !== 'https://api.atlassian.com' || parsed.username || parsed.password || !pathOk) {
    fail(502, 'upstream_invalid');
  }
  const cursor = parsed.searchParams.get('cursor');
  if (!cursor) return null;
  if (!UPSTREAM_CURSOR.test(cursor)) fail(502, 'upstream_invalid');
  return cursor;
}

function rootPageUrl(page, parentPageId) {
  return confluenceInternal.webUrl(page) || `${SITE_URL}/wiki/spaces/${SPACE_KEY}/pages/${parentPageId}`;
}

function isDirectRootContainer(item, parentPageId, strictPageId) {
  if (item.blogPostId || item.customContentId) return false;
  if (item.pageId === undefined || item.pageId === null) return !strictPageId;
  return String(item.pageId) === parentPageId;
}

function listAttachmentEntry(item, parentPageId, pageUrl) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id) : '';
  if (!ATTACHMENT_ID.test(id)) return null;
  if (item.status !== undefined && item.status !== 'current') return null;
  if (!isDirectRootContainer(item, parentPageId, false)) return null;
  if (baseMediaType(item.mediaType) !== 'application/pdf') return null;
  const title = validTitle(item.title);
  return title ? { attachmentId: id, pageId: parentPageId, title, pageUrl } : null;
}

function promptDisplayLabel(title) {
  return title.replace(PROMPT_EXTENSION, '').trim() || title;
}

function listPromptEntry(item, parentPageId, pageUrl) {
  if (!item || typeof item !== 'object') return null;
  const id = typeof item.id === 'string' || typeof item.id === 'number' ? String(item.id) : '';
  if (!ATTACHMENT_ID.test(id)) return null;
  if (item.status !== undefined && item.status !== 'current') return null;
  if (!isDirectRootContainer(item, parentPageId, false)) return null;
  if (!PROMPT_MEDIA_TYPES.has(baseMediaType(item.mediaType))) return null;
  const title = validTitle(item.title);
  if (!title || !PROMPT_EXTENSION.test(title)) return null;
  return { attachmentId: id, pageId: parentPageId, title, label: promptDisplayLabel(title), pageUrl };
}

async function listRootAttachmentsByMedia(ctx, session, cfg, key, cursor, spec) {
  const upstreamCursor = await openListCursor(cursor, key, session.cloudId, cfg.parentPageId, spec.purpose);
  const rootPage = await confluenceInternal.confine(ctx.fetchImpl, session.accessToken, session.cloudId, cfg.parentPageId);
  const base = confluenceInternal.cloudBase(session.cloudId);
  const query = `limit=${PAGE_LIMIT}&status=current&mediaType=${encodeURIComponent(spec.mediaType)}` +
    (upstreamCursor ? `&cursor=${encodeURIComponent(upstreamCursor)}` : '');
  const response = await confluenceInternal.callUpstream(
    ctx.fetchImpl,
    `${base}/wiki/api/v2/pages/${cfg.parentPageId}/attachments?${query}`,
    { headers: confluenceInternal.authHeaders(session.accessToken) },
  );
  if (response.status === 404) fail(403, 'parent_not_allowed');
  const payload = await confluenceInternal.readUpstreamJson(response);
  const results = Array.isArray(payload?.results) ? payload.results : null;
  if (!results || results.length > PAGE_LIMIT) fail(502, 'upstream_invalid');
  const pageUrl = rootPageUrl(rootPage, cfg.parentPageId);
  const items = results.map(item => spec.mapEntry(item, cfg.parentPageId, pageUrl)).filter(Boolean);
  const nextRaw = cursorFromNext(payload?._links?.next, session.cloudId, cfg.parentPageId);
  const nextCursor = nextRaw
    ? await confluenceInternal.seal(key, spec.purpose, {
      purpose: spec.purpose,
      cloudId: session.cloudId,
      parent: cfg.parentPageId,
      cursor: nextRaw,
    })
    : null;
  if (nextCursor && !CLIENT_CURSOR.test(nextCursor)) fail(502, 'upstream_invalid');
  return json(200, { items, nextCursor });
}

function listLibraryAttachments(ctx, session, cfg, key, cursor) {
  return listRootAttachmentsByMedia(ctx, session, cfg, key, cursor, {
    purpose: CURSOR_PURPOSE,
    mediaType: 'application/pdf',
    mapEntry: listAttachmentEntry,
  });
}

function listBluePrompts(ctx, session, cfg, key, cursor) {
  return listRootAttachmentsByMedia(ctx, session, cfg, key, cursor, {
    purpose: PROMPT_CURSOR_PURPOSE,
    mediaType: 'text/plain',
    mapEntry: listPromptEntry,
  });
}

async function fetchAttachmentMetadataOnce(ctx, base, token, id) {
  const response = await confluenceInternal.callUpstream(
    ctx.fetchImpl,
    `${base}/wiki/api/v2/attachments/${encodeURIComponent(id)}`,
    { headers: confluenceInternal.authHeaders(token) },
  );
  if (response.status === 401 || response.status === 403) fail(403, 'permission_denied');
  if (response.status === 400 || response.status === 404) return { status: response.status, meta: null };
  const meta = await confluenceInternal.readUpstreamJson(response);
  return { status: response.status, meta };
}

async function fetchAttachmentMetadata(ctx, base, session, parsedId) {
  const primary = await fetchAttachmentMetadataOnce(ctx, base, session.accessToken, parsedId.v2Id);
  if (primary.meta) return primary.meta;
  const allowFallback = primary.status === 400 || (!parsedId.hasPrefix && primary.status === 404);
  if (allowFallback) {
    const secondary = await fetchAttachmentMetadataOnce(ctx, base, session.accessToken, parsedId.digits);
    if (secondary.meta) return secondary.meta;
  }
  fail(404, 'not_found');
}

function assertAttachmentSize(meta, maxBytes) {
  if (meta.fileSize === undefined || meta.fileSize === null) return;
  const size = Number(meta.fileSize);
  if (!Number.isSafeInteger(size) || size < 0) fail(502, 'upstream_invalid');
  if (size > maxBytes) fail(413, 'payload_too_large');
}

function assertRootPdfMetadata(meta, parsedId, parentPageId, maxBytes) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) fail(502, 'upstream_invalid');
  if (!sameAttachmentDigits(meta.id, parsedId.digits)) fail(502, 'upstream_invalid');
  if (meta.status !== undefined && meta.status !== 'current') fail(404, 'not_found');
  if (!isDirectRootContainer(meta, parentPageId, true)) fail(404, 'not_found');
  if (baseMediaType(meta.mediaType) !== 'application/pdf') fail(404, 'not_found');
  assertAttachmentSize(meta, maxBytes);
  return String(meta.id);
}

function assertRootPromptMetadata(meta, parsedId, parentPageId) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) fail(502, 'upstream_invalid');
  if (!sameAttachmentDigits(meta.id, parsedId.digits)) fail(502, 'upstream_invalid');
  if (meta.status !== undefined && meta.status !== 'current') fail(404, 'not_found');
  if (!isDirectRootContainer(meta, parentPageId, true)) fail(404, 'not_found');
  if (!PROMPT_MEDIA_TYPES.has(baseMediaType(meta.mediaType))) fail(404, 'not_found');
  const title = validTitle(meta.title);
  if (!title || !PROMPT_EXTENSION.test(title)) fail(404, 'not_found');
  assertAttachmentSize(meta, MAX_BLUE_PROMPT_BYTES);
  return { id: String(meta.id), title };
}

function downloadAttachmentOnce(ctx, base, session, pageId, attId, maxBytes) {
  const startUrl = `${base}/wiki/rest/api/content/${pageId}/child/attachment/${attId}/download`;
  return confluenceInternal.downloadAttachment(
    ctx.fetchImpl,
    startUrl,
    session.accessToken,
    session.cloudId,
    pageId,
    attId,
    false,
    maxBytes,
  );
}

async function downloadAttachmentBytes(ctx, base, session, pageId, metaId, maxBytes) {
  let dl = await downloadAttachmentOnce(ctx, base, session, pageId, metaId, maxBytes);
  if (dl.status === 400 || dl.status === 404) {
    dl = await downloadAttachmentOnce(ctx, base, session, pageId, alternateAttachmentId(metaId), maxBytes);
  }
  if (dl.status === 401 || dl.status === 403) fail(403, 'permission_denied');
  if (dl.status === 404) fail(404, 'not_found');
  if (dl.status < 200 || dl.status >= 300) fail(502, 'upstream_unavailable');
  return new Uint8Array(await dl.arrayBuffer());
}

async function downloadPdfBytes(ctx, base, session, pageId, metaId, maxBytes) {
  const bytes = await downloadAttachmentBytes(ctx, base, session, pageId, metaId, maxBytes);
  if (!hasPdfMagic(bytes)) fail(502, 'upstream_invalid');
  return bytes;
}

function decodePromptText(bytes) {
  if (hasPdfMagic(bytes)) fail(502, 'upstream_invalid');
  let raw;
  try { raw = decoder.decode(bytes); } catch { fail(502, 'upstream_invalid'); }
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text || text.includes('\u0000') || text.includes('%PDF-')) fail(502, 'upstream_invalid');
  return text;
}

function pdfBinaryResponse(bytes) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': 'inline; filename="paper.pdf"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

async function downloadLibraryAttachment(ctx, session, cfg, rawAttachmentId) {
  const parsedId = parseAttachmentId(rawAttachmentId);
  const maxBytes = resolveMaxPdfBytes(ctx.env);
  await confluenceInternal.confine(ctx.fetchImpl, session.accessToken, session.cloudId, cfg.parentPageId);
  const base = confluenceInternal.cloudBase(session.cloudId);
  const meta = await fetchAttachmentMetadata(ctx, base, session, parsedId);
  const verifiedId = assertRootPdfMetadata(meta, parsedId, cfg.parentPageId, maxBytes);
  const bytes = await downloadPdfBytes(ctx, base, session, cfg.parentPageId, verifiedId, maxBytes);
  return pdfBinaryResponse(bytes);
}

async function downloadBluePrompt(ctx, session, cfg, rawAttachmentId) {
  const parsedId = parseAttachmentId(rawAttachmentId);
  await confluenceInternal.confine(ctx.fetchImpl, session.accessToken, session.cloudId, cfg.parentPageId);
  const base = confluenceInternal.cloudBase(session.cloudId);
  const meta = await fetchAttachmentMetadata(ctx, base, session, parsedId);
  const verified = assertRootPromptMetadata(meta, parsedId, cfg.parentPageId);
  const bytes = await downloadAttachmentBytes(ctx, base, session, cfg.parentPageId, verified.id, MAX_BLUE_PROMPT_BYTES);
  const text = decodePromptText(bytes);
  return json(200, {
    attachmentId: verified.id,
    title: verified.title,
    label: promptDisplayLabel(verified.title),
    text,
  }, {
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Referrer-Policy': 'no-referrer',
  });
}

async function requireAttachmentsContext(ctx, session, withQuery = true) {
  if (!session || typeof session.accessToken !== 'string' || typeof session.cloudId !== 'string') {
    fail(401, 'unauthorized');
  }
  const cfg = paperSyncConfig(ctx.env);
  const key = await confluenceInternal.aesKey(ctx.env);
  if (!cfg.configured || !key) fail(503, 'not_configured');
  return { cfg, key, query: withQuery ? parseQueryParams(ctx.url) : null };
}

function isAnswerKeyAttachment(entry, parentPageId, wanted) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.status !== undefined && entry.status !== 'current') return false;
  if (!isDirectRootContainer(entry, parentPageId, false)) return false;
  if (baseMediaType(entry.mediaType) !== 'application/json') return false;
  return typeof entry.title === 'string' && ANSWER_KEY_TITLE.test(entry.title) &&
    typeof entry.comment === 'string' && entry.comment.trim().toLowerCase() === wanted;
}

function isValidAnswerKey(parsed, fileHash) {
  return Boolean(parsed && typeof parsed === 'object' &&
    parsed.schema === 'falsify.red-gold-ledger.v1' &&
    String(parsed.paper?.fileHash || '').toLowerCase() === fileHash &&
    typeof parsed.week === 'string' &&
    Array.isArray(parsed.defects) && (parsed.defects.length > 0 || parsed.cleanControl === true));
}

async function readAnswerKeyPage(ctx, session, base, parentPageId, cursor) {
  const response = await confluenceInternal.callUpstream(
    ctx.fetchImpl,
    `${base}/wiki/api/v2/pages/${parentPageId}/attachments?limit=${PAGE_LIMIT}&status=current&mediaType=application%2Fjson` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
    { headers: confluenceInternal.authHeaders(session.accessToken) },
  );
  if (response.status === 404) fail(403, 'parent_not_allowed');
  const payload = await confluenceInternal.readUpstreamJson(response);
  if (!Array.isArray(payload?.results)) fail(502, 'upstream_invalid');
  return { results: payload.results, cursor: cursorFromNext(payload?._links?.next, session.cloudId, parentPageId) };
}

async function loadVerifiedAnswerKey(ctx, base, session, parentPageId, item, fileHash) {
  assertAttachmentSize(item, MAX_ANSWER_KEY_BYTES);
  const bytes = await downloadAttachmentBytes(ctx, base, session, parentPageId, String(item.id), MAX_ANSWER_KEY_BYTES);
  let parsed;
  try { parsed = JSON.parse(decoder.decode(bytes)); } catch { return null; }
  return isValidAnswerKey(parsed, fileHash) ? parsed : null;
}

// A published answer key is a JSON attachment on the library root whose comment is
// "sha256:<paper file hash>". Returns the parsed ledger, or null when none is published.
async function findPublishedAnswerKey(ctx, session, cfg, fileHash) {
  await confluenceInternal.confine(ctx.fetchImpl, session.accessToken, session.cloudId, cfg.parentPageId);
  const base = confluenceInternal.cloudBase(session.cloudId);
  const wanted = `sha256:${fileHash}`;
  let item;
  let cursor = null;
  for (let page = 0; page < MAX_ANSWER_KEY_PAGES; page++) {
    const listed = await readAnswerKeyPage(ctx, session, base, cfg.parentPageId, cursor);
    item = listed.results.find(entry => isAnswerKeyAttachment(entry, cfg.parentPageId, wanted));
    cursor = listed.cursor;
    if (item || !cursor) break;
  }
  if (!item) return null;
  return loadVerifiedAnswerKey(ctx, base, session, cfg.parentPageId, item, fileHash);
}

function listedAnswerKeyHash(entry, parentPageId) {
  if (!entry || typeof entry !== 'object' || entry.status !== 'current') return null;
  if (typeof entry.title !== 'string' || !ANSWER_KEY_TITLE.test(entry.title)) return null;
  if (!isDirectRootContainer(entry, parentPageId, false)) return null;
  if (baseMediaType(entry.mediaType) !== 'application/json' || typeof entry.comment !== 'string') return null;
  return ANSWER_KEY_COMMENT.exec(entry.comment.trim().toLowerCase())?.[1] ?? null;
}

// One unreadable or missing key must not hide the others; upstream outages still fail the list.
async function loadListedAnswerKey(ctx, base, session, parentPageId, item, fileHash) {
  try {
    return await loadVerifiedAnswerKey(ctx, base, session, parentPageId, item, fileHash);
  } catch (error) {
    if (error instanceof GatewayError && (error.status === 404 || error.status === 413)) return null;
    throw error;
  }
}

async function listPublishedAnswerKeys(ctx, session, cfg) {
  await confluenceInternal.confine(ctx.fetchImpl, session.accessToken, session.cloudId, cfg.parentPageId);
  const base = confluenceInternal.cloudBase(session.cloudId);
  const found = new Map();
  let cursor = null;
  for (let page = 0; page < MAX_ANSWER_KEY_PAGES; page++) {
    const listed = await readAnswerKeyPage(ctx, session, base, cfg.parentPageId, cursor);
    for (const entry of listed.results) {
      const hash = listedAnswerKeyHash(entry, cfg.parentPageId);
      if (hash && !found.has(hash)) found.set(hash, entry);
    }
    cursor = listed.cursor;
    if (!cursor) break;
  }
  const entries = [...found];
  const keys = new Array(entries.length);
  let nextIndex = 0;
  async function loadNext() {
    while (nextIndex < entries.length) {
      const index = nextIndex++;
      const [hash, item] = entries[index];
      keys[index] = await loadListedAnswerKey(ctx, base, session, cfg.parentPageId, item, hash);
    }
  }
  await Promise.all(Array.from({ length: Math.min(ANSWER_KEY_CONCURRENCY, entries.length) }, loadNext));
  const items = {};
  entries.forEach(([hash], index) => {
    if (keys[index]) items[hash] = { week: keys[index].week, defectCount: keys[index].defects.length };
  });
  return json(200, { ok: true, items });
}

export async function handleW8AnswerKeys(ctx, session) {
  const params = new URL(ctx.request.url).searchParams;
  if (params.has('list') && params.has('fileHash')) fail(400, 'invalid_request');
  if (params.get('list') === '1') {
    const { cfg } = await requireAttachmentsContext(ctx, session, false);
    return listPublishedAnswerKeys(ctx, session, cfg);
  }
  const rawHash = params.get('fileHash') || '';
  if (!FILE_HASH_RE.test(rawHash)) fail(400, 'invalid_request');
  const { cfg } = await requireAttachmentsContext(ctx, session, false);
  const key = await findPublishedAnswerKey(ctx, session, cfg, rawHash.toLowerCase());
  if (!key) return json(200, { ok: true, available: false });
  return json(200, { ok: true, available: true, week: key.week, defectCount: key.defects.length });
}

async function gradeInput(ctx, session, body) {
  const hasFindings = Array.isArray(body.findings);
  const hasJobId = typeof body.jobId === 'string' && UUID_RE.test(body.jobId);
  if (body.findings !== undefined && !hasFindings) fail(400, 'invalid_request');
  if (body.jobId !== undefined && !hasJobId) fail(400, 'invalid_request');
  if (hasFindings === hasJobId) fail(400, 'invalid_request');
  if (hasFindings) return { findings: body.findings };
  const user = await confluenceInternal.currentUserOf(ctx, session);
  if (!user?.accountId) fail(401, 'unauthorized');
  const callerOwnerId = await atlassianOwner(session.cloudId, user.accountId);
  return { jobId: body.jobId, fileHash: body.fileHash.toLowerCase(), callerOwnerId };
}

export async function handleW8Grade(ctx, session) {
  const body = await confluenceInternal.readRequestJson(ctx.request, MAX_GRADE_BODY_BYTES, ctx.budget?.signal);
  if (typeof body.fileHash !== 'string' || !FILE_HASH_RE.test(body.fileHash)) fail(400, 'invalid_request');
  const input = await gradeInput(ctx, session, body);
  const { cfg } = await requireAttachmentsContext(ctx, session, false);
  const answerKey = await findPublishedAnswerKey(ctx, session, cfg, body.fileHash.toLowerCase());
  if (!answerKey) fail(404, 'not_found');
  let grading;
  try {
    grading = await gradeRuntime(ctx.env, { ownerId: GRADE_OWNER_ID, answerKey, ...input, timeoutMs: 45000 });
  } catch (err) {
    if (!(err instanceof AiError)) throw err;
    if (err.code === 'job_not_found') fail(404, 'job_not_found');
    if (err.code === 'not_scoreable') fail(422, 'not_scoreable');
    if (err.code === 'grade_auth_unavailable') fail(503, 'grade_auth_unavailable');
    if (err.status === 400) fail(400, 'invalid_request');
    if (err.status === 413) fail(413, 'payload_too_large');
    if (err.status === 429) fail(429, 'rate_limited', err.headers || {});
    // A generic runtime 404 still means our upstream is unavailable.
    fail(503, 'upstream_unavailable');
  }
  return json(200, { ok: true, answerKey, grading });
}

export async function handleW8LibraryAttachments(ctx, session) {
  const { cfg, key, query } = await requireAttachmentsContext(ctx, session);
  if (query.mode === 'download') {
    return downloadLibraryAttachment(ctx, session, cfg, query.attachmentId);
  }
  return listLibraryAttachments(ctx, session, cfg, key, query.cursor);
}

export async function handleW8BluePrompts(ctx, session) {
  const { cfg, key, query } = await requireAttachmentsContext(ctx, session);
  if (query.mode === 'download') {
    return downloadBluePrompt(ctx, session, cfg, query.attachmentId);
  }
  return listBluePrompts(ctx, session, cfg, key, query.cursor);
}
