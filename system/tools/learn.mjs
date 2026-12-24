// The search vocabulary: other words for tags and drawers, plus questions that must keep working.
// Every change is tested against those questions first, so learning never makes search worse.
import {
  PATHS, detectSensitive, loadConfirmed, loadDocuments, loadProjects, loadSearchPlugin, loadSearchWords, nfc, saveJson, toKey, toList, toPosix,
} from './core.mjs';

const DEFAULT_PROJECT = '기타';
const TOP = 3;
const MAX_WORD = 40;

const names = ({ word, also }) => [word, ...also];
const isSame = (a, b) => toKey(a) === toKey(b);

/** Other words need two letters: a single syllable means too many things. A tag itself may be one (롤, 책). */
function requireText(value, limit, least = 2) {
  const text = typeof value === 'string' ? nfc(value).trim() : '';
  if (text.length < least || text.length > limit) throw new Error(`${least}~${limit}자의 글이 필요합니다: ${text || value}`);
  const [found] = detectSensitive(text);
  if (found) throw new Error(`민감 정보는 저장할 수 없습니다 (${found.type} 의심)`);
  return text;
}

function mergeWords(current, added) {
  const words = current.map((entry) => ({ ...entry, also: [...entry.also] }));
  for (const item of added) {
    const word = requireText(item?.word, MAX_WORD, 1);
    const also = toList(item.also).map((other) => requireText(other, MAX_WORD));
    const entry = words.find((known) => isSame(known.word, word)) ?? words[words.push({ word, also: [] }) - 1];
    for (const other of also) if (!names(entry).some((known) => isSame(known, other))) entry.also.push(other);
  }
  return words;
}

/** A question passes when its note is near the top, or when nothing is found for path: null. */
async function runCases(cases, words, documents) {
  const plugin = await loadSearchPlugin();
  const confirmed = loadConfirmed();
  return Promise.all(cases.map(async ({ query, path }) => {
    const results = await plugin.search({ query, filters: {}, limit: TOP, documents, confirmed, words });
    return { query, path, ok: path === null ? !results.length : results.some((result) => result.path === path) };
  }));
}

/** Tags and drawers the vocabulary has not seen yet, most used first. */
export function listUnlearned(documents = loadDocuments(), { words } = loadSearchWords()) {
  const known = new Set(words.flatMap(names).map(toKey));
  const counts = new Map(loadProjects().filter(({ name }) => name !== DEFAULT_PROJECT).map(({ name }) => [name, 1]));
  for (const tag of documents.flatMap((doc) => doc.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts].filter(([name]) => !known.has(toKey(name))).sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

export async function checkSearch() {
  const { words, cases } = loadSearchWords();
  const documents = loadDocuments();
  const results = await runCases(cases, words, documents);
  return { words: words.length, cases: cases.length, broken: results.filter(({ ok }) => !ok), unlearned: listUnlearned(documents, { words }) };
}

/** Learn { words: [{ word, also }], cases: [{ query, path }] }. Nothing is saved if a working question would break. */
export async function learn({ words: newWords = [], cases: newCases = [] }) {
  const current = loadSearchWords();
  const documents = loadDocuments();
  const words = mergeWords(current.words, newWords);
  const asked = newCases.map(({ query, path }) => ({ query: requireText(query, 200), path: path === null ? null : toPosix(path ?? '') }));
  const missing = asked.find(({ path }) => path !== null && !documents.some((doc) => doc.path === path));
  if (missing) throw new Error(`문서를 찾지 못했습니다: ${missing.path}`);

  const before = await runCases(current.cases, current.words, documents);
  const after = await runCases(current.cases, words, documents);
  const damaged = after.filter(({ ok }, index) => !ok && before[index].ok);
  if (damaged.length) {
    throw new Error(`잘 찾던 질문이 틀리게 되어 저장하지 않았습니다: ${damaged.map(({ query }) => `"${query}"`).join(', ')}`);
  }
  const tried = await runCases(asked, words, documents);
  const learned = tried.filter(({ ok }) => ok).map(({ query, path }) => ({ query, path }));
  const kept = current.cases.filter(({ query }) => !learned.some((item) => isSame(item.query, query)));
  saveJson(PATHS.searchWords, { words, cases: [...kept, ...learned] });
  return { words: newWords.length, cases: learned.length, notFound: tried.filter(({ ok }) => !ok) };
}

/** Forget a word: a whole entry, or one of its other words. */
export function unlearn(input) {
  const { words, cases } = loadSearchWords();
  if (!words.flatMap(names).some((name) => isSame(name, input))) throw new Error(`배운 적이 없는 말입니다: ${input}`);
  const rest = words.filter(({ word }) => !isSame(word, input))
    .map((entry) => ({ ...entry, also: entry.also.filter((other) => !isSame(other, input)) }));
  saveJson(PATHS.searchWords, { words: rest, cases });
}
