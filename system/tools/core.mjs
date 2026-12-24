// Single source of truth shared by every clear-brain tool. Node.js built-ins only.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- constants

export const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

export const PATHS = Object.freeze({
  agents: 'AGENTS.md',
  claude: 'CLAUDE.md',
  skills: '.claude/skills',
  brain: 'brain',
  notes: 'brain/notes',
  files: 'brain/files',
  output: 'output',
  projects: 'brain/projects.yaml',
  rules: 'brain/rules.md',
  rulesArchive: 'brain/rules-archive.md',
  state: 'system/state.json',
  confirmed: 'system/confirmed.json',
  fileMeta: 'system/file-meta.jsonl',
  searchWords: 'system/search-words.json',
  backups: 'system/backups',
  defaults: 'system/defaults',
  searchPlugins: 'system/tools/search',
});

export const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.csv', '.json', '.jsonl', '.yaml', '.yml']);

// Operating files are read directly, so they must not pollute knowledge search.
const NOT_KNOWLEDGE = new Set([PATHS.projects, PATHS.rules, PATHS.rulesArchive]);

// ---------------------------------------------------------------- text and paths

export const nfc = (value) => String(value).normalize('NFC');
export const normalizeText = (text) => nfc(text.replace(/^\uFEFF/, ''));
export const toPosix = (value) => nfc(value).replace(/\\/g, '/');
export const toKey = (value) => nfc(value).trim().toLowerCase();
export const absolute = (relPath) => path.resolve(ROOT, relPath);
export const relative = (absPath) => toPosix(path.relative(ROOT, absPath));

/** True when target is parent itself or anything below it. */
export function isInside(parent, target) {
  const rel = path.relative(parent, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Find an existing path even when its on-disk Korean name is NFD. Returns null if absent. */
export function findExisting(target, base = ROOT) {
  const full = path.resolve(base, target);
  if (fs.existsSync(full)) return full;
  const { root } = path.parse(full);
  let current = root;
  for (const part of full.slice(root.length).split(path.sep).filter(Boolean)) {
    const next = path.join(current, part);
    if (fs.existsSync(next)) {
      current = next;
      continue;
    }
    let names;
    try {
      names = fs.readdirSync(current);
    } catch {
      return null;
    }
    const match = names.find((name) => nfc(name) === nfc(part));
    if (!match) return null;
    current = path.join(current, match);
  }
  return current;
}

/** Resolve a user-typed path against the current folder first, then the brain root. */
export const resolveInput = (input) => findExisting(input, process.cwd()) ?? findExisting(input);

export const readText = (filePath) => normalizeText(fs.readFileSync(absolute(filePath), 'utf8'));

/** Write UTF-8 without BOM. Temp file + rename prevents half-written data. */
export function writeText(filePath, text) {
  const target = absolute(filePath);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, normalizeText(text), 'utf8');
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Recursively list files as { path, abs }, skipping dot entries and node_modules unless hidden is set. */
export function listFiles(dir = '', { hidden = false } = {}) {
  const start = absolute(dir);
  if (!fs.existsSync(start)) return [];
  return fs
    .readdirSync(start, { withFileTypes: true })
    .filter((entry) => hidden || (!entry.name.startsWith('.') && entry.name !== 'node_modules'))
    .flatMap((entry) => {
      const abs = path.join(start, entry.name);
      if (entry.isDirectory()) return listFiles(abs, { hidden });
      return entry.isFile() ? [{ path: relative(abs), abs }] : [];
    });
}

export const hashFile = (filePath) =>
  createHash('sha256').update(fs.readFileSync(absolute(filePath))).digest('hex');

// ---------------------------------------------------------------- dates

const pad = (number) => String(number).padStart(2, '0');
export const formatDate = (date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
export const formatDateTime = (date) =>
  `${formatDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
export const modifiedDate = (filePath) => formatDate(fs.statSync(absolute(filePath)).mtime);

// ---------------------------------------------------------------- YAML subset
// Supported: nested maps, lists, inline lists, quoted/plain scalars, comments.
// Unsupported syntax throws instead of being guessed.

const yamlError = (line, message) => new Error(`${line}번째 줄: ${message}`);

/** Index of the first unquoted character that satisfies test, or -1. */
function findUnquoted(text, test) {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (quote === '"' && char === '\\') i += 1;
      else if (char === quote) quote = '';
    } else if ((char === '"' || char === "'") && (i === 0 || /[\s,[:]/.test(text[i - 1]))) {
      quote = char;
    } else if (test(char, i)) {
      return i;
    }
  }
  return -1;
}

const findComment = (text) =>
  findUnquoted(text, (char, i) => char === '#' && (i === 0 || /\s/.test(text[i - 1])));
const findColon = (text) =>
  findUnquoted(text, (char, i) => char === ':' && (i + 1 === text.length || /\s/.test(text[i + 1])));

function parseScalar(raw, line) {
  const text = raw.trim();
  if (text === '' || text === '~' || text === 'null') return null;
  if (text === 'true' || text === 'false') return text === 'true';
  if (text === '{}') return {};
  if (text[0] === '"') {
    try {
      return JSON.parse(text);
    } catch {
      throw yamlError(line, '큰따옴표 값이 올바르지 않습니다');
    }
  }
  if (text[0] === "'") {
    if (!/^'(?:[^']|'')*'$/.test(text)) throw yamlError(line, '작은따옴표 값이 올바르지 않습니다');
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text[0] === '[') {
    if (!text.endsWith(']')) throw yamlError(line, '목록의 닫는 괄호 ]가 없습니다');
    const items = [];
    let rest = text.slice(1, -1).trim();
    while (rest) {
      if (rest[0] === '[') throw yamlError(line, '목록 안의 목록은 지원하지 않습니다');
      const comma = findUnquoted(rest, (char) => char === ',');
      items.push(parseScalar(comma < 0 ? rest : rest.slice(0, comma), line));
      rest = comma < 0 ? '' : rest.slice(comma + 1).trim();
    }
    return items;
  }
  if (/^[{}\]&*!|>%@`,]/.test(text)) throw yamlError(line, `지원하지 않는 문법입니다 (${text[0]})`);
  if (findColon(text) >= 0) throw yamlError(line, '값에 콜론(:)이 있으면 따옴표로 감싸야 합니다');
  return text;
}

function splitEntry(text, line) {
  const colon = findColon(text);
  if (colon <= 0) throw yamlError(line, '"이름: 값" 형식이 아닙니다');
  return [String(parseScalar(text.slice(0, colon), line)), text.slice(colon + 1).trim()];
}

export function parseYaml(source) {
  const rows = [];
  normalizeText(source).split(/\r?\n/).forEach((original, index) => {
    const comment = findComment(original);
    const text = (comment < 0 ? original : original.slice(0, comment)).trimEnd();
    if (!text.trim()) return;
    const [indent] = text.match(/^\s*/);
    if (indent.includes('\t')) throw yamlError(index + 1, '들여쓰기에 탭을 쓸 수 없습니다');
    rows.push({ indent: indent.length, text: text.trimStart(), line: index + 1 });
  });
  let position = 0;
  const isItem = (row) => /^-(\s|$)/.test(row.text);

  function parseChild(parentIndent, allowSameIndentList) {
    const next = rows[position];
    if (!next) return null;
    const nested = next.indent > parentIndent;
    const sameIndentList = allowSameIndentList && next.indent === parentIndent && isItem(next);
    return nested || sameIndentList ? parseBlock(next.indent) : null;
  }

  function parseBlock(indent) {
    const asList = isItem(rows[position]);
    const result = asList ? [] : {};
    while (position < rows.length && rows[position].indent === indent) {
      const row = rows[position];
      if (isItem(row) !== asList) break;
      if (asList) {
        const rest = row.text.slice(1).trimStart();
        if (rest && !/^["'[]/.test(rest) && findColon(rest) >= 0) {
          // "- key: value" starts a map: reinterpret the rest as a deeper row.
          rows[position] = { ...row, indent: indent + row.text.length - rest.length, text: rest };
          result.push(parseBlock(rows[position].indent));
        } else {
          position += 1;
          result.push(rest ? parseScalar(rest, row.line) : parseChild(indent, false));
        }
      } else {
        const [key, value] = splitEntry(row.text, row.line);
        if (Object.hasOwn(result, key)) throw yamlError(row.line, `이름이 중복되었습니다 (${key})`);
        position += 1;
        result[key] = value ? parseScalar(value, row.line) : parseChild(indent, true);
      }
    }
    return result;
  }

  if (!rows.length) return {};
  const parsed = parseBlock(rows[0].indent);
  if (position < rows.length) throw yamlError(rows[position].line, '들여쓰기가 맞지 않습니다');
  return parsed;
}

function formatScalar(value) {
  if (value === null || value === undefined) return '';
  const text = nfc(value);
  if (typeof value !== 'string') return text;
  let plain = !/[,[\]\r\n]/.test(text) && findComment(text) < 0;
  try {
    plain &&= !/^-(\s|$)/.test(text) && parseScalar(text, 0) === text;
  } catch {
    plain = false;
  }
  return plain ? text : JSON.stringify(text);
}

function formatEntry(key, value) {
  if (!Array.isArray(value)) return [`${key}: ${formatScalar(value)}`.trimEnd()];
  if (!value.some(isObject)) return [`${key}: [${value.map(formatScalar).join(', ')}]`];
  return [
    `${key}:`,
    ...value.flatMap((item) =>
      Object.entries(item)
        .flatMap(([name, inner]) => formatEntry(name, inner))
        .map((line, index) => (index === 0 ? '  - ' : '    ') + line),
    ),
  ];
}

// ---------------------------------------------------------------- frontmatter

function splitFrontmatter(text) {
  const lines = text.split('\n');
  const end = lines[0].trimEnd() === '---' ? lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---') : -1;
  if (end < 0) return { front: null, body: text };
  return {
    front: lines.slice(1, end).map((line) => line.replace(/\r$/, '')),
    body: lines.slice(end + 1).join('\n'),
  };
}

/** Returns { data, body, error }. A broken block never hides the body from search. */
export function parseFrontmatter(source) {
  const { front, body } = splitFrontmatter(normalizeText(source));
  if (!front) return { data: {}, body, error: null };
  try {
    // The leading newline stands for the opening ---, so error line numbers match the file.
    const data = parseYaml(`\n${front.join('\n')}`);
    if (!isObject(data)) throw new Error('"이름: 값" 형식이 아닙니다');
    return { data, body, error: null };
  } catch (error) {
    return { data: {}, body, error: `속성(Frontmatter) ${error.message}` };
  }
}

/** Change only the given keys; other lines and the body stay as they are. undefined removes a key. */
export function patchFrontmatter(source, patch) {
  const text = normalizeText(source);
  const before = parseFrontmatter(text);
  if (before.error) throw new Error(before.error);
  const { front, body } = splitFrontmatter(text);
  const lines = front ?? [];
  for (const [key, value] of Object.entries(patch)) {
    const start = lines.findIndex(
      (line) => /^[^\s#-]/.test(line) && splitEntry(line, 0)[0] === key,
    );
    let end = start + 1;
    while (start >= 0 && end < lines.length && /^(\s+\S|-(\s|$))/.test(lines[end])) end += 1;
    const replacement = value === undefined ? [] : formatEntry(key, value);
    if (start < 0) lines.push(...replacement);
    else lines.splice(start, end - start, ...replacement);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const result = ['---', ...lines, '---', ''].join(eol) + body;
  const after = parseFrontmatter(result);
  if (after.error) throw new Error(after.error);
  return result;
}

// ---------------------------------------------------------------- data files

function readJsonObject(filePath) {
  let data;
  try {
    data = JSON.parse(readText(filePath));
  } catch (error) {
    throw new Error(`${filePath}: ${error.message}`);
  }
  if (!isObject(data)) throw new Error(`${filePath}: 최상위가 { } 형식이어야 합니다`);
  return data;
}

export const saveJson = (filePath, data) => writeText(filePath, `${JSON.stringify(data, null, 2)}\n`);

export function loadState() {
  const state = readJsonObject(PATHS.state);
  for (const key of ['version', 'activeSearchEngine', 'lastSyncAt', 'archivePath']) {
    if (!Object.hasOwn(state, key)) throw new Error(`${PATHS.state}: ${key} 항목이 없습니다`);
  }
  return state;
}

/** Shape: { "brain/notes/a.md": { "project": { "value": "기타", "confirmedAt": "...", "rule"?: "..." } } } */
export function loadConfirmed() {
  const entries = Object.entries(readJsonObject(PATHS.confirmed));
  const isValid = (fields) =>
    isObject(fields) && Object.values(fields).every((item) => isObject(item) && Object.hasOwn(item, 'value'));
  const broken = entries.find(([, fields]) => !isValid(fields));
  if (broken) throw new Error(`${PATHS.confirmed}: ${broken[0]}의 형식이 올바르지 않습니다 (confirm 명령으로 기록하세요)`);
  return Object.fromEntries(entries.map(([key, fields]) => [toPosix(key), fields]));
}

/** Shape: { "words": [{ "word": "취업", "also": ["취직"] }], "cases": [{ "query": "...", "path": "..." | null }] } */
export function loadSearchWords() {
  if (!fs.existsSync(absolute(PATHS.searchWords))) return { words: [], cases: [] };
  const { words, cases } = readJsonObject(PATHS.searchWords);
  const isValid = Array.isArray(words) && Array.isArray(cases)
    && words.every((item) => isObject(item) && typeof item.word === 'string' && Array.isArray(item.also))
    && cases.every((item) => isObject(item) && typeof item.query === 'string');
  if (!isValid) throw new Error(`${PATHS.searchWords}: 형식이 올바르지 않습니다 (learn 명령으로 기록하세요)`);
  return { words, cases };
}

export function loadFileMeta() {
  return readText(PATHS.fileMeta).split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    let card;
    try {
      card = JSON.parse(line);
    } catch (error) {
      throw new Error(`${PATHS.fileMeta} ${index + 1}번째 줄: ${error.message}`);
    }
    if (!isObject(card) || typeof card.path !== 'string' || !card.path) {
      throw new Error(`${PATHS.fileMeta} ${index + 1}번째 줄: path 항목이 없습니다`);
    }
    return [{ ...card, path: toPosix(card.path) }];
  });
}

/** Write one card per path; a later card replaces an earlier one. */
export function saveFileMeta(cards) {
  const byPath = new Map(cards.map((card) => [card.path, card]));
  writeText(PATHS.fileMeta, [...byPath.values()].map((card) => `${JSON.stringify(card)}\n`).join(''));
}

/**
 * Active rules, written as: 1. **name** (추가: YYYY-MM-DD) description
 * start and end are line indexes, so a rule can be removed with its continuation lines.
 */
export function parseRules(text) {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((line) => line.startsWith('## 활성 규칙'));
  const rules = [];
  for (let index = first + 1; first >= 0 && index < lines.length && !lines[index].startsWith('## '); index += 1) {
    const numbered = lines[index].match(/^\d+\.\s+(.+)$/);
    if (numbered) rules.push({ start: index, end: index + 1, text: numbered[1].trim() });
    else if (/^\s+\S/.test(lines[index]) && rules.length) {
      rules.at(-1).end = index + 1;
      rules.at(-1).text += ` ${lines[index].trim()}`;
    }
  }
  return rules.map((rule) => {
    const [, name, addedAt = '', description] =
      rule.text.match(/^\*\*(.+?)\*\*(?:\s*\(추가:\s*(\d{4}-\d{2}-\d{2})\))?\s*(.*)$/) ?? [null, rule.text, '', ''];
    return { ...rule, name: name.trim(), addedAt, description };
  });
}

export const loadRules = () => parseRules(readText(PATHS.rules));

function validateProjects(projects) {
  if (!Array.isArray(projects)) throw new Error(`${PATHS.projects}: projects 목록이 없습니다`);
  const names = new Set();
  for (const project of projects) {
    if (!isObject(project) || !project.name || !project.status) {
      throw new Error(`${PATHS.projects}: 모든 프로젝트에 name과 status가 필요합니다`);
    }
    const key = toKey(project.name);
    if (names.has(key)) throw new Error(`${PATHS.projects}: 프로젝트 이름 중복 (${project.name})`);
    names.add(key);
  }
  return projects;
}

export function loadProjects() {
  let data;
  try {
    data = parseYaml(readText(PATHS.projects));
  } catch (error) {
    throw new Error(`${PATHS.projects} ${error.message}`);
  }
  return validateProjects(data.projects);
}

/** Replace the project list while keeping the comment header of the file. */
export function saveProjects(projects) {
  const lines = readText(PATHS.projects).split(/\r?\n/);
  const headerEnd = lines.findIndex((line) => !line.startsWith('#'));
  const header = lines.slice(0, Math.max(headerEnd, 0));
  const text = [...header, ...formatEntry('projects', validateProjects(projects)), ''].join('\n');
  validateProjects(parseYaml(text).projects);
  writeText(PATHS.projects, text);
}

// ---------------------------------------------------------------- documents

export const toList = (value) =>
  (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map((item) => nfc(item ?? '').trim().replace(/^#/, ''))
    .filter(Boolean);

function makeDocument({
  path: docPath, abs = null, meta, body = '', error = null, registered = true, fallbackDate = '', fallbackKind,
}) {
  const pick = (key, fallback) => nfc(meta[key] ?? fallback).trim();
  const heading = body.match(/^#\s+(.+)$/m)?.[1];
  return {
    path: docPath,
    abs, // null when the original lives in the archive
    archived: abs === null,
    archiveLocation: abs === null ? toPosix(meta.archiveLocation ?? '') : '',
    registered,
    title: pick('title', heading ?? path.posix.basename(docPath).replace(/\.md$/i, '')),
    summary: pick('summary', ''),
    kind: pick('kind', fallbackKind),
    project: pick('project', '기타'),
    tags: toList(meta.tags),
    date: pick('date', fallbackDate),
    meta,
    body,
    error,
  };
}

/** Load everything searchable: files under brain/ plus archive cards from file-meta.jsonl. */
export function loadDocuments() {
  // If a path appears twice, the last card wins.
  const cards = new Map(loadFileMeta().map((card) => [card.path, card]));
  const documents = listFiles(PATHS.brain)
    .filter((file) => !NOT_KNOWLEDGE.has(file.path))
    .map((file) => {
      const extension = path.extname(file.path).toLowerCase();
      const isMarkdown = extension === '.md';
      const text = TEXT_EXTENSIONS.has(extension) ? readText(file.abs) : '';
      const card = cards.get(file.path);
      const parsed = isMarkdown
        ? parseFrontmatter(text)
        : { data: card && !card.archived ? card : {}, body: text };
      cards.delete(file.path);
      return makeDocument({
        path: file.path,
        abs: file.abs,
        registered: Object.keys(parsed.data).length > 0,
        meta: parsed.data,
        body: parsed.body,
        error: parsed.error,
        fallbackDate: modifiedDate(file.abs),
        fallbackKind: isMarkdown ? '노트' : '파일',
      });
    });
  const archived = [...cards.values()]
    .filter((card) => card.archived)
    .map((card) => makeDocument({ path: card.path, meta: card, fallbackKind: '창고' }));
  return [...documents, ...archived];
}

// ---------------------------------------------------------------- confirmed vs AI estimate

export const statusLabel = (confirmed) => (confirmed ? '[확정]' : '[AI 추정]');

const canonical = (value) =>
  Array.isArray(value) ? JSON.stringify(value.map(toKey).sort()) : toKey(value ?? '');

export const sameValue = (a, b) => canonical(a) === canonical(b);

/** Current value of a standard or custom property. */
export function getField(doc, field) {
  if (Object.hasOwn(doc, field)) return doc[field];
  return Object.hasOwn(doc.meta, field) ? doc.meta[field] : undefined;
}

/** One field is confirmed only while its current value equals the human-approved value. */
export function isFieldConfirmed(doc, field, confirmed) {
  const approved = Object.hasOwn(confirmed, doc.path) ? confirmed[doc.path] : {};
  return Object.hasOwn(approved, field) && sameValue(approved[field].value, getField(doc, field));
}

/** A document is confirmed when it has approved fields and none of them has drifted. */
export function isDocumentConfirmed(doc, confirmed) {
  const fields = Object.hasOwn(confirmed, doc.path) ? Object.keys(confirmed[doc.path]) : [];
  return fields.length > 0 && fields.every((field) => isFieldConfirmed(doc, field, confirmed));
}

// ---------------------------------------------------------------- sensitive information

function passesLuhn(digits) {
  const sum = [...digits].reverse().reduce((total, char, index) => {
    const value = Number(char) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

function passesResidentChecksum(digits) {
  const weights = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5];
  const sum = weights.reduce((total, weight, index) => total + weight * Number(digits[index]), 0);
  return (11 - (sum % 11)) % 10 === Number(digits[12]);
}

const onlyDigits = (text) => text.replace(/\D/g, '');
const PHONE = /^0(?:1\d|2|[3-7]\d)\d{7,8}$/;

const SENSITIVE_PATTERNS = [
  {
    type: '비밀번호',
    regex: /(?:비밀\s?번호|비번|패스워드|암호|password|passwd|\bpwd?\b)[ \t*`"']*(?:[:=]|은|는|이|가|is\b)[ \t*`"']*(\S{4,})/gi,
    accept: (value, line, matched) =>
      /[a-z0-9]/i.test(value) && (/[:=]/.test(matched.slice(0, -value.length)) || /\d/.test(value)),
  },
  {
    type: '인증번호',
    regex: /(?:인증\s?(?:번호|코드)|\botp\b|verification code)[^\d\n]{0,8}(\d{4,8})(?!\d|\s?년)/gi,
  },
  { type: '인증번호', regex: /(?<!\d)(\d{4,8})\]?\s?(?:은|는|이|가)?\s?인증\s?(?:번호|코드)/g },
  {
    type: '주민등록번호',
    regex: /(?<!\d)(\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\s?-?\s?[1-8]\d{6})(?!\d)/g,
    accept: (value, line) => value.includes('-') || /주민/.test(line) || passesResidentChecksum(onlyDigits(value)),
  },
  {
    type: '카드번호',
    regex: /(?<![\d-])([2-69]\d{3}(?:[- ]?\d{4}){3}|3[47]\d{2}[- ]?\d{6}[- ]?\d{5})(?![\d-])/g,
    accept: (value) => passesLuhn(onlyDigits(value)),
  },
  {
    type: '계좌번호',
    regex: /(?:계좌|은행|뱅크|농협|신협|새마을금고|account\s?(?:no|number))[^\d\n]{0,20}(\d[\d -]{8,20}\d)(?!\d)/gi,
    accept: (value) => {
      const digits = onlyDigits(value);
      const isDate = /^(?:19|20)\d{2}-\d{1,2}-\d{1,2}(?:\s|$)/.test(value);
      return digits.length >= 10 && digits.length <= 16 && !PHONE.test(digits) && !isDate;
    },
  },
];

const EMAIL = String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+`;
const EMAIL_END = new RegExp(`(?:^|[\\s:=])${EMAIL}$`);
const EMAIL_THEN_WORD = new RegExp(`(?:^|[\\s:=])${EMAIL}[\\s,/|]+(\\S+)$`);
const looksLikePassword = (word) =>
  /^\S{6,40}$/.test(word) && /[a-z]/i.test(word) && /\d/.test(word) && !/[가-힣@]|:\/\/|^www\./.test(word);

/** An address followed by a password-like word is a login, even without the word "password". */
function findLogins(lines) {
  const filled = lines.map((line, index) => ({ line: line.trim(), number: index + 1 })).filter(({ line }) => line);
  return filled.flatMap(({ line, number }, index) => {
    const sameLine = line.match(EMAIL_THEN_WORD)?.[1];
    const nextLine = EMAIL_END.test(line) && filled[index + 1]?.line;
    return [sameLine, nextLine].some((word) => word && looksLikePassword(word)) ? [{ type: '로그인 정보', line: number }] : [];
  });
}

/** Returns [{ type, line }]. The secret itself is never returned, so reports cannot leak it. */
export function detectSensitive(text) {
  const lines = normalizeText(text).split(/\r?\n/).map((line) => line.normalize('NFKC'));
  const found = lines.flatMap((line, index) => {
    const types = SENSITIVE_PATTERNS.filter(({ regex, accept = () => true }) =>
      [...line.matchAll(regex)].some((match) => accept(match[1], line, match[0])),
    ).map(({ type }) => type);
    return [...new Set(types)].map((type) => ({ type, line: index + 1 }));
  });
  return [...found, ...findLogins(lines)];
}

// ---------------------------------------------------------------- search plugin contract
// A plugin is system/tools/search/<name>.mjs and exports:
//   search({ query, filters, limit, documents, confirmed }) -> SearchResult[] (or a Promise)
//   filters: { project?: string, tag?: string, confirmed?: boolean }
//   suggest (optional): same input and output as search; weak candidates used only when search finds nothing
//   info (optional): { label, description } shown in the dashboard

const RESULT_TYPES = Object.freeze({
  path: 'string',
  title: 'string',
  summary: 'string',
  kind: 'string',
  project: 'string',
  tags: 'array',
  date: 'string',
  confirmed: 'boolean',
  archived: 'boolean',
  archiveLocation: 'string',
  score: 'number',
  snippet: 'string',
});

export function makeSearchResult(doc, confirmed, score, snippet) {
  const { path: docPath, title, summary, kind, project, tags, date, archived, archiveLocation } = doc;
  return {
    path: docPath, title, summary, kind, project, tags, date, archived, archiveLocation,
    confirmed: isDocumentConfirmed(doc, confirmed), score, snippet,
  };
}

function validateResults(results, documents, confirmed) {
  if (!Array.isArray(results)) throw new Error('검색 엔진이 배열을 반환하지 않았습니다');
  const byPath = new Map(documents.map((doc) => [doc.path, doc]));
  for (const result of results) {
    for (const [field, type] of Object.entries(RESULT_TYPES)) {
      const actual = Array.isArray(result[field]) ? 'array' : typeof result[field];
      if (actual !== type) throw new Error(`검색 엔진 규격 오류: ${field}는 ${type}이어야 합니다`);
    }
    const doc = byPath.get(result.path);
    if (!doc) throw new Error(`검색 엔진이 없는 문서를 반환했습니다: ${result.path}`);
    if (result.confirmed !== isDocumentConfirmed(doc, confirmed)) {
      throw new Error(`검색 엔진의 확정 표시가 기록과 다릅니다: ${result.path}`);
    }
  }
  return results;
}

export async function loadSearchPlugin(name = loadState().activeSearchEngine) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`검색 엔진 이름이 올바르지 않습니다: ${name}`);
  const file = absolute(`${PATHS.searchPlugins}/${name}.mjs`);
  if (!fs.existsSync(file)) throw new Error(`검색 엔진 파일이 없습니다: ${relative(file)}`);
  // The version suffix makes a running dashboard pick up an edited engine.
  const url = pathToFileURL(file);
  url.search = `v=${fs.statSync(file).mtimeMs}`;
  const plugin = await import(url);
  if (typeof plugin.search !== 'function') throw new Error(`검색 엔진에 search 함수가 없습니다: ${name}`);
  return plugin;
}

/** Every engine file in the plugin folder, including ones that fail to load. */
export async function listSearchEngines() {
  const active = loadState().activeSearchEngine;
  const names = fs.readdirSync(absolute(PATHS.searchPlugins))
    .filter((name) => /^[a-z0-9-]+\.mjs$/.test(name))
    .map((name) => name.slice(0, -4));
  return Promise.all(names.map(async (name) => {
    try {
      const { info = {} } = await loadSearchPlugin(name);
      return { name, active: name === active, label: String(info.label ?? name), description: String(info.description ?? ''), error: null };
    } catch (error) {
      return { name, active: name === active, label: name, description: '', error: error.message };
    }
  }));
}

const MAX_SUGGESTIONS = 3;

/** Run one engine (the active one by default). suggestions are unverified hints, never results. elapsedMs covers the engine only, not file loading. */
export async function searchBrain({ query, filters = {}, limit = 10, confirmed = loadConfirmed(), engine }) {
  const documents = loadDocuments();
  const { words } = loadSearchWords();
  const plugin = await loadSearchPlugin(engine);
  const startedAt = performance.now();
  const results = await plugin.search({ query, filters, limit, documents, confirmed, words });
  const elapsedMs = performance.now() - startedAt;
  const suggestions = results.length || !plugin.suggest
    ? []
    : await plugin.suggest({ query, filters, limit: MAX_SUGGESTIONS, documents, confirmed, words });
  return {
    elapsedMs,
    otherWords: plugin.listOtherWords?.({ query, words }) ?? [],
    suggestions: validateResults(suggestions, documents, confirmed),
    results: validateResults(results, documents, confirmed),
    broken: documents.filter((doc) => doc.error),
  };
}
