'use strict';

/**
 * 待办抽取器（规则实现，零依赖、可离线跑）
 *
 * 真实版本应该换成一次 LLM 调用，输出结构化 JSON。这里保留同样的输入输出契约，
 * 所以换成模型时只需要替换 extract() 内部，上层的路由和界面不用动。
 *
 *   输入: { text, people, heldAt }
 *   输出: [{ owner, task, due, sourceQuote }]
 */

const WEEK = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const VERBS = [
  '出', '发', '改', '做', '整理', '跟进', '对接', '确认', '提交', '补齐', '安排', '约',
  '写', '拉', '测', '上线', '排期', '报价', '回复', '汇总', '同步', '准备', '联系', '催',
  '复盘', '评审', '交付', '梳理', '建', '拆', '调', '跑', '核', '过一遍', '提供', '更新',
  '迁移', '部署', '验收', '对齐', '推动', '落地', '输出', '补', '查', '算', '谈',
  '交', '上交', '反馈', '收集', '统计', '回访', '打电话', '找', '约', '报', '定', '给',
];
const MARKERS = ['要', '会', '得', '负责', '请', '麻烦', '帮我', '你来', '务必', '需要', '必须', '由', '之前', '前', '记得', '我来', '我去', '我这边'];
const STOP_PREFIX = /^(好的|好|嗯|那|行|可以|收到|明白|对|是的|OK|ok|然后|另外|那个|这个)[，,、\s]*/;
const CLAUSE_SPLIT = /[。；;！!？?\n，,]+/;

function splitClauses(text) {
  return String(text || '')
    .split(CLAUSE_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);
}

/** 「……，明天中午前给第一版」这类以时间开头的半句，是上一句的补充，不该被切成独立待办 */
const TIME_LEAD = /^(今天|明天|后天|大后天|本[周月]|这周|下周|下个?月|月底|月初|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}\s*[月号日])/;

function mergeTimeFragments(clauses) {
  const out = [];
  for (const c of clauses) {
    if (out.length && TIME_LEAD.test(c) && out[out.length - 1].length < 40) {
      out[out.length - 1] = `${out[out.length - 1]}，${c}`;
    } else {
      out.push(c);
    }
  }
  return out;
}

function detectSpeaker(clause, people) {
  const m = clause.match(/^([\u4e00-\u9fa5]{2,3})\s*[：:]\s*/);
  if (m && (people.includes(m[1]) || m[1].length === 2 || m[1].length === 3)) {
    return { speaker: m[1], rest: clause.slice(m[0].length) };
  }
  return { speaker: null, rest: clause };
}

function hasVerb(s) {
  return VERBS.some((v) => s.includes(v));
}
function hasMarker(s) {
  return MARKERS.some((v) => s.includes(v));
}

function pad(n) {
  return String(n).padStart(2, '0');
}
function iso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addDays(base, n) {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + n);
  return d;
}

/** 相对会议日期，把时间词换算成 ISO 日期；找不到返回 null */
function parseDue(clause, heldAt) {
  const base = new Date(`${heldAt}T09:00:00`);
  if (Number.isNaN(base.getTime())) return null;

  const abs = clause.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (abs) {
    const y = base.getFullYear();
    const m = Number(abs[1]);
    const day = Number(abs[2]);
    let d = new Date(y, m - 1, day);
    if (d < base) d = new Date(y + 1, m - 1, day);
    return iso(d);
  }

  if (/大后天/.test(clause)) return iso(addDays(base, 3));
  if (/后天/.test(clause)) return iso(addDays(base, 2));
  if (/明天/.test(clause)) return iso(addDays(base, 1));
  if (/今天|今日|当天/.test(clause)) return iso(base);

  const nextWeek = /下周\s*([一二三四五六日天])/.exec(clause);
  if (nextWeek) {
    const todayWd = ((base.getDay() + 6) % 7) + 1;
    const target = WEEK[nextWeek[1]];
    const delta = 7 - todayWd + target;
    return iso(addDays(base, delta));
  }

  const thisWeek = /(?:本周|这周|这个?周)\s*([一二三四五六日天])/.exec(clause);
  if (thisWeek) {
    const todayWd = ((base.getDay() + 6) % 7) + 1;
    const target = WEEK[thisWeek[1]];
    let delta = target - todayWd;
    if (delta < 0) delta += 7;
    return iso(addDays(base, delta));
  }

  const bareWeek = /(?:周|星期)\s*([一二三四五六日天])/.exec(clause);
  if (bareWeek) {
    const todayWd = ((base.getDay() + 6) % 7) + 1;
    const target = WEEK[bareWeek[1]];
    let delta = target - todayWd;
    if (delta <= 0) delta += 7;
    return iso(addDays(base, delta));
  }

  if (/月底/.test(clause)) {
    return iso(new Date(base.getFullYear(), base.getMonth() + 1, 0));
  }
  if (/下个?月/.test(clause)) {
    return iso(new Date(base.getFullYear(), base.getMonth() + 1, 1));
  }

  // 「本周内」「下周内」「这周之内」没有指明星期几，按该周的周五算
  const todayWd0 = ((base.getDay() + 6) % 7) + 1;
  if (/下周(?:内|之内|结束前)/.test(clause)) {
    return iso(addDays(base, 7 - todayWd0 + 5));
  }
  if (/(?:本周|这周|这个?周)(?:内|之内|结束前)/.test(clause)) {
    return iso(addDays(base, Math.max(0, 5 - todayWd0)));
  }

  const dayOnly = clause.match(/(\d{1,2})\s*[号日]/);
  if (dayOnly) {
    const day = Number(dayOnly[1]);
    if (day >= 1 && day <= 31) {
      let d = new Date(base.getFullYear(), base.getMonth(), day);
      if (d < base) d = new Date(base.getFullYear(), base.getMonth() + 1, day);
      return iso(d);
    }
  }
  return null;
}

function cleanTask(rest) {
  let s = rest
    .replace(/^[\s,，、]+/, '')
    .replace(STOP_PREFIX, '')
    .replace(/^(我来|我会|我负责|我去|我这边|我们|你|你来|你负责)/, '')
    .replace(/[。；;！!？?\s]+$/, '')
    .trim();
  if (s.length > 60) s = s.slice(0, 60) + '…';
  return s;
}

function extract({ text, people = [], heldAt, recorder = '我' } = {}) {
  const out = [];
  const seen = new Set();
  const lines = String(text || '').split(/\n+/);

  for (const line of lines) {
    const raw = line.trim();
    if (!raw) continue;
    let carried = '';

    // 先按句切，每句再单独认「姓名：」前缀（前缀可能出现在行中间）
    for (const sentence of String(raw).split(/[。；;！!？?]+/)) {
      const sent = sentence.trim();
      if (!sent) continue;
      const head = detectSpeaker(sent, people);

      for (const clause of mergeTimeFragments(splitClauses(head.rest))) {
        if (!hasVerb(clause)) continue;
        const due = parseDue(clause, heldAt);
        if (!hasMarker(clause) && !due) continue;
        if (/^(要不要|是不是|能不能|可不可以|有没有)/.test(clause)) continue;

        // 「由张三负责」「交给张三」「让李四去」——指派的接收方优先于说话人
        const assign = /(?:由|交给|让|麻烦)\s*([\u4e00-\u9fa5]{2,4})/.exec(clause);
        let assignee = '';
        if (assign) {
          // 从长到短试，取第一个命中花名册的（避免「由刘洋来约」被切成「刘洋来」）
          for (let len = Math.min(3, assign[1].length); len >= 2; len--) {
            const cand = assign[1].slice(0, len);
            if (people.includes(cand)) {
              assignee = cand;
              break;
            }
          }
        }

        let owner = assignee || head.speaker || '';
        if (!owner) {
          if (/大家|所有人|各位|全员/.test(clause)) owner = '全员';
          else {
            const hit = people.find((p) => clause.includes(p));
            if (hit) owner = hit;
            else if (/我(来|会|负责|去|这边)|我来|我弄/.test(clause)) owner = recorder;
          }
        }

        if (!owner && carried) owner = carried;
        if (owner) carried = owner;

        const task = cleanTask(clause);
        if (!task || task.length < 3) continue;

        const key = owner + '|' + task.slice(0, 20);
        if (seen.has(key)) continue;
        seen.add(key);

        out.push({
          owner,
          task,
          due,
          sourceQuote: raw.length > 160 ? raw.slice(0, 160) + '…' : raw,
        });
      }
    }
  }
  return out.slice(0, 40);
}

module.exports = { extract, parseDue };
