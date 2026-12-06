'use strict';

const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const LEVELS = ['S', 'A', 'B', 'C'];
const LEVEL_DESC = {
  S: '大改动 / 持续目标',
  A: '需评审验收',
  B: '常规执行',
  C: '一次小改动',
};

let state = {
  meetings: [],
  stats: null,
  selectedId: null,
  pending: { items: [], counts: { S: 0, A: 0, B: 0, C: 0 } },
  org: [],
  tab: 'all',
  openItem: null,
  openGroup: { S: true, A: false, B: false, C: false },
  openDepts: new Set(),
  openMembers: new Set(),
  collapsedDates: new Set(),
  openItems: [],
  pastItems: [],
  view: 'main',
  hist: { q: '', year: 'all', month: 'all', dim: 'level' },
  allLimit: 30,
  histLimit: 30,
  error: null,
};

async function api(path, opts = {}, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const key = localStorage.getItem('mt-key') || '';
  try {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', ...(key ? { 'x-access-token': key } : {}) },
      signal: ctrl.signal,
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error(data.error || '需要访问口令');
    if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('请求超时，服务可能没启动或网络太慢');
    if (e instanceof TypeError) throw new Error('网络异常，连不上服务');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function exportCsv(scope) {
  const a = document.createElement('a');
  a.href = `/api/export?scope=${scope}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('已开始下载 CSV，可直接用 Excel 打开');
}

function setNetBar(offline) {
  const bar = $('#net-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', !offline);
}

let toastTimer;
function toast(msg) {
  let el = $('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------------- 顶部统计 ---------------- */

function renderStats() {
  const s = state.stats || {};
  const c = countsOf(state.openItems || []);
  const pastN = (state.pastItems || []).length;
  const cards = [
    { n: s.meetings || 0, k: '会议场次' },
    { n: s.items || 0, k: '待办条目' },
    { n: c.S || 0, k: 'S 级（未过期）', hot: true },
    { n: s.withDue || 0, k: '带截止时间' },
    { n: pastN, k: '回溯事件（已过期）' },
  ];
  $('#stats').innerHTML = cards
    .map((x) => `<div class="stat${x.hot ? ' hot' : ''}"><div class="n">${x.n}</div><div class="k">${x.k}</div></div>`)
    .join('');
}

async function refreshStats() {
  try {
    const d = await api('/api/bootstrap');
    state.stats = d.stats;
    renderStats();
  } catch (e) {
    /* 静默失败，不影响主流程 */
  }
}

/* ---------------- 左侧会议列表 ---------------- */

function renderList() {
  const ul = $('#meeting-list');
  $('#list-count').textContent = `${state.meetings.length} 场`;
  if (!state.meetings.length) {
    ul.innerHTML = `<li class="empty" style="cursor:default">还没有会议，点右上角「录入新会议」。</li>`;
    return;
  }
  ul.innerHTML = state.meetings
    .map(
      (m) => `
      <li data-id="${m.id}" class="${m.id === state.selectedId ? 'active' : ''}">
        <div class="t">${esc(m.title)}</div>
        <div class="m">
          <span>${esc(m.held_at)}</span>
          ${m.department ? `<span>${esc(m.department)}</span>` : ''}
          <span>${m.item_count} 条待办</span>
          ${m.sent_count ? `<span>已推 ${m.sent_count}</span>` : ''}
        </div>
      </li>`
    )
    .join('');
  ul.querySelectorAll('li[data-id]').forEach((li) => li.addEventListener('click', () => select(Number(li.dataset.id))));
}

/* ---------------- 中间：单场会议详情 ---------------- */

const STATUS_TEXT = { pending: '待确认', sent: '已推送', acked: '✓ 已收到', done: '已完成' };

function renderDetail({ meeting, items }) {
  const rows = items.length
    ? items
        .map(
          (it) => `
      <tr data-item="${it.id}">
        <td class="prio">
          <select data-f="priority" class="prio-select lvl-${it.basePriority || it.priority || 'B'}" title="基础等级（可改）">
            ${LEVELS.map((l) => `<option value="${l}" ${l === (it.basePriority || it.priority || 'B') ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          ${it.escalated ? `<span class="esc-flag" title="${esc(it.escalateReason)}">↑${it.priority}</span>` : ''}
        </td>
        <td class="owner"><input type="text" data-f="owner" value="${esc(it.owner)}" placeholder="待指定"></td>
        <td><input type="text" data-f="task" value="${esc(it.task)}"></td>
        <td class="due">${
          it.due
            ? `<input type="date" data-f="due" value="${esc(it.due)}">`
            : `<button class="set-due" data-due="${it.id}">＋ 设日期</button>`
        }</td>
        <td class="status">
          <span class="badge ${it.status}">${STATUS_TEXT[it.status] || it.status}</span>
          ${it.status === 'acked' || it.status === 'done' ? '' : `<button class="ack-btn" data-ack="${it.id}" title="已把这条发到工作群，标记为已收到">确认</button>`}
        </td>
      </tr>`
        )
        .join('')
    : `<tr><td colspan="5" style="color:#7c8a90;padding:18px 8px">这条会议记录里没抽出待办。</td></tr>`;

  $('#detail').innerHTML = `
    <div class="detail-head">
      <div>
        <h2>${esc(meeting.title)}</h2>
        <div class="detail-meta">${esc(meeting.held_at)}　${esc(meeting.department || '未标注部门')}　共 ${items.length} 条待办</div>
      </div>
      <div class="detail-actions">
        <button class="btn" id="btn-dispatch">推送待办（模拟）</button>
        <button class="btn btn-ghost" id="btn-delete">删除会议</button>
      </div>
    </div>
    <table class="items">
      <thead><tr><th>等级</th><th>负责人</th><th>任务</th><th>截止</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <details class="raw">
      <summary>看原始会议记录</summary>
      <pre>${esc(meeting.raw_text)}</pre>
    </details>
  `;

  $('#detail').querySelectorAll('tr[data-item]').forEach((tr) => {
    const id = Number(tr.dataset.item);
    tr.querySelectorAll('input').forEach((input) => {
      input.addEventListener('change', async () => {
        try {
          await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ [input.dataset.f]: input.value }) });
          toast('已保存');
          await loadPending();
        } catch (e) {
          toast(e.message);
        }
      });
    });
    const sel = tr.querySelector('select[data-f="priority"]');
    if (sel) {
      sel.addEventListener('change', async () => {
        try {
          await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ priority: sel.value }) });
          sel.className = `prio-select lvl-${sel.value}`;
          toast(`已改为 ${sel.value} 级`);
          await loadPending();
        } catch (e) {
          toast(e.message);
        }
      });
    }
  });

  $('#detail').querySelectorAll('button[data-due]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.due);
      const cell = btn.closest('td');
      cell.innerHTML = `<input type="date" data-f="due" value="">`;
      const input = cell.querySelector('input');
      input.focus();
      input.addEventListener('change', async () => {
        try {
          await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ due: input.value }) });
          toast('已设置截止日');
          await loadPending();
        } catch (e) {
          toast(e.message);
        }
      });
    });
  });

  $('#detail').querySelectorAll('button[data-ack]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.ack);
      try {
        await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'acked' }) });
        toast('已标记为收到');
        await select(state.selectedId);
        await loadPending();
        await refreshStats();
      } catch (e) {
        toast(e.message);
      }
    });
  });

  $('#btn-dispatch').addEventListener('click', async () => {
    try {
      const r = await api(`/api/meetings/${meeting.id}/dispatch`, { method: 'POST' });
      toast(`已推送 ${r.pushed} 条待办（模拟）`);
      await refresh(true);
    } catch (e) {
      toast(e.message);
    }
  });

  $('#btn-delete').addEventListener('click', async () => {
    if (!confirm('确定删除这场会议和它的全部待办？')) return;
    try {
      await api(`/api/meetings/${meeting.id}`, { method: 'DELETE' });
      state.selectedId = null;
      $('#detail').innerHTML = '<div class="empty">左边选一场会议，这里显示它的待办。</div>';
      await refresh();
      toast('已删除');
    } catch (e) {
      toast(e.message);
    }
  });
}

async function select(id) {
  state.selectedId = id;
  renderList();
  try {
    const data = await api(`/api/meetings/${id}`);
    renderDetail(data);
  } catch (e) {
    toast(e.message);
  }
}

/* ---------------- 右侧：全部未完成待办 ---------------- */

function isOverdue(due) {
  if (!due) return false;
  const today = new Date().toISOString().slice(0, 10);
  return due < today;
}

const todayOf = () => state.pending.today || new Date().toISOString().slice(0, 10);

/** 有截止日、且日期已过 → 归到「回溯事件」；没有截止日的留在原处 */
function splitByDate(items) {
  const today = todayOf();
  const open = [];
  const past = [];
  for (const it of items) {
    if (it.due && it.due < today) past.push(it);
    else open.push(it);
  }
  return { open, past };
}

function countsOf(list) {
  const c = { S: 0, A: 0, B: 0, C: 0 };
  for (const it of list) c[it.priority] = (c[it.priority] || 0) + 1;
  return c;
}

function overdueDays(due) {
  if (!due) return 0;
  const a = new Date(`${due}T00:00:00`);
  const b = new Date(`${todayOf()}T00:00:00`);
  return Math.round((b - a) / 86400000);
}

function itemCard(it) {
  const open = state.openItem === it.id;
  const others = (it.participants || []).filter((p) => p !== it.owner);
  const settled = it.status === 'acked' || it.status === 'done';
  const pillText = it.status === 'acked' ? '✓ 已收到' : it.status === 'done' ? '已完成' : it.status === 'sent' ? '待接收' : '待接收';
  return `
    <div class="pitem ${open ? 'open' : ''}" data-open="${it.id}">
      <div class="pitem-top">
        <div class="pt-main">
          <div class="task">${esc(it.task)}</div>
      <div class="pitem-meta">
        <span class="who">${esc(it.owner) || '待指定'}</span>
        <span class="${isOverdue(it.due) ? 'overdue' : ''}">${it.due ? esc(it.due) : '无截止'}</span>
        ${isOverdue(it.due) ? `<span class="over">逾期 ${overdueDays(it.due)} 天</span>` : ''}
            ${it.escalated ? `<span class="esc">↑ ${esc(it.escalateReason)}</span>` : ''}
            ${it.staleDays ? `<span class="stale">已挂 ${it.staleDays} 天</span>` : ''}
            <span>${esc(it.meetingTitle)}</span>
          </div>
        </div>
        <div class="pt-side">
          <span class="pill ${it.status}">${pillText}</span>
          ${settled ? '' : `<button class="ack-btn" data-ack2="${it.id}" title="接收人已确认收到">确认</button>`}
        </div>
      </div>
      ${
        open
          ? `<div class="pitem-detail">
              <div><b>等级：</b>${
                it.escalated
                  ? `基础 ${esc(it.basePriority)} → 生效 ${esc(it.priority)}（${esc(it.escalateReason)}）`
                  : `基础 ${esc(it.basePriority)}，未因时间上调`
              }</div>
              <div><b>负责人：</b>${esc(it.owner) || '未指定'}</div>
              <div><b>其他参会人：</b>${
                others.length ? others.map((p) => `<span class="chip">${esc(p)}</span>`).join('') : '这场会没有其他人发言'
              }</div>
              <div><b>来源会议：</b>${esc(it.meetingTitle)}（${esc(it.heldAt)}${it.department ? '，' + esc(it.department) : ''}）</div>
              <div><b>分级理由：</b>${esc(it.priorityReason) || '规则默认'}</div>
              <div class="quote">原话：${esc(it.sourceQuote)}</div>
              <div class="prio-switch">
                <span>改为：</span>
                ${LEVELS.filter((l) => l !== it.priority)
                  .map((l) => `<button data-set="${it.id}|${l}">${l}</button>`)
                  .join('')}
              </div>
            </div>`
          : ''
      }
    </div>`;
}

function renderPendingAll(items, opts = {}) {
  const list = items || state.pending.items;
  const { forceOpen = false, sortByDateDesc = false, limit = Infinity, scope = 'all' } = opts;
  if (!list.length) return '<div class="empty">没有待办。</div>';

  let budget = limit;
  let rendered = 0;
  let expandableTotal = 0;
  let html = '';

  for (const lv of LEVELS) {
    const group = list.filter((i) => i.priority === lv);
    if (!group.length) continue;
    if (sortByDateDesc) group.sort((a, b) => String(b.due || '').localeCompare(String(a.due || '')) || a.id - b.id);
    const open = forceOpen || lv === 'S' || state.openGroup[lv];
    if (open) expandableTotal += group.length;

    let slice = group;
    let moreInGroup = 0;
    if (open && group.length > budget) {
      slice = group.slice(0, Math.max(0, budget));
      moreInGroup = group.length - slice.length;
    }
    if (open) {
      budget -= slice.length;
      rendered += slice.length;
    }

    html += `
      <div class="pgroup">
        <div class="pgroup-head ${forceOpen ? '' : 'clickable'}" ${forceOpen ? '' : `data-group="${lv}"`}>
          <span class="lvl lvl-${lv}">${lv}</span>
          <span class="desc">${LEVEL_DESC[lv]}　${group.length} 项</span>
          ${forceOpen || lv === 'S' ? '' : `<span class="toggle">${open ? '收起' : '展开'}</span>`}
        </div>
        ${open ? slice.map(itemCard).join('') : ''}
        ${moreInGroup ? `<div class="more-in-group">本组还有 ${moreInGroup} 条，点下面「加载更多」继续</div>` : ''}
      </div>`;
  }

  const remaining = expandableTotal - rendered;
  if (remaining > 0) {
    html += `<button class="load-more" data-more="${scope}">加载更多（还有 ${remaining} 条）</button>`;
  }
  return html;
}

/* ---------------- 按组织架构：董事会 → 部门 → 成员 → 日期 ---------------- */

const RANK_ORDER = { S: 0, A: 1, B: 2, C: 3 };

function fmtDay(iso) {
  if (!iso) return '未设截止日';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${Number(m[2])}月${Number(m[3])}日`;
}

function itemsByOwner(list) {
  const map = new Map();
  for (const it of list || state.pending.items) {
    const k = it.owner || '';
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  return map;
}

function sCountOf(list) {
  return list.filter((i) => i.priority === 'S').length;
}

/** 按日期分组：日期近的在上，无截止日的排最后 */
function renderDateGroups(items) {
  const groups = new Map();
  for (const it of items) {
    const k = it.due || '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    return a.localeCompare(b);
  });

  return keys
    .map((k) => {
      const list = [...groups.get(k)].sort(
        (a, b) => RANK_ORDER[a.priority] - RANK_ORDER[b.priority] || a.id - b.id
      );
      const key = k || 'none';
      const collapsed = state.collapsedDates.has(key);
      return `
        <div class="dgroup">
          <div class="dgroup-head" data-date="${esc(key)}">
            <span class="d">${esc(fmtDay(k))}</span>
            <span class="n">${list.length} 项${sCountOf(list) ? ` · S ${sCountOf(list)}` : ''}</span>
            <span class="toggle">${collapsed ? '展开' : '收起'}</span>
          </div>
          ${collapsed ? '' : list.map(itemCard).join('')}
        </div>`;
    })
    .join('');
}

function renderMember(m, list) {
  const open = state.openMembers.has(m.id);
  const sCount = sCountOf(list);
  return `
    <div class="member">
      <div class="member-head" draggable="true" data-drag="member|${m.id}|${m.deptId}" data-member="${m.id}">
        <span class="grip" title="按住拖动可调顺序">⋮⋮</span>
        <span class="mname">${esc(m.name)}</span>
        <span class="mtitle">${esc(m.title)}</span>
        <span class="mn">${list.length} 项${sCount ? ` · <span class="s">S ${sCount}</span>` : ''}</span>
        <button class="linkbtn" data-link="${m.id}" title="复制这个人的确认链接">链接</button>
        <span class="toggle">${open ? '收起' : '展开'}</span>
      </div>
      ${open ? `<div class="member-body">${list.length ? renderDateGroups(list) : '<div class="empty-sm">没有未完成待办</div>'}</div>` : ''}
    </div>`;
}

function renderDeps(list) {
  const items = list || state.pending.items;
  const byOwner = itemsByOwner(items);
  const known = new Set();

  const html = state.org
    .map((d) => {
      const all = d.members.flatMap((m) => byOwner.get(m.name) || []);
      d.members.forEach((m) => known.add(m.name));
      const open = state.openDepts.has(d.id);
      const sCount = sCountOf(all);
      const withDept = d.members.map((m) => ({ ...m, deptId: d.id }));
      return `
        <div class="dept ${d.isBoard ? 'board' : ''}">
          <div class="dept-head" draggable="true" data-drag="dept|${d.id}" data-dept="${d.id}">
            <span class="grip" title="按住拖动可调部门顺序">⋮⋮</span>
            <span class="dname">${esc(d.name)}</span>
            ${d.isBoard ? '<span class="tag">最顶层</span>' : ''}
            <span class="dn">${d.members.length} 人 · ${all.length} 项${sCount ? ` · <span class="s">S ${sCount}</span>` : ''}</span>
            <span class="toggle">${open ? '收起' : '展开'}</span>
          </div>
          ${open ? `<div class="dept-body">${withDept.map((m) => renderMember(m, byOwner.get(m.name) || [])).join('')}</div>` : ''}
        </div>`;
    })
    .join('');

  const others = [...byOwner.entries()].filter(([name]) => name && !known.has(name));
  const loose = items.filter((i) => !i.owner);
  const extraItems = [...others.flatMap(([, l]) => l), ...loose];
  const extra = extraItems.length
    ? `<div class="dept">
        <div class="dept-head" data-dept="extra">
          <span class="dname">未归属</span>
          <span class="dn">${extraItems.length} 项 · <span class="s">S ${sCountOf(extraItems)}</span></span>
          <span class="toggle">${state.openDepts.has('extra') ? '收起' : '展开'}</span>
        </div>
        ${state.openDepts.has('extra') ? `<div class="dept-body">${renderDateGroups(extraItems)}</div>` : ''}
      </div>`
    : '';

  return html + extra;
}

/* ---------------- 拖拽调序 ---------------- */

let dragState = null;

/**
 * 算出移动后的顺序。
 * after=true 表示落在目标下半部，插到目标后面；false 表示落在上半部，插到目标前面。
 * （旧版永远插到前面，所以往下拖时等于原地不动，这就是「只能往上移」的原因）
 */
function computeOrder(ids, dragId, targetId, after) {
  const list = ids.filter((x) => x !== dragId);
  let idx = list.indexOf(targetId);
  if (idx < 0) {
    list.push(dragId);
    return list;
  }
  if (after) idx += 1;
  list.splice(idx, 0, dragId);
  return list;
}

async function applyDrop(drag, target, after) {
  if (drag.kind === 'dept') {
    if (target.kind !== 'dept') return;
    const ids = computeOrder(state.org.map((d) => d.id), drag.id, target.id, after);
    const r = await api('/api/org/reorder', { method: 'POST', body: JSON.stringify({ kind: 'dept', ids }) });
    state.org = r.departments;
    renderPending();
    return;
  }

  // 成员
  const targetDeptId = target.kind === 'dept' ? target.id : target.deptId;
  if (targetDeptId !== drag.deptId) {
    // 跨部门：放到目标部门里，落在某人前面或放末尾
    const beforeId = target.kind === 'member' ? target.id : null;
    const r = await api('/api/org/move-member', {
      method: 'POST',
      body: JSON.stringify({ memberId: drag.id, toDeptId: targetDeptId, beforeId }),
    });
    state.org = r.departments;
    renderPending();
    toast('已调到新部门');
    return;
  }

  if (target.kind !== 'member') return;
  const dept = state.org.find((d) => d.members.some((m) => m.id === drag.id));
  if (!dept) return;
  const ids = computeOrder(dept.members.map((m) => m.id), drag.id, target.id, after);
  const r = await api('/api/org/reorder', {
    method: 'POST',
    body: JSON.stringify({ kind: 'member', deptId: dept.id, ids }),
  });
  state.org = r.departments;
  renderPending();
}

function bindDrag(root) {
  root.querySelectorAll('[data-drag]').forEach((el) => {
    el.addEventListener('dragstart', (e) => {
      const parts = el.dataset.drag.split('|');
      dragState = { kind: parts[0], id: Number(parts[1]), deptId: Number(parts[2] || 0) };
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try {
        e.dataTransfer.setData('text/plain', el.dataset.drag);
      } catch {
        /* 部分浏览器限制，忽略 */
      }
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      dragState = null;
      root.querySelectorAll('.drop-over, .drop-after').forEach((x) => x.classList.remove('drop-over', 'drop-after'));
    });
    el.addEventListener('dragover', (e) => {
      if (!dragState) return;
      const parts = el.dataset.drag.split('|');
      const targetKind = parts[0];
      if (dragState.kind === 'dept' && targetKind !== 'dept') return;
      if (dragState.kind === 'member' && targetKind !== 'member' && targetKind !== 'dept') return;
      if (targetKind === dragState.kind && Number(parts[1]) === dragState.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      // 落点在目标上半部→插到它前面；下半部→插到它后面
      const rect = el.getBoundingClientRect();
      const after = e.clientY - rect.top > rect.height / 2;
      dragState.after = after;
      el.classList.toggle('drop-after', after);
      el.classList.toggle('drop-over', !after);
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-over', 'drop-after'));
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('drop-over', 'drop-after');
      if (!dragState) return;
      const parts = el.dataset.drag.split('|');
      const target = { kind: parts[0], id: Number(parts[1]), deptId: Number(parts[2] || 0) };
      const sameThing = target.kind === dragState.kind && target.id === dragState.id;
      if (sameThing) return;
      const rect = el.getBoundingClientRect();
      const after = dragState.after != null ? dragState.after : e.clientY - rect.top > rect.height / 2;
      dragState.after = null;
      try {
        await applyDrop(dragState, target, after);
        toast('顺序已保存');
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

/* ---------------- 回溯事件：已过截止日的待办 ---------------- */

/** 有数据的年份，倒序 */
function historyYears(list) {
  const set = new Set();
  for (const it of list) if (it.due) set.add(it.due.slice(0, 4));
  return [...set].sort().reverse();
}

/** 某年里有数据的月份集合，没传年份就统计全部 */
function historyMonthSet(list, year) {
  const set = new Set();
  for (const it of list) {
    if (!it.due) continue;
    if (year && year !== 'all' && it.due.slice(0, 4) !== year) continue;
    set.add(it.due.slice(5, 7));
  }
  return set;
}

function yearLabel(y) {
  return !y || y === 'all' ? '全部年份' : `${y}年`;
}
function monthLabel(m) {
  return !m || m === 'all' ? '全部月份' : `${Number(m)}月`;
}
function periodLabel() {
  const y = state.hist.year;
  const m = state.hist.month;
  if (y === 'all' && m === 'all') return '全部时间';
  return `${y === 'all' ? '全部年份' : y + '年'} · ${m === 'all' ? '全部月份' : Number(m) + '月'}`;
}

/** 一个自定义下拉：按钮 + 最多露 6 行的滚动列表 */
function dselHtml(id, label, options) {
  return `
    <button class="dsel-btn" data-dsel-btn="${id}" type="button">
      <span>${esc(label)}</span><span class="car">▾</span>
    </button>
    <div class="dsel-pop hidden" data-dsel-pop="${id}">
      <div class="dsel-list">
        ${options
          .map(
            (o) =>
              `<button class="dsel-opt ${o.on ? 'on' : ''}" type="button" data-dsel-pick="${id}|${o.value}"${
                o.disabled ? ' disabled' : ''
              }>${esc(o.label)}</button>`
          )
          .join('')}
      </div>
    </div>`;
}

function renderHistFilters() {
  const past = state.pastItems || [];
  const years = historyYears(past);
  const yearEl = $('#sel-year');
  const monthEl = $('#sel-month');
  if (!yearEl || !monthEl) return;

  if (state.hist.year !== 'all' && !years.includes(state.hist.year)) state.hist.year = 'all';
  if (state.hist.month !== 'all' && !historyMonthSet(past, state.hist.year).has(state.hist.month)) {
    state.hist.month = 'all';
  }

  yearEl.innerHTML = dselHtml(
    'year',
    yearLabel(state.hist.year),
    [{ value: 'all', label: '全部年份', on: state.hist.year === 'all' }].concat(
      years.map((y) => ({ value: y, label: `${y}年`, on: state.hist.year === y }))
    )
  );

  const mset = historyMonthSet(past, state.hist.year);
  monthEl.innerHTML = dselHtml(
    'month',
    monthLabel(state.hist.month),
    [{ value: 'all', label: '全部月份', on: state.hist.month === 'all' }].concat(
      Array.from({ length: 12 }, (_, i) => {
        const v = String(i + 1).padStart(2, '0');
        return { value: v, label: `${i + 1}月`, on: state.hist.month === v, disabled: !mset.has(v) };
      })
    )
  );
}

function closeDsel() {
  document.querySelectorAll('.dsel-pop').forEach((p) => p.classList.add('hidden'));
  document.querySelectorAll('.dsel-btn').forEach((b) => b.classList.remove('active'));
}

function filterHistory(list) {
  const q = (state.hist.q || '').trim().toLowerCase();
  const y = state.hist.year;
  const m = state.hist.month;
  return list.filter((it) => {
    const due = it.due || '';
    if (y !== 'all' && due.slice(0, 4) !== y) return false;
    if (m !== 'all' && due.slice(5, 7) !== m) return false;
    if (!q) return true;
    const hay = [it.task, it.owner, it.meetingTitle, it.department, it.sourceQuote].join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function renderHistoryPage() {
  const past = state.pastItems || [];
  renderHistFilters();
  const shown = filterHistory(past);
  const total = $('#hist-total');
  if (total) total.textContent = `${past.length} 条已过期`;

  const body = $('#hist-body');
  if (!body) return;

  if (!shown.length) {
    body.innerHTML = `<div class="empty">${
      past.length ? '这个条件下没有回溯事件，换个年份/月份或清空搜索试试。' : '还没有已过截止日的待办。'
    }</div>`;
    return;
  }

  const newest = shown.reduce((a, b) => (String(a.due) > String(b.due) ? a : b), shown[0]);
  const head = `<div class="hist-count">当前显示 ${shown.length} 条 · ${periodLabel()}${
    state.hist.q ? ` · 关键词「${esc(state.hist.q)}」` : ''
  } · 最近一条截止于 ${esc(newest.due)}</div>`;

  body.innerHTML =
    head +
    (state.hist.dim === 'org'
      ? renderDeps(shown)
      : renderPendingAll(shown, { sortByDateDesc: true, limit: state.histLimit, scope: 'hist' }));
  bindBodyEvents(body);
}

function showView(view) {
  state.view = view;
  const isHist = view === 'history';
  $('#history-view').classList.toggle('hidden', !isHist);
  $('#main-layout').classList.toggle('hidden', isHist);
  $('#stats').classList.toggle('hidden', isHist);
  $('#panel-new').classList.add('hidden');
  if (isHist) renderHistoryPage();
  else renderPending();
}

function bindHistTools() {
  const q = $('#hist-q');
  if (q) {
    let timer;
    q.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        state.hist.q = q.value;
        renderHistoryPage();
      }, 150);
    });
  }

  // 两段式下拉：点按钮展开，点选项选择，点空白处收起
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dsel-btn]');
    const pick = e.target.closest('[data-dsel-pick]');

    if (pick) {
      const [which, value] = pick.dataset.dselPick.split('|');
      if (which === 'year') {
        state.hist.year = value;
        state.hist.month = 'all'; // 换年后月份可能没数据，先归零
      } else {
        state.hist.month = value;
      }
      closeDsel();
      renderHistoryPage();
      return;
    }

    if (btn) {
      const id = btn.dataset.dselBtn;
      const pop = document.querySelector(`[data-dsel-pop="${id}"]`);
      const wasOpen = pop && !pop.classList.contains('hidden');
      closeDsel();
      if (!wasOpen) {
        if (pop) pop.classList.remove('hidden');
        btn.classList.add('active');
        const on = pop && pop.querySelector('.dsel-opt.on');
        if (on) on.scrollIntoView({ block: 'nearest' });
      }
      return;
    }

    if (!e.target.closest('.dsel')) closeDsel();
  });

  document.querySelectorAll('[data-hdim]').forEach((b) => {
    b.addEventListener('click', () => {
      state.hist.dim = b.dataset.hdim;
      document.querySelectorAll('[data-hdim]').forEach((x) => x.classList.toggle('on', x.dataset.hdim === state.hist.dim));
      renderHistoryPage();
    });
  });
  const openBtn = $('#btn-history');
  if (openBtn) openBtn.addEventListener('click', () => showView('history'));
  const backBtn = $('#btn-back');
  if (backBtn) backBtn.addEventListener('click', () => showView('main'));
  const expPast = $('#btn-export-past');
  if (expPast) expPast.addEventListener('click', () => exportCsv('past'));
}

function renderPending() {
  if (state.view === 'history') {
    renderHistoryPage();
    return;
  }
  const { items } = state.pending;
  const { open: openItems, past: pastItems } = splitByDate(items);
  state.openItems = openItems;
  state.pastItems = pastItems;

  const shown = openItems;
  const counts = countsOf(shown);

  $('#pending-total').textContent = `${shown.length} 项`;

  const banner = $('#s-banner');
  if (counts.S > 0) {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div>有 <b>${counts.S}</b> 项 S 级待办需要优先处理：这些是大改动或持续目标，拖延成本最高。</div>
      <button class="s-remind" id="btn-s-remind">生成 S 级提醒文案</button>`;
    $('#btn-s-remind').addEventListener('click', () => {
      const sItems = openItems.filter((i) => i.priority === 'S');
      const byOwner = new Map();
      for (const it of sItems) {
        const k = it.owner || '待指定';
        if (!byOwner.has(k)) byOwner.set(k, []);
        byOwner.get(k).push(it);
      }
      const lines = ['【S 级待办提醒】以下事项属大改动或持续目标，请优先处理：', ''];
      for (const [name, list] of byOwner) {
        lines.push(`${name}：`);
        for (const it of list) {
          lines.push(`　· ${it.task}（${it.due ? '截止 ' + it.due : '未设截止日'}）—— 来源：${it.meetingTitle}`);
        }
        lines.push('');
      }
      const text = lines.join('\n');
      navigator.clipboard
        .writeText(text)
        .then(() => toast('提醒文案已复制，可直接粘到群里'))
        .catch(() => window.prompt('复制下面的文案发给相关人员：', text));
    });
  } else {
    banner.classList.add('hidden');
  }

  const body = $('#pending-body');
  if (state.error) {
    body.innerHTML = errorBlock(state.error);
    bindBodyEvents(body);
    return;
  }
  body.innerHTML =
    state.tab === 'all'
      ? renderPendingAll(shown, { limit: state.allLimit, scope: 'all' })
      : renderDeps(shown);
  bindBodyEvents(body);
}

function errorBlock(msg) {
  return `<div class="err-box">
    <div class="err-title">加载失败</div>
    <div class="err-msg">${esc(msg)}</div>
    <button class="btn btn-sm" data-retry="1">重试</button>
  </div>`;
}

/** 当前视图重新渲染：主面板或回溯页 */
function rerender() {
  if (state.view === 'history') renderHistoryPage();
  else renderPending();
}

function bindBodyEvents(body) {
  body.querySelectorAll('[data-group]').forEach((h) => {
    h.addEventListener('click', () => {
      const lv = h.dataset.group;
      state.openGroup[lv] = !state.openGroup[lv];
      renderPending();
    });
  });

  body.querySelectorAll('[data-dept]').forEach((h) => {
    h.addEventListener('click', (e) => {
      if (e.target.closest('[data-move]')) return;
      const id = h.dataset.dept;
      const key = id === 'extra' ? 'extra' : Number(id);
      if (state.openDepts.has(key)) state.openDepts.delete(key);
      else state.openDepts.add(key);
      renderPending();
    });
  });

  body.querySelectorAll('[data-member]').forEach((h) => {
    h.addEventListener('click', (e) => {
      if (e.target.closest('[data-move]')) return;
      const id = Number(h.dataset.member);
      if (state.openMembers.has(id)) state.openMembers.delete(id);
      else state.openMembers.add(id);
      renderPending();
    });
  });

  body.querySelectorAll('[data-date]').forEach((h) => {
    h.addEventListener('click', () => {
      const k = h.dataset.date;
      if (state.collapsedDates.has(k)) state.collapsedDates.delete(k);
      else state.collapsedDates.add(k);
      renderPending();
    });
  });

  body.querySelectorAll('[data-link]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.link);
      const m = state.org.flatMap((d) => d.members).find((x) => x.id === id);
      if (!m || !m.token) return toast('这个成员还没有确认链接');
      const url = `${location.origin}/ack/${m.token}`;
      try {
        await navigator.clipboard.writeText(url);
        toast(`已复制 ${m.name} 的确认链接`);
      } catch {
        window.prompt(`复制这个链接发给 ${m.name}：`, url);
      }
    });
  });

  bindDrag(body);

  body.querySelectorAll('[data-more]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.more === 'hist') state.histLimit += 30;
      else state.allLimit += 30;
      rerender();
    });
  });

  body.querySelectorAll('[data-retry]').forEach((btn) => {
    btn.addEventListener('click', () => loadPending());
  });

  body.querySelectorAll('[data-open]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-set]')) return;
      const id = Number(el.dataset.open);
      state.openItem = state.openItem === id ? null : id;
      renderPending();
    });
  });

  body.querySelectorAll('[data-ack2]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(btn.dataset.ack2);
      try {
        await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'acked' }) });
        toast('已标记为收到');
        await loadPending();
        await refreshStats();
        if (state.selectedId) await select(state.selectedId);
      } catch (err) {
        toast(err.message);
      }
    });
  });

  body.querySelectorAll('[data-set]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const [id, level] = btn.dataset.set.split('|');
      try {
        await api(`/api/items/${id}`, { method: 'PATCH', body: JSON.stringify({ priority: level }) });
        toast(`已改为 ${level} 级`);
        state.openItem = null;
        await loadPending();
        if (state.selectedId) await select(state.selectedId);
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

async function loadPending() {
  try {
    const data = await api('/api/pending');
    state.pending = data;
    state.error = null;
    const { open, past } = splitByDate(data.items);
    state.openItems = open;
    state.pastItems = past;
    renderStats();
    renderPending();
  } catch (e) {
    state.error = e.message;
    renderPending();
    toast(e.message);
  }
}

/* ---------------- 刷新与初始化 ---------------- */

async function refresh(keepSelection = false) {
  const data = await api('/api/bootstrap');
  state.meetings = data.meetings;
  state.stats = data.stats;
  if (data.org) {
    state.org = data.org;
    if (!state.orgDefaulted) {
      const board = state.org.find((d) => d.isBoard) || state.org[0];
      if (board) state.openDepts.add(board.id);
      state.orgDefaulted = true;
    }
  }
  renderStats();
  renderList();
  await loadPending();
  // 首屏给「按组织」视图默认展开一个待办最多的成员，不然点开全是折叠的
  if (!state.firstExpandDone) {
    state.firstExpandDone = true;
    let best = null;
    let bestScore = -1;
    for (const d of state.org) {
      for (const m of d.members) {
        const list = state.pending.items.filter((i) => i.owner === m.name);
        const score = sCountOf(list) * 100 + list.length;
        if (list.length && score > bestScore) {
          bestScore = score;
          best = { member: m, dept: d };
        }
      }
    }
    if (best) {
      state.openMembers.add(best.member.id);
      state.openDepts.add(best.dept.id);
      renderPending();
    }
  }
  if (keepSelection && state.selectedId) {
    const still = state.meetings.find((m) => m.id === state.selectedId);
    if (still) await select(state.selectedId);
    else {
      state.selectedId = null;
      $('#detail').innerHTML = '<div class="empty">左边选一场会议，这里显示它的待办。</div>';
    }
  }
}

function bindTabs() {
  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
      t.classList.add('active');
      state.tab = t.dataset.tab;
      state.openItem = null;
      renderPending();
    });
  });
}

function bindPanel() {
  const panel = $('#panel-new');
  const text = $('#f-text');
  const dateInput = $('#f-date');
  $('#f-date').value = new Date().toISOString().slice(0, 10);

  $('#btn-new').addEventListener('click', () => {
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) text.focus();
  });
  $('#btn-close-panel').addEventListener('click', () => panel.classList.add('hidden'));

  $('#btn-preview').addEventListener('click', async () => {
    const rawText = text.value.trim();
    if (rawText.length < 10) return toast('先把会议记录粘进来');
    try {
      const { items } = await api('/api/preview', {
        method: 'POST',
        body: JSON.stringify({ rawText, heldAt: dateInput.value }),
      });
      const box = $('#preview-box');
      box.classList.remove('hidden');
      box.innerHTML = `
        <div class="hint" style="margin-bottom:6px">预览：抽出 ${items.length} 条待办（还没入库）</div>
        <table class="items">
          <thead><tr><th>负责人</th><th>任务</th><th>截止</th><th>原文</th></tr></thead>
          <tbody>${items
            .map(
              (i) => `<tr>
                <td style="width:80px">${esc(i.owner) || '—'}</td>
                <td>${esc(i.task)}</td>
                <td style="width:110px">${esc(i.due) || '—'}</td>
                <td style="width:34%;color:#7c8a90">${esc(i.sourceQuote)}</td>
              </tr>`
            )
            .join('')}</tbody>
        </table>`;
    } catch (e) {
      toast(e.message);
    }
  });

  $('#btn-feishu').addEventListener('click', async () => {
    const url = ($('#f-feishu').value || '').trim();
    if (!url) return toast('请先粘贴飞书妙记链接');
    const btn = $('#btn-feishu');
    btn.disabled = true;
    btn.textContent = '拉取中…';
    try {
      const r = await api('/api/feishu/import', {
        method: 'POST',
        body: JSON.stringify({ url, department: $('#f-dept').value.trim(), heldAt: dateInput.value }),
      }, 60000);
      toast(`已从妙记导入，抽取 ${r.count} 条待办`);
      $('#f-feishu').value = '';
      panel.classList.add('hidden');
      await refresh();
      if (r.id) await select(r.id);
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '拉取并入库';
    }
  });

  $('#btn-save').addEventListener('click', async () => {
    const rawText = text.value.trim();
    if (rawText.length < 10) return toast('会议记录太短，至少 10 个字');
    try {
      const r = await api('/api/meetings', {
        method: 'POST',
        body: JSON.stringify({
          title: $('#f-title').value.trim() || '未命名会议',
          heldAt: dateInput.value,
          department: $('#f-dept').value.trim(),
          rawText,
        }),
      });
      toast(`已入库，抽出 ${r.count} 条待办`);
      text.value = '';
      $('#f-title').value = '';
      $('#f-dept').value = '';
      $('#preview-box').classList.add('hidden');
      panel.classList.add('hidden');
      await refresh();
      await select(r.id);
    } catch (e) {
      toast(e.message);
    }
  });
}

function bindGlobal() {
  const expOpen = $('#btn-export-open');
  if (expOpen) expOpen.addEventListener('click', () => exportCsv('open'));

  setNetBar(!navigator.onLine);
  window.addEventListener('offline', () => {
    setNetBar(true);
    toast('网络已断开');
  });
  window.addEventListener('online', () => {
    setNetBar(false);
    loadPending();
  });

  $('#btn-seed').addEventListener('click', async () => {
    if (!confirm('会清空现有数据，重新灌入演示会议。继续？')) return;
    try {
      const data = await api('/api/demo/seed', { method: 'POST' });
      state.selectedId = null;
      state.openItem = null;
      $('#detail').innerHTML = '<div class="empty">左边选一场会议，这里显示它的待办。</div>';
      await refresh();
      toast(`已灌入 ${data.meetings.length} 场模拟会议`);
    } catch (e) {
      toast(e.message);
    }
  });

  $('#btn-reset').addEventListener('click', async () => {
    if (!confirm('清空全部会议和待办？')) return;
    try {
      await api('/api/demo/reset', { method: 'POST' });
      state.selectedId = null;
      state.openItem = null;
      $('#detail').innerHTML = '<div class="empty">左边选一场会议，这里显示它的待办。</div>';
      await refresh();
      toast('已清空');
    } catch (e) {
      toast(e.message);
    }
  });
}

(async function init() {
  const keyParam = new URLSearchParams(location.search).get('key');
  if (keyParam) localStorage.setItem('mt-key', keyParam);
  bindTabs();
  bindHistTools();
  bindPanel();
  bindGlobal();
  const wanted = new URLSearchParams(location.search).get('tab');
  const map = { org: 'person', person: 'person', all: 'all' };
  if (wanted && map[wanted]) {
    state.tab = map[wanted];
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === state.tab));
  }
  const view = new URLSearchParams(location.search).get('view');
  if (view === 'history') state.view = 'history';
  try {
    await refresh();
    if (state.meetings.length) await select(state.meetings[0].id);
  } catch (e) {
    toast(e.message);
  }
  if (state.view === 'history') showView('history');
  // 等级随日期变化，每分钟重新取一次，不用手动刷新
  setInterval(() => {
    loadPending().catch(() => {});
    const ae = document.activeElement;
    const editing = ae && ae.closest && ae.closest('#detail');
    if (state.selectedId && !editing) select(state.selectedId).catch(() => {});
  }, 60000);
})();
