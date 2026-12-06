'use strict';

/**
 * 默认组织架构（全部虚构，仅用于演示）
 *
 * rank 数字越小职位越高：1 董事长 / 2 董事 / 3 部门负责人 / 4 团队成员
 * 排序默认先按 rank，同 rank 按录入顺序，老板可以在界面上手动改。
 */
const ORG = [
  {
    name: '董事会',
    isBoard: true,
    members: [
      { name: '张伟', title: '董事长', rank: 1 },
      { name: '高远', title: '董事', rank: 2 },
    ],
  },
  {
    name: '产品部',
    members: [
      { name: '李娜', title: '产品经理', rank: 3 },
      { name: '陈静', title: '产品运营', rank: 4 },
    ],
  },
  {
    name: '研发部',
    members: [
      { name: '王强', title: '研发负责人', rank: 3 },
      { name: '赵磊', title: '后端工程师', rank: 4 },
      { name: '周敏', title: '前端工程师', rank: 4 },
      { name: '郑凯', title: '测试工程师', rank: 4 },
    ],
  },
  {
    name: '市场部',
    members: [
      { name: '吴倩', title: '市场总监', rank: 3 },
      { name: '朱琳', title: '内容运营', rank: 4 },
      { name: '林曦', title: '渠道运营', rank: 4 },
    ],
  },
  {
    name: '销售部',
    members: [
      { name: '何俊', title: '大客户经理', rank: 3 },
      { name: '徐涛', title: '售前顾问', rank: 4 },
    ],
  },
  {
    name: '客户成功部',
    members: [
      { name: '孙倩', title: '客户成功负责人', rank: 3 },
      { name: '马丽', title: '客户成功经理', rank: 4 },
    ],
  },
  {
    name: '运营部',
    members: [{ name: '刘洋', title: '运营负责人', rank: 3 }],
  },
];

module.exports = { ORG };
