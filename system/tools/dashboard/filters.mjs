// Pure filters shared by the server and the browser. No Node.js or DOM APIs here.

const normalize = (value) => String(value ?? '').normalize('NFC').toLowerCase().trim();

/** True when every word of the query appears somewhere in the given texts. */
export function matchesText(query, ...texts) {
  const haystack = normalize(texts.flat().join(' '));
  return normalize(query).split(/\s+/).every((word) => haystack.includes(word));
}

/** criteria: { q, project, method: 'direct' | 'rule', from, to }. Empty values mean "all". */
export function filterConfirmed(items, { q = '', project = '', method = '', from = '', to = '' }) {
  return items.filter((item) => {
    const date = item.confirmedAt.slice(0, 10);
    return (!project || normalize(item.project) === normalize(project))
      && (!method || item.method === method)
      && (!from || date >= from)
      && (!to || date <= to)
      && matchesText(q, item.title, item.path, item.project, item.field, item.value, item.rule);
  });
}
