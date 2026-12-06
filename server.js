'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const store = require('./lib/store');
const { extract } = require('./lib/extract');
const { effective, daysLeft, rank, staleDays } = require('./lib/priority');
const feishu = require('./lib/feishu');
const { PEOPLE, MEETINGS } = require('./lib/seed-data');

const PORT = Number(process.env.PORT || 3123);
/** 默认只听本机；内网部署时设 HOST=0.0.0.0 */
const HOST = process.env.HOST || '127.0.0.1';
/** 设了访问口令后，所有 /api 请求必须带 x-access-token 或 ?key= */
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const send = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2_000_000) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });

function seedDemo() {
  store.resetAll();
  const n = MEETINGS.length;
  const now = new Date();
  // 会议日期按「距今 0–14 天」铺开，这样截止日会分布在过去与未来，
  // 动态分级才有东西可调（否则所有历史待办都会变成逾期）。
  MEETINGS.forEach((m, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() - Math.round((n - 1 - i) * 0.7));
    const heldAt = d.toISOString().slice(0, 10);
    const items = extract({ text: m.rawText, people: PEOPLE, heldAt });
    store.createMeeting({ ...m, heldAt, items });
  });
}

function bootstrap() {
  const p = pendingPayload();
  return {
    meetings: store.listMeetings(),
    stats: store.stats(),
    people: PEOPLE,
    priorityCount: p.counts,
    today: p.today,
    org: store.getOrg(),
  };
}

/** 从会议原文里抽出参与人（谁说过话），给「相关人员」用 */
function participantsOf(rawText) {
  const set = new Set();
  for (const line of String(rawText || '').split(/\n+/)) {
    const m = line.trim().match(/^([\u4e00-\u9fa5]{2,3})\s*[：:]/);
    if (m && PEOPLE.includes(m[1])) set.add(m[1]);
  }
  return [...set];
}

const TODAY = () => new Date().toISOString().slice(0, 10);

/**
 * 等级是否随日期动态调整。当前按需求关闭：等级用库里的静态值。
 * 想打开就把它改成 true（规则在 lib/priority.js 的 URGENCY）。
 */
const DYNAMIC_LEVEL = false;

/** 给一条待办补上「生效等级」：基础等级存库；动态关闭时两者相同 */
function withEffective(row, today) {
  const base = row.priority || 'B';
  if (!DYNAMIC_LEVEL) {
    return { level: base, basePriority: base, escalated: false, escalateReason: '', daysLeft: daysLeft(base, row.due, today) };
  }
  const eff = effective(base, row.due, today);
  return {
    level: eff.level,
    basePriority: base,
    escalated: eff.escalated,
    escalateReason: eff.reason,
    daysLeft: eff.daysLeft,
  };
}

function pendingPayload() {
  const today = TODAY();
  const rows = store.pendingAll();
  const items = rows.map((r) => {
    const e = withEffective(r, today);
    const stale = r.priority === 'S' && r.held_at ? staleDays(r.held_at, today) : null;
    return {
      id: r.id,
      owner: r.owner,
      task: r.task,
      due: r.due,
      sourceQuote: r.source_quote,
      status: r.status,
      priority: e.level,
      basePriority: e.basePriority,
      escalated: e.escalated,
      escalateReason: e.escalateReason,
      daysLeft: e.daysLeft,
      staleDays: stale != null && stale > 0 ? stale : null,
      priorityReason: r.priority_reason || '',
      meetingId: r.meeting_id,
      meetingTitle: r.meeting_title,
      department: r.department,
      heldAt: r.held_at,
      participants: participantsOf(r.raw_text),
    };
  });

  items.sort(
    (a, b) =>
      rank(a.priority) - rank(b.priority) ||
      (a.due ? 0 : 1) - (b.due ? 0 : 1) ||
      String(a.due || '').localeCompare(String(b.due || '')) ||
      a.id - b.id
  );

  return { items, counts: countBy(items), today };
}

function countBy(items) {
  const c = { S: 0, A: 0, B: 0, C: 0 };
  for (const i of items) c[i.priority] = (c[i.priority] || 0) + 1;
  return c;
}

const STATUS_CN = { pending: '待确认', sent: '已推送', acked: '已收到', done: '已完成' };

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 生成 CSV：等级、状态、任务、负责人、截止、逾期天数、会议、部门、会议日期、原话 */
function toCsv(items, today) {
  const head = ['等级', '状态', '任务', '负责人', '截止日', '逾期天数', '来源会议', '部门', '会议日期', '原文原话'];
  const lines = [head.map(csvCell).join(',')];
  for (const it of items) {
    let overdue = '';
    if (it.due && it.due < today) {
      const a = new Date(`${it.due}T00:00:00`);
      const b = new Date(`${today}T00:00:00`);
      overdue = String(Math.round((b - a) / 86400000));
    }
    lines.push(
      [
        it.priority,
        STATUS_CN[it.status] || it.status,
        it.task,
        it.owner,
        it.due || '',
        overdue,
        it.meetingTitle,
        it.department || '',
        it.heldAt || '',
        it.sourceQuote,
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return lines.join('\r\n');
}

async function handleApi(req, res, pathname) {
  if (ACCESS_TOKEN) {
    const url0 = new URL(req.url, 'http://x');
    const given = req.headers['x-access-token'] || url0.searchParams.get('key') || '';
    if (given !== ACCESS_TOKEN) {
      return send(res, 401, { error: '需要访问口令。请在地址后加 ?key=你的口令', needKey: true });
    }
  }

  if (req.method === 'GET' && pathname === '/api/feishu/status') {
    return send(res, 200, { configured: feishu.configured(), configFile: feishu.CONFIG_FILE });
  }

  // 从飞书妙记链接导入：拉逐字稿 → 抽取 → 入库
  if (req.method === 'POST' && pathname === '/api/feishu/import') {
    const body = await readBody(req);
    try {
      const r = await feishu.importMinutes(body.url);
      const heldAt = body.heldAt || TODAY();
      const items = extract({ text: r.text, people: PEOPLE, heldAt });
      const id = store.createMeeting({
        title: body.title || r.title || '飞书妙记导入',
        heldAt,
        department: body.department || '',
        rawText: r.text,
        items,
      });
      return send(res, 200, { id, count: items.length, minuteToken: r.minuteToken, chars: r.text.length });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (req.method === 'GET' && pathname === '/api/bootstrap') {
    return send(res, 200, bootstrap());
  }

  if (req.method === 'GET' && pathname === '/api/pending') {
    return send(res, 200, pendingPayload());
  }

  if (req.method === 'GET' && pathname === '/api/org') {
    return send(res, 200, { departments: store.getOrg() });
  }

  if (req.method === 'POST' && pathname === '/api/org/reorder') {
    const body = await readBody(req);
    if (body.kind === 'dept') store.reorderDepts(body.ids || []);
    else if (body.kind === 'member') store.reorderMembers(body.deptId, body.ids || []);
    return send(res, 200, { departments: store.getOrg() });
  }

  if (req.method === 'POST' && pathname === '/api/org/move-member') {
    const body = await readBody(req);
    const ok = store.moveMemberToDept(body.memberId, body.toDeptId, body.beforeId);
    return send(res, 200, { moved: ok, departments: store.getOrg() });
  }

  // 导出 CSV（Excel 可直接打开）
  if (req.method === 'GET' && pathname === '/api/export') {
    const q = new URL(req.url, 'http://x').searchParams;
    const scope = q.get('scope') || 'open';
    const p = pendingPayload();
    const isPast = (i) => i.due && i.due < p.today;
    let items = p.items;
    if (scope === 'open') items = items.filter((i) => !isPast(i));
    else if (scope === 'past') items = items.filter(isPast);
    const csv = '\uFEFF' + toCsv(items, p.today);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="meeting-todo-${scope}-${p.today}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.end(csv);
    return;
  }

  // 到期提醒数据（小程序订阅消息将来直接调这个）
  if (req.method === 'GET' && pathname === '/api/reminders') {
    const q = new URL(req.url, 'http://x').searchParams;
    const days = Number(q.get('days') || 1);
    const today = TODAY();
    const limit = new Date(`${today}T00:00:00`);
    limit.setDate(limit.getDate() + Math.max(0, days));
    const limitISO = limit.toISOString().slice(0, 10);
    const p = pendingPayload();
    const items = p.items
      .filter((i) => ['pending', 'sent'].includes(i.status))
      .filter((i) => i.due && i.due <= limitISO)
      .map((i) => ({
        id: i.id,
        owner: i.owner,
        task: i.task,
        due: i.due,
        priority: i.priority,
        overdue: i.due < today,
        daysLeft: i.daysLeft,
        meetingTitle: i.meetingTitle,
      }));
    return send(res, 200, { today, days, count: items.length, items });
  }

  if (req.method === 'POST' && pathname === '/api/ack') {
    const body = await readBody(req);
    const member = store.memberByToken(body.token);
    if (!member) return send(res, 404, { error: '链接无效或已失效' });
    const item = store.updateItem(Number(body.id), { status: 'acked' });
    if (!item) return send(res, 404, { error: '待办不存在' });
    return send(res, 200, { ok: true, item });
  }

  // 群机器人 / 外部系统回调：谁说了一句「收到」，就把他最近一条未确认待办标成已收到
  if (req.method === 'POST' && (pathname === '/api/webhook/ack' || pathname === '/api/ack/webhook')) {
    const body = await readBody(req);
    const sender =
      body.sender || body.name || body.senderNick || (body.from && body.from.name) || body.user || '';
    const text = String(body.text || body.content || body.msg || body.message || '');
    if (!sender) return send(res, 400, { error: '缺少 sender（谁发的消息）' });
    if (!/收到|好的|好|ok|OK|确认/i.test(text)) {
      return send(res, 200, { ok: true, acked: null, note: '消息里没有确认词，忽略' });
    }
    const item = store.latestOpenItemOf(sender);
    if (!item) return send(res, 200, { ok: true, acked: null, note: `${sender} 没有未确认待办` });
    store.updateItem(item.id, { status: 'acked' });
    return send(res, 200, { ok: true, acked: item.id, task: item.task, owner: item.owner });
  }

  if (req.method === 'POST' && pathname === '/api/org/move') {
    const body = await readBody(req);
    const dir = Number(body.dir) > 0 ? 1 : -1;
    let ok = false;
    if (body.kind === 'dept') ok = store.moveDept(body.id, dir);
    else if (body.kind === 'member') ok = store.moveMember(body.id, dir);
    return send(res, 200, { moved: ok, departments: store.getOrg() });
  }

  if (req.method === 'GET' && pathname.startsWith('/api/meetings/')) {
    const id = Number(pathname.split('/')[3]);
    const meeting = store.getMeeting(id);
    if (!meeting) return send(res, 404, { error: '会议不存在' });
    const today = TODAY();
    const items = store.itemsOf(id).map((it) => {
      const e = withEffective(it, today);
      return {
        ...it,
        priority: e.level,
        basePriority: e.basePriority,
        escalated: e.escalated,
        escalateReason: e.escalateReason,
        daysLeft: e.daysLeft,
      };
    });
    items.sort((a, b) => rank(a.priority) - rank(b.priority) || a.id - b.id);
    return send(res, 200, { meeting, items, today });
  }

  if (req.method === 'POST' && pathname === '/api/preview') {
    const body = await readBody(req);
    const items = extract({
      text: body.rawText || '',
      people: PEOPLE,
      heldAt: body.heldAt || new Date().toISOString().slice(0, 10),
    });
    return send(res, 200, { items });
  }

  if (req.method === 'POST' && pathname === '/api/meetings') {
    const body = await readBody(req);
    const rawText = String(body.rawText || '').trim();
    if (rawText.length < 10) return send(res, 400, { error: '会议记录太短，至少 10 个字' });
    const heldAt = body.heldAt || new Date().toISOString().slice(0, 10);
    const items = extract({ text: rawText, people: PEOPLE, heldAt });
    const id = store.createMeeting({
      title: body.title,
      heldAt,
      department: body.department,
      rawText,
      items,
    });
    return send(res, 200, { id, count: items.length });
  }

  const patchItem = pathname.match(/^\/api\/items\/(\d+)$/);
  if (req.method === 'PATCH' && patchItem) {
    const body = await readBody(req);
    const updated = store.updateItem(Number(patchItem[1]), body);
    if (!updated) return send(res, 404, { error: '待办不存在' });
    return send(res, 200, updated);
  }

  const dispatchMatch = pathname.match(/^\/api\/meetings\/(\d+)\/dispatch$/);
  if (req.method === 'POST' && dispatchMatch) {
    const id = Number(dispatchMatch[1]);
    if (!store.getMeeting(id)) return send(res, 404, { error: '会议不存在' });
    const items = store.dispatch(id);
    const log = {
      at: new Date().toISOString(),
      channel: 'webhook（模拟）',
      meetingId: id,
      pushed: items.length,
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'dispatch.log'), JSON.stringify(log) + '\n', 'utf8');
    return send(res, 200, { pushed: items.length, log });
  }

  const delMatch = pathname.match(/^\/api\/meetings\/(\d+)$/);
  if (req.method === 'DELETE' && delMatch) {
    store.removeMeeting(Number(delMatch[1]));
    return send(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/demo/seed') {
    seedDemo();
    return send(res, 200, bootstrap());
  }

  if (req.method === 'POST' && pathname === '/api/demo/reset') {
    store.resetAll();
    return send(res, 200, bootstrap());
  }

  return send(res, 404, { error: '接口不存在' });
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('页面不存在');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/ack/')) {
    const member = store.memberByToken(pathname.slice(5));
    if (!member) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<meta charset="utf-8"><p style="font-family:sans-serif;padding:40px">链接无效或已失效。</p>');
      return;
    }
    const items = store.openItemsOf(member.name);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(ackPage(member, items, pathname.slice(5)));
    return;
  }

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch((e) => send(res, 400, { error: e.message }));
    return;
  }
  serveStatic(res, pathname);
});

/** 给接收人看的确认页：只列他自己的待办，点一下就是「我收到了」 */
function ackPage(member, items, token) {
  const rows = items.length
    ? items
        .map(
          (it) => `
      <div class="item" data-id="${it.id}">
        <div class="row">
          <span class="lv lv-${it.priority}">${it.priority}</span>
          <span class="task">${escapeHtml(it.task)}</span>
          <button class="ok" data-id="${it.id}">我收到了</button>
        </div>
        <div class="meta">${it.due ? '截止 ' + it.due : '未设截止日'} · 来自「${escapeHtml(it.meeting_title)}」</div>
      </div>`
        )
        .join('')
    : '<p class="none">没有待你确认的事项。</p>';

  return `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(member.name)} 的待办确认</title>
<style>
body{margin:0;background:#f6f6f4;font-family:system-ui,"Microsoft YaHei",sans-serif;color:#14262e}
.wrap{max-width:640px;margin:0 auto;padding:28px 18px 60px}
h1{font-size:19px;margin:0 0 4px}
.sub{font-size:13px;color:#7c8a90;margin:0 0 18px}
.item{background:#fff;border:1px solid #e2e4e1;border-radius:12px;padding:14px 16px;margin-bottom:10px}
.item.done{background:#f3faf7;border-color:#cfe6dc}
.row{display:flex;align-items:center;gap:10px}
.lv{font-size:12px;font-weight:600;padding:1px 7px;border-radius:5px;flex:none}
.lv-S{background:#fcebeb;color:#a32d2d}.lv-A{background:#faeeda;color:#854f0b}
.lv-B{background:#e6f1fb;color:#185fa5}.lv-C{background:#f1efe8;color:#5f5e5a}
.task{flex:1;font-size:14px;line-height:1.6}
.ok{border:1px solid #0f6e56;background:#0f6e56;color:#fff;border-radius:8px;padding:6px 14px;font-size:13px;cursor:pointer;font-family:inherit;flex:none}
.ok:disabled{background:#eeefec;border-color:#e2e4e1;color:#7c8a90;cursor:default}
.meta{font-size:12px;color:#7c8a90;margin-top:6px}
.none{color:#7c8a90;font-size:14px}
.toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);background:#14262e;color:#fff;padding:9px 18px;border-radius:999px;font-size:13px;opacity:0;transition:.2s}
.toast.show{opacity:1}
</style>
<div class="wrap">
  <h1>${escapeHtml(member.name)}（${escapeHtml(member.title)}）的待办</h1>
  <p class="sub">这些是会议里分给你的待办。确认收到后点「我收到了」，发起人那边会同步显示。</p>
  ${rows}
</div>
<div class="toast" id="t"></div>
<script>
var TOKEN = ${JSON.stringify(token)};
function toast(m){var t=document.getElementById('t');t.textContent=m;t.classList.add('show');setTimeout(function(){t.classList.remove('show')},1800)}
document.querySelectorAll('.ok').forEach(function(b){
  b.addEventListener('click', function(){
    b.disabled = true; b.textContent = '提交中…';
    fetch('/api/ack', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({token: TOKEN, id: Number(b.dataset.id)})})
    .then(function(r){ return r.json().then(function(j){ if(!r.ok) throw new Error(j.error||'失败'); return j }) })
    .then(function(){ b.textContent='已收到'; b.closest('.item').classList.add('done'); toast('已确认收到'); })
    .catch(function(e){ b.disabled=false; b.textContent='我收到了'; toast(e.message) });
  })
})
</script></html>`;
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function openBrowser() {
  if (process.env.NO_OPEN === '1') return;
  const target = `http://localhost:${PORT}`;
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', target], () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [target], () => {});
  } else {
    execFile('xdg-open', [target], () => {});
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`端口 ${PORT} 已被占用，说明服务已经在运行，直接打开页面。`);
    openBrowser();
    setTimeout(() => process.exit(0), 800);
    return;
  }
  console.error('服务启动失败：', err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  store.seedOrgIfEmpty();
  const t = store.ensureTokens();
  if (t) console.log(`已为 ${t} 名成员生成确认链接 token。`);
  if (store.isEmpty()) {
    seedDemo();
    console.log(`首次启动，已灌入 ${MEETINGS.length} 场模拟会议。`);
  }
  const n = store.backfillPriority();
  console.log(`已按 S/A/B/C 规则重新分级 ${n} 条待办（人工改过的不覆盖）。`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'server.pid'), String(process.pid), 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'server.port'), String(PORT), 'utf8');

  console.log('会议纪要 → 待办分发  服务已启动');
  console.log(`地址：http://localhost:${PORT}`);
  console.log(`数据库：${store.DB_FILE}`);
  console.log('关闭这个窗口不会影响服务（服务是独立进程）。要停止请双击「停止服务.bat」。');
  openBrowser();
});
