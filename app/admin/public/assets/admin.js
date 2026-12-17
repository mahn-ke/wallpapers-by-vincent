const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const $ = (selector) => document.querySelector(selector);

const state = {
  today: null,
  month: null, // YYYY-MM-01
  rules: [],
  days: [],
  selection: null, // { anchor, start, end }
  dragging: false,
  selecting: false, // a mousedown on the calendar awaits its mouseup
  previewTimer: null,
  requestId: 0,
  // Saved schedules by grid range ("from|to"); cleared whenever rules change
  schedules: new Map()
};

const addDays = (date, days) => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
const weekday = (date) => new Date(date).getUTCDay();
const monthOf = (date) => `${date.slice(0, 7)}-01`;
const shiftMonth = (month, delta) => {
  const d = new Date(month);
  d.setUTCMonth(d.getUTCMonth() + delta);
  return d.toISOString().slice(0, 10);
};
const formatDate = (date) => new Date(date).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

async function api(path, options = {}) {
  const response = await fetch(`/admin/api${path}`, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  if (response.status === 401) {
    location.href = '/admin/login';
    throw new Error('Signed out');
  }
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function gridRange(month = state.month) {
  const first = month;
  const start = addDays(first, -((weekday(first) + 6) % 7));
  return { from: start, to: addDays(start, 41) };
}

function setStatus(text) {
  $('#status').textContent = text;
}

function describeRule(rule) {
  const days = rule.kind === 'weekly'
    ? `Every ${rule.weekdays.map((day) => WEEKDAY_NAMES[day]).join(', ')}`
    : '';
  const range = rule.endDate
    ? `${formatDate(rule.startDate)} – ${formatDate(rule.endDate)}`
    : `from ${formatDate(rule.startDate)}`;
  return days ? `${days}, ${range}` : range;
}

function renderUrls(urls) {
  const list = $('#urls');
  list.replaceChildren(...urls.map(({ label, url }) => {
    const item = document.createElement('li');
    const name = document.createElement('strong');
    name.textContent = label;
    const code = document.createElement('code');
    code.textContent = url;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'secondary small';
    copy.textContent = 'Copy';
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(url);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });
    const open = document.createElement('a');
    open.href = url;
    open.target = '_blank';
    open.rel = 'noreferrer';
    open.className = 'button secondary small';
    open.textContent = 'Open';
    item.append(name, code, copy, open);
    return item;
  }));
  if (!urls.length) list.textContent = 'No client URLs configured (URL_PRESETS).';
}

function renderRules() {
  const body = $('#rules');
  body.replaceChildren(...state.rules.map((rule) => {
    const row = document.createElement('tr');
    const cells = [
      rule.label,
      describeRule(rule),
      rule.mode === 'retroactive' ? 'Replayed (retroactive)' : 'Ignored (from here)',
      formatDate(rule.effectiveDate)
    ].map((text) => {
      const cell = document.createElement('td');
      cell.textContent = text;
      return cell;
    });
    const actions = document.createElement('td');
    actions.className = 'actions';
    if (rule.endable) {
      const input = document.createElement('input');
      input.type = 'date';
      input.min = rule.minEndDate;
      input.value = rule.endDate || '';
      input.setAttribute('aria-label', `End date of ${rule.label}`);
      const end = document.createElement('button');
      end.type = 'button';
      end.className = 'secondary small';
      end.textContent = 'Set end';
      end.addEventListener('click', () => mutate(() => api(`/rules/${rule.id}`, { method: 'PATCH', body: { endDate: input.value || null } })));
      actions.append(input, end);
    }
    if (rule.deletable) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger small';
      remove.textContent = 'Delete';
      remove.addEventListener('click', () => mutate(() => api(`/rules/${rule.id}`, { method: 'DELETE' })));
      actions.append(remove);
    }
    row.append(...cells, actions);
    return row;
  }));
  if (!state.rules.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 5;
    cell.textContent = 'No breaks: every day gets the next image.';
    row.append(cell);
    body.append(row);
  }
}

function inSelection(date) {
  const selection = state.selection;
  return selection && date >= selection.start && date <= selection.end;
}

function renderCalendar() {
  const grid = $('#calendar');
  const month = state.month.slice(0, 7);
  grid.replaceChildren(...state.days.map((day) => {
    const cell = document.createElement('div');
    cell.className = 'day';
    cell.dataset.date = day.date;
    cell.setAttribute('role', 'gridcell');
    if (!day.date.startsWith(month)) cell.classList.add('other-month');
    if (day.date === state.today) cell.classList.add('today');
    if (day.date < state.today) cell.classList.add('past');
    if (day.kind === 'loading') cell.classList.add('loading');
    if (day.kind === 'break') cell.classList.add('break');
    if (day.changed) cell.classList.add('changed');
    if (inSelection(day.date)) cell.classList.add('selected');

    if (day.assetId) {
      const image = document.createElement('img');
      image.className = 'bg';
      image.alt = '';
      image.loading = 'lazy';
      image.decoding = 'async';
      image.addEventListener('load', () => image.classList.add('loaded'), { once: true });
      image.src = thumbnailUrl(day.assetId);
      if (image.complete) image.classList.add('loaded');
      cell.append(image);
      // Double-click opens the day's image in a larger preview
      cell.addEventListener('dblclick', () => window.open(`/admin/api/assets/${encodeURIComponent(day.assetId)}/image?size=preview`, '_blank', 'noreferrer'));
    }

    const label = document.createElement('div');
    label.className = 'label';
    const number = document.createElement('span');
    number.className = 'number';
    number.textContent = String(Number(day.date.slice(8)));
    label.append(number);
    const note = document.createElement('span');
    note.className = 'note';
    if (day.kind === 'break') note.textContent = day.rules.map((rule) => rule.label).join(', ');
    else if (day.kind === 'replay') note.textContent = `Replay of ${formatDate(day.replayOf)}`;
    else if (day.kind === 'virtual') note.textContent = `Shifted (${formatDate(day.virtualDate)})`;
    if (note.textContent) label.append(note);
    cell.append(label);
    cell.title = `${formatDate(day.date)}${day.assetId ? `: ${day.assetId}` : ''}`;
    return cell;
  }));
  $('#month-title').textContent = new Date(state.month).toLocaleDateString('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' });
}

function readForm() {
  const form = $('#rule-form');
  const data = new FormData(form);
  const kind = data.get('kind');
  return {
    label: String(data.get('label') || '').trim(),
    kind,
    weekdays: kind === 'weekly' ? data.getAll('weekday').map(Number) : null,
    startDate: data.get('startDate'),
    endDate: data.get('endDate') || null,
    mode: data.get('mode')
  };
}

const thumbnailUrl = (assetId) => `/admin/api/assets/${encodeURIComponent(assetId)}/image?size=thumbnail`;

// Day numbers without images, shown at once while the schedule loads
function placeholderDays(from, to) {
  const days = [];
  for (let date = from; date <= to; date = addDays(date, 1)) days.push({ date, kind: 'loading' });
  return days;
}

function fetchSchedule({ from, to }) {
  const key = `${from}|${to}`;
  if (!state.schedules.has(key)) {
    const request = api(`/schedule?from=${from}&to=${to}`).then(({ days }) => days);
    // A failed request is not kept, so the next visit asks again
    request.catch(() => state.schedules.delete(key));
    state.schedules.set(key, request);
  }
  return state.schedules.get(key);
}

// Loads the months before and after the shown one, with their thumbnails,
// so switching months is usually instant
function prefetchAround(month) {
  for (const delta of [1, -1]) {
    fetchSchedule(gridRange(shiftMonth(month, delta)))
      .then((days) => {
        for (const day of days) {
          if (day.assetId) new Image().src = thumbnailUrl(day.assetId);
        }
      })
      .catch(() => {});
  }
}

async function loadSchedule() {
  const id = ++state.requestId;
  const range = gridRange();
  const { from, to } = range;
  const editing = !$('#editor').hidden;
  const draft = editing ? readForm() : null;
  const previewing = Boolean(draft && draft.startDate && (draft.kind === 'range' ? draft.endDate : draft.weekdays.length));
  // Another month: show its days right away instead of the old month
  if (!state.days.length || state.days[0].date !== from || state.days.at(-1).date !== to) {
    state.days = placeholderDays(from, to);
    renderCalendar();
  }
  setStatus('Loading…');
  try {
    let days;
    if (previewing) {
      ({ days } = await api('/schedule/preview', { method: 'POST', body: { from, to, draft } }));
      $('#form-error').textContent = '';
    } else {
      days = await fetchSchedule(range);
    }
    if (id !== state.requestId) return;
    state.days = days;
    renderCalendar();
    setStatus('');
    if (!previewing) prefetchAround(state.month);
  } catch (error) {
    if (id !== state.requestId) return;
    if (!$('#editor').hidden) $('#form-error').textContent = error.message;
    setStatus(error.message);
  }
}

async function loadState() {
  const data = await api('/state');
  state.today = data.today;
  state.month ??= monthOf(data.today);
  state.rules = data.rules;
  $('#user').textContent = data.user;
  renderUrls(data.urls);
  renderRules();
}

async function mutate(action) {
  try {
    await action();
    state.schedules.clear();
    await loadState();
    await loadSchedule();
  } catch (error) {
    setStatus(error.message);
  }
}

function openEditor(start, end) {
  const form = $('#rule-form');
  const editor = $('#editor');
  if (editor.hidden) {
    form.reset();
    $('#weekdays').hidden = true;
    $('#form-error').textContent = '';
  }
  form.startDate.value = start;
  form.endDate.value = end;
  editor.hidden = false;
  schedulePreview();
}

function closeEditor() {
  $('#editor').hidden = true;
  state.selection = null;
  loadSchedule();
}

function schedulePreview() {
  clearTimeout(state.previewTimer);
  state.previewTimer = setTimeout(loadSchedule, 250);
}

function dateFromEvent(event) {
  return event.target.closest('.day')?.dataset.date;
}

function wireCalendar() {
  const grid = $('#calendar');
  grid.addEventListener('mousedown', (event) => {
    const date = dateFromEvent(event);
    if (!date || event.button !== 0) return;
    event.preventDefault();
    if (event.shiftKey && state.selection) {
      const [start, end] = [state.selection.anchor, date].sort();
      state.selection = { anchor: state.selection.anchor, start, end };
    } else {
      state.selection = { anchor: date, start: date, end: date };
      state.dragging = true;
    }
    state.selecting = true;
    renderCalendar();
  });
  grid.addEventListener('mouseover', (event) => {
    const date = dateFromEvent(event);
    if (!state.dragging || !date) return;
    const [start, end] = [state.selection.anchor, date].sort();
    if (start === state.selection.start && end === state.selection.end) return;
    state.selection = { ...state.selection, start, end };
    for (const cell of grid.children) cell.classList.toggle('selected', inSelection(cell.dataset.date));
  });
  window.addEventListener('mouseup', () => {
    if (!state.selecting) return;
    state.selecting = false;
    state.dragging = false;
    openEditor(state.selection.start, state.selection.end);
  });
}

function wireForm() {
  const form = $('#rule-form');
  form.addEventListener('input', (event) => {
    if (event.target.name === 'kind') {
      const weekly = form.kind.value === 'weekly';
      $('#weekdays').hidden = !weekly;
      form.endDate.required = !weekly;
      $('#end-hint').hidden = !weekly;
      if (weekly && !form.querySelector('[name=weekday]:checked') && form.startDate.value) {
        const pick = form.querySelector(`[name=weekday][value="${weekday(form.startDate.value)}"]`);
        if (pick) pick.checked = true;
      }
    }
    schedulePreview();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await api('/rules', { method: 'POST', body: readForm() });
      $('#editor').hidden = true;
      state.selection = null;
      await loadState();
      await loadSchedule();
    } catch (error) {
      $('#form-error').textContent = error.message;
    }
  });
  $('#cancel').addEventListener('click', closeEditor);
  $('#end-hint').hidden = true;
}

function wireNavigation() {
  $('#prev').addEventListener('click', () => { state.month = shiftMonth(state.month, -1); loadSchedule(); });
  $('#next').addEventListener('click', () => { state.month = shiftMonth(state.month, 1); loadSchedule(); });
  $('#today').addEventListener('click', () => { state.month = monthOf(state.today); loadSchedule(); });
  $('#logout').addEventListener('click', async () => {
    await fetch('/admin/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    location.href = '/admin/login';
  });
}

$('#host').textContent = location.host;
wireCalendar();
wireForm();
wireNavigation();
loadState().then(loadSchedule).catch((error) => setStatus(error.message));
