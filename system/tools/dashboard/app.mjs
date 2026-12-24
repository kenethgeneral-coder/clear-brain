// Dashboard screen. All user data goes through el(), which only creates text nodes.
import { filterConfirmed, matchesText } from './filters.mjs';

const KEY = document.querySelector('meta[name="clear-brain-key"]').content;
const PAGE_SIZE = 100;
const FIELD_LABELS = { project: '프로젝트', kind: '종류', tags: '태그', date: '날짜', title: '제목', summary: '요약' };

const $ = (id) => document.getElementById(id);
const data = {};
const view = {
  subtab: 'rules',
  pendingSkipped: new Set(),
  openDrawers: new Map(),
  confirmedSelected: new Set(),
  confirmedFilter: { q: '', project: '', method: '', from: '', to: '' },
  ruleQuery: '',
  localQuery: '',
  compare: null,
};

// ---------------------------------------------------------------- helpers

/** Build an element. Strings become text nodes, so HTML in user data is never interpreted. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

async function api(path, body) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-clear-brain-key': KEY, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  }).catch(() => {
    throw new Error('대시보드 서버에 연결할 수 없습니다. 클로드에게 "대시보드 열어줘"라고 말해 주세요.');
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { code: result.code });
  return result;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 6000);
}

/** Run a server action once, show the outcome, then reload what is on screen. */
async function run(button, action) {
  button.disabled = true;
  try {
    const message = await action();
    if (message) {
      await refresh();
      toast(message);
    }
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

function showDialog(title, body, actions) {
  const dialog = $('dialog');
  return new Promise((resolve) => {
    dialog.replaceChildren(
      el('h2', {}, title),
      el('div', { className: 'dialog-body' }, body),
      el('div', { className: 'dialog-actions' }, actions.map(({ label, value, className = '' }) =>
        el('button', { type: 'button', className, onclick: () => dialog.close(value) }, label))),
    );
    dialog.returnValue = '';
    dialog.onclose = () => resolve(dialog.returnValue);
    dialog.showModal();
  });
}

const ask = async (title, body, label, className = 'primary') =>
  (await showDialog(title, body, [{ label: '취소', value: '' }, { label, value: 'yes', className }])) === 'yes';

const section = (title, actions, ...children) =>
  el('section', { className: 'section' },
    (title || actions) && el('div', { className: 'section-head' }, title && el('h2', {}, title), actions && el('div', { className: 'row-actions' }, actions)),
    ...children);
const empty = (text) => el('p', { className: 'empty' }, text);
const chip = (text, tone = '') => el('span', { className: `chip ${tone}` }, text);
const muted = (text) => el('p', { className: 'muted' }, text);
const showValue = (value) => [value].flat().join(', ');
const fieldLabel = (field) => FIELD_LABELS[field] ?? field;
const itemKey = ({ path, field }) => JSON.stringify([path, field]);
const count = (number) => number.toLocaleString('ko-KR');

/** Long lists start short and grow on demand, so the page stays fast. */
function list(items, render) {
  const node = el('ul', { className: 'list' });
  const more = el('button', { type: 'button', onclick: () => grow() });
  let shown = 0;
  const grow = () => {
    node.append(...items.slice(shown, shown + PAGE_SIZE).map((item) => el('li', {}, render(item))));
    shown = Math.min(items.length, shown + PAGE_SIZE);
    more.hidden = shown >= items.length;
    more.textContent = `${count(items.length - shown)}건 더 보기`;
  };
  grow();
  return el('div', {}, node, more);
}

function options(select, entries, current) {
  select.append(...entries.map(([value, label]) => el('option', { value }, label)));
  select.value = current;
  return select;
}

const projectOptions = () => [['', '모든 프로젝트'], ...data.overview.projects.map(({ name }) => [name, name])];

async function openDocument(path) {
  try {
    const doc = await api(`/api/document?path=${encodeURIComponent(path)}`);
    await showDialog(doc.title, [
      muted(doc.path),
      doc.isText ? el('pre', {}, doc.text) : el('p', {}, '글자로 볼 수 없는 파일입니다. 탐색기에서 열어 주세요.'),
      doc.truncated && muted('앞부분만 표시했습니다.'),
    ], [{ label: '닫기', value: '' }]);
  } catch (error) {
    toast(error.message);
  }
}

const documentTitle = ({ path, title }) =>
  el('button', { type: 'button', className: 'link', title: `원문 보기: ${path}`, onclick: () => openDocument(path) }, title);

// ---------------------------------------------------------------- status bar

function doctorSummary() {
  if (!data.doctor) return { text: '점검 중', tone: '' };
  const { 경고: warnings, 오류: errors } = data.doctor.totals;
  if (errors) return { text: `오류 ${errors}건`, tone: 'bad' };
  if (warnings) return { text: `경고 ${warnings}건`, tone: 'warn' };
  return { text: '정상', tone: 'good' };
}

function renderStatus() {
  const { lastSyncAt, counts, pending } = data.overview;
  const doctor = doctorSummary();
  const row = (label, value, tone = '') => el('div', {}, el('dt', {}, label), el('dd', { className: tone }, value));
  $('pending-count').textContent = pending.length ? count(pending.length) : '';
  $('pending-count').title = pending.length ? '승인 대기' : '';
  $('status').replaceChildren(
    row('마지막 정리', lastSyncAt ?? '아직 없음'),
    row('전체 문서', `${count(counts.local)}개`),
    row('자가 진단', doctor.text, doctor.tone),
  );
}

// ---------------------------------------------------------------- tab 1: home

/** One sentence that says what needs attention first: errors, approvals, then unsorted files. */
function leadSection() {
  const { counts, pending } = data.overview;
  const doctor = doctorSummary();
  const lead = (title, text) => el('header', { className: 'lead' }, el('h2', {}, title), el('p', {}, text));
  if (doctor.tone === 'bad') {
    return lead(['점검에서 ', el('span', { className: 'bad' }, doctor.text), '이 나왔습니다'],
      '아래 자가 진단에서 내용을 보고, 클로드에게 "대시보드에 오류가 있어"라고 말해 주세요.');
  }
  if (pending.length) {
    return lead(['서랍을 확인할 기록이 ', el('mark', {}, `${count(pending.length)}건`), ' 있습니다'],
      'AI가 고른 서랍입니다. 맞으면 승인하고, 틀리면 체크를 뺀 뒤 클로드에게 옮겨 달라고 하세요. 승인을 미뤄도 검색은 됩니다.');
  }
  if (counts.unsorted) {
    return lead(['정리할 파일이 ', el('mark', {}, `${count(counts.unsorted)}개`), ' 있습니다'],
      '클로드에게 "새 파일 정리해줘"라고 말하면 정리합니다.');
  }
  return lead('확인할 것이 없습니다', '새 메모는 클로드와의 대화에 붙여 넣고 "저장해줘"라고 말하면 됩니다.');
}

function healthSection() {
  const doctor = doctorSummary();
  const tones = { 통과: '', 경고: 'warn', 오류: 'bad' };
  const { counts } = data.overview;
  return el('details', { className: 'section health', open: ['warn', 'bad'].includes(doctor.tone) },
    el('summary', {}, '자가 진단 ', el('span', { className: doctor.tone }, doctor.text)),
    data.doctor && el('ul', { className: 'checks' }, data.doctor.checks.map((check) => el('li', {},
      chip(check.level, tones[check.level]), el('span', {}, check.title), check.messages.map((message) => muted(message))))),
    el('p', { className: 'empty' }, `노트 ${count(counts.notes)}개, 파일 ${count(counts.files)}개, 창고 보관 ${count(counts.archived)}개`));
}

async function approve(items) {
  const { approved, failed } = await api('/api/approve', {
    items: items.map(({ path, field, value }) => ({ path, field, value })),
  });
  const reason = failed.length ? ` 승인하지 못한 ${failed.length}건: ${failed[0].reason}` : '';
  return `${approved.length}건을 확정했습니다.${reason}`;
}

/** One drawer. Only rows that are on screen and still ticked get approved. */
function drawerGroup([label, items], open) {
  const button = el('button', { type: 'button', className: 'primary', onclick: () => run(button, () => approve(ticked())) });
  const rows = el('ul', { className: 'list' });
  const more = el('button', { type: 'button', onclick: () => grow() });
  let shown = 0;
  const ticked = () => items.slice(0, shown).filter((item) => !view.pendingSkipped.has(itemKey(item)));
  const update = () => {
    button.textContent = `${count(ticked().length)}건 승인`;
    button.disabled = !ticked().length;
  };
  const renderRow = (item) => {
    const checkbox = el('input', {
      type: 'checkbox', checked: !view.pendingSkipped.has(itemKey(item)), 'aria-label': `${item.title} 승인에 포함`,
      onchange: () => {
        view.pendingSkipped[checkbox.checked ? 'delete' : 'add'](itemKey(item));
        update();
      },
    });
    return el('li', {}, el('div', { className: 'item' }, checkbox,
      el('div', { className: 'grow' }, documentTitle(item), item.summary && muted(item.summary)),
      item.field !== 'project' && el('span', {}, `${fieldLabel(item.field)}: ${showValue(item.value)}`),
      el('span', { className: 'muted number' }, item.date)));
  };
  const grow = () => {
    rows.append(...items.slice(shown, shown + PAGE_SIZE).map(renderRow));
    shown = Math.min(items.length, shown + PAGE_SIZE);
    more.hidden = shown >= items.length;
    more.textContent = `${count(items.length - shown)}건 더 보기`;
    update();
  };
  grow();
  const node = el('details', {
    className: 'drawer', open: view.openDrawers.get(label) ?? open,
    ontoggle: () => view.openDrawers.set(label, node.open),
  },
  el('summary', {}, label, ' ', el('span', { className: 'muted number' }, `${count(items.length)}건`)),
  el('div', { className: 'drawer-actions' }, muted('틀린 것은 체크를 빼세요. 뺀 것은 승인되지 않고 남습니다.'), button),
  rows, more);
  return node;
}

const CHANGED = '승인한 뒤 값이 바뀐 것';

function pendingSection() {
  const { pending } = data.overview;
  if (!pending.length) return null;
  const drawers = Map.groupBy(pending, (item) => (item.field === 'project' ? showValue(item.value) : CHANGED));
  const open = drawers.size === 1 || pending.length <= 10;
  return section('서랍별 승인 대기', null, [...drawers].map((drawer) => drawerGroup(drawer, open)));
}

function projectRow(project) {
  const row = el('div', {});
  const show = () => row.replaceChildren(el('div', { className: 'project' },
    el('h3', {}, project.name),
    project.next ? el('p', {}, project.next) : el('p', {}, el('button', { type: 'button', className: 'link plain', onclick: edit }, '다음 할 일 적기')),
    muted(`${project.status}, 문서 ${count(project.count)}개`),
    el('button', { type: 'button', onclick: edit, 'aria-label': `${project.name} 수정` }, '수정')));
  const edit = () => {
    const statuses = [...new Set([...data.overview.statuses, project.status])];
    const status = options(el('select', {}), statuses.map((name) => [name, name]), project.status);
    const next = el('input', { type: 'text', value: project.next, maxLength: 300, placeholder: '예: 금요일까지 견적 받기' });
    const save = el('button', { type: 'submit', className: 'primary' }, '저장');
    row.replaceChildren(el('form', {
      className: 'filters',
      onsubmit: (event) => {
        event.preventDefault();
        run(save, async () => {
          await api('/api/project', { name: project.name, status: status.value, next: next.value });
          return `${project.name} 프로젝트를 저장했습니다.`;
        });
      },
    },
    el('label', { className: 'field' }, `${project.name} 상태`, status),
    el('label', { className: 'field grow' }, '다음 할 일', next),
    save, el('button', { type: 'button', onclick: show }, '취소')));
    next.focus();
  };
  show();
  return row;
}

function renderHome() {
  $('panel-home').replaceChildren(...[
    leadSection(), pendingSection(), section('프로젝트', null, list(data.overview.projects, projectRow)), healthSection(),
  ].filter(Boolean));
}

// ---------------------------------------------------------------- tab 2: rules and approvals

async function releaseRule(rule) {
  const choice = (value, label, checked) => el('label', { className: 'check' },
    el('input', { type: 'radio', name: 'cascade', value, checked }), el('span', {}, label));
  const body = el('div', { className: 'dialog-body' },
    el('p', {}, `"${rule.name}" 규칙을 보관소로 옮기고 더 이상 적용하지 않습니다.`),
    choice('no', '앞으로만 끄기 (이미 확정한 자료는 그대로)', true),
    rule.count > 0 && choice('yes', `이 규칙으로 확정된 과거 자료 ${count(rule.count)}건도 함께 승인 해제`, false));
  if (!(await ask('규칙 승인 해제', body, '보관소로 이동', 'danger'))) return '';
  const cascade = body.querySelector('input:checked').value === 'yes';
  const { unconfirmed } = await api('/api/rule-archive', { name: rule.name, cascade });
  return `규칙을 보관소로 옮겼습니다.${cascade ? ` 과거 확정 ${unconfirmed}건도 해제했습니다.` : ''}`;
}

function rulesView() {
  const results = el('div', {});
  const draw = () => {
    const rules = data.rules.filter((rule) => matchesText(view.ruleQuery, rule.name, rule.description, rule.projects));
    results.replaceChildren(rules.length ? list(rules, (rule) => {
      const button = el('button', { type: 'button', onclick: () => run(button, () => releaseRule(rule)) }, '승인 해제 → 보관소 이동');
      const idle = rule.idleDays !== null && rule.idleDays >= 60;
      return el('div', { className: 'item stack' },
        el('div', { className: 'grow' },
          el('h3', {}, rule.name, ' ', idle && chip('60일 이상 미사용', 'warn')),
          el('p', {}, rule.description),
          muted([`최근 60일 ${count(rule.recentCount)}회 사용`, `전체 ${count(rule.count)}회`, rule.addedAt && `추가 ${rule.addedAt}`,
            rule.projects.length > 0 && `프로젝트 ${rule.projects.join(', ')}`].filter(Boolean).join(' · '))),
        button);
    }) : empty('조건에 맞는 규칙이 없습니다.'));
  };
  const search = el('input', {
    type: 'search', value: view.ruleQuery, placeholder: '규칙 이름, 내용, 프로젝트',
    oninput: () => { view.ruleQuery = search.value; draw(); },
  });
  draw();
  return section('', null,
    el('div', { className: 'filters' }, el('label', { className: 'field grow' }, '규칙 검색', search)), results);
}

function historyView() {
  const filter = view.confirmedFilter;
  const results = el('div', {});
  let visible = [];
  const release = async (items) => {
    const { removed } = await api('/api/unconfirm', { items: items.map(({ path, field }) => ({ path, field })) });
    for (const item of items) view.confirmedSelected.delete(itemKey(item));
    return `${removed}건의 승인을 해제했습니다. 원본 파일은 그대로 있습니다.`;
  };
  const selected = () => visible.filter((item) => view.confirmedSelected.has(itemKey(item)));
  const releaseSelected = el('button', { type: 'button', onclick: () => run(releaseSelected, () => release(selected())) });
  const selectAll = el('input', {
    type: 'checkbox',
    onchange: () => {
      for (const item of visible) view.confirmedSelected[selectAll.checked ? 'add' : 'delete'](itemKey(item));
      draw();
    },
  });
  const updateButton = () => {
    const total = selected().length;
    releaseSelected.textContent = `선택 승인 해제 (${total})`;
    releaseSelected.disabled = !total;
    selectAll.checked = total > 0 && total === visible.length;
    selectAll.indeterminate = total > 0 && total < visible.length;
  };
  const draw = () => {
    visible = filterConfirmed(data.confirmed, filter);
    results.replaceChildren(muted(`${count(visible.length)}건`), visible.length ? list(visible, (item) => {
      const button = el('button', { type: 'button', onclick: () => run(button, () => release([item])) }, '승인 해제');
      const checkbox = el('input', {
        type: 'checkbox', checked: view.confirmedSelected.has(itemKey(item)), 'aria-label': `${item.title} ${fieldLabel(item.field)} 선택`,
        onchange: () => {
          view.confirmedSelected[checkbox.checked ? 'add' : 'delete'](itemKey(item));
          updateButton();
        },
      });
      return el('div', { className: 'history' }, checkbox,
        el('div', {}, documentTitle(item), muted([item.rule ? `규칙: ${item.rule}` : '직접 승인', item.confirmedAt].join(', '))),
        el('p', {}, el('span', { className: 'muted' }, `${fieldLabel(item.field)} `), showValue(item.value), ' ', !item.valid && chip('현재 값과 다름', 'warn')),
        button);
    }) : empty(data.confirmed.length ? '조건에 맞는 이력이 없습니다.' : '아직 확정한 값이 없습니다.'));
    updateButton();
  };
  const bind = (control, name) => {
    control.addEventListener('input', () => { filter[name] = control.value; draw(); });
    return control;
  };
  draw();
  return section('', [el('label', { className: 'check' }, selectAll, '보이는 항목 모두 선택'), releaseSelected],
    el('div', { className: 'filters' },
      el('label', { className: 'field grow' }, '검색', bind(el('input', { type: 'search', value: filter.q, placeholder: '제목, 경로, 값' }), 'q')),
      el('label', { className: 'field' }, '프로젝트', bind(options(el('select', {}), projectOptions(), filter.project), 'project')),
      el('label', { className: 'field' }, '승인 방식', bind(options(el('select', {}), [['', '전체'], ['direct', '직접 승인'], ['rule', '규칙 자동 확정']], filter.method), 'method')),
      el('label', { className: 'field' }, '시작일', bind(el('input', { type: 'date', value: filter.from }), 'from')),
      el('label', { className: 'field' }, '종료일', bind(el('input', { type: 'date', value: filter.to }), 'to'))),
    results);
}

function renderApprovals() {
  const subtab = (name, label) => el('button', {
    type: 'button', role: 'tab', 'aria-selected': String(view.subtab === name),
    onclick: () => { view.subtab = name; renderApprovals(); },
  }, label);
  $('panel-approvals').replaceChildren(
    el('div', { className: 'tabs sub', role: 'tablist', 'aria-label': '승인·규칙 화면 선택' },
      subtab('rules', `자동 규칙 ${data.rules.length}`), subtab('history', `확정 이력 ${count(data.confirmed.length)}`)),
    view.subtab === 'rules' ? rulesView() : historyView());
}

// ---------------------------------------------------------------- tab 3: archive

function archivePathSection() {
  const input = el('input', { type: 'text', value: data.overview.archivePath, placeholder: 'G:\\내 드라이브\\ClearBrain_Archive' });
  const save = el('button', { type: 'submit', className: 'primary' }, '저장');
  const store = async (create) => {
    const { archivePath } = await api('/api/archive-path', { path: input.value, create });
    return `창고 위치를 저장했습니다: ${archivePath}`;
  };
  return section('창고 위치', null,
    el('form', {
      className: 'filters',
      onsubmit: (event) => {
        event.preventDefault();
        run(save, async () => {
          try {
            return await store(false);
          } catch (error) {
            if (error.code !== 'ARCHIVE_MISSING') throw error;
            const agreed = await ask('폴더가 없습니다', el('p', {}, `새 폴더를 만들까요? ${input.value}`), '폴더 만들기');
            return agreed && store(true);
          }
        });
      },
    }, el('label', { className: 'field grow' }, '폴더 전체 경로', input), save),
    muted('구글 드라이브 앱을 설치했다면 보통 G:\\내 드라이브 아래에 폴더를 정합니다. 예: G:\\내 드라이브\\ClearBrain_Archive'));
}

function localSection() {
  const { projects, documents, archivePath } = data.overview;
  if (!archivePath) return section('내 컴퓨터에 있는 자료', null, empty('창고 위치를 저장하면 여기에서 자료를 보낼 수 있습니다.'));
  const sendButton = (target, label) => {
    const button = el('button', {
      type: 'button',
      onclick: () => run(button, async () => {
        const { files } = await api('/api/archive', { target });
        return `${label}: ${files.length}개를 창고로 보냈습니다.`;
      }),
    }, '창고로 보내기');
    return button;
  };
  const targets = [
    ...projects.filter((project) => project.count).map((project) => ({
      title: project.name, detail: `프로젝트 전체, 문서 ${count(project.count)}개`, target: project.name, isProject: true,
    })),
    ...documents.map((doc) => ({ ...doc, detail: `${doc.project} · ${doc.path}`, target: doc.path })),
  ];
  const results = el('div', {});
  const draw = () => {
    const visible = targets.filter((item) => matchesText(view.localQuery, item.title, item.detail));
    results.replaceChildren(visible.length ? list(visible, (item) => el('div', { className: 'item' },
      el('div', { className: 'grow' },
        el('p', {}, item.isProject && chip('프로젝트', 'good'), ' ', el('strong', {}, item.title)), muted(item.detail)),
      sendButton(item.target, item.title))) : empty('보낼 문서가 없습니다.'));
  };
  const search = el('input', {
    type: 'search', value: view.localQuery, placeholder: '프로젝트나 문서 이름',
    oninput: () => { view.localQuery = search.value; draw(); },
  });
  draw();
  return section('내 컴퓨터에 있는 자료', null,
    el('div', { className: 'filters' }, el('label', { className: 'field grow' }, '찾기', search)), results);
}

function archivedSection() {
  const { archived } = data.overview;
  return section(`창고에 보관 중 ${count(archived.length)}개`, null,
    archived.length ? list(archived, (doc) => {
      const button = el('button', {
        type: 'button',
        onclick: () => run(button, async () => {
          await api('/api/restore', { target: doc.path });
          return `${doc.title} 문서를 다시 꺼냈습니다.`;
        }),
      }, '다시 꺼내기');
      return el('div', { className: 'item' },
        el('div', { className: 'grow' }, el('strong', {}, doc.title), doc.summary && el('p', {}, doc.summary),
          muted(`${doc.project} · 보관 ${doc.archivedAt}`), muted(doc.archiveLocation)),
        button);
    }) : empty('창고에 보관한 문서가 없습니다.'));
}

function renderArchive() {
  $('panel-archive').replaceChildren(archivePathSection(), localSection(), archivedSection());
}

// ---------------------------------------------------------------- tab 4: search engines

function enginesSection() {
  return section('검색 엔진', null, list(data.engines, (engine) => {
    const button = el('button', {
      type: 'button', disabled: engine.active || Boolean(engine.error),
      onclick: () => run(button, async () => {
        await api('/api/engine', { name: engine.name });
        return `검색 엔진을 ${engine.label}(으)로 바꿨습니다.`;
      }),
    }, engine.active ? '사용 중' : '이 엔진 사용');
    return el('div', { className: 'item' },
      el('div', { className: 'grow' },
        el('h3', {}, engine.label, ' ', engine.active && chip('사용 중', 'good'), engine.error && chip('불러오기 실패', 'bad')),
        engine.description && el('p', {}, engine.description), muted(engine.error ?? `${engine.name}.mjs`)),
      button);
  }), muted('새 엔진 파일을 system/tools/search/ 폴더에 넣고 새로고침하면 여기에 나타납니다. 믿을 수 있는 파일만 넣으세요.'));
}

function compareSection() {
  const usable = data.engines.filter((engine) => !engine.error);
  const [first] = usable;
  if (!first) return section('엔진 A/B 비교', null, empty('쓸 수 있는 검색 엔진이 없습니다.'));
  const second = usable[1];
  // With a single engine, compare all records with confirmed ones instead.
  view.compare ??= {
    query: '',
    a: { engine: first.name, project: '', confirmed: '' },
    b: second ? { engine: second.name, project: '', confirmed: '' } : { engine: first.name, project: '', confirmed: 'true' },
    result: null,
  };
  const { compare } = view;
  for (const side of [compare.a, compare.b]) {
    if (!usable.some((engine) => engine.name === side.engine)) side.engine = first.name;
  }
  const output = el('div', { className: 'two' });
  const bind = (control, side, name) => {
    control.addEventListener('change', () => { side[name] = control.value; });
    return control;
  };
  const settings = (label, side) => el('div', {},
    el('h3', {}, label),
    el('div', { className: 'filters' },
      el('label', { className: 'field' }, '엔진', bind(options(el('select', {}), usable.map(({ name, label: text }) => [name, text]), side.engine), side, 'engine')),
      el('label', { className: 'field' }, '프로젝트', bind(options(el('select', {}), projectOptions(), side.project), side, 'project')),
      el('label', { className: 'field' }, '상태', bind(options(el('select', {}), [['', '전체'], ['true', '확정만'], ['false', 'AI 추정만']], side.confirmed), side, 'confirmed'))));
  const draw = () => {
    if (!compare.result) return;
    output.replaceChildren(...['a', 'b'].map((name) => {
      const { results, elapsedMs } = compare.result[name];
      return el('div', {},
        el('p', { className: 'number' }, el('strong', {}, `${name.toUpperCase()}: ${count(results.length)}건, ${elapsedMs}ms`)),
        results.length ? list(results, (item) => [
          el('p', {}, chip(item.confirmed ? '확정' : 'AI 추정', item.confirmed ? 'good' : ''), ' ',
            el('strong', {}, item.title), item.archived && chip('창고 보관')),
          item.snippet && el('p', {}, item.snippet), muted(`${item.path} · 점수 ${item.score}`),
        ]) : empty('0건 (세컨드 브레인에 없음)'));
    }));
  };
  const query = el('input', {
    type: 'search', value: compare.query, required: true, placeholder: '예: 지난달 계약 금액',
    oninput: () => { compare.query = query.value; },
  });
  const submit = el('button', { type: 'submit', className: 'primary' }, '비교하기');
  const toSide = ({ engine, project, confirmed }) => ({ engine, project, ...(confirmed && { confirmed: confirmed === 'true' }) });
  draw();
  return section('엔진 A/B 비교', null,
    !second && muted('지금은 엔진이 하나라서 조건만 다르게 비교합니다. 엔진을 추가하면 바로 고를 수 있습니다.'),
    el('form', {
      onsubmit: (event) => {
        event.preventDefault();
        run(submit, async () => {
          compare.result = await api('/api/compare', { query: compare.query, a: toSide(compare.a), b: toSide(compare.b) });
          draw();
        });
      },
    },
    el('div', { className: 'filters' }, el('label', { className: 'field grow' }, '질문', query), submit),
    el('div', { className: 'two' }, settings('A', compare.a), settings('B', compare.b))),
    output,
    muted('시간은 엔진이 결과를 찾는 데 걸린 시간이며, 파일을 읽는 시간은 뺐습니다. 최대 10건을 보여 줍니다.'));
}

function renderSearch() {
  $('panel-search').replaceChildren(enginesSection(), compareSection());
}

// ---------------------------------------------------------------- navigation and loading

const TABS = { home: renderHome, approvals: renderApprovals, archive: renderArchive, search: renderSearch };
const currentTab = () => (Object.hasOwn(TABS, location.hash.slice(1)) ? location.hash.slice(1) : 'home');

function showTab() {
  const active = currentTab();
  for (const name of Object.keys(TABS)) {
    const selected = name === active;
    $(`panel-${name}`).hidden = !selected;
    $(`tab-${name}`).setAttribute('aria-selected', String(selected));
    $(`tab-${name}`).tabIndex = selected ? 0 : -1;
  }
}

function renderAll() {
  renderStatus();
  for (const render of Object.values(TABS)) render();
}

async function refresh() {
  const [overview, rules, confirmed, engines] = await Promise.all(
    ['overview', 'rules', 'confirmed', 'engines'].map((name) => api(`/api/${name}`)));
  Object.assign(data, { overview, rules, confirmed, engines });
  renderAll();
  // The self-check reads every file, so the rest of the page does not wait for it.
  api('/api/doctor').then((doctor) => {
    data.doctor = doctor;
    renderStatus();
    $('panel-home').querySelector('.lead')?.replaceWith(leadSection());
    $('panel-home').querySelector('.health')?.replaceWith(healthSection());
  }).catch((error) => toast(error.message));
}

for (const name of Object.keys(TABS)) {
  $(`tab-${name}`).addEventListener('click', () => { location.hash = name; });
}
document.querySelector('.tabs').addEventListener('keydown', (event) => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (!step) return;
  const names = Object.keys(TABS);
  const next = names[(names.indexOf(currentTab()) + step + names.length) % names.length];
  location.hash = next;
  $(`tab-${next}`).focus();
});
window.addEventListener('hashchange', showTab);
$('refresh').addEventListener('click', () => run($('refresh'), async () => '새로 불러왔습니다.'));
showTab();
refresh().catch((error) => toast(error.message));
