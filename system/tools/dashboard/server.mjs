// Local dashboard server. It only checks requests and calls core.mjs, actions.mjs, and doctor.mjs.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  PROJECT_STATUSES, approveMany, archive, archiveRule, findByPath, isRealPathInside, listConfirmed, listPending,
  restore, ruleStats, scanNew, setSearchEngine, setState, unconfirmMany, updateProject,
} from '../actions.mjs';
import {
  PATHS, ROOT, TEXT_EXTENSIONS, absolute, formatDateTime, listSearchEngines, loadConfirmed, loadDocuments,
  loadProjects, loadState, readText, saveJson, searchBrain,
} from '../core.mjs';
import { diagnose } from '../doctor.mjs';
import { HOST, KEY_HEADER, RUNTIME_FILE } from './control.mjs';
import { filterConfirmed } from './filters.mjs';

const PORTS = Array.from({ length: 10 }, (_, index) => 4517 + index);
const MAX_BODY_BYTES = 1024 * 1024;
const PREVIEW_LENGTH = 20000;
const KEY = randomBytes(32).toString('base64url');

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", 'img-src data:',
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

// Only these files are served; request paths never reach the file system.
const STATIC_FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/app.mjs': ['app.mjs', 'text/javascript'],
  '/filters.mjs': ['filters.mjs', 'text/javascript'],
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- request checks

const digest = (value) => createHash('sha256').update(String(value ?? '')).digest();
const isValidKey = (value) => timingSafeEqual(digest(value), digest(KEY));

function checkRequest(request, port, isApi) {
  const { host, origin, 'sec-fetch-site': site } = request.headers;
  if (host !== `${HOST}:${port}`) throw new HttpError(403, '허용되지 않은 Host입니다');
  if (origin !== undefined && origin !== `http://${HOST}:${port}`) throw new HttpError(403, '허용되지 않은 Origin입니다');
  // "none" means the user typed the address; API calls must come from our own page.
  const allowedSites = isApi ? ['same-origin'] : ['same-origin', 'none'];
  if (site !== undefined && !allowedSites.includes(site)) throw new HttpError(403, '다른 사이트에서 온 요청입니다');
  if (isApi && !isValidKey(request.headers[KEY_HEADER])) throw new HttpError(403, '비밀 키가 없거나 틀립니다. 페이지를 새로고침하세요');
}

async function readBody(request) {
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'JSON 요청만 받을 수 있습니다');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '요청이 너무 큽니다');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body !== null && typeof body === 'object') return body;
  } catch {
    // Falls through to the error below.
  }
  throw new HttpError(400, '요청 형식이 올바르지 않습니다');
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${label} 값이 필요합니다`);
  return value;
}

/** Reject absolute paths and ".." before any lookup happens. */
function requireSafePath(value, label = '경로') {
  const text = requireText(value, label);
  const escapes = text.split(/[\\/]/).includes('..');
  if (text.includes('\0') || escapes || path.win32.isAbsolute(text) || /^[a-z]:/i.test(text)) {
    throw new HttpError(403, '작업폴더 밖의 경로에는 접근할 수 없습니다');
  }
  return text;
}

function requireItems(items) {
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, '선택한 항목이 없습니다');
  for (const item of items) {
    requireSafePath(item?.path);
    requireText(item.field, '항목');
  }
  return items;
}

// ---------------------------------------------------------------- API handlers

function getOverview() {
  const documents = loadDocuments();
  const local = documents.filter((doc) => !doc.archived);
  const state = loadState();
  const files = local.filter((doc) => doc.path.startsWith(`${PATHS.files}/`)).length;
  const toItem = ({ path: docPath, title, summary, kind, project, tags, date, archiveLocation, meta }) =>
    ({ path: docPath, title, summary, kind, project, tags, date, archiveLocation, archivedAt: meta.archivedAt ?? '' });
  return {
    lastSyncAt: state.lastSyncAt,
    archivePath: state.archivePath,
    counts: { local: local.length, files, notes: local.length - files, archived: documents.length - local.length, unsorted: scanNew().length },
    pending: listPending(documents, loadConfirmed()),
    projects: loadProjects().map(({ name, status, summary, next }) => ({
      name, status, summary: summary ?? '', next: next ?? '', count: local.filter((doc) => doc.project === name).length,
    })),
    statuses: PROJECT_STATUSES,
    documents: local.map(toItem),
    archived: documents.filter((doc) => doc.archived).map(toItem),
  };
}

function getRules() {
  const history = listConfirmed();
  return ruleStats().rules.map((rule) => ({
    ...rule,
    projects: [...new Set(history.filter((item) => item.rule === rule.name).map((item) => item.project).filter(Boolean))],
  }));
}

function getDocument(params) {
  const doc = findByPath(requireSafePath(params.get('path')), loadDocuments());
  if (!doc) throw new HttpError(404, '문서를 찾지 못했습니다');
  const { archivePath } = loadState();
  const file = doc.archived ? path.join(doc.archiveLocation, doc.path) : doc.abs;
  if (!isRealPathInside(doc.archived ? archivePath : ROOT, file)) {
    throw new HttpError(403, '작업폴더와 설정된 창고 밖의 파일은 열 수 없습니다');
  }
  const isText = TEXT_EXTENSIONS.has(path.extname(doc.path).toLowerCase());
  const text = isText ? readText(file) : '';
  return { path: doc.path, title: doc.title, isText, text: text.slice(0, PREVIEW_LENGTH), truncated: text.length > PREVIEW_LENGTH };
}

async function compareEngines({ query, a, b }) {
  requireText(query, '질문');
  const run = async (side) => {
    const { engine, project, confirmed } = side ?? {};
    requireText(engine, '검색 엔진');
    const filters = { ...(project && { project }), ...(typeof confirmed === 'boolean' && { confirmed }) };
    const { results, elapsedMs } = await searchBrain({ query, filters, engine });
    return { engine, count: results.length, elapsedMs: Math.round(elapsedMs * 100) / 100, results };
  };
  // One after the other, so the engines do not slow each other down.
  return { a: await run(a), b: await run(b) };
}

function saveArchivePath({ path: input, create }) {
  if (!path.isAbsolute(requireText(input, '창고 경로'))) {
    throw new HttpError(400, '드라이브부터 시작하는 전체 경로를 입력하세요 (예: G:\\내 드라이브\\ClearBrain_Archive)');
  }
  return { archivePath: setState('archivePath', input.trim(), { create: create === true }) };
}

const ROUTES = {
  'GET /api/ping': () => ({ ok: true }),
  'GET /api/overview': getOverview,
  'GET /api/doctor': diagnose,
  'GET /api/rules': getRules,
  'GET /api/confirmed': (params) => filterConfirmed(listConfirmed(), Object.fromEntries(params)),
  'GET /api/engines': listSearchEngines,
  'GET /api/document': getDocument,
  'POST /api/approve': ({ items }) => approveMany(requireItems(items)),
  'POST /api/unconfirm': ({ items }) => unconfirmMany(requireItems(items)),
  'POST /api/project': ({ name, status, next }) =>
    updateProject(requireText(name, '프로젝트'), { status, next: next === undefined ? undefined : String(next) }),
  'POST /api/rule-archive': ({ name, cascade }) =>
    archiveRule(requireText(name, '규칙'), { cascade: cascade === true, reason: '대시보드에서 해제' }),
  'POST /api/archive-path': saveArchivePath,
  'POST /api/archive': ({ target }) => archive(requireSafePath(target, '보관 대상')),
  'POST /api/restore': ({ target }) =>
    restore(requireSafePath(target, '복원 대상'), { within: loadState().archivePath }),
  'POST /api/engine': async ({ name }) => ({ active: await setSearchEngine(requireText(name, '검색 엔진')) }),
  'POST /api/compare': compareEngines,
};

// Plain explanations for errors whose original text talks about CLI options.
const FRIENDLY_MESSAGES = {
  NO_ARCHIVE_PATH: '아직 창고 위치를 정하지 않았습니다. 위쪽의 "창고 위치"를 먼저 저장해 주세요.',
  ARCHIVE_MISSING: '창고 폴더를 찾지 못했습니다. 구글 드라이브가 켜져 있는지, 경로가 맞는지 확인해 주세요.',
  DEFAULT_PROJECT: "'기타'는 아직 분류하지 않은 기록 전체라서 한꺼번에 보낼 수 없습니다. 파일을 하나씩 골라 보내 주세요.",
  SENSITIVE: '비밀번호나 계좌번호 같은 민감 정보가 의심되어 보내지 않았습니다. 문서에서 해당 내용을 지운 뒤 다시 시도하거나 클로드에게 확인을 부탁하세요.',
};

function describeError(error) {
  const { code, message } = error;
  if (error instanceof HttpError) return { status: error.status, body: { error: message } };
  if (code === 'OUTSIDE') return { status: 403, body: { error: message, code } };
  if (Object.hasOwn(FRIENDLY_MESSAGES, code ?? '')) return { status: 400, body: { error: FRIENDLY_MESSAGES[code], code } };
  if (error.syscall) return { status: 500, body: { error: `파일을 처리하지 못했습니다 (${code}). 다른 프로그램에서 열려 있는지 확인하세요.` } };
  return { status: 400, body: { error: message } };
}

// ---------------------------------------------------------------- server

function send(response, status, type, body) {
  response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': `${type}; charset=utf-8` });
  response.end(body);
}

const sendJson = (response, status, data) => send(response, status, 'application/json', JSON.stringify(data));

function shutdown() {
  fs.rmSync(RUNTIME_FILE, { force: true });
  process.exit(0);
}

async function handle(request, response) {
  try {
    const { port } = server.address();
    const { pathname, searchParams } = new URL(request.url, `http://${HOST}:${port}`);
    const isApi = pathname.startsWith('/api/');
    checkRequest(request, port, isApi);

    if (!isApi) {
      const [file, type] = Object.hasOwn(STATIC_FILES, pathname) ? STATIC_FILES[pathname] : [];
      if (!file || request.method !== 'GET') throw new HttpError(404, '없는 주소입니다');
      const text = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
      send(response, 200, type, pathname === '/' ? text.replace('__CLEAR_BRAIN_KEY__', KEY) : text);
      return;
    }
    if (request.method === 'POST' && pathname === '/api/shutdown') {
      response.on('close', shutdown);
      sendJson(response, 200, { ok: true });
      return;
    }
    const route = `${request.method} ${pathname}`;
    if (!Object.hasOwn(ROUTES, route)) throw new HttpError(404, '없는 주소입니다');
    const input = request.method === 'POST' ? await readBody(request) : searchParams;
    sendJson(response, 200, await ROUTES[route](input));
  } catch (error) {
    const { status, body } = describeError(error);
    sendJson(response, status, body);
  }
}

const server = http.createServer(handle);

function listen(port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: HOST, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function start() {
  for (const port of PORTS) {
    try {
      await listen(port);
      saveJson(RUNTIME_FILE, { pid: process.pid, port, key: KEY, startedAt: formatDateTime(new Date()) });
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      console.log(`대시보드: http://${HOST}:${port}/ (끄기: Ctrl+C)`);
      return;
    } catch (error) {
      if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error(`빈 포트가 없습니다 (${PORTS[0]}~${PORTS.at(-1)})`);
}

await start();
