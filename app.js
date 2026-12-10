'use strict';

/* ── 日期与文字的小工具 ─────────────────────────────── */
const KEY = 'remind.v1';
const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const p2 = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel) => document.querySelector(sel);

const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
};
const dayNum = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 864e5;
};
const dayDiff = (fromISO, toISO) => dayNum(toISO) - dayNum(fromISO);
const addDays = (iso, n) => {
  const t = new Date(dayNum(iso) * 864e5 + n * 864e5);
  return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
};
const weekdayOf = (iso) => WD[new Date(dayNum(iso) * 864e5).getUTCDay()];
const isYMD = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const uid = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ── 数据 ──────────────────────────────────────────── */
const state = { todos: [], days: [] };
let pendingDue = null;
let pendingRepeat = null;
let toastTimer = 0;
let editingTaskId = null;
let editingDayId = null;

function normTodo(t) {
  if (!t || typeof t !== 'object' || typeof t.text !== 'string' || !t.text.trim()) return null;
  return {
    id: typeof t.id === 'string' && t.id ? t.id : uid(),
    text: t.text.slice(0, 200),
    due: isYMD(t.due) ? t.due : null,
    repeat: normRepeat(t.repeat, t.due),
    done: !!t.done,
    createdAt: Number(t.createdAt) || Date.now(),
    updatedAt: Number(t.updatedAt) || Date.now(),
  };
}

function normDay(d) {
  if (!d || typeof d !== 'object' || typeof d.title !== 'string' || !d.title.trim() || !isYMD(d.date)) return null;
  return {
    id: typeof d.id === 'string' && d.id ? d.id : uid(),
    title: d.title.slice(0, 80),
    date: d.date,
    yearly: !!d.yearly,
    tag: typeof d.tag === 'string' ? d.tag.slice(0, 12) : '',
    note: typeof d.note === 'string' ? d.note.slice(0, 400) : '',
    createdAt: Number(d.createdAt) || Date.now(),
    updatedAt: Number(d.updatedAt) || Date.now(),
  };
}

function load() {
  let raw = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const data = JSON.parse(raw);
    const list = Array.isArray(data.todos) ? data.todos : [];
    // 旧版只存 'daily'/'weekly' 这种字符串，迁移完顺手写回去，免得每次都要转
    const needsMigrate = list.some((x) => x && (x.repeat === 'daily' || x.repeat === 'weekly'));
    state.todos = list.map(normTodo).filter(Boolean);
    state.days = Array.isArray(data.days) ? data.days.map(normDay).filter(Boolean) : [];
    if (needsMigrate) save();
  } catch {
    /* 坏数据当作空的，不覆盖，让用户能重新导入 */
  }
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, todos: state.todos, days: state.days }));
  } catch {
    showToast('存不下了：浏览器存储被禁用或已满。');
  }
  syncToCloud();
}

/* ── 云同步：把数据推给 Worker，由它定时提醒 ─────────── */
let syncTimer = 0;
function syncToCloud(manual) {
  if (!settings.cloudUrl || !settings.cloudToken) {
    if (manual) showToast('先填 Worker 地址和同步口令。');
    return;
  }
  if (!settings.cloudEnabled && !manual) return;

  const run = async () => {
    try {
      const res = await fetch(settings.cloudUrl.replace(/\/+$/, '') + '/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: settings.cloudToken,
          todos: state.todos,
          days: state.days,
          settings: { morningAt: settings.aiMorning, eveningAt: settings.aiEvening },
        }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json().catch(() => ({}));
      if (manual) showToast('同步成功：' + (data.todos || 0) + ' 条待办、' + (data.days || 0) + ' 个日子已上传');
      return true;
    } catch (e) {
      if (manual) showToast('同步失败：' + e.message);
      else console.warn('云同步失败: ' + e.message);
      return false;
    }
  };

  if (manual) {
    clearTimeout(syncTimer);
    return run();
  }
  clearTimeout(syncTimer);
  syncTimer = setTimeout(run, 2000);
}

/* ── 摘要与格式化 ──────────────────────────────────── */
function yearlyOccurrence(dateISO, todayIso) {
  const [, m, d] = dateISO.split('-').map(Number);
  const ty = Number(todayIso.slice(0, 4));
  const mk = (y) => {
    const t = new Date(Date.UTC(y, m - 1, d));
    return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
  };
  let cand = mk(ty);
  if (dayNum(cand) < dayNum(todayIso)) cand = mk(ty + 1);
  return cand;
}

function upcomingDays(limit) {
  const t = todayISO();
  return state.days
    .map((d) => {
      const occ = d.yearly ? yearlyOccurrence(d.date, t) : d.date;
      return { d, occ, diff: dayDiff(t, occ) };
    })
    .filter((row) => row.diff >= 0)
    .sort((a, b) => a.diff - b.diff)
    .slice(0, limit);
}

function dueLabel(due) {
  if (!due) return null;
  const t = todayISO();
  const d = dayDiff(t, due);
  const md = monthDayShort(due);
  if (d < 0) return { text: `逾期 ${-d} 天 · ${md}`, cls: 'late' };
  if (d === 0) return { text: `今天 · ${md}`, cls: 'today' };
  if (d === 1) return { text: `明天 · ${md}`, cls: '' };
  if (d <= 7) return { text: `${d} 天后 · ${weekdayOf(due)}`, cls: '' };
  return { text: md, cls: '' };
}

function monthDayShort(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const ty = Number(todayISO().slice(0, 4));
  return y === ty ? `${m}月${d}日` : `${y}年${m}月${d}日`;
}

function monthDayLong(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${y}年${m}月${d}日 ${weekdayOf(iso)}`;
}

const WD_TEXT = ['日', '一', '二', '三', '四', '五', '六'];

/** 把旧版字符串规则和缺失字段，统一成 {from, to, mode, weekdays}。 */
function normRepeat(raw, due) {
  const base = isYMD(due) ? due : todayISO();
  if (raw === 'daily') return { from: base, to: null, mode: 'daily', weekdays: [] };
  if (raw === 'weekly') {
    return { from: base, to: null, mode: 'weekly', weekdays: [new Date(dayNum(base) * 864e5).getUTCDay()] };
  }
  if (!raw || typeof raw !== 'object') return null;

  const from = isYMD(raw.from) ? raw.from : base;
  let to = isYMD(raw.to) ? raw.to : null;
  if (to && dayNum(to) < dayNum(from)) to = from;
  const mode = raw.mode === 'weekly' ? 'weekly' : 'daily';
  let weekdays = Array.isArray(raw.weekdays)
    ? [...new Set(raw.weekdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b)
    : [];
  if (mode === 'weekly' && !weekdays.length) weekdays = [new Date(dayNum(from) * 864e5).getUTCDay()];

  return { from, to, mode, weekdays };
}

function planMatches(iso, plan) {
  if (dayNum(iso) < dayNum(plan.from)) return false;
  if (plan.to && dayNum(iso) > dayNum(plan.to)) return false;
  if (plan.mode === 'daily') return true;
  return plan.weekdays.includes(new Date(dayNum(iso) * 864e5).getUTCDay());
}

/** 从 startIso 这天起（含）找第一个符合规则的日子；找不到返回 null。 */
function planDateFrom(startIso, plan) {
  let d = startIso;
  for (let i = 0; i < 400; i++) {
    if (plan.to && dayNum(d) > dayNum(plan.to)) return null;
    if (planMatches(d, plan)) return d;
    d = addDays(d, 1);
  }
  return null;
}

/** 下一次：严格晚于 afterIso。 */
function planNext(afterIso, plan) {
  return planDateFrom(addDays(afterIso, 1), plan);
}

function planLabel(plan) {
  if (!plan) return '';
  const body = plan.mode === 'daily' ? '每天' : '周' + plan.weekdays.map((n) => WD_TEXT[n]).join('、周');
  const bits = [body];
  if (plan.to) bits.push('到 ' + monthDayShort(plan.to));
  if (dayNum(plan.from) > dayNum(todayISO())) bits.push(monthDayShort(plan.from) + '起');
  return bits.join(' · ');
}

function repeatLabel(repeat) {
  return planLabel(repeat);
}

function quote(text) {
  return `<span class="nowrap">「${esc(text)}」</span>`;
}

function summaryHTML() {
  const t = todayISO();
  const open = state.todos.filter((x) => !x.done);
  const late = open
    .filter((x) => x.due && dayDiff(t, x.due) < 0)
    .sort((a, b) => a.due.localeCompare(b.due));
  const dueToday = open.filter((x) => x.due === t);
  const bits = [];

  if (open.length === 0) {
    bits.push('手上没有待办。');
  } else if (late.length) {
    bits.push(`欠着 <strong>${late.length}</strong> 件事，最近的${quote(late[0].text)}已经逾期 ${-dayDiff(t, late[0].due)} 天。`);
  } else if (dueToday.length) {
    bits.push(`今天 <strong>${dueToday.length}</strong> 件事，先做${quote(dueToday[0].text)}。`);
  } else {
    bits.push(`今天没有到期的，后面还排着 <strong>${open.length}</strong> 件。`);
  }

  const next = upcomingDays(1)[0];
  if (next) {
    if (next.diff === 0) bits.push(`今天就是${quote(next.d.title)}。`);
    else bits.push(`最近的日子是 <strong>${next.diff}</strong> 天后的${quote(next.d.title)}。`);
  }

  return bits.join(' ');
}

/* ── 渲染 ──────────────────────────────────────────── */
const ICON_TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.8h6V7M6.5 7l.8 12.2h9.4L17.5 7"/></svg>';

function render() {
  renderMasthead();
  renderChips();
  renderTasks();
  renderDays();
}

function renderMasthead() {
  const t = todayISO();
  const [y, m, d] = t.split('-').map(Number);
  $('#todayNum').textContent = d;
  $('#todayWeek').textContent = weekdayOf(t);
  $('#todayYm').textContent = `${y}年${m}月`;
  $('#summary').innerHTML = summaryHTML();
}

function renderChips() {
  const t = todayISO();
  const dow = new Date(dayNum(t) * 864e5).getUTCDay();
  const map = {
    today: t,
    tomorrow: addDays(t, 1),
    week: addDays(t, (7 - dow) % 7),
    none: null,
  };
  document.querySelectorAll('[data-due]').forEach((btn) => {
    const key = btn.dataset.due;
    btn.setAttribute('aria-pressed', String((map[key] ?? null) === pendingDue ? 'true' : 'false'));
  });
  document.querySelectorAll('[data-repeat]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.repeat === pendingRepeat));
  });
}

function taskHTML(t) {
  const meta = dueLabel(t.due);
  const repeat = repeatLabel(t.repeat);
  const metaText = [repeat, meta && meta.text].filter(Boolean).join(' · ');
  return `<li class="task${t.done ? ' done' : ''}" data-id="${esc(t.id)}">
  <button type="button" class="check${t.done ? ' on' : ''}" aria-pressed="${t.done}" aria-label="${t.done ? '标记未完成' : '标记完成'}"></button>
  <button type="button" class="task-body">
    <span class="task-text">${esc(t.text)}</span>
    ${metaText ? `<span class="task-meta ${meta ? meta.cls : ''}">${esc(metaText)}</span>` : ''}
  </button>
  <button type="button" class="del" aria-label="删除">${ICON_TRASH}</button>
</li>`;
}

function renderTasks() {
  const t = todayISO();
  const open = state.todos.filter((x) => !x.done);
  const done = state.todos.filter((x) => x.done);
  const late = [];
  const dueToday = [];
  const soon = [];
  const later = [];
  const someday = [];

  for (const x of open) {
    if (!x.due) {
      someday.push(x);
      continue;
    }
    const d = dayDiff(t, x.due);
    if (d < 0) late.push(x);
    else if (d === 0) dueToday.push(x);
    else if (d <= 7) soon.push(x);
    else later.push(x);
  }

  const byDue = (a, b) => a.due.localeCompare(b.due);
  const byBirth = (a, b) => a.createdAt - b.createdAt;
  late.sort(byDue);
  dueToday.sort(byBirth);
  soon.sort(byDue);
  later.sort(byDue);
  someday.sort(byBirth);
  done.sort((a, b) => b.updatedAt - a.updatedAt);

  const groups = [
    [late, '已经逾期', 'late'],
    [dueToday, '今天', ''],
    [soon, '未来七天', ''],
    [later, '以后', ''],
    [someday, '没写期限', ''],
    [done, `已完成 ${done.length}`, ''],
  ];

  let html = '';
  for (const [items, title, cls] of groups) {
    if (!items.length) continue;
    html += `<li class="group-head ${cls}">${title}</li>` + items.map(taskHTML).join('');
  }
  $('#taskList').innerHTML = html;
  $('#taskEmpty').hidden = state.todos.length > 0;
  $('#taskCount').textContent = open.length ? String(open.length) : '';
}

function renderDays() {
  const t = todayISO();
  const rows = state.days.map((d) => {
    const occ = d.yearly ? yearlyOccurrence(d.date, t) : d.date;
    return { d, occ, diff: dayDiff(t, occ) };
  });
  rows.sort((a, b) => (a.diff < 0 ? 1e7 : a.diff) - (b.diff < 0 ? 1e7 : b.diff));

  $('#dayList').innerHTML = rows.map(dayRowHTML).join('');
  $('#dayEmpty').hidden = state.days.length > 0;
  $('#dayCount').textContent = state.days.length ? String(state.days.length) : '';
}

function dayRowHTML({ d, occ, diff }) {
  const past = diff < 0;
  const big = diff === 0 ? '今天' : String(Math.abs(diff));
  const sub = diff === 0 ? '' : past ? '天前' : '天后';
  const badges =
    (d.yearly ? '<span class="badge">每年</span>' : '') +
    (d.tag ? `<span class="badge">${esc(d.tag)}</span>` : '');
  const note = d.note ? `<span class="day-note">${esc(d.note)}</span>` : '';

  return `<li class="${past ? 'day past' : diff > 60 ? 'day far' : 'day'}" data-id="${esc(d.id)}">
  <div class="day-count"><b class="${diff === 0 ? 'word' : ''}">${big}</b>${sub ? `<span>${sub}</span>` : ''}</div>
  <button type="button" class="day-body">
    <span class="day-title">${esc(d.title)}${badges}</span>
    <span class="day-meta">${monthDayLong(occ)}</span>
    ${note}
  </button>
  <button type="button" class="del" aria-label="删除">${ICON_TRASH}</button>
</li>`;
}

/* ── 操作 ──────────────────────────────────────────── */
function addTask(text, due, repeatMode) {
  const clean = text.trim();
  if (!clean) return false;

  let repeat = null;
  let finalDue = due || null;

  if (repeatMode === 'daily') {
    const from = due || todayISO();
    repeat = { from, to: null, mode: 'daily', weekdays: [] };
    const startFrom = dayNum(from) > dayNum(todayISO()) ? from : todayISO();
    finalDue = planDateFrom(startFrom, repeat);
  }

  state.todos.push({
    id: uid(),
    text: clean.slice(0, 200),
    due: finalDue,
    repeat,
    done: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  save();
  render();
  return true;
}

/** 重复的事做完一次：滚到下一个符合规则的日子；超出范围就收尾。 */
function completePlanned(t) {
  const today = todayISO();
  const anchor = t.due && dayNum(t.due) > dayNum(today) ? t.due : today;
  const next = planNext(anchor, t.repeat);
  t.updatedAt = Date.now();

  if (next) {
    t.due = next;
    t.done = false;
    save();
    render();
    showToast(`完成一次，下次 ${monthDayShort(next)}。`);
    return;
  }

  t.done = true;
  save();
  render();
  showToast('这是计划里最后一次，已经收尾了。');
}

function deleteTodo(id) {
  const idx = state.todos.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [item] = state.todos.splice(idx, 1);
  save();
  render();
  showToast(`删掉了「${clip(item.text)}」`, {
    label: '撤销',
    run: () => {
      state.todos.push(item);
      save();
      render();
    },
  });
}

function deleteDay(id) {
  const idx = state.days.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [item] = state.days.splice(idx, 1);
  save();
  render();
  showToast(`删掉了「${clip(item.title)}」`, {
    label: '撤销',
    run: () => {
      state.days.push(item);
      save();
      render();
    },
  });
}

function clip(s) {
  const str = String(s);
  return str.length > 16 ? str.slice(0, 16) + '…' : str;
}

function showToast(message, action) {
  const el = $('#toast');
  el.replaceChildren(document.createTextNode(message));
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.hidden = true;
      action.run();
    });
    el.append(btn);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, action ? 6000 : 2600);
}

/* ── 编辑弹层 ──────────────────────────────────────── */
let editMode = 'once';
let editWeekdays = new Set();

function openTaskEditor(id) {
  const t = state.todos.find((x) => x.id === id);
  if (!t) return;
  editingTaskId = id;
  $('#editTaskText').value = t.text;

  if (t.repeat) {
    editMode = t.repeat.mode;
    editWeekdays = new Set(t.repeat.weekdays);
    $('#editTaskFrom').value = t.repeat.from;
    $('#editTaskTo').value = t.repeat.to || '';
    $('#editTaskDate').value = t.due || t.repeat.from;
  } else {
    editMode = 'once';
    editWeekdays = new Set();
    $('#editTaskDate').value = t.due || todayISO();
    $('#editTaskFrom').value = t.due || todayISO();
    $('#editTaskTo').value = '';
  }

  renderEditorMode();
  $('#taskEditor').showModal();
}

function renderEditorMode() {
  document.querySelectorAll('[data-mode]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.mode === editMode));
  });
  $('#onceBlock').hidden = editMode !== 'once';
  $('#repeatBlock').hidden = editMode === 'once';
  $('#weekdayBlock').hidden = editMode !== 'weekly';
  document.querySelectorAll('[data-wd]').forEach((b) => {
    b.setAttribute('aria-pressed', String(editWeekdays.has(Number(b.dataset.wd))));
  });
}

function openDayEditor(id) {
  const d = state.days.find((x) => x.id === id);
  if (!d) return;
  editingDayId = id;
  $('#editDayTitle').value = d.title;
  $('#editDayDate').value = d.date;
  $('#editDayTag').value = d.tag;
  $('#editDayYearly').checked = d.yearly;
  $('#editDayNote').value = d.note;
  $('#dayEditor').showModal();
}

/* ── 备份 ──────────────────────────────────────────── */
function exportBackup() {
  const payload = {
    v: 1,
    app: 'reminder',
    exportedAt: new Date().toISOString(),
    todos: state.todos,
    days: state.days,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `remind-备份-${todayISO()}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`已导出 ${state.todos.length} 条待办、${state.days.length} 个日子。`);
}

function mergeById(current, incoming) {
  const map = new Map(current.map((x) => [x.id, x]));
  for (const item of incoming) {
    const cur = map.get(item.id);
    if (!cur || (item.updatedAt || 0) > (cur.updatedAt || 0)) map.set(item.id, item);
  }
  return [...map.values()];
}

async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    showToast('这个文件读不出来，不是备份文件？');
    return;
  }
  const todos = Array.isArray(data.todos) ? data.todos.map(normTodo).filter(Boolean) : [];
  const days = Array.isArray(data.days) ? data.days.map(normDay).filter(Boolean) : [];
  if (!todos.length && !days.length) {
    showToast('文件里没有能导入的条目。');
    return;
  }
  const before = state.todos.length + state.days.length;
  state.todos = mergeById(state.todos, todos);
  state.days = mergeById(state.days, days);
  save();
  render();
  const added = state.todos.length + state.days.length - before;
  showToast(added > 0 ? `导入了 ${added} 条新记录。` : '内容都和现有的重复，没有改动。');
}

/* ── 事件 ──────────────────────────────────────────── */
function bind() {
  $('#taskForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#taskInput');
    if (addTask(input.value, pendingDue, pendingRepeat)) {
      input.value = '';
      input.focus();
    }
  });

  $('#dueChips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-due]');
    if (!btn) return;
    const t = todayISO();
    const dow = new Date(dayNum(t) * 864e5).getUTCDay();
    const map = { today: t, tomorrow: addDays(t, 1), week: addDays(t, (7 - dow) % 7), none: null };
    pendingDue = map[btn.dataset.due] ?? null;
    renderChips();
    $('#taskInput').focus();
  });

  $('#repeatChips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-repeat]');
    if (!btn) return;
    pendingRepeat = pendingRepeat === btn.dataset.repeat ? null : btn.dataset.repeat;
    renderChips();
    $('#taskInput').focus();
  });

  $('#taskList').addEventListener('click', (e) => {
    const li = e.target.closest('li.task');
    if (!li) return;
    const id = li.dataset.id;
    if (e.target.closest('.check')) {
      const t = state.todos.find((x) => x.id === id);
      if (!t) return;
      if (t.repeat && !t.done) {
        completePlanned(t);
        return;
      }
      t.done = !t.done;
      t.updatedAt = Date.now();
      save();
      render();
    } else if (e.target.closest('.del')) {
      deleteTodo(id);
    } else if (e.target.closest('.task-body')) {
      openTaskEditor(id);
    }
  });

  $('#dayForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const title = $('#dayTitle').value.trim();
    const date = $('#dayDate').value;
    if (!title || !isYMD(date)) return;
    state.days.push({
      id: uid(),
      title: title.slice(0, 80),
      date,
      yearly: $('#dayYearly').checked,
      tag: $('#dayTag').value.trim().slice(0, 12),
      note: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    save();
    render();
    $('#dayTitle').value = '';
    $('#dayTag').value = '';
    $('#dayYearly').checked = false;
    $('#dayTitle').focus();
    showToast('记下了。');
  });

  $('#dayList').addEventListener('click', (e) => {
    const li = e.target.closest('li.day');
    if (!li) return;
    const id = li.dataset.id;
    if (e.target.closest('.del')) deleteDay(id);
    else if (e.target.closest('.day-body')) openDayEditor(id);
  });

  $('#taskEditorForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = state.todos.find((x) => x.id === editingTaskId);
    if (!t) return;
    const text = $('#editTaskText').value.trim();
    if (!text) return;

    if (editMode === 'once') {
      t.repeat = null;
      t.due = $('#editTaskDate').value || null;
    } else {
      const from = $('#editTaskFrom').value || todayISO();
      const to = $('#editTaskTo').value || null;
      if (editMode === 'weekly' && !editWeekdays.size) {
        showToast('每周至少选一天。');
        return;
      }
      const plan = normRepeat({ from, to, mode: editMode, weekdays: [...editWeekdays] }, from);
      const startFrom = dayNum(from) > dayNum(todayISO()) ? from : todayISO();
      const nextDate = planDateFrom(startFrom, plan);
      t.repeat = plan;
      t.due = nextDate;
      if (!nextDate) showToast('这个范围里排不出日子，检查一下起止日期。');
    }

    t.text = text.slice(0, 200);
    t.updatedAt = Date.now();
    $('#taskEditor').close();
    save();
    render();
  });

  $('#dayEditorForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const d = state.days.find((x) => x.id === editingDayId);
    if (!d) return;
    const title = $('#editDayTitle').value.trim();
    const date = $('#editDayDate').value;
    if (!title || !isYMD(date)) return;
    d.title = title.slice(0, 80);
    d.date = date;
    d.yearly = $('#editDayYearly').checked;
    d.tag = $('#editDayTag').value.trim().slice(0, 12);
    d.note = $('#editDayNote').value.slice(0, 400);
    d.updatedAt = Date.now();
    $('#dayEditor').close();
    save();
    render();
  });

  $('#taskEditor').addEventListener('click', (e) => {
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn) {
      editMode = modeBtn.dataset.mode;
      renderEditorMode();
      return;
    }
    const wdBtn = e.target.closest('[data-wd]');
    if (wdBtn) {
      const n = Number(wdBtn.dataset.wd);
      if (editWeekdays.has(n)) editWeekdays.delete(n);
      else editWeekdays.add(n);
      renderEditorMode();
    }
  });

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => btn.closest('dialog').close());
  });

  $('#btnExport').addEventListener('click', exportBackup);
  $('#btnImport').addEventListener('click', () => $('#fileImport').click());
  $('#fileImport').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (file) importBackup(file);
  });

  // 每分钟：跨天就重算一遍，顺便看看该不该提醒
  let lastDay = todayISO();
  setInterval(() => {
    if (todayISO() !== lastDay) {
      lastDay = todayISO();
      render();
    }
    checkReminder();
  }, 60000);
}

/* ── 启动 ──────────────────────────────────────────── */
load();
bind();

const dateInput = $('#dayDate');
if (dateInput && !dateInput.value) dateInput.value = todayISO();

render();

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ── 播报 ────────────────────────────────────────────
   浏览器不允许页面在用户动过手之前发声（实测 speak() 返回 not-allowed），
   所以"打开就念"是这么做的：先试着直接念，被拦了就等页面里第一次点击。
   ──────────────────────────────────────────────────── */
const SETTINGS_KEY = 'remind.settings.v1';
let settings = {
  autoSpeak: true,
  lastSpoken: '',
  remindAt: '08:00',
  notifyOn: false,
  lastBanner: '',
  lastNotified: '',
  aiEnabled: false,
  aiKey: '',
  lastAi: '',
  cloudEnabled: false,
  cloudUrl: 'https://reminder.peachtao.us.ci',
  cloudToken: '',
  aiMorning: '08:00',
  aiEvening: '20:00',
};
let lastSpeakAt = 0;
let pendingAutoSpeak = false;

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

function cnNum(n) {
  if (n < 10) return CN_DIGITS[n];
  if (n === 10) return '十';
  if (n < 20) return '十' + CN_DIGITS[n % 10];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return CN_DIGITS[tens] + '十' + (ones ? CN_DIGITS[ones] : '');
}

function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      settings = {
        autoSpeak: raw.autoSpeak !== false,
        lastSpoken: typeof raw.lastSpoken === 'string' ? raw.lastSpoken : '',
        remindAt: /^\d{2}:\d{2}$/.test(raw.remindAt || '') ? raw.remindAt : '08:00',
        notifyOn: raw.notifyOn === true,
        lastBanner: typeof raw.lastBanner === 'string' ? raw.lastBanner : '',
        lastNotified: typeof raw.lastNotified === 'string' ? raw.lastNotified : '',
        aiEnabled: raw.aiEnabled === true,
        aiKey: typeof raw.aiKey === 'string' ? raw.aiKey : '',
        lastAi: typeof raw.lastAi === 'string' ? raw.lastAi : '',
        cloudEnabled: raw.cloudEnabled === true,
        // 老版本可能填了被污染的 workers.dev，自动换成自定义域名
        cloudUrl:
          typeof raw.cloudUrl === 'string' && raw.cloudUrl && !raw.cloudUrl.includes('workers.dev')
            ? raw.cloudUrl
            : 'https://reminder.peachtao.us.ci',
        cloudToken: typeof raw.cloudToken === 'string' ? raw.cloudToken : '',
        aiMorning: /^\d{2}:\d{2}$/.test(raw.aiMorning || '') ? raw.aiMorning : '08:00',
        aiEvening: /^\d{2}:\d{2}$/.test(raw.aiEvening || '') ? raw.aiEvening : '20:00',
      };
    }
  } catch {
    /* 读不出来就用默认值 */
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* 存不下就算了，不影响别的 */
  }
}

/** 念到一半的标题要短，不然一句话就超时了。 */
function speakName(text) {
  const s = String(text).replace(/[「」『』《》"'（）()\[\]【】]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > 14 ? s.slice(0, 14) : s;
}

/** 量词前的 2 说"两"更自然（两件、两天），日期里的 2 仍然是"二"（二月二日）。 */
function cnCount(n) {
  return n === 2 ? '两' : cnNum(n);
}

function buildSpeechText() {
  const t = todayISO();
  const open = state.todos.filter((x) => !x.done);
  const late = open
    .filter((x) => x.due && dayDiff(t, x.due) < 0)
    .sort((a, b) => a.due.localeCompare(b.due));
  const dueToday = open.filter((x) => x.due === t);
  const [, M, D] = t.split('-').map(Number);
  const week = '日一二三四五六'[new Date(dayNum(t) * 864e5).getUTCDay()];
  const head = `今天是${cnNum(M)}月${cnNum(D)}日，星期${week}`;
  let body;

  if (open.length === 0) {
    body = '手上没有待办。';
  } else if (late.length) {
    body = `有${cnCount(late.length)}件已经逾期，最近的是${speakName(late[0].text)}，逾期${cnCount(-dayDiff(t, late[0].due))}天。`;
    if (dueToday.length) body += `今天还有${cnCount(dueToday.length)}件。`;
  } else if (dueToday.length) {
    body = `今天有${cnCount(dueToday.length)}件事，先做${speakName(dueToday[0].text)}。`;
  } else {
    body = '今天没有到期的事。';
  }

  return `${head}。${body}`;
}

// 先调一次，让浏览器把语音列表拉起来（首次 getVoices 常常是空的）
if ('speechSynthesis' in window) speechSynthesis.getVoices();

/**
 * 挑中文嗓门。**本地语音优先**：Edge 的"在线自然音"要先从服务器拉音频，
 * 常常两三秒才出声，容易被当成没声音；本地音立刻响，宁可声音朴素一点。
 */
function pickVoice() {
  if (!('speechSynthesis' in window)) return null;
  const voices = speechSynthesis.getVoices();
  if (!voices.length) return null;

  const zh = voices.filter((v) => /^zh/i.test(v.lang));
  const rank = (list) => {
    for (const re of [/Neural|Natural/i, /Google/i, /Xiaoxiao|Yunxi|Huihui|Kangkang|Yaoyao/i]) {
      const hit = list.find((v) => re.test(v.name));
      if (hit) return hit;
    }
    return list.find((v) => /zh-CN/i.test(v.lang)) || list[0];
  };

  return rank(zh.filter((v) => v.localService)) || rank(zh) || voices[0];
}

/**
 * 念一句话。resolve 的值说明结果：
 *   'ok'         真的开始念了
 *   'not-allowed' 浏览器要求用户先动一下手
 *   'timeout'    迟迟没开始（可能只是慢，不一定是错）
 *   'network' / 'synthesis-failed' / 'error'  语音引擎本身出问题
 */
function speakOnce(text) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) {
      resolve('unsupported');
      return;
    }
    try {
      speechSynthesis.cancel();
    } catch {
      /* 没在念时 cancel 会抛，忽略 */
    }

    const u = new SpeechSynthesisUtterance(text);
    const voice = pickVoice();
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang;
    } else {
      u.lang = 'zh-CN';
    }
    u.rate = 1;

    let settled = false;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      resolve(reason);
    };
    u.onstart = () => finish('ok');
    u.onerror = (e) => finish((e && e.error) || 'error');
    try {
      speechSynthesis.speak(u);
    } catch {
      finish('error');
    }
    // 在线语音要先下载，给足 4 秒；超时只表示"还没开始"，不代表被拦
    setTimeout(() => finish('timeout'), 4000);
  });
}

async function speakNow(force) {
  if (!force && Date.now() - lastSpeakAt < 1500) return false;
  lastSpeakAt = Date.now();
  pendingAutoSpeak = false;

  const btn = $('#btnSpeak');
  btn.classList.add('speaking');
  const reason = await speakOnce(buildSpeechText());
  btn.classList.remove('speaking');

  if (reason === 'ok') {
    settings.lastSpoken = todayISO();
    saveSettings();
    return true;
  }

  if (reason === 'unsupported') {
    showToast('这个浏览器没有语音合成功能，念不了。');
  } else if (reason === 'not-allowed') {
    showToast('浏览器还不让出声：先点一下页面空白处，再点这个喇叭。');
  } else if (reason === 'network' || reason === 'synthesis-failed' || reason === 'error') {
    showToast('语音引擎没能出声（' + reason + '）。');
  }
  // timeout 不报警：在线语音只是慢，别误报
  return false;
}

/** 打开页面时念一遍；被拦就等用户第一次碰页面。 */
function armAutoSpeak() {
  if (!settings.autoSpeak) return;
  if (settings.lastSpoken === todayISO()) return;

  pendingAutoSpeak = true;
  speakOnce(buildSpeechText()).then((reason) => {
    if (reason === 'ok') {
      pendingAutoSpeak = false;
      settings.lastSpoken = todayISO();
      saveSettings();
      return;
    }

    const onFirstTouch = (e) => {
      // 用户正要去关播报或开设置，别在这时候还念一句
      if (e.target && e.target.closest && (e.target.closest('#toggleSpeak') || e.target.closest('#btnSettings'))) return;
      document.removeEventListener('pointerdown', onFirstTouch, true);
      if (!pendingAutoSpeak || !settings.autoSpeak || settings.lastSpoken === todayISO()) return;
      speakNow(false);
    };
    document.addEventListener('pointerdown', onFirstTouch, true);
  });
}

/* ── 每天提醒 ──────────────────────────────────────── */
function reminderText() {
  const t = todayISO();
  const open = state.todos.filter((x) => !x.done);
  const late = open.filter((x) => x.due && dayDiff(t, x.due) < 0).sort((a, b) => a.due.localeCompare(b.due));
  const dueToday = open.filter((x) => x.due === t);
  const total = late.length + dueToday.length;
  if (!total) return '';

  if (late.length) {
    return `今天 ${total} 件事，其中 ${late.length} 件已逾期，先做「${clip(late[0].text)}」。`;
  }
  return `今天 ${total} 件事，先做「${clip(dueToday[0].text)}」。`;
}

function currentHHMM() {
  const d = new Date();
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 手机上 new Notification() 会被拒，统一走 service worker。 */
async function sendNotification(text) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  const opts = { body: text, icon: 'icon.svg', badge: 'icon.svg', tag: 'remind-daily' };
  try {
    if ('serviceWorker' in navigator) {
      const reg = (await navigator.serviceWorker.getRegistration()) || (await navigator.serviceWorker.ready);
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification('备忘 · 今天要做的事', opts);
        return true;
      }
    }
    new Notification('备忘 · 今天要做的事', opts);
    return true;
  } catch {
    return false;
  }
}

/** 开屏和每分钟各跑一次：过了提醒点就亮横幅；系统通知一天只发一次。 */
function checkReminder() {
  const text = reminderText();
  const bar = $('#reminderBar');
  if (!text) {
    bar.hidden = true;
    return;
  }

  const past = currentHHMM() >= settings.remindAt;
  if (past && settings.lastBanner !== todayISO()) {
    $('#reminderText').textContent = text;
    bar.hidden = false;
  } else if (!past) {
    bar.hidden = true;
  }

  if (past && settings.notifyOn && settings.lastNotified !== todayISO()) {
    settings.lastNotified = todayISO();
    saveSettings();
    sendNotification(text);
  }
}

/* ── AI 每日提醒 ────────────────────────────────────
   纯前端直连 DeepSeek（已实测 CORS 放行）。
   key 只存本机 localStorage，不上传；没有 key 就完全不发请求。
   ──────────────────────────────────────────────────── */
function buildAiPrompt() {
  const t = todayISO();
  const open = state.todos.filter((x) => !x.done);
  const late = open.filter((x) => x.due && dayDiff(t, x.due) < 0);
  const dueToday = open.filter((x) => x.due === t);
  const upcoming = upcomingDays(3);

  const lines = [`今天是 ${t} ${weekdayOf(t)}。`];
  if (late.length) {
    lines.push('已逾期：' + late.map((x) => `${x.text}（逾期 ${-dayDiff(t, x.due)} 天）`).join('、'));
  }
  if (dueToday.length) {
    lines.push('今天到期：' + dueToday.map((x) => x.text).join('、'));
  }
  if (!late.length && !dueToday.length && open.length) {
    lines.push('今天没有到期的，手上还有 ' + open.length + ' 件待办。');
  }
  if (upcoming.length) {
    lines.push('最近的日子：' + upcoming.map((r) => `${r.d.title}（${r.diff} 天后）`).join('、'));
  }
  if (lines.length === 1) lines.push('手上没有待办，也没有临近的日子。');
  return lines.join('\n');
}

async function callDeepSeek(key, prompt) {
  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [
        {
          role: 'system',
          content:
            '你是用户的私人日程助理。根据用户今天的情况，用一句简体中文（不超过 45 个字）提醒他今天最该注意的事。只输出这句话，不要解释、不要加引号。',
        },
        { role: 'user', content: prompt },
      ],
      max_tokens: 120,
      temperature: 0.7,
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error('HTTP ' + res.status + (detail ? ' ' + detail.slice(0, 80) : ''));
  }
  const data = await res.json();
  return String(
    (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || ''
  ).trim();
}

/** 生成并展示 AI 提醒；force=true 时忽略"今天已提醒过"。 */
async function aiRemind(force) {
  if (!settings.aiEnabled || !settings.aiKey) {
    $('#aiBar').hidden = true;
    return;
  }
  if (!force && settings.lastAi === todayISO()) return;

  const bar = $('#aiBar');
  const textEl = $('#aiText');
  bar.hidden = false;
  textEl.textContent = 'AI 正在想…';

  try {
    const text = await callDeepSeek(settings.aiKey, buildAiPrompt());
    if (!text) throw new Error('空回复');
    textEl.textContent = text;
    settings.lastAi = todayISO();
    saveSettings();
  } catch (e) {
    textEl.textContent = 'AI 提醒失败：' + e.message;
    showToast('AI 提醒失败：' + e.message);
  }
}

function renderSettingState() {
  $('#setRemindAt').value = settings.remindAt;

  const sp = $('#toggleSpeak');
  sp.setAttribute('aria-pressed', String(settings.autoSpeak));
  sp.textContent = settings.autoSpeak ? '开' : '关';

  const ai = $('#toggleAi');
  ai.setAttribute('aria-pressed', String(settings.aiEnabled));
  ai.textContent = settings.aiEnabled ? '开' : '关';
  $('#aiHint').textContent = settings.aiKey ? '每天第一次打开给一句提醒' : '先填下面那栏 API Key';
  $('#setAiKey').value = settings.aiKey;

  const cl = $('#toggleCloud');
  cl.setAttribute('aria-pressed', String(settings.cloudEnabled));
  cl.textContent = settings.cloudEnabled ? '开' : '关';
  $('#cloudHint').textContent = settings.cloudUrl
    ? (settings.cloudEnabled ? '已连到 Worker，定时推送中' : '已填地址，点开才生效')
    : '先填下面两栏';
  $('#setCloudUrl').value = settings.cloudUrl;
  $('#setCloudToken').value = settings.cloudToken;

  const tn = $('#toggleNotify');
  const hint = $('#notifyHint');
  if (!('Notification' in window)) {
    tn.textContent = '不支持';
    tn.disabled = true;
    hint.textContent = '这个浏览器没有通知能力';
    return;
  }
  if (Notification.permission === 'granted') {
    tn.textContent = settings.notifyOn ? '已开启' : '开启';
    hint.textContent = settings.notifyOn ? '到点会弹出来（页面开着时）' : '点一下开启';
  } else if (Notification.permission === 'denied') {
    tn.textContent = '被拦住';
    hint.textContent = '浏览器拒绝了通知，要去设置里放开';
  } else {
    tn.textContent = '开启';
    hint.textContent = '页面开着时才有效';
  }
}

/* ── 设置面板的事件 ────────────────────────────────── */
$('#btnSettings').addEventListener('click', () => {
  renderSettingState();
  $('#settingDialog').showModal();
});

$('#setRemindAt').addEventListener('change', (e) => {
  const v = e.target.value;
  if (!/^\d{2}:\d{2}$/.test(v)) return;
  settings.remindAt = v;
  settings.lastBanner = '';
  settings.lastNotified = '';
  saveSettings();
  checkReminder();
  showToast('提醒时间改成 ' + v + '。');
});

$('#toggleNotify').addEventListener('click', async () => {
  if (!('Notification' in window)) {
    showToast('这个浏览器不支持系统通知。');
    return;
  }
  if (Notification.permission === 'denied') {
    showToast('通知被浏览器拦住了，要去浏览器设置里放开。');
    return;
  }
  if (Notification.permission === 'granted') {
    settings.notifyOn = !settings.notifyOn;
    saveSettings();
    renderSettingState();
    showToast(settings.notifyOn ? '好，到点会弹通知。' : '系统通知关掉了，页面里还会亮横幅。');
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm === 'granted') {
    settings.notifyOn = true;
    saveSettings();
    renderSettingState();
    showToast('好，到点会弹通知。');
  } else {
    showToast('没给权限，那就用页面里的横幅提醒。');
  }
});

$('#toggleSpeak').addEventListener('click', () => {
  settings.autoSpeak = !settings.autoSpeak;
  if (settings.autoSpeak) {
    settings.lastSpoken = '';
    saveSettings();
    renderSettingState();
    showToast('好，以后每天打开都念一遍。');
    armAutoSpeak();
    return;
  }
  saveSettings();
  pendingAutoSpeak = false;
  renderSettingState();
  try {
    speechSynthesis.cancel();
  } catch {
    /* 没在念就无所谓 */
  }
  showToast('自动播报关掉了，想听就点喇叭。');
});

$('#reminderOk').addEventListener('click', () => {
  settings.lastBanner = todayISO();
  saveSettings();
  $('#reminderBar').hidden = true;
});

/* AI 提醒：开关、Key 保存、关闭横幅 */
$('#toggleAi').addEventListener('click', () => {
  if (!settings.aiKey) {
    showToast('先在下面那栏填 DeepSeek 的 API Key。');
    return;
  }
  settings.aiEnabled = !settings.aiEnabled;
  if (settings.aiEnabled) settings.lastAi = '';
  saveSettings();
  renderSettingState();
  if (settings.aiEnabled) aiRemind(true);
});

$('#setAiKey').addEventListener('change', (e) => {
  const v = e.target.value.trim();
  settings.aiKey = v;
  if (!v) settings.aiEnabled = false;
  saveSettings();
  renderSettingState();
  showToast(v ? 'Key 已保存（只存在这台设备）' : '已清空 Key，AI 提醒关闭。');
});

$('#aiOk').addEventListener('click', () => {
  settings.lastAi = todayISO();
  saveSettings();
  $('#aiBar').hidden = true;
});

/* 云同步：开关与配置 */
$('#toggleCloud').addEventListener('click', () => {
  if (!settings.cloudUrl || !settings.cloudToken) {
    showToast('先填 Worker 地址和同步口令。');
    return;
  }
  settings.cloudEnabled = !settings.cloudEnabled;
  saveSettings();
  renderSettingState();
  if (settings.cloudEnabled) {
    syncToCloud();
    showToast('已开启，数据会同步到你的 Worker。');
  } else {
    showToast('云端提醒已关闭（数据不再上传）。');
  }
});

$('#setCloudUrl').addEventListener('change', (e) => {
  settings.cloudUrl = e.target.value.trim();
  saveSettings();
  renderSettingState();
});

$('#setCloudToken').addEventListener('change', (e) => {
  settings.cloudToken = e.target.value.trim();
  saveSettings();
  renderSettingState();
});

$('#syncNow').addEventListener('click', () => {
  if (!settings.cloudEnabled) {
    settings.cloudEnabled = true;
    saveSettings();
    renderSettingState();
  }
  syncToCloud(true);
});

/* ── 启动 ──────────────────────────────────────────── */
loadSettings();
renderSettingState();
checkReminder();
aiRemind(false);
syncToCloud();

$('#btnSpeak').addEventListener('click', () => speakNow(true));

armAutoSpeak();