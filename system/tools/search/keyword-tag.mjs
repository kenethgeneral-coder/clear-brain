// Default v1 search engine: weighted keyword and tag matching for Korean text.
import { isDocumentConfirmed, makeSearchResult, toKey } from '../core.mjs';

export const info = {
  label: '키워드·태그 검색',
  description: '제목, 태그, 속성, 본문에서 같은 단어와 배운 다른 말을 찾습니다.',
};

const WEIGHTS = { title: 5, tags: 4, properties: 3, body: 1 };
const MIN_COVERAGE = 0.6;
const OTHER_WORD_STRENGTH = 0.8;
const SNIPPET_LENGTH = 120;

// Long particles first. "Safe" ones rarely end a noun, so the stem may match inside a word.
const SAFE_PARTICLES = [
  '에서부터', '으로부터', '이라고', '이라는', '라고', '에서는', '에서의', '으로는', '으로의', '에게서', '까지는',
  '에서', '에게', '한테', '께서', '으로', '부터', '까지', '처럼', '보다', '마다', '조차', '이라', '이란', '라는', '에는', '에도', '와의', '과의',
  '은', '는', '을', '를', '의', '에', '와', '과',
];
// These also end ordinary nouns (고양이, 제주도), so the stem only matches a whole word.
const AMBIGUOUS_PARTICLES = ['이나', '이', '가', '도', '로', '만', '나', '랑'];

const QUESTION_WORD =
  /^(?:언제|얼마|얼마나|무엇|뭐|뭘|뭔|누구|누가|어디|어떻게|왜|어떤|무슨|몇)(?:야|지|였|었|더라|라고|다고|는지|나|이|인|인가|인가요|인지|예요|에요|이에요|죠|일까|일까요|가|를|은|는|에|에서|서|로|까지|부터|요|됐|됐어|돼|되|했|했지|했어)*$/;
const STOPWORDS = new Set([
  '알려줘', '알려주세요', '찾아줘', '찾아주세요', '보여줘', '보여주세요', '말해줘', '정리해줘', '있어', '있나', '있나요',
  '있었지', '있는', '관련', '관련된', '대해', '대한', '대해서', '관한', '그', '이', '저', '내', '나의', '우리', '좀', '것', '거', '및',
  '진행', '중인', '중', '전체', '모든', '이번', '지금', '현재', '프로젝트', '목록', '내용', '정보', '문서', '파일', '자료', '기록',
  // Fillers of spoken questions: "내가 그때 이걸 뭐라고 했지?"
  '나', '나는', '내가', '난', '저는', '제가', '이거', '이걸', '이게', '이건', '그거', '그걸', '그게', '그건', '저거', '이것', '그것',
  '걸', '게', '건', '데', '때', '적', '날', '날짜', '그때', '저번', '지난번', '예전', '아까', '혹시', '다시', '그냥', '뭔가',
  '라고', '한', '하는', '할', '하던', '하려고', '한다고', '된', '되는', '든다고', '쓰는', '쓴', '쓸', '쓰려고', '적은', '말한', '저장한', '배운', '본', '보지', '볼까', '봐야', '보던', '보라던', '보려고', '하지', '할까', '있던', '잘', '맞아', '맞지', '맞나',
  'the', 'a', 'an', 'of', 'is', 'what', 'when', 'where',
]);

const tokenize = (text) => toKey(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

function stripParticle(word, particles, minLength) {
  if (!/[가-힣]$/.test(word)) return word;
  const particle = particles.find((p) => word.endsWith(p) && word.length - p.length >= minLength);
  return particle ? word.slice(0, -particle.length) : word;
}

// Syllables ending in ㅆ mark the past tense (만들었다고, 배웠더라). Their code modulo 28 is 20.
const isPastSyllable = (char) => /[가-힣]/.test(char) && (char.charCodeAt(0) - 0xac00) % 28 === 20;
// Other endings that only verbs have: 써야, 만들어본, 팔자고, 모이기로, 정해주라는.
const VERB_ENDING = /[가-힣](?:다고|자고|냐고|려고|[하주]라는|[하이가보쓰받사]기로|[어아해써]야|[어아해]본|[어아해]서|는데)$/;
// "만드는 거", "굽는 법": a verb describing the noun that follows.
const isDescribingVerb = (token, next) => /[가-힣]는$/.test(token) && /^(?:거|것|게|걸|법|방법|곳|데|사이트|영상|앱|글|책)(?:[은는이가을를도]|야|지)?$/.test(next ?? '');
// These say what kind of answer is wanted, not what it is about.
const isVagueNoun = (token) => /^(?:법|방법|곳)(?:[은는이을도])?$/.test(token);
const pastIndex = (token) => [...token].findIndex(isPastSyllable);

/** Endings vary freely in speech, so a past-tense verb is reduced to its fixed front part. */
function makeVerbTerm(token) {
  const at = pastIndex(token);
  // 공부했지 -> 공부, but 정했더라 -> 정했 because one syllable is too vague.
  const front = token[at] === '했' && at >= 2 ? token.slice(0, at) : token.slice(0, at + 1);
  return { exact: new Set([token, front]), partial: front, optional: true };
}

/** "강남이었나", "영화였지": a noun plus the past of 이다. The noun is what matters. */
const COPULA = /^([가-힣a-z0-9]{2,}?)(?:이었|였)[가-힣]*$/;

function makeTerm(token) {
  const noun = token.match(COPULA)?.[1];
  if (noun) return makeTerm(noun);
  if (pastIndex(token) >= 0) return makeVerbTerm(token);
  const safe = stripParticle(token, SAFE_PARTICLES, 2);
  const exact = new Set([token, safe, stripParticle(token, AMBIGUOUS_PARTICLES, 2)]);
  return { exact, partial: safe, optional: VERB_ENDING.test(token) };
}

/** 있었나, 없었지, 했던: past forms that name nothing. */
const isEmptyVerb = (token) => /^(?:있|없|했|됐|였|었|썼|말했|저장했|적었|저장해|적어[둔놓]|메모해)/.test(token);

const isStopword = (token) =>
  QUESTION_WORD.test(token) || isEmptyVerb(token) || [...makeTerm(token).exact].some((form) => STOPWORDS.has(form));

/** People type "AI처음" without a space. Particles stay attached: "AI로". */
function splitMixedToken(token) {
  const [, latin, korean] = token.match(/^([a-z0-9]{2,})([가-힣]{2,})$/) ?? [];
  const isParticle = [...SAFE_PARTICLES, ...AMBIGUOUS_PARTICLES].includes(korean);
  return korean && !isParticle ? [latin, korean] : [token];
}

const compact = (text) => tokenize(text).join('');

/** Learned words for one token, or for the phrase it forms with a neighbour: "취직" also means "취업". */
function findOtherWords(tokens, index, words) {
  const forms = [...makeTerm(tokens[index]).exact];
  const [previous, next] = [tokens[index - 1], tokens[index + 1]];
  if (previous) forms.push(...[...makeTerm(tokens[index]).exact].map((form) => previous + form));
  if (next) forms.push(...[...makeTerm(next).exact].map((form) => tokens[index] + form));
  const isAsked = (name) => forms.includes(compact(name));
  return [...new Set(words.map(({ word, also }) => [word, ...also]).filter((group) => group.some(isAsked)).flat())]
    .filter((name) => !isAsked(name));
}

function parseQuery(query, words = []) {
  const tokens = tokenize(query).flatMap(splitMixedToken);
  const meaningful = tokens.filter((token) => !isStopword(token));
  // In "X 프로젝트", X names the subject. Without it, generic words must not match.
  const required = tokens.filter(
    (token, index) => !isStopword(token) && !makeTerm(token).optional && makeTerm(tokens[index + 1] ?? '').exact.has('프로젝트'),
  );
  const unique = [...new Set(meaningful.length ? meaningful : tokens)];
  const terms = unique.map((token) => {
    const others = findOtherWords(tokens, tokens.indexOf(token), words);
    const term = makeTerm(token);
    const optional = term.optional || isVagueNoun(token) || isDescribingVerb(token, tokens[tokens.indexOf(token) + 1]);
    return { ...term, optional, required: required.includes(token), others, otherTerms: others.map((name) => tokenize(name).map(makeTerm)) };
  });
  // Verbs only raise the score, unless the question has nothing else to go by.
  const onlyVerbs = terms.every((term) => term.optional);
  return {
    terms: terms.map((term) => ({ ...term, optional: Boolean(term.optional) && !onlyVerbs })),
    onlyStopwords: meaningful.length === 0,
  };
}

/** Substring match that never cuts through a number or a Latin word (ai != email). */
function containsPart(word, part) {
  if (part.length < 2) return false;
  for (let at = word.indexOf(part); at >= 0; at = word.indexOf(part, at + 1)) {
    const before = word[at - 1] ?? '';
    const after = word[at + part.length] ?? '';
    const cutsNumber = (/\d/.test(before) && /^\d/.test(part)) || (/\d/.test(after) && /\d$/.test(part));
    const cutsLatin =
      (/[a-z]/.test(before) && /^[a-z]/.test(part)) ||
      (part.length < 3 && /[a-z]/.test(after) && /[a-z]$/.test(part));
    if (!cutsNumber && !cutsLatin) return true;
  }
  return false;
}

function makeField(text) {
  const words = tokenize(text).map((word) => ({
    word,
    forms: [word, stripParticle(word, SAFE_PARTICLES, 1), stripParticle(word, AMBIGUOUS_PARTICLES, 1)],
  }));
  return { words, compact: words.map(({ word }) => word).join('') };
}

/** The word itself, or a learned other word (a little weaker). Every part of a phrase must match. */
function matchStrength(field, term) {
  const others = (term.otherTerms ?? []).map((parts) => Math.min(...parts.map((part) => matchWord(field, part))));
  return Math.max(matchWord(field, term), OTHER_WORD_STRENGTH * Math.max(0, ...others));
}

/** Returns 0 for no match, otherwise a strength slightly above or below 1. */
function matchWord(field, term) {
  let exact = 0;
  let partial = 0;
  for (const { word, forms } of field.words) {
    if (forms.some((form) => term.exact.has(form))) exact += 1;
    else if (containsPart(word, term.partial)) partial += 1;
  }
  const hits = exact + partial;
  if (hits) return (exact ? 1 : 0.7) * (1 + 0.1 * Math.min(Math.log2(hits), 5));
  // Spacing differences: "마케팅전략" should find "마케팅 전략".
  const spacingMatch = /^[가-힣]{4,}$/.test(term.partial) && field.compact.includes(term.partial);
  return spacingMatch ? 0.6 : 0;
}

function scoreTerms(doc, terms) {
  const fields = {
    title: makeField(doc.title),
    tags: makeField(doc.tags.join(' ')),
    properties: makeField([doc.project, doc.kind, doc.summary, doc.date, doc.path].join(' ')),
    body: makeField(doc.body),
  };
  return terms.map((term) =>
    Object.entries(WEIGHTS).reduce((sum, [name, weight]) => sum + weight * matchStrength(fields[name], term), 0));
}

const round = (score) => Math.round(score * 100) / 100;

/** Words found in few documents say more. As tags pile up, common ones lose weight by themselves. Average 1. */
function weighRarity(rows, terms) {
  const rarity = terms.map((_, index) =>
    Math.log(1 + rows.length / Math.max(1, rows.filter(({ scores }) => scores[index]).length)));
  const average = rarity.reduce((sum, value) => sum + value, 0) / rarity.length;
  return rarity.map((value) => value / average);
}

function combineScores(scores, terms, rarity) {
  let score = 0;
  let matched = 0;
  for (const [index, term] of terms.entries()) {
    const termScore = scores[index];
    if (!termScore && term.required) return 0;
    if (termScore && !term.optional) matched += 1;
    score += termScore * rarity[index];
  }
  const needed = terms.filter((term) => !term.optional).length;
  if (matched < Math.ceil(needed * MIN_COVERAGE)) return 0;
  return round(score * (matched / needed));
}

function makeSnippet(doc, terms) {
  const lines = doc.body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // Headings go last: a sentence is better evidence than a repeated title.
  const isHeading = (line) => line.startsWith('#');
  const candidates = [...lines.filter((line) => !isHeading(line)), ...lines.filter(isHeading)];
  let best = { line: doc.summary || candidates[0] || '', count: 0 };
  for (const line of candidates) {
    const field = makeField(line);
    const count = terms.filter((term) => matchStrength(field, term)).length;
    if (count > best.count) best = { line, count };
  }
  if (best.line.length <= SNIPPET_LENGTH) return best.line;
  const positions = terms.map((term) => best.line.toLowerCase().indexOf(term.partial)).filter((at) => at >= 0);
  const start = Math.max(0, Math.min(...(positions.length ? positions : [0])) - 30);
  const end = start + SNIPPET_LENGTH;
  return `${start ? '…' : ''}${best.line.slice(start, end)}${end < best.line.length ? '…' : ''}`;
}

function passesFilters(doc, filters, confirmed) {
  const { project, tag, confirmed: wanted } = filters;
  if (project !== undefined && toKey(doc.project) !== toKey(project)) return false;
  if (tag !== undefined && !doc.tags.some((item) => toKey(item) === toKey(tag).replace(/^#/, ''))) return false;
  return wanted === undefined || isDocumentConfirmed(doc, confirmed) === wanted;
}

/**
 * Weak candidates for when search() finds nothing: documents sharing at least one word,
 * rare words first. They are hints to open and check, never evidence.
 */
export function suggest({ query, filters, limit, documents, confirmed, words }) {
  const { terms, onlyStopwords } = parseQuery(query, words);
  if (onlyStopwords) return [];
  const rows = documents
    .filter((doc) => passesFilters(doc, filters, confirmed))
    .map((doc) => ({ doc, scores: scoreTerms(doc, terms) }));
  if (!rows.length) return [];
  const rarity = weighRarity(rows, terms);
  return rows
    .map(({ doc, scores }) => ({ doc, score: round(scores.reduce((sum, score, index) => sum + score * rarity[index], 0)) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.doc.path.localeCompare(b.doc.path))
    .slice(0, limit)
    .map(({ doc, score }) => makeSearchResult(doc, confirmed, score, makeSnippet(doc, terms)));
}

/** Which learned words this question will also look for, so the answer can say so. */
export function listOtherWords({ query, words }) {
  return [...new Set(parseQuery(query, words).terms.flatMap(({ others }) => others))];
}

export function search({ query, filters, limit, documents, confirmed, words }) {
  const { terms, onlyStopwords } = parseQuery(query, words);
  const hasFilter = Object.values(filters).some((value) => value !== undefined);
  // "목록 알려줘" with a filter means "list everything that passes the filter".
  const listAll = onlyStopwords && hasFilter;
  if (!terms.length && !listAll) return [];
  const rows = documents
    .filter((doc) => passesFilters(doc, filters, confirmed))
    .map((doc) => ({ doc, scores: listAll ? [] : scoreTerms(doc, terms) }));
  const rarity = listAll || !rows.length ? [] : weighRarity(rows, terms);
  return rows
    .map(({ doc, scores }) => ({ doc, score: listAll ? 1 : combineScores(scores, terms, rarity) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) =>
      b.score - a.score || b.doc.date.localeCompare(a.doc.date) || a.doc.path.localeCompare(b.doc.path))
    .slice(0, limit)
    .map(({ doc, score }) => makeSearchResult(doc, confirmed, score, makeSnippet(doc, terms)));
}
