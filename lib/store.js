'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { classify } = require('./priority');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'meeting.db');

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  held_at TEXT NOT NULL,
  department TEXT NOT NULL DEFAULT '',
  raw_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS action_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  task TEXT NOT NULL,
  due TEXT,
  source_quote TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  FOREIGN KEY (meeting_id) REFERENCES meetings(id)
);
CREATE INDEX IF NOT EXISTS idx_items_meeting ON action_items(meeting_id);
`);

// 组织架构：部门与成员，顺序由老板在界面上调，存在库里
db.exec(`
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  is_board INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  rank INTEGER NOT NULL DEFAULT 9,
  dept_id INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);
`);

// 分级字段：priority 是最终值，priority_auto=1 表示由规则算出、可被重新推导；人工改过则置 0
const cols = db.prepare('PRAGMA table_info(action_items)').all().map((c) => c.name);
if (!cols.includes('priority')) db.exec("ALTER TABLE action_items ADD COLUMN priority TEXT NOT NULL DEFAULT 'B'");
if (!cols.includes('priority_auto')) db.exec('ALTER TABLE action_items ADD COLUMN priority_auto INTEGER NOT NULL DEFAULT 1');
if (!cols.includes('priority_reason')) db.exec("ALTER TABLE action_items ADD COLUMN priority_reason TEXT NOT NULL DEFAULT ''");

// 每人一个确认链接用的 token
const mcols = db.prepare('PRAGMA table_info(members)').all().map((c) => c.name);
if (!mcols.includes('ack_token')) db.exec("ALTER TABLE members ADD COLUMN ack_token TEXT NOT NULL DEFAULT ''");

/* ---------- 组织架构初始化与调整 ---------- */

const crypto = require('node:crypto');
const newToken = () => crypto.randomBytes(8).toString('hex');

function seedOrgIfEmpty() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM departments').get().n;
  if (n > 0) return;
  const { ORG } = require('./org-data');
  const insDept = db.prepare('INSERT INTO departments (name, is_board, sort_order) VALUES (?, ?, ?)');
  const insMem = db.prepare(
    'INSERT INTO members (name, title, rank, dept_id, sort_order, ack_token) VALUES (?, ?, ?, ?, ?, ?)'
  );
  ORG.forEach((d, di) => {
    const info = insDept.run(d.name, d.isBoard ? 1 : 0, di);
    const deptId = Number(info.lastInsertRowid);
    d.members.forEach((m, mi) => insMem.run(m.name, m.title, m.rank, deptId, mi, newToken()));
  });
}

/** 老库里没有 token 的成员补一个 */
function ensureTokens() {
  const rows = db.prepare("SELECT id FROM members WHERE ack_token = '' OR ack_token IS NULL").all();
  const upd = db.prepare('UPDATE members SET ack_token = ? WHERE id = ?');
  for (const r of rows) upd.run(newToken(), r.id);
  return rows.length;
}

function getOrg() {
  const depts = db.prepare('SELECT * FROM departments ORDER BY sort_order ASC, id ASC').all();
  const mems = db.prepare('SELECT * FROM members ORDER BY sort_order ASC, rank ASC, id ASC').all();
  return depts.map((d) => ({
    id: d.id,
    name: d.name,
    isBoard: !!d.is_board,
    members: mems
      .filter((m) => m.dept_id === d.id)
      .map((m) => ({ id: m.id, name: m.name, title: m.title, rank: m.rank, token: m.ack_token })),
  }));
}

function memberByToken(tok) {
  return db.prepare('SELECT * FROM members WHERE ack_token = ?').get(String(tok || ''));
}

/** 按给定 id 顺序重写部门顺序（拖拽用） */
function reorderDepts(ids) {
  const all = db.prepare('SELECT id FROM departments').all().map((r) => r.id);
  const clean = (ids || []).map(Number).filter((x) => all.includes(x));
  const finalList = clean.concat(all.filter((x) => !clean.includes(x)));
  const upd = db.prepare('UPDATE departments SET sort_order = ? WHERE id = ?');
  finalList.forEach((id, i) => upd.run(i, id));
  return true;
}

/** 按给定 id 顺序重写某部门成员顺序（拖拽用） */
function reorderMembers(deptId, ids) {
  const all = db
    .prepare('SELECT id FROM members WHERE dept_id = ?')
    .all(Number(deptId))
    .map((r) => r.id);
  const clean = (ids || []).map(Number).filter((x) => all.includes(x));
  const finalList = clean.concat(all.filter((x) => !clean.includes(x)));
  const upd = db.prepare('UPDATE members SET sort_order = ? WHERE id = ?');
  finalList.forEach((id, i) => upd.run(i, id));
  return true;
}

/** 把成员移动到另一个部门（跨部门拖拽用） */
function moveMemberToDept(memberId, toDeptId, beforeId) {
  const cur = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(memberId));
  const dept = db.prepare('SELECT * FROM departments WHERE id = ?').get(Number(toDeptId));
  if (!cur || !dept) return false;

  const target = db
    .prepare('SELECT id FROM members WHERE dept_id = ? AND id <> ? ORDER BY sort_order ASC, rank ASC, id ASC')
    .all(Number(toDeptId), Number(memberId))
    .map((r) => r.id);

  let idx = beforeId ? target.indexOf(Number(beforeId)) : -1;
  if (idx < 0) idx = target.length;
  target.splice(idx, 0, Number(memberId));

  db.prepare('UPDATE members SET dept_id = ? WHERE id = ?').run(Number(toDeptId), Number(memberId));
  const upd = db.prepare('UPDATE members SET sort_order = ? WHERE id = ?');
  target.forEach((id, i) => upd.run(i, id));

  // 原部门重排，避免留下空档
  const from = db
    .prepare('SELECT id FROM members WHERE dept_id = ? ORDER BY sort_order ASC, rank ASC, id ASC')
    .all(cur.dept_id)
    .map((r) => r.id);
  from.forEach((id, i) => upd.run(i, id));
  return true;
}

/** 某人的所有未确认待办（确认页用） */
function openItemsOf(owner) {
  return db
    .prepare(
      `SELECT a.*, m.title AS meeting_title, m.held_at FROM action_items a
       JOIN meetings m ON m.id = a.meeting_id
       WHERE a.owner = ? AND a.status IN ('pending','sent')
       ORDER BY CASE a.priority WHEN 'S' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 9 END,
                (a.due IS NULL), a.due ASC, a.id ASC`
    )
    .all(String(owner || ''));
}

/** 该人最近一条未确认待办（群机器人说「收到」时匹配用） */
function latestOpenItemOf(owner) {
  return db
    .prepare(
      `SELECT a.* FROM action_items a
       WHERE a.owner = ? AND a.status IN ('pending','sent')
       ORDER BY (a.due IS NULL), a.due ASC, a.id ASC LIMIT 1`
    )
    .get(String(owner || ''));
}

/** 交换相邻顺序，返回是否真的移动了 */
function moveDept(id, dir) {
  const rows = db.prepare('SELECT id FROM departments ORDER BY sort_order ASC, id ASC').all();
  const i = rows.findIndex((r) => r.id === Number(id));
  if (i < 0) return false;
  // dir=1 表示往下移，与相邻的下一个交换
  if (dir > 0) {
    if (i + 1 >= rows.length) return false;
    const tmp = rows[i];
    rows[i] = rows[i + 1];
    rows[i + 1] = tmp;
  } else {
    if (i === 0) return false;
    const tmp = rows[i];
    rows[i] = rows[i - 1];
    rows[i - 1] = tmp;
  }
  const upd = db.prepare('UPDATE departments SET sort_order = ? WHERE id = ?');
  rows.forEach((r, idx) => upd.run(idx, r.id));
  return true;
}

function moveMember(id, dir) {
  const cur = db.prepare('SELECT * FROM members WHERE id = ?').get(Number(id));
  if (!cur) return false;
  const rows = db
    .prepare('SELECT id FROM members WHERE dept_id = ? ORDER BY sort_order ASC, rank ASC, id ASC')
    .all(cur.dept_id);
  const i = rows.findIndex((r) => r.id === cur.id);
  if (i < 0) return false;
  if (dir > 0) {
    if (i + 1 >= rows.length) return false;
    const tmp = rows[i];
    rows[i] = rows[i + 1];
    rows[i + 1] = tmp;
  } else {
    if (i === 0) return false;
    const tmp = rows[i];
    rows[i] = rows[i - 1];
    rows[i - 1] = tmp;
  }
  const upd = db.prepare('UPDATE members SET sort_order = ? WHERE id = ?');
  rows.forEach((r, idx) => upd.run(idx, r.id));
  return true;
}

const nowISO = () => new Date().toISOString();

const q = {
  insertMeeting: db.prepare(
    'INSERT INTO meetings (title, held_at, department, raw_text, created_at) VALUES (?, ?, ?, ?, ?)'
  ),
  insertItem: db.prepare(
    `INSERT INTO action_items (meeting_id, owner, task, due, source_quote, status, priority, priority_auto, priority_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  listMeetings: db.prepare(`
    SELECT m.*, (SELECT COUNT(*) FROM action_items a WHERE a.meeting_id = m.id) AS item_count,
           (SELECT COUNT(*) FROM action_items a WHERE a.meeting_id = m.id AND a.status = 'sent') AS sent_count
    FROM meetings m ORDER BY m.held_at DESC, m.id DESC
  `),
  getMeeting: db.prepare('SELECT * FROM meetings WHERE id = ?'),
  itemsOf: db.prepare('SELECT * FROM action_items WHERE meeting_id = ? ORDER BY id ASC'),
  getItem: db.prepare('SELECT * FROM action_items WHERE id = ?'),
  updateItem: db.prepare('UPDATE action_items SET owner = ?, task = ?, due = ?, status = ? WHERE id = ?'),
  setPriority: db.prepare('UPDATE action_items SET priority = ?, priority_auto = 0, priority_reason = ? WHERE id = ?'),
  autoPriorityRows: db.prepare('SELECT id, task FROM action_items WHERE priority_auto = 1'),
  setPriorityAuto: db.prepare('UPDATE action_items SET priority = ?, priority_reason = ? WHERE id = ?'),
  pendingAll: db.prepare(`
    SELECT a.id, a.owner, a.task, a.due, a.source_quote, a.status, a.priority, a.priority_reason,
           m.id AS meeting_id, m.title AS meeting_title, m.department, m.held_at, m.raw_text
    FROM action_items a JOIN meetings m ON m.id = a.meeting_id
    WHERE a.status <> 'done'
    ORDER BY CASE a.priority WHEN 'S' THEN 0 WHEN 'A' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 9 END,
             CASE WHEN a.due IS NULL OR a.due = '' THEN 1 ELSE 0 END, a.due ASC, a.id ASC
  `),
  priorityCount: db.prepare(`
    SELECT priority, COUNT(*) AS n FROM action_items WHERE status <> 'done' GROUP BY priority
  `),
  markSent: db.prepare("UPDATE action_items SET status = 'sent' WHERE meeting_id = ? AND status = 'pending'"),
  deleteMeeting: db.prepare('DELETE FROM action_items WHERE meeting_id = ?'),
  deleteMeeting2: db.prepare('DELETE FROM meetings WHERE id = ?'),
  stats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM meetings) AS meetings,
      (SELECT COUNT(*) FROM action_items) AS items,
      (SELECT COUNT(*) FROM action_items WHERE status = 'sent') AS sent,
      (SELECT COUNT(*) FROM action_items WHERE status = 'acked') AS acked,
      (SELECT COUNT(*) FROM action_items WHERE due IS NOT NULL AND due <> '') AS withDue
  `),
  byOwner: db.prepare(`
    SELECT owner, COUNT(*) AS n FROM action_items WHERE owner <> '' GROUP BY owner ORDER BY n DESC LIMIT 8
  `),
  countMeetings: db.prepare('SELECT COUNT(*) AS n FROM meetings'),
};

function createMeeting({ title, heldAt, department, rawText, items }) {
  const tx = db.prepare('BEGIN');
  tx.run();
  try {
    const info = q.insertMeeting.run(
      String(title || '未命名会议').slice(0, 120),
      heldAt || new Date().toISOString().slice(0, 10),
      String(department || '').slice(0, 40),
      String(rawText || ''),
      nowISO()
    );
    const meetingId = Number(info.lastInsertRowid);
    for (const it of items || []) {
      const p = it.priority
        ? { level: it.priority, reason: it.priorityReason || '' }
        : classify(it.task);
      q.insertItem.run(
        meetingId,
        it.owner || '',
        it.task,
        it.due || null,
        it.sourceQuote || '',
        'pending',
        p.level,
        it.priority ? 0 : 1,
        p.reason || ''
      );
    }
    db.prepare('COMMIT').run();
    return meetingId;
  } catch (e) {
    db.prepare('ROLLBACK').run();
    throw e;
  }
}

const STATUSES = ['pending', 'sent', 'acked', 'done'];

function updateItem(id, patch) {
  const cur = q.getItem.get(id);
  if (!cur) return null;
  q.updateItem.run(
    patch.owner !== undefined ? patch.owner : cur.owner,
    patch.task !== undefined ? patch.task : cur.task,
    patch.due !== undefined ? (patch.due || null) : cur.due,
    patch.status !== undefined && STATUSES.includes(patch.status) ? patch.status : cur.status,
    id
  );
  if (patch.priority && ['S', 'A', 'B', 'C'].includes(patch.priority)) {
    q.setPriority.run(patch.priority, '人工指定', id);
  }
  return q.getItem.get(id);
}

/** 规则分级可能改过，启动时把「自动分级」的行重新推导一遍；人工改过的不动 */
function backfillPriority() {
  const rows = q.autoPriorityRows.all();
  for (const r of rows) {
    const p = classify(r.task);
    q.setPriorityAuto.run(p.level, p.reason, r.id);
  }
  return rows.length;
}

function dispatch(meetingId) {
  // 只把「待确认」改成「已推送」，不动已经确认收到的
  const items = q.itemsOf.all(meetingId).filter((i) => i.status === 'pending');
  q.markSent.run(meetingId);
  return items;
}

function removeMeeting(id) {
  q.deleteMeeting.run(id);
  q.deleteMeeting2.run(id);
}

function resetAll() {
  db.exec('DELETE FROM action_items; DELETE FROM meetings;');
}

function isEmpty() {
  return q.countMeetings.get().n === 0;
}

module.exports = {
  DB_FILE,
  createMeeting,
  updateItem,
  backfillPriority,
  dispatch,
  removeMeeting,
  resetAll,
  isEmpty,
  seedOrgIfEmpty,
  ensureTokens,
  getOrg,
  memberByToken,
  reorderDepts,
  reorderMembers,
  moveMemberToDept,
  openItemsOf,
  latestOpenItemOf,
  moveDept,
  moveMember,
  listMeetings: () => q.listMeetings.all(),
  getMeeting: (id) => q.getMeeting.get(id),
  itemsOf: (id) => q.itemsOf.all(id),
  pendingAll: () => q.pendingAll.all(),
  priorityCount: () => q.priorityCount.all(),
  stats: () => ({ ...q.stats.get(), byOwner: q.byOwner.all() }),
};
