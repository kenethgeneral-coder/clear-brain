// Mechanical self-diagnosis shared by the CLI and the dashboard. Returns data, never prints.
import fs from 'node:fs';
import path from 'node:path';
import {
  PATHS, ROOT, TEXT_EXTENSIONS, detectSensitive, findExisting, formatDateTime, hashFile, listFiles,
  loadConfirmed, loadDocuments, loadFileMeta, loadProjects, loadSearchPlugin, loadSearchWords, loadState, readText, relative,
  toKey, toPosix,
} from './core.mjs';

// Each check returns { errors?, warnings?, note }.

/** Files the doctor inspects. Backups are old copies, so their problems are not repeated. */
const projectFiles = () =>
  [...listFiles(), ...listFiles(PATHS.skills)].filter((file) => !file.path.startsWith(`${PATHS.backups}/`));

function checkSyncFolder() {
  const root = toPosix(ROOT);
  const envRoots = [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial];
  const insideOneDrive = envRoots
    .filter(Boolean)
    .some((dir) => `${toKey(root)}/`.startsWith(`${toKey(toPosix(dir))}/`));
  const syncName = root.split('/').find((part) =>
    /^(onedrive|dropbox|google ?drive|my drive|내 드라이브|icloud ?drive|iclouddrive|naver ?mybox|mybox|synologydrive)(?![a-z가-힣])/i.test(part));
  const warnings = insideOneDrive || syncName
    ? [`동기화 폴더 안에 있습니다 (${syncName ?? 'OneDrive'}). 파일 충돌이 날 수 있으니 일반 폴더로 옮기세요`]
    : [];
  return { warnings, note: root };
}

function checkGuides() {
  const text = readText(PATHS.agents);
  const count = text.replace(/\r?\n$/, '').split('\n').length;
  const warnings = count > 200 ? [`AGENTS.md가 ${count}줄입니다. 200줄 이하로 줄이세요`] : [];
  // A CLAUDE.md holding only the import line is the expected connector, not a conflict.
  const connector = findExisting(PATHS.claude) ? readText(PATHS.claude).trim() : '';
  const linked = /^@(?:\.\/)?AGENTS\.md\s*$/m.test(connector);
  const connectorOnly = linked && !connector.includes('\n');
  if (!linked) warnings.push('CLAUDE.md에 @AGENTS.md 줄이 없어 지침이 자동으로 읽히지 않습니다');
  else if (!connectorOnly) warnings.push('CLAUDE.md에 다른 지시가 더 있습니다. AGENTS.md와 충돌하는지 확인하세요');
  return { warnings, note: `${count}줄${connectorOnly ? ', CLAUDE.md 정상 연결' : ''}` };
}

async function checkSyntax() {
  const errors = [];
  const attempt = async (action) => {
    try {
      await action();
    } catch (error) {
      errors.push(error.message);
    }
  };
  await attempt(loadState);
  await attempt(loadConfirmed);
  await attempt(loadFileMeta);
  await attempt(loadSearchWords);
  await attempt(() => {
    if (!loadProjects().some((project) => project.name === '기타')) {
      throw new Error(`${PATHS.projects}: 기본 프로젝트 '기타'가 없습니다`);
    }
  });
  await attempt(() => loadSearchPlugin());
  await attempt(() => {
    errors.push(...loadDocuments().filter((doc) => doc.error).map((doc) => `${doc.path}: ${doc.error}`));
  });
  return { errors: [...new Set(errors)], note: '필수 데이터, 검색 엔진, 문서 속성' };
}

function extractLinks(markdown) {
  const text = markdown.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').replace(/`[^`\n]*`/g, '');
  const standard = [...text.matchAll(/\]\(\s*(<[^>\n]+>|(?:[^\s()]|\([^\s()]*\))+)(?:\s+["'][^\n]*?["'])?\s*\)/g)]
    .map((match) => ({ target: match[1].replace(/^<|>$/g, ''), wiki: false }));
  const wiki = [...text.matchAll(/\[\[([^\]\n]+)\]\]/g)]
    .map((match) => ({ target: match[1].split('|')[0].trim(), wiki: true }));
  return [...standard, ...wiki];
}

function linkExists(link, file, wikiNames, archivedPaths) {
  if (/^(?:[a-z][a-z\d+.-]+:|\/\/)/i.test(link.target)) return true;
  let target = link.target.split('#')[0];
  if (!target) return true;
  if (link.wiki) return wikiNames.has(toKey(target).replace(/\.md$/, ''));
  try {
    target = decodeURIComponent(target);
  } catch {
    // A literal % in a file name is valid; use the target as written.
  }
  const base = target.startsWith('/') ? ROOT : path.dirname(file.abs);
  target = target.replace(/^\//, '');
  return findExisting(target, base) !== null || archivedPaths.has(relative(path.resolve(base, target)));
}

function checkLinks() {
  const files = projectFiles();
  const documents = loadDocuments();
  const archivedPaths = new Set(documents.filter((doc) => doc.archived).map((doc) => doc.path));
  const wikiNames = new Set([...files.map((file) => file.path), ...archivedPaths].flatMap((filePath) => {
    const full = toKey(filePath).replace(/\.md$/, '');
    return [full, path.posix.basename(full)];
  }));
  const sources = files.filter((file) => /\.md$/i.test(file.path) && !file.path.startsWith('system/'));
  let count = 0;
  const warnings = sources.flatMap((file) => {
    const links = extractLinks(readText(file.abs));
    count += links.length;
    return links.filter((link) => !linkExists(link, file, wikiNames, archivedPaths)).map((link) => `${file.path} → ${link.target}`);
  });
  const known = new Set(documents.map((doc) => doc.path));
  warnings.push(...Object.keys(loadConfirmed())
    .filter((docPath) => !known.has(docPath))
    .map((docPath) => `${PATHS.confirmed} → ${docPath}`));
  for (const card of loadFileMeta()) {
    const isLocal = findExisting(card.path) !== null;
    if (!card.archived && !isLocal) warnings.push(`${PATHS.fileMeta} → ${card.path}`);
    if (card.archived && isLocal) warnings.push(`${card.path}: 로컬과 창고에 같은 경로가 있습니다`);
    if (card.archived && !findExisting(`${card.archiveLocation}/manifest.json`)) {
      warnings.push(`${card.path}: 창고에 접근할 수 없습니다 (${card.archiveLocation})`);
    }
  }
  return { warnings, note: `링크 ${count}개 확인` };
}

function checkSensitive() {
  const files = projectFiles().filter((file) => TEXT_EXTENSIONS.has(path.extname(file.path).toLowerCase()));
  const warnings = files.flatMap((file) =>
    detectSensitive(readText(file.abs)).map(({ type, line }) => `${file.path}:${line} ${type} 의심`));
  return { warnings, note: `텍스트 파일 ${files.length}개 확인` };
}

/** Groups of two or more items that share a key. (Map.groupBy needs Node 21+.) */
function groupsSharing(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

function checkDuplicates() {
  const files = [...listFiles(PATHS.brain), ...listFiles(PATHS.output)];
  const sizeOf = (file) => fs.statSync(file.abs).size;
  // Hash only files of equal size; empty files are not meaningful duplicates.
  const warnings = groupsSharing(files.filter(sizeOf), sizeOf)
    .flatMap((group) => groupsSharing(group, (file) => hashFile(file.abs)))
    .map((group) => group.map((file) => file.path).join(' = '));
  return { warnings, note: `파일 ${files.length}개 확인` };
}

const CHECKS = [
  ['동기화 폴더 경로', checkSyncFolder],
  ['AGENTS.md 길이와 연결', checkGuides],
  ['JSON/YAML 문법', checkSyntax],
  ['깨진 내부 링크', checkLinks],
  ['민감 정보', checkSensitive],
  ['중복 파일', checkDuplicates],
];

/** Returns { checkedAt, checks: [{ title, level, note, messages }], totals }. */
export async function diagnose() {
  const totals = { 통과: 0, 경고: 0, 오류: 0 };
  const checks = [];
  for (const [title, check] of CHECKS) {
    let report;
    try {
      report = await check();
    } catch (error) {
      report = { errors: [error.message], note: '점검을 끝내지 못했습니다' };
    }
    const { errors = [], warnings = [], note } = report;
    const level = errors.length ? '오류' : warnings.length ? '경고' : '통과';
    totals[level] += 1;
    checks.push({ title, level, note, messages: [...errors, ...warnings] });
  }
  return { checkedAt: formatDateTime(new Date()), checks, totals };
}
