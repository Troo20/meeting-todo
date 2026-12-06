'use strict';

/**
 * 飞书妙记接入（最小实现）
 *
 * 只做两件事：
 *   1. 从妙记链接里取出 minute_token
 *   2. 调飞书开放平台拿文字记录（带说话人的逐字稿）
 *
 * 凭证读取顺序：环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET → data/config.json 的 feishu 字段
 * 凭证绝不写进代码。config.json 不要提交到任何仓库。
 */

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    file = {};
  }
  const f = file.feishu || {};
  return {
    appId: process.env.FEISHU_APP_ID || f.appId || '',
    appSecret: process.env.FEISHU_APP_SECRET || f.appSecret || '',
  };
}

function configured() {
  const c = loadConfig();
  return Boolean(c.appId && c.appSecret);
}

/** 妙记链接里的 token：https://xx.feishu.cn/minutes/obcnxxxxxxxxxxxx */
function minuteTokenFromUrl(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/\/minutes\/([A-Za-z0-9_-]{8,64})/);
  if (m) return m[1];
  // 也允许直接贴 token 本身
  if (/^[A-Za-z0-9_-]{8,64}$/.test(s)) return s;
  return '';
}

let cache = { token: '', exp: 0 };

async function tenantAccessToken() {
  const now = Date.now();
  if (cache.token && now < cache.exp - 60_000) return cache.token;

  const { appId, appSecret } = loadConfig();
  if (!appId || !appSecret) {
    throw new Error('未配置飞书应用凭证，请在 data/config.json 填 feishu.appId 与 feishu.appSecret');
  }

  const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.tenant_access_token) {
    throw new Error(`飞书鉴权失败：${data.msg || data.code || res.status}`);
  }
  cache = { token: data.tenant_access_token, exp: now + (data.expire || 7200) * 1000 };
  return cache.token;
}

async function getMinuteInfo(minuteToken) {
  const token = await tenantAccessToken();
  const res = await fetch(`https://open.feishu.cn/open-apis/minutes/v1/minutes/${encodeURIComponent(minuteToken)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (data.code && data.code !== 0) throw new Error(`获取妙记信息失败：${data.msg || data.code}`);
  const m = (data.data && data.data.minute) || data.data || {};
  return { title: m.title || '', duration: m.duration || 0, url: m.url || '' };
}

/**
 * 取妙记文字记录。
 * 官方说明是「通过接口下载妙记文本」，返回体既可能是文本，也可能是 JSON。
 * 这里两种都兼容，并把原始 content-type 一起返回，方便排错。
 */
async function getTranscript(minuteToken) {
  const token = await tenantAccessToken();
  const res = await fetch(
    `https://open.feishu.cn/open-apis/minutes/v1/minutes/${encodeURIComponent(minuteToken)}/transcript`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }
  );
  const ct = res.headers.get('content-type') || '';
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`拉取文字记录失败：HTTP ${res.status} ${t.slice(0, 200)}`);
  }

  if (ct.includes('application/json')) {
    const data = await res.json().catch(() => ({}));
    if (data.code && data.code !== 0) throw new Error(`拉取文字记录失败：${data.msg || data.code}`);
    const d = data.data || {};
    const text = d.transcript || d.text || d.content || '';
    return { text: String(text), contentType: ct };
  }

  const text = await res.text();
  return { text, contentType: ct };
}

/**
 * 一次完整的导入：链接 → 逐字稿
 * 返回 { minuteToken, title, text, contentType }
 */
async function importMinutes(url) {
  const minuteToken = minuteTokenFromUrl(url);
  if (!minuteToken) throw new Error('这个链接里找不到妙记 token，请确认是妙记页面地址');

  let title = '';
  try {
    const info = await getMinuteInfo(minuteToken);
    title = info.title;
  } catch {
    // 标题拿不到不影响正事，继续拉正文
  }

  const { text, contentType } = await getTranscript(minuteToken);
  if (!text || text.trim().length < 10) {
    throw new Error('拉到的文字记录是空的，可能没开「导出妙记转写的文字内容」权限');
  }
  return { minuteToken, title, text, contentType };
}

module.exports = { configured, minuteTokenFromUrl, importMinutes, getTranscript, getMinuteInfo, CONFIG_FILE };
