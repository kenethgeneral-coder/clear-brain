// Look up the title and description of links in imported memos, so a bare address becomes searchable.
// Runs only when asked. It sends nothing but the address itself, without share-tracking values.
import dns from 'node:dns/promises';
import net from 'node:net';
import { loadDocuments } from './core.mjs';

const URL_PATTERN = /https?:\/\/[^\s<>"']+/g;
const TIMEOUT_MS = 12_000;
const MAX_BYTES = 3_000_000;
const MAX_HOPS = 5;
const PARALLEL = 4;
const TITLE_LENGTH = 200;
const DESCRIPTION_LENGTH = 500;
const TIKTOK_TITLE_LENGTH = 60;
const TRACKING = /^(?:utm_.*|si|feature|fbclid|gclid|igshid|pp|_r|_t|share_.*)$/i;
// Opening such an address could sign in, confirm or cancel something.
const RISKY = /(?:token|auth|session|secret|passw|signature|invite|verify|confirm|unsubscribe|reset|login)/i;

const isPrivate = (ip) => {
  if (net.isIPv6(ip)) {
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
    return mapped ? isPrivate(mapped) : !/^[23]/.test(ip);
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19));
};

export const BOOKMARK_TAG = '즐겨찾기';

/** A memo that is nothing but links: its purpose is unknown, so it is kept as a bookmark. */
export const isLinkOnly = (body) => Boolean(body.match(URL_PATTERN)) && !body.replace(URL_PATTERN, '').trim();

export function cleanUrl(input) {
  const url = new URL(input);
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  url.hash = '';
  // The desktop page of a Naver blog is an empty frame; the mobile page holds the post.
  if (url.hostname === 'blog.naver.com') url.hostname = 'm.blog.naver.com';
  return url;
}

/** Refuse anything that is not a plain public web page. */
export async function requirePublic(url, lookup = dns.lookup) {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) throw new Error('열지 않는 종류의 주소');
  if (RISKY.test(url.pathname + url.search)) throw new Error('로그인이나 확인용 주소로 보여 열지 않음');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addresses.some(({ address }) => isPrivate(address))) throw new Error('내부 네트워크 주소라 열지 않음');
}

async function download(start) {
  let url = start;
  for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
    await requirePublic(url);
    const response = await fetch(url, {
      redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'accept-language': 'ko,en;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; link preview)' },
    });
    const next = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && next) {
      await response.body?.cancel();
      url = cleanUrl(new URL(next, url));
      continue;
    }
    if (!response.ok) throw new Error(`페이지가 열리지 않음 (${response.status})`);
    if (!/html|json|text/.test(response.headers.get('content-type') ?? 'text')) throw new Error('글로 된 페이지가 아님');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_BYTES) break;
    }
    const bytes = Buffer.concat(chunks);
    const charset = (response.headers.get('content-type')?.match(/charset=["']?([\w-]+)/i) ?? bytes.subarray(0, 2048).toString('latin1').match(/charset=["']?([\w-]+)/i))?.[1] ?? 'utf-8';
    let decoder;
    try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder(); }
    return { url, text: decoder.decode(bytes) };
  }
  throw new Error('다른 주소로 너무 많이 넘어감');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeHtml = (text) => text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, number, name) => {
  const code = hex ? parseInt(hex, 16) : Number(number);
  if (name) return ENTITIES[name.toLowerCase()] ?? whole;
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});
const tidy = (text, limit) => [...decodeHtml(String(text ?? '')).replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()].slice(0, limit).join('');

/** Title and description from <title>, Open Graph and standard meta tags. */
export function readHtml(html) {
  const meta = new Map();
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, a, b]) => [name.toLowerCase(), a ?? b]));
    const name = (attributes.property ?? attributes.name ?? '').toLowerCase();
    if (name && !meta.has(name)) meta.set(name, attributes.content ?? '');
  }
  return {
    title: tidy(meta.get('og:title') || meta.get('twitter:title') || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1], TITLE_LENGTH),
    description: tidy(meta.get('og:description') || meta.get('description'), DESCRIPTION_LENGTH),
    author: tidy(meta.get('og:site_name'), TITLE_LENGTH),
  };
}

export function youtubeId(url) {
  const host = url.hostname.replace(/^(?:www|m|music)\./, '');
  const id = host === 'youtu.be' ? url.pathname.split('/')[1]
    : host === 'youtube.com' ? url.searchParams.get('v') ?? url.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1] : null;
  return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

async function lookUpYoutube(id) {
  const watch = `https://www.youtube.com/watch?v=${id}`;
  // The page carries the description. The oEmbed answer proves the video exists and gives its exact title.
  const { text } = await download(new URL(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch)}`))
    .catch(() => { throw new Error('삭제됐거나 비공개인 영상'); });
  const { title, author_name: author } = JSON.parse(text);
  const page = await download(new URL(watch)).catch(() => ({ text: '' }));
  const quoted = page.text.match(/"shortDescription":("(?:[^"\\]|\\.)*")/)?.[1];
  return { title: tidy(title, TITLE_LENGTH), author: tidy(author, TITLE_LENGTH), description: quoted ? tidy(JSON.parse(quoted), DESCRIPTION_LENGTH) : '' };
}

/** TikTok videos have no title: the caption written by the uploader is all there is. */
export function readTiktok(html) {
  const data = html.match(/<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  const item = data && JSON.parse(data).__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
  if (!item?.desc) throw new Error('삭제됐거나 설명이 없는 틱톡');
  return { title: tidy(item.desc, TIKTOK_TITLE_LENGTH), author: tidy(item.author?.nickname, TITLE_LENGTH), description: tidy(item.desc, DESCRIPTION_LENGTH) };
}

export async function lookUp(input) {
  try {
    const url = cleanUrl(input);
    const id = youtubeId(url);
    const found = id ? await lookUpYoutube(id)
      : /(?:^|\.)tiktok\.com$/.test(url.hostname) ? readTiktok((await download(url)).text)
        : readHtml((await download(url)).text);
    if (!found.title) throw new Error('제목을 찾지 못함');
    return { url: input, ...found };
  } catch (error) {
    return { url: input, error: error.name === 'TimeoutError' ? '응답이 없음' : error.code === 'ENOTFOUND' ? '사라진 사이트' : error.cause ? '연결되지 않음' : error.message };
  }
}

/** Unsorted imported memos that hold nothing but links. */
export function listLinkMemos(documents = loadDocuments()) {
  return documents
    .filter((doc) => !doc.archived && doc.meta.importBatch && !Object.hasOwn(doc.meta, 'project'))
    .filter((doc) => isLinkOnly(doc.body))
    .map((doc) => ({ path: doc.path, urls: [...new Set(doc.body.match(URL_PATTERN))] }));
}

export async function lookUpMemos(memos, look = lookUp) {
  const results = memos.map(({ path, urls }) => ({ path, links: urls.map((url) => ({ url })) }));
  const queue = results.flatMap(({ links }) => links.map((_, index) => [links, index]));
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const [links, index] = job;
      links[index] = await look(links[index].url);
    }
  }));
  return results;
}
