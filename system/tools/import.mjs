// Bulk import: split KakaoTalk exports and Notepad files into one note per memo.
// planImport() only reads. applyImport() writes new notes and never touches the source files.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup } from './actions.mjs';
import {
  PATHS, ROOT, absolute, detectSensitive, findExisting, formatDate, hashFile, isInside, loadConfirmed, loadDocuments,
  normalizeText, patchFrontmatter, relative, saveJson, toPosix, writeText,
} from './core.mjs';

const FOLDER = `${PATHS.notes}/옮긴_메모`;
const EXTENSIONS = new Set(['.txt', '.md', '.csv']);
export const DEFAULT_GAP_MINUTES = 5;
const LONG_MEMO = 3000;
const TITLE_LENGTH = 40;

// ---------------------------------------------------------------- reading

/** Older Notepad files are often CP949, so guess strictly and refuse what cannot be read. */
function decode(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  for (const encoding of ['utf-8', 'euc-kr']) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
      if (!text.includes('\0')) return text;
    } catch {
      // Try the next encoding.
    }
  }
  throw new Error('글자를 읽을 수 없는 파일입니다');
}

const readSource = (file) => normalizeText(decode(fs.readFileSync(file))).replace(/\r\n?/g, '\n');

function listSources(input) {
  const target = findExisting(input, process.cwd());
  if (!target) throw new Error(`파일이나 폴더가 없습니다: ${toPosix(input)}`);
  if (isInside(ROOT, fs.realpathSync(target))) throw new Error('이미 Clear Brain 폴더 안에 있는 파일입니다. "새 파일 정리해줘"를 쓰세요');
  if (fs.statSync(target).isFile()) {
    if (!EXTENSIONS.has(path.extname(target).toLowerCase())) throw new Error('txt, md, csv 파일만 옮길 수 있습니다');
    return { files: [target], ignored: 0 };
  }
  const entries = fs.readdirSync(target, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile());
  const files = entries.map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => EXTENSIONS.has(path.extname(file).toLowerCase())).sort();
  return { files, ignored: entries.length - files.length };
}

// ---------------------------------------------------------------- KakaoTalk formats

const TIME = String.raw`(오전|오후|AM|PM)?\s?(\d{1,2}):(\d{2})(?::\d{2})?`;
const DATE = String.raw`(\d{4})(?:년|\.|-)\s?(\d{1,2})(?:월|\.|-)\s?(\d{1,2})(?:일|\.)?`;
// A memo can contain a bare date line, so a day header needs its dashes (PC) or its weekday (mobile).
const PC_DAY = new RegExp(`^-{5,}\\s*${DATE}.*-{5,}$`);
const MOBILE_DAY = new RegExp(`^${DATE}\\s*[월화수목금토일]요일$`);
const PC_MESSAGE = new RegExp(`^\\[(.+?)\\] \\[${TIME}\\] ?(.*)$`);
const MOBILE_MESSAGE = new RegExp(`^${DATE},?\\s${TIME}, (.+?) : (.*)$`);
const MOBILE_NOTICE = new RegExp(`^${DATE},?\\s${TIME}(?:, .*)?$`);
const HEADER = /카카오톡 대화|^저장한 날짜|^Date,User,Message/;
const ATTACHMENT = /^(?:사진(?: \d+장)?|동영상|이모티콘|음성메시지|삭제된 메시지입니다\.?|파일: .+|<(?:사진|동영상).*>)$/;

function makeTime(year, month, day, half, hour, minute) {
  const afternoon = half === '오후' || half === 'PM';
  const hours = half ? (Number(hour) % 12) + (afternoon ? 12 : 0) : Number(hour);
  return new Date(Number(year), Number(month) - 1, Number(day), hours, Number(minute));
}

/** RFC 4180 rows with the line on which each row starts. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const endRow = () => {
    row.push(cell);
    if (row.some(Boolean)) rows.push({ line: start, cells: row });
    row = [];
    cell = '';
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\n') line += 1;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; } else if (char === '\n') { endRow(); start = line; } else cell += char;
  }
  endRow();
  return rows;
}

/** Messages as { at, sender, text, line }. */
function parseKakao(text) {
  if (text.startsWith('Date,User,Message')) {
    return parseCsv(text).slice(1).map(({ line, cells: [stamp = '', sender = '', ...rest] }) => {
      const parts = stamp.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
      if (!parts || rest.length !== 1) throw new Error(`카카오톡 파일의 ${line}번째 줄을 읽지 못했습니다`);
      const [, year, month, day, hour, minute] = parts;
      return { at: makeTime(year, month, day, '', hour, minute), sender, text: rest[0], line };
    });
  }
  const lines = text.split('\n');
  const dayHeader = lines.some((line) => PC_DAY.test(line.trim())) ? PC_DAY : MOBILE_DAY;
  const messages = [];
  let day = null;
  let current = null;
  for (const [index, line] of lines.entries()) {
    const mobile = dayHeader === MOBILE_DAY && line.match(MOBILE_MESSAGE);
    const pc = !mobile && day && line.match(PC_MESSAGE);
    const dayLine = line.trim().match(dayHeader);
    if (mobile) {
      const [, year, month, date, half, hour, minute, sender, body] = mobile;
      current = { at: makeTime(year, month, date, half, hour, minute), sender, text: body, line: index + 1 };
      messages.push(current);
    } else if (pc) {
      const [, sender, half, hour, minute, body] = pc;
      current = { at: makeTime(...day, half, hour, minute), sender, text: body, line: index + 1 };
      messages.push(current);
    } else if (dayLine) {
      day = dayLine.slice(1, 4);
      current = null;
    } else if (dayHeader === MOBILE_DAY && MOBILE_NOTICE.test(line.trim())) {
      current = null;
    } else if (current) {
      current.text += `\n${line}`;
    }
  }
  return messages;
}

/** Messages sent within the gap belong to one thought. */
function groupMessages(messages, gapMinutes) {
  const groups = [];
  let last = null;
  for (const message of messages) {
    const near = last && message.at - last.at >= 0 && message.at - last.at <= gapMinutes * 60_000;
    if (near && gapMinutes > 0) groups.at(-1).push(message);
    else groups.push([message]);
    last = message;
  }
  return groups;
}

// ---------------------------------------------------------------- plan

const makeKey = (text) => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 24);

function makeTitle(text, fileName) {
  const name = fileName?.replace(/(?:\s*-\s*)?(?:복사본|copy)(?:\s*\(\d+\))?$/i, '').trim();
  const useful = name && !/^(?:새 텍스트 문서|제목 없음|무제|untitled|new text document|memo|메모)?[\s\d()_-]*$/i.test(name);
  const first = text.split('\n').map((line) => line.replace(/^[#\s*-]+/, '').trim()).find(Boolean) ?? '메모';
  const title = [...(useful ? name : first).replace(/\s+/g, ' ')];
  return title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH).join('')}…` : title.join('');
}

function readMemos(file, gapMinutes) {
  const text = readSource(file);
  const name = path.basename(file);
  if (!HEADER.test(text.split('\n').slice(0, 5).join('\n')) && !/^.*카카오톡 대화/.test(text)) {
    if (path.extname(file).toLowerCase() === '.csv') throw new Error('카카오톡에서 내보낸 csv만 읽을 수 있습니다');
    const memo = { source: '메모장', date: formatDate(fs.statSync(file).mtime), text: text.trim(), file: name, line: 1, title: path.parse(file).name };
    return { memos: text.trim() ? [memo] : [], attachments: 0, kakao: false };
  }
  const messages = parseKakao(text);
  if (!messages.length) throw new Error('카카오톡 파일로 보이지만 모양을 알아보지 못했습니다');
  if (new Set(messages.map(({ sender }) => sender)).size > 1) {
    throw new Error('보낸 사람이 여러 명입니다. 다른 사람의 대화가 섞이지 않도록 "나와의 채팅"만 옮길 수 있습니다');
  }
  const written = messages.filter((message) => message.text.trim() && !ATTACHMENT.test(message.text.trim()));
  const memos = groupMessages(written, gapMinutes).map((group) => ({
    source: '카톡', date: formatDate(group[0].at), text: group.map((message) => message.text.trim()).join('\n'), file: name, line: group[0].line,
  }));
  return { memos, attachments: messages.length - written.length, kakao: true };
}

/** Secrets are often split over two messages, so the joined text is checked as well. */
function findSecrets(memo) {
  const types = [memo.text, memo.text.replace(/\n+/g, ' '), memo.title ?? ''].flatMap(detectSensitive).map(({ type }) => type);
  return [...new Set(types)];
}

/** Read everything and report what would happen. Nothing is written. */
export function planImport(input, { gapMinutes = DEFAULT_GAP_MINUTES, recent } = {}) {
  const { files, ignored } = listSources(input);
  const known = new Set(loadDocuments().map((doc) => doc.meta.importKey).filter(Boolean));
  const plan = { files: files.length, ignored, memos: [], duplicates: 0, attachments: 0, secrets: [], unreadable: [], long: [] };
  for (const file of files) {
    try {
      const { memos, attachments } = readMemos(file, gapMinutes);
      plan.attachments += attachments;
      for (const memo of memos) {
        const types = findSecrets(memo);
        if (types.length) {
          plan.secrets.push({ file: memo.file, line: memo.line, types });
          continue;
        }
        const key = makeKey(memo.text);
        if (known.has(key)) {
          plan.duplicates += 1;
          continue;
        }
        known.add(key);
        const ready = { ...memo, key, title: makeTitle(memo.text, memo.title) };
        plan.memos.push(ready);
      }
    } catch (error) {
      plan.unreadable.push({ file: path.basename(file), reason: error.message });
    }
  }
  plan.found = plan.memos.length;
  if (recent) plan.memos = plan.memos.sort((a, b) => a.date.localeCompare(b.date)).slice(-recent);
  plan.long = plan.memos.filter(({ text }) => text.length > LONG_MEMO).map(({ file, title, text }) => ({ file, title, length: text.length }));
  return plan;
}

// ---------------------------------------------------------------- apply and undo

const slug = (title) =>
  [...title.replace(/https?:\/\//g, '').replace(/[^\p{L}\p{N}]+/gu, '_')].slice(0, 30).join('').replace(/^_+|_+$/g, '') || '메모';

const makeNote = ({ title, date, source, text, key }, batch) =>
  `${patchFrontmatter('', { title, date, source, importBatch: batch, importKey: key })}${text}\n`;

const inBatch = (batch) => loadDocuments().filter((doc) => doc.meta.importBatch === batch);

export function applyImport(input, options) {
  const plan = planImport(input, options);
  if (!plan.memos.length) return { ...plan, batch: null, folder: null, backup: null };
  const saved = backup();
  const today = formatDate(new Date());
  const used = new Set(loadDocuments().map((doc) => doc.meta.importBatch));
  let number = 1;
  while (used.has(`${today}-${number}`)) number += 1;
  const batch = `${today}-${number}`;
  fs.mkdirSync(absolute(FOLDER), { recursive: true });
  const written = [];
  try {
    for (const memo of plan.memos) {
      const base = `${FOLDER}/${memo.date.slice(2).replaceAll('-', '')}_${slug(memo.title)}`;
      let file = `${base}.md`;
      for (let copy = 2; fs.existsSync(absolute(file)); copy += 1) file = `${base}-${copy}.md`;
      written.push(file);
      writeText(file, makeNote(memo, batch));
    }
  } catch (error) {
    for (const file of written) fs.rmSync(absolute(file), { force: true });
    throw error;
  }
  return { ...plan, batch, folder: FOLDER, backup: saved.folder };
}

/** Remove one import after a backup. Notes edited or archived since then stay. */
export function undoImport(batch) {
  const documents = inBatch(batch);
  if (!documents.length) throw new Error(`옮긴 묶음을 찾지 못했습니다: ${batch}`);
  const untouched = documents.filter((doc) => makeKey(doc.body) === doc.meta.importKey);
  const kept = documents.filter((doc) => !untouched.includes(doc)).map((doc) => doc.path);
  const saved = backup();
  const confirmed = loadConfirmed();
  for (const doc of untouched) delete confirmed[doc.path];
  saveJson(PATHS.confirmed, confirmed);
  for (const doc of untouched) {
    const copy = path.join(absolute(saved.folder), relative(doc.abs));
    if (hashFile(copy) !== hashFile(doc.abs)) throw new Error(`백업과 다른 파일이 있어 멈췄습니다: ${doc.path}`);
    fs.rmSync(doc.abs);
  }
  return { removed: untouched.length, kept, backup: saved.folder };
}
