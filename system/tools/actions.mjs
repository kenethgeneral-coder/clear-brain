// Every operation that changes data. Functions return plain data and never print,
// so the CLI and the future dashboard share the same behavior.
import fs from 'node:fs';
import path from 'node:path';
import {
  PATHS, ROOT, absolute, detectSensitive, formatDate, formatDateTime, getField, hashFile, isFieldConfirmed, isInside,
  listFiles, loadConfirmed, loadDocuments, loadFileMeta, loadProjects, loadRules, loadSearchPlugin, loadState, parseRules,
  patchFrontmatter, readText, relative, resolveInput, sameValue, saveFileMeta, saveJson, saveProjects, toKey, toList, toPosix,
  writeText,
} from './core.mjs';
import { BOOKMARK_TAG, isLinkOnly } from './links.mjs';

const DEFAULT_PROJECT = '기타';
const CARD_LIMIT_BYTES = 1024;
const PATTERN_MINIMUM = 3;
const PATTERN_FIELDS = ['project', 'kind', 'tags'];
const APPROVAL_FIELDS = ['project', 'kind', 'tags', 'date'];
// Only the drawer needs a human decision. Other values stay estimates and are still searchable.
const REVIEW_FIELD = 'project';
const RECENT_DAYS = 60;
export const PROJECT_STATUSES = ['진행 중', '보류', '완료'];
const RESERVED_FIELDS = new Set(['path', 'abs', 'meta', 'body', 'error', 'registered', 'archived', 'archivedAt', 'archiveLocation', 'appliedRules', 'importBatch', 'importKey']);

// ---------------------------------------------------------------- shared helpers

/** Error with a stable code, so the dashboard can explain it in its own words. */
const failure = (code, message) => Object.assign(new Error(message), { code });

/** Put the given files back if the action fails halfway. */
function withRollback(files, action) {
  const before = files.map((file) => [file, readText(file)]);
  try {
    return action();
  } catch (error) {
    for (const [file, text] of before) writeText(file, text);
    throw error;
  }
}

const isMarkdown = (filePath) => /\.md$/i.test(filePath);

export function findByPath(input, documents) {
  const existing = resolveInput(input);
  const candidates = [existing && relative(existing), toPosix(input)].filter(Boolean);
  return documents.find((doc) => candidates.includes(doc.path))
    ?? documents.find((doc) => candidates.some((candidate) => toKey(candidate) === toKey(doc.path)));
}

function requireLocalDocument(input, documents = loadDocuments()) {
  const doc = findByPath(input, documents);
  if (!doc) throw new Error(`brain/ 안에서 문서를 찾지 못했습니다: ${toPosix(input)}`);
  if (doc.archived) throw new Error(`창고에 보관된 문서입니다. 먼저 복원하세요: ${doc.path}`);
  if (doc.error) throw new Error(`${doc.path}: ${doc.error}`);
  return doc;
}

function parseField(field, input) {
  if (!/^\p{L}[\p{L}\p{N}_ -]*$/u.test(field) || RESERVED_FIELDS.has(field)) {
    throw new Error(`사용할 수 없는 항목 이름입니다: ${field}`);
  }
  const text = input.trim();
  if (!text) throw new Error(`${field}의 값이 비어 있습니다`);
  const [found] = detectSensitive(`${field}: ${text}`);
  if (found) throw new Error(`민감 정보는 저장할 수 없습니다 (${found.type} 의심)`);
  if (field === 'tags') return toList(text);
  if (field === 'date') {
    const parsed = new Date(`${text}T00:00:00Z`);
    const valid = /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(parsed.getTime())
      && parsed.toISOString().startsWith(text);
    if (!valid) throw new Error('date는 실제 날짜여야 합니다 (YYYY-MM-DD)');
  }
  if (field === 'project') {
    const project = loadProjects().find(({ name }) => toKey(name) === toKey(text));
    if (!project) throw new Error(`${PATHS.projects}에 없는 프로젝트입니다: ${text}`);
    return project.name;
  }
  return text;
}

const activeRule = (name) => loadRules().find((rule) => toKey(rule.name) === toKey(name))?.name;

function requireRule(name) {
  const rule = activeRule(name);
  if (!rule) throw new Error(`${PATHS.rules}의 활성 규칙에 없는 이름입니다: ${name}`);
  return rule;
}

/** Which rule suggested each field. Stored as appliedRules: ["project=규칙명"]. */
const getAppliedRules = (doc) => new Map(toList(doc.meta.appliedRules).map((item) => {
  const at = item.indexOf('=');
  return [item.slice(0, at), item.slice(at + 1)];
}));

/** The rule to credit when a suggested value is approved unchanged. */
function suggestedRule(doc, field) {
  const name = getAppliedRules(doc).get(field);
  return name && activeRule(name);
}

const makeApproval = (value, rule) => ({ value, confirmedAt: formatDateTime(new Date()), ...(rule && { rule }) });

/** Store properties in the frontmatter (.md) or in the metadata card (everything else). */
function writeProperties(doc, patch) {
  // Pin the date first: this write changes the modified date that undated files fall back to.
  const properties = Object.hasOwn(doc.meta, 'date') ? patch : { date: doc.date, ...patch };
  if (isMarkdown(doc.path)) writeText(doc.abs, patchFrontmatter(readText(doc.abs), properties));
  else saveFileMeta([...loadFileMeta(), { ...doc.meta, ...properties, path: doc.path }]);
}

/** Compare resolved paths, so a link cannot point outside the parent folder. */
export function isRealPathInside(parent, target) {
  if (!parent || !fs.existsSync(parent) || !fs.existsSync(target)) return false;
  return isInside(fs.realpathSync.native(parent), fs.realpathSync.native(target));
}

/** Create base/name, or base/name_2, _3... so existing data is never overwritten. */
function createUniqueFolder(base, name) {
  fs.mkdirSync(base, { recursive: true });
  for (let number = 1; ; number += 1) {
    const folder = path.join(base, number === 1 ? name : `${name}_${number}`);
    try {
      fs.mkdirSync(folder);
      return folder;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

/** Copy without overwriting, keep the modified time, and prove the copy is identical. */
function copyVerified(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  try {
    const { atime, mtime } = fs.statSync(source);
    fs.utimesSync(target, atime, mtime);
    const hash = hashFile(source);
    if (hashFile(target) !== hash) throw new Error(`복사본이 원본과 다릅니다: ${toPosix(target)}`);
    return hash;
  } catch (error) {
    fs.rmSync(target, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------- first run

/**
 * Create blank data files in a freshly downloaded copy. If any data file exists, do nothing:
 * a single missing file means data loss, which doctor must report instead of hiding.
 */
export function prepareFreshCopy() {
  const defaults = listFiles(PATHS.defaults).map(({ abs }) => ({ abs, target: path.relative(absolute(PATHS.defaults), abs) }));
  if (!defaults.length || defaults.some(({ target }) => fs.existsSync(absolute(target)))) return false;
  for (const folder of ['brain/context', PATHS.notes, PATHS.files, PATHS.output, PATHS.backups, 'system/reports']) {
    fs.mkdirSync(absolute(folder), { recursive: true });
  }
  for (const { abs, target } of defaults) copyVerified(abs, absolute(target));
  return true;
}

// ---------------------------------------------------------------- organizing

export function scanNew(documents = loadDocuments()) {
  // An imported memo has properties from the start, but it is unsorted until it gets a drawer.
  const isUnsorted = (doc) => !doc.registered || (doc.meta.importBatch && !Object.hasOwn(doc.meta, 'project'));
  return documents
    .filter((doc) => !doc.archived && isUnsorted(doc))
    .filter((doc) => doc.path.startsWith(`${PATHS.files}/`)
      || (doc.path.startsWith(`${PATHS.notes}/`) && isMarkdown(doc.path)))
    .map((doc) => ({
      path: doc.path,
      type: doc.path.startsWith(`${PATHS.files}/`) ? '파일' : '노트',
      error: doc.error,
      body: doc.body,
    }));
}

/** Record AI-estimated properties. Human-confirmed values cannot be overwritten here. */
export function register(input, properties, ruleName, documents = loadDocuments()) {
  const doc = requireLocalDocument(input, documents);
  const [found] = detectSensitive(doc.body);
  if (found) throw new Error(`본문에 민감 정보가 있습니다 (${found.type} 의심). 먼저 지우거나 가려 주세요: ${doc.path}`);
  const confirmed = loadConfirmed();
  const patch = Object.fromEntries(
    Object.entries(properties).map(([field, value]) => [field, parseField(field, value)]),
  );
  if (patch.tags && isLinkOnly(doc.body) && !patch.tags.includes(BOOKMARK_TAG)) patch.tags.push(BOOKMARK_TAG);
  for (const [field, value] of Object.entries(patch)) {
    if (isFieldConfirmed(doc, field, confirmed) && !sameValue(value, getField(doc, field))) {
      throw new Error(`사람이 확정한 값은 바꿀 수 없습니다: ${field}`);
    }
  }
  const rule = ruleName && requireRule(ruleName);
  const applied = getAppliedRules(doc);
  for (const field of Object.keys(patch)) {
    if (rule) applied.set(field, rule);
    else applied.delete(field);
  }
  const appliedRules = applied.size ? [...applied].map(([field, name]) => `${field}=${name}`) : undefined;
  writeProperties(doc, { ...patch, appliedRules });
  return { path: doc.path, fields: Object.keys(patch) };
}

/** Register many notes at once. One bad entry is reported and does not stop the others. */
export function registerMany(items) {
  if (!Array.isArray(items)) throw new Error('[{ "path": ..., "project": ... }] 모양의 목록이 필요합니다');
  const documents = loadDocuments();
  const done = [];
  const failed = [];
  for (const { path: input, ...properties } of items) {
    try {
      if (typeof input !== 'string' || !Object.keys(properties).length) throw new Error('path와 기록할 항목이 필요합니다');
      const texts = Object.fromEntries(Object.entries(properties).map(([field, value]) => [field, [value].flat().join(',')]));
      done.push(register(input, texts, undefined, documents).path);
    } catch (error) {
      failed.push({ path: String(input), reason: error.message });
    }
  }
  return { done, failed };
}

export function confirm(input, field, rawValue, ruleName) {
  const doc = requireLocalDocument(input);
  const value = parseField(field, rawValue);
  const unchanged = sameValue(getField(doc, field), value);
  const rule = ruleName ? requireRule(ruleName) : unchanged && suggestedRule(doc, field);
  const confirmed = loadConfirmed();
  // The document must carry the approved value; otherwise it would still read as an estimate.
  if (!Object.hasOwn(doc.meta, field) || !unchanged) writeProperties(doc, { [field]: value });
  confirmed[doc.path] = { ...confirmed[doc.path], [field]: makeApproval(value, rule) };
  saveJson(PATHS.confirmed, confirmed);
  return { path: doc.path, value, rule };
}

/** Drawers without a matching human approval, plus any approved value that changed afterwards. */
export function listPending(documents = loadDocuments(), confirmed = loadConfirmed()) {
  return documents.filter((doc) => !doc.archived).flatMap((doc) =>
    APPROVAL_FIELDS
      .filter((field) => Object.hasOwn(doc.meta, field) && [getField(doc, field)].flat().join('') !== '')
      .filter((field) => field === REVIEW_FIELD || Object.hasOwn(confirmed[doc.path] ?? {}, field))
      .filter((field) => !isFieldConfirmed(doc, field, confirmed))
      .map((field) => ({
        path: doc.path, title: doc.title, summary: doc.summary, date: doc.date, field, value: getField(doc, field),
        rule: suggestedRule(doc, field) ?? '',
      })));
}

/** Approve many { path, field, value } items. A value that changed since it was shown is refused. */
export function approveMany(items) {
  const documents = loadDocuments();
  const confirmed = loadConfirmed();
  const approved = [];
  const failed = [];
  for (const { path: input, field, value } of items) {
    try {
      const doc = findByPath(input, documents);
      if (!doc || doc.archived) throw new Error('문서를 찾지 못했습니다');
      if (!APPROVAL_FIELDS.includes(field)) throw new Error('승인할 수 없는 항목입니다');
      const current = getField(doc, field);
      if (!Object.hasOwn(doc.meta, field) || !sameValue(current, value)) {
        throw new Error('화면을 연 뒤 값이 바뀌었습니다. 새로고침해 주세요');
      }
      parseField(field, [current].flat().join(','));
      confirmed[doc.path] = { ...confirmed[doc.path], [field]: makeApproval(current, suggestedRule(doc, field)) };
      approved.push({ path: doc.path, field });
    } catch (error) {
      failed.push({ path: input, field, reason: error.message });
    }
  }
  if (approved.length) saveJson(PATHS.confirmed, confirmed);
  return { approved, failed };
}

/** Flat approval history, newest first. */
export function listConfirmed(documents = loadDocuments(), confirmed = loadConfirmed()) {
  const byPath = new Map(documents.map((doc) => [doc.path, doc]));
  return Object.entries(confirmed)
    .flatMap(([docPath, fields]) => {
      const doc = byPath.get(docPath);
      return Object.entries(fields).map(([field, { value, confirmedAt = '', rule = '' }]) => ({
        path: docPath, title: doc?.title ?? docPath, project: doc?.project ?? '', field, value, confirmedAt, rule,
        method: rule ? 'rule' : 'direct',
        valid: Boolean(doc) && isFieldConfirmed(doc, field, confirmed),
      }));
    })
    .sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt) || a.path.localeCompare(b.path));
}

/** Remove many approvals at once. Items are { path, field } exactly as listConfirmed returned them. */
export function unconfirmMany(items) {
  const confirmed = loadConfirmed();
  let removed = 0;
  for (const { path: docPath, field } of items) {
    if (!Object.hasOwn(confirmed, docPath) || !Object.hasOwn(confirmed[docPath], field)) continue;
    delete confirmed[docPath][field];
    if (!Object.keys(confirmed[docPath]).length) delete confirmed[docPath];
    removed += 1;
  }
  if (removed) saveJson(PATHS.confirmed, confirmed);
  return { removed };
}

export function unconfirm(input, field) {
  const confirmed = loadConfirmed();
  // Fall back to the typed path so approvals of deleted files can also be cleared.
  const docPath = findByPath(input, loadDocuments())?.path ?? toPosix(input);
  const approved = Object.hasOwn(confirmed, docPath) ? confirmed[docPath] : {};
  const removed = field === undefined ? Object.keys(approved) : [field];
  if (!removed.length || !removed.every((name) => Object.hasOwn(approved, name))) {
    throw new Error(`확정 기록이 없습니다: ${docPath}${field ? ` (${field})` : ''}`);
  }
  unconfirmMany(removed.map((name) => ({ path: docPath, field: name })));
  return { path: docPath, removed, remaining: Object.keys(approved).filter((name) => !removed.includes(name)) };
}

/** Rule usage and repeated approvals, both counted from confirmed.json. */
export function ruleStats() {
  const approvals = Object.entries(loadConfirmed()).flatMap(([docPath, fields]) =>
    Object.entries(fields).map(([field, item]) => ({ docPath, field, ...item })));
  const today = Date.parse(formatDate(new Date()));
  const daysSince = (date) => {
    const time = Date.parse(date);
    return Number.isNaN(time) ? null : Math.floor((today - time) / 86400000);
  };
  const rules = loadRules().map(({ name, addedAt, description }) => {
    const dates = approvals.filter((item) => item.rule === name)
      .map((item) => (item.confirmedAt ?? '').slice(0, 10)).sort();
    const lastUsed = dates.at(-1) ?? '';
    const recentCount = dates.filter((date) => date && daysSince(date) <= RECENT_DAYS).length;
    return { name, addedAt, description, count: dates.length, recentCount, lastUsed, idleDays: daysSince(lastUsed || addedAt) };
  });
  const groups = new Map();
  for (const { docPath, field, value, rule } of approvals) {
    if (rule || !PATTERN_FIELDS.includes(field)) continue;
    for (const single of [value].flat()) {
      const key = JSON.stringify([field, toKey(single)]);
      const group = groups.get(key) ?? { field, value: single, paths: [] };
      group.paths.push(docPath);
      groups.set(key, group);
    }
  }
  return { rules, patterns: [...groups.values()].filter(({ paths }) => paths.length >= PATTERN_MINIMUM) };
}

/**
 * Move an active rule to the archive file. With cascade, approvals made through the rule
 * are removed as well, so those values become AI estimates again.
 */
export function archiveRule(name, { cascade = false, reason = '사용자가 해제' } = {}) {
  const lines = readText(PATHS.rules).split(/\r?\n/);
  const rule = parseRules(lines.join('\n')).find((item) => item.name === requireRule(name));
  lines.splice(rule.start, rule.end - rule.start);
  parseRules(lines.join('\n')).forEach(({ start }, index) => {
    lines[start] = lines[start].replace(/^\d+/, String(index + 1));
  });
  const oneLine = (text) => text.replace(/\s+/g, ' ').replaceAll('|', '/').trim();
  const entry = `- ${formatDate(new Date())} | ${oneLine(rule.text)} | ${oneLine(reason)}`;
  const archiveText = readText(PATHS.rulesArchive).replace(/^\(아직 없음\)\s*$/m, '').trimEnd();
  const separator = /^- [^\n]*$/.test(archiveText.split('\n').at(-1)) ? '\n' : '\n\n';
  return withRollback([PATHS.rules, PATHS.rulesArchive, PATHS.confirmed], () => {
    writeText(PATHS.rulesArchive, `${archiveText}${separator}${entry}\n`);
    writeText(PATHS.rules, lines.join('\n'));
    const targets = cascade ? listConfirmed().filter((item) => item.rule === rule.name) : [];
    return { name: rule.name, unconfirmed: unconfirmMany(targets).removed };
  });
}

export function addProject(name, summary) {
  const projects = loadProjects();
  const known = projects.find((project) => toKey(project.name) === toKey(name));
  if (known) throw new Error(`이미 있는 서랍입니다: ${known.name}`);
  if (!name.trim() || name.length > 30 || /[\r\n,]/.test(name)) throw new Error('서랍 이름은 쉼표 없이 30자 이하로 적어 주세요');
  const [found] = detectSensitive(`${name}\n${summary}`);
  if (found) throw new Error(`민감 정보는 저장할 수 없습니다 (${found.type} 의심)`);
  saveProjects([...projects, { name: name.trim(), status: PROJECT_STATUSES[0], summary: summary.trim() }]);
}

export function updateProject(name, { status, next }) {
  const projects = loadProjects();
  const project = projects.find((item) => toKey(item.name) === toKey(name));
  if (!project) throw new Error(`${PATHS.projects}에 없는 프로젝트입니다: ${name}`);
  if (status !== undefined) {
    if (!PROJECT_STATUSES.includes(status) && status !== project.status) throw new Error(`쓸 수 없는 상태입니다: ${status}`);
    project.status = status;
  }
  if (next !== undefined) {
    const text = next.replace(/\s+/g, ' ').trim();
    if (text.length > 300) throw new Error('다음 할 일은 300자까지 쓸 수 있습니다');
    const [found] = detectSensitive(text);
    if (found) throw new Error(`민감 정보는 저장할 수 없습니다 (${found.type} 의심)`);
    if (text) project.next = text;
    else delete project.next;
  }
  saveProjects(projects);
  return project;
}

/** Switch engines only after the new one has loaded successfully. */
export async function setSearchEngine(name) {
  await loadSearchPlugin(name);
  saveJson(PATHS.state, { ...loadState(), activeSearchEngine: name });
  return name;
}

export function setState(key, input, { create = false } = {}) {
  const state = loadState();
  if (key === 'lastSyncAt') {
    if (input !== 'now') throw new Error('lastSyncAt에는 now만 쓸 수 있습니다');
    state.lastSyncAt = formatDateTime(new Date());
  } else if (key === 'archivePath') {
    const target = path.resolve(input);
    // Only the last folder is created, so a missing drive is still reported.
    if (create && !fs.existsSync(target) && fs.existsSync(path.dirname(target))) fs.mkdirSync(target);
    state.archivePath = toPosix(requireArchiveRoot(input));
  } else {
    throw new Error(`바꿀 수 없는 항목입니다: ${key}`);
  }
  saveJson(PATHS.state, state);
  return state[key];
}

// ---------------------------------------------------------------- backup

export function backup() {
  // file-meta.jsonl is included: without it, archived files could no longer be located.
  const single = [PATHS.agents, PATHS.state, PATHS.confirmed, PATHS.fileMeta, PATHS.searchWords].filter((file) => fs.existsSync(absolute(file)));
  const files = [
    ...listFiles(PATHS.brain, { hidden: true }),
    ...single.map((file) => ({ path: file, abs: absolute(file) })),
  ];
  const folder = createUniqueFolder(absolute(PATHS.backups), formatDate(new Date()));
  try {
    for (const file of files) copyVerified(file.abs, path.join(folder, file.path));
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  return { folder: relative(folder), count: files.length };
}

// ---------------------------------------------------------------- archive and restore

export const describeLocation = (location) =>
  (/google|내 드라이브|my drive|공유 드라이브|shared drives/i.test(location) ? '구글 창고' : '창고');

function requireArchiveRoot(input) {
  if (!input) {
    throw failure('NO_ARCHIVE_PATH', '창고 경로가 없습니다. --dest=<경로>를 쓰거나 set-state archivePath <경로>로 저장하세요');
  }
  const root = path.resolve(input);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw failure('ARCHIVE_MISSING', `창고 폴더가 없습니다. 드라이브 연결을 확인하세요: ${toPosix(root)}`);
  }
  if (isInside(ROOT, root) || isInside(root, ROOT)) {
    throw new Error('창고는 clear-brain 폴더 밖에 있어야 하며, clear-brain을 품은 상위 폴더도 쓸 수 없습니다');
  }
  return root;
}

function safeFolderName(name) {
  const cleaned = [...name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')].slice(0, 60).join('').replace(/[. ]+$/, '');
  return cleaned || '이름없음';
}

function selectForArchive(target, documents) {
  const doc = findByPath(target, documents);
  if (doc?.archived) throw new Error(`이미 창고에 있습니다: ${doc.path}`);
  if (doc) return { type: 'file', name: path.posix.parse(doc.path).name, selected: [doc] };
  if (toKey(target) === DEFAULT_PROJECT) {
    throw failure('DEFAULT_PROJECT', `'${DEFAULT_PROJECT}'는 미분류 기록 전체라서 한꺼번에 옮길 수 없습니다. 파일 경로를 지정하세요`);
  }
  const selected = documents.filter((item) => !item.archived && toKey(item.project) === toKey(target));
  if (!selected.length) throw new Error(`옮길 프로젝트나 파일을 찾지 못했습니다: ${target}`);
  return { type: 'project', name: selected[0].project, selected };
}

/** Search card that stays local. Trimmed to 1 KB: summary first, then tags, then title. */
function makeArchiveCard(doc, approved, archivedAt, archiveLocation) {
  const excerpt = doc.body.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('#')) ?? '';
  const summary = doc.summary || (detectSensitive(excerpt).length ? '' : excerpt);
  const custom = Object.keys(approved).filter((field) => !Object.hasOwn(doc, field) && Object.hasOwn(doc.meta, field));
  const card = {
    path: doc.path, title: doc.title, summary, kind: doc.kind, project: doc.project, tags: [...doc.tags], date: doc.date,
    ...Object.fromEntries(custom.map((field) => [field, doc.meta[field]])),
    // Keeps a later import from bringing an archived memo back.
    ...(doc.meta.importKey && { importKey: doc.meta.importKey }),
    archived: true, archivedAt, archiveLocation,
  };
  const isTooBig = () => Buffer.byteLength(`${JSON.stringify(card)}\n`) > CARD_LIMIT_BYTES;
  const shorten = (field) => {
    card[field] = [...card[field]].slice(0, -5).join('');
  };
  while (isTooBig() && card.summary) shorten('summary');
  while (isTooBig() && card.tags.length) card.tags.pop();
  while (isTooBig() && card.title) shorten('title');
  if (isTooBig()) throw new Error(`목차 카드를 1KB 안에 담을 수 없습니다: ${doc.path}`);
  return card;
}

/**
 * Move documents to <root>/YYYY/YYYY-MM_<name>/ with a manifest.json.
 * Originals are deleted last; any failure puts everything back.
 */
export function archive(target, { dest, allowSensitive = false } = {}) {
  const documents = loadDocuments();
  const { type, name, selected } = selectForArchive(target, documents);
  const root = requireArchiveRoot(dest ?? loadState().archivePath);
  const risky = selected.filter((doc) => detectSensitive(readable(doc)).length);
  if (risky.length && !allowSensitive) {
    throw failure('SENSITIVE', `민감 정보가 의심되어 옮기지 않았습니다: ${risky.map((doc) => doc.path).join(', ')}\n잘못 감지했다면 사용자 승인을 받고 --allow-sensitive를 붙이세요`);
  }

  const confirmed = loadConfirmed();
  const cards = loadFileMeta();
  const occupied = selected.find((doc) => cards.some((card) => card.archived && card.path === doc.path));
  if (occupied) throw new Error(`같은 경로의 문서가 이미 창고에 있습니다. 파일 이름을 바꾼 뒤 옮기세요: ${occupied.path}`);
  const metaBefore = readText(PATHS.fileMeta);
  const now = new Date();
  const archivedAt = formatDateTime(now);
  const month = archivedAt.slice(0, 7);
  const folder = createUniqueFolder(path.join(root, month.slice(0, 4)), `${month}_${safeFolderName(name)}`);
  const inArchive = (doc) => path.join(folder, doc.path);
  const deleted = [];
  try {
    const files = selected.map((doc) => ({
      path: doc.path,
      sha256: copyVerified(doc.abs, inArchive(doc)),
      card: cards.findLast((card) => card.path === doc.path) ?? null,
    }));
    saveJson(path.join(folder, 'manifest.json'), { version: 1, name, type, archivedAt, files });
    const newCards = selected.map((doc) =>
      makeArchiveCard(doc, confirmed[doc.path] ?? {}, archivedAt, toPosix(folder)));
    saveFileMeta([...cards, ...newCards]);
    for (const doc of selected) {
      fs.rmSync(doc.abs);
      deleted.push(doc);
    }
  } catch (error) {
    // If putting an original back fails, this throws before the archive copy is removed.
    for (const doc of deleted) copyVerified(inArchive(doc), doc.abs);
    writeText(PATHS.fileMeta, metaBefore);
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
  return { folder: toPosix(folder), files: selected.map((doc) => doc.path) };
}

/** Text that can be checked for secrets, including the properties. */
const readable = (doc) => `${JSON.stringify(doc.meta, null, 1)}\n${doc.body}`;

function selectForRestore(target, documents) {
  const archived = documents.filter((doc) => doc.archived);
  const byPath = archived.find((doc) => toKey(doc.path) === toKey(toPosix(target)));
  if (byPath) return [byPath];
  const byProject = archived.filter((doc) => toKey(doc.project) === toKey(target) && toKey(target) !== DEFAULT_PROJECT);
  if (byProject.length) return byProject;
  const byName = archived.filter((doc) => {
    const { base, name } = path.posix.parse(doc.path);
    return [doc.title, base, name].some((item) => toKey(item) === toKey(target));
  });
  if (byName.length > 1) {
    throw new Error(`이름이 같은 문서가 여러 개입니다. 경로로 지정하세요:\n${byName.map((doc) => `- ${doc.path}`).join('\n')}`);
  }
  if (!byName.length) throw new Error(`창고 목차에서 찾지 못했습니다: ${target}`);
  return byName;
}

function loadManifest(folder) {
  const file = path.join(folder, 'manifest.json');
  if (!fs.existsSync(file)) throw new Error(`창고에서 manifest.json을 찾지 못했습니다. 드라이브 연결을 확인하세요: ${toPosix(file)}`);
  try {
    const manifest = JSON.parse(readText(file));
    if (!Array.isArray(manifest.files)) throw new Error('files 목록이 없습니다');
    return manifest;
  } catch (error) {
    throw new Error(`${toPosix(file)}: ${error.message}`);
  }
}

/**
 * Copy archived documents back. The archive copy stays, marked with restoredAt.
 * within: when set, refuse archive locations outside this folder.
 */
export function restore(target, { within } = {}) {
  const documents = selectForRestore(target, loadDocuments());
  const manifests = new Map();
  const jobs = documents.map((doc) => {
    const folder = doc.archiveLocation;
    if (!folder) throw new Error(`목차 카드에 보관 위치가 없습니다: ${doc.path}`);
    if (within !== undefined && !isRealPathInside(within, folder)) {
      throw failure('OUTSIDE', `설정된 창고 밖에 있는 문서입니다: ${doc.path}`);
    }
    if (!manifests.has(folder)) manifests.set(folder, loadManifest(folder));
    const entry = manifests.get(folder).files.find((file) => file.path === doc.path);
    const source = path.join(folder, doc.path);
    const local = absolute(doc.path);
    // Cards and manifests are data: never let them write outside brain/.
    if (!isInside(absolute(PATHS.brain), local)) throw new Error(`복원 위치가 brain/ 밖입니다: ${doc.path}`);
    if (!entry || !fs.existsSync(source)) throw new Error(`창고에 원본이 없습니다: ${doc.path}`);
    if (hashFile(source) !== entry.sha256) throw new Error(`창고 원본이 보관 당시와 다릅니다: ${toPosix(source)}`);
    if (fs.existsSync(local)) throw new Error(`같은 경로에 파일이 이미 있어 덮어쓰지 않았습니다: ${doc.path}`);
    return { doc, entry, source, local };
  });

  const created = [];
  try {
    for (const { source, local } of jobs) {
      copyVerified(source, local);
      created.push(local);
    }
    const restored = new Set(documents.map((doc) => doc.path));
    const originals = jobs.filter(({ entry }) => entry.card).map(({ doc, entry }) => ({ ...entry.card, path: doc.path }));
    const restoredAt = formatDateTime(new Date());
    for (const { entry } of jobs) entry.restoredAt = restoredAt;
    for (const [folder, manifest] of manifests) saveJson(path.join(folder, 'manifest.json'), manifest);
    saveFileMeta([...loadFileMeta().filter((card) => !restored.has(card.path)), ...originals]);
  } catch (error) {
    for (const file of created) fs.rmSync(file, { force: true });
    throw error;
  }
  return { files: documents.map((doc) => doc.path) };
}
