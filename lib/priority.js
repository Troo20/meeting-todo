'use strict';

/**
 * 待办分级器（规则实现）
 *
 * 分级标准（按"改动幅度 + 是否持续"判断，不按紧急程度判断）：
 *   S = 大改动，涉及体系、目标、架构，做完还要持续维护
 *   A = 需要跨人协作的正式产出，做完要评审或验收
 *   B = 常规执行动作，做完就过
 *   C = 一次小动作，改一句、补一份、回一条
 *
 * 真实版本应交给模型判断，这里保留同样的函数契约：
 *   classify(task) → { level: 'S'|'A'|'B'|'C', reason: string }
 */

const RULES = [
  {
    level: 'S',
    reason: '长期目标 / 体系性改动',
    test: /目标|体系|架构|重构|分层|战略|定价|预算|模式|长期|季度|年度|规划|里程碑/,
  },
  {
    level: 'A',
    reason: '需评审验收的正式产出',
    test: /上线|发布|迁移|部署|交付|灰度|评审|方案|需求|交互稿|设计稿|测试|压测|联调|验收|合同|报价|排期|重排|准入|标准/,
  },
  {
    level: 'C',
    reason: '一次性小动作',
    test: /补|改一下|改文案|更新|回复|催|清单|模板|话术|格式|记录|确认一下|发一下|拉一下/,
  },
  {
    level: 'B',
    reason: '常规执行',
    test: /跟进|对接|整理|汇总|同步|安排|准备|联系|核对|回访|盘点|约|收集|统计/,
  },
];

const ORDER = { S: 0, A: 1, B: 2, C: 3 };

function classify(task) {
  const s = String(task || '');
  for (const r of RULES) {
    if (r.test.test(s)) return { level: r.level, reason: r.reason };
  }
  return { level: 'B', reason: '常规执行' };
}

function rank(level) {
  return ORDER[level] == null ? 9 : ORDER[level];
}

/* ------------------------------------------------------------------
 * 按时间动态调整
 *
 * 数据库里存的是「基础等级」（人工或规则给出的静态判断）。
 * 这里按今天的日期算出一个「生效等级」，越临近截止越高，不改数据库：
 *
 *   已逾期          → S
 *   今天到期        → S
 *   还有 1 天       → 至少 A
 *   还有 2–3 天     → 至少 B
 *   其余            → 保持基础等级（不降级）
 *
 * 不降级是刻意的：S 级的「持续目标」不应因为截止日还远就掉下来。
 * ------------------------------------------------------------------ */

/** 可调参数，改这里就能改紧迫度阶梯 */
const URGENCY = [
  { maxDaysLeft: 0, floor: 'S', reason: (n) => (n < 0 ? `已逾期 ${-n} 天` : '今天到期') },
  { maxDaysLeft: 1, floor: 'A', reason: (n) => `还有 ${n} 天到期` },
  { maxDaysLeft: 3, floor: 'B', reason: (n) => `还有 ${n} 天到期` },
];

/** 距今天还有几天到期；due 为空返回 null */
function daysLeft(due, todayISO) {
  if (!due) return null;
  const a = new Date(`${todayISO}T00:00:00`);
  const b = new Date(`${due}T00:00:00`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round((b - a) / 86400000);
}

/**
 * @param {string} baseLevel 数据库里的基础等级 S/A/B/C
 * @param {string|null} due 截止日 YYYY-MM-DD
 * @param {string} todayISO 今天的日期 YYYY-MM-DD
 * @returns {{level: string, baseLevel: string, escalated: boolean, reason: string, daysLeft: number|null}}
 */
function effective(baseLevel, due, todayISO) {
  const base = ['S', 'A', 'B', 'C'].includes(baseLevel) ? baseLevel : 'B';
  const n = daysLeft(due, todayISO);

  if (n === null) return { level: base, baseLevel: base, escalated: false, reason: '', daysLeft: null };

  for (const step of URGENCY) {
    if (n <= step.maxDaysLeft) {
      const escalated = rank(step.floor) < rank(base); // 数字更小 = 更靠前 = 更急
      return {
        level: escalated ? step.floor : base,
        baseLevel: base,
        escalated,
        reason: escalated ? step.reason(n) : '',
        daysLeft: n,
      };
    }
  }
  return { level: base, baseLevel: base, escalated: false, reason: '', daysLeft: n };
}

/** S 级挂了多少天没动，用来做停滞警示 */
function staleDays(heldAt, todayISO) {
  const n = daysLeft(heldAt, todayISO);
  return n === null ? null : -n;
}

module.exports = { classify, rank, ORDER, effective, daysLeft, staleDays, URGENCY };
