'use strict';

// 结算层回归测试：无 npm 依赖，直接加载 index.html 内联脚本并在 Node VM 中执行。
// 期望值由本文件内的独立参考 DP 与显式断言给出，不调用页面内部函数充当参考实现。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.join(__dirname, '..');
const HTML_PATH = path.join(REPO_ROOT, 'index.html');

// ---------------------------------------------------------------------------
// 1. 提取页面脚本、语法检查、在 VM 中执行并追加测试导出
// ---------------------------------------------------------------------------

const html = fs.readFileSync(HTML_PATH, 'utf8');
const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
assert.equal(scriptMatches.length, 1, 'index.html 应恰好包含一个内联 <script>');
const extracted = scriptMatches[0][1];
const withoutTrailingRender = extracted.replace(/\n[ \t]*render\(\);\s*$/, '\n');
assert.notEqual(withoutTrailingRender, extracted, '应成功移除脚本末尾的 render(); 调用');

// 先对提取出的页面脚本做语法检查，再追加导出并真正执行。
new vm.Script(withoutTrailingRender, { filename: 'index.html#extracted' });

const EXPORTS_KEY = '__settlementTestExports';
const instrumented = withoutTrailingRender + '\n' + [
  `globalThis.${EXPORTS_KEY} = {`,
  '  calculateRelay,',
  '  computeOptimalTransfers,',
  '  allocateSettlementCents,',
  '  buildShareText,',
  '  getState: () => state,',
  '  setState: (next) => { state = next; },',
  '  DEFAULT_PRICES',
  '};',
  ''
].join('\n');

const context = vm.createContext({
  localStorage: {
    getItem() { return null; },
    setItem() {}
  },
  console
});
new vm.Script(instrumented, { filename: 'index.html#settlement-instrumented' }).runInContext(context);
const api = context[EXPORTS_KEY];
const DEFAULT_PRICES = { ...api.DEFAULT_PRICES };

// ---------------------------------------------------------------------------
// 2. 测试辅助
// ---------------------------------------------------------------------------

const stats = {
  statesChecked: 0,
  enumeratedDefault: 0,
  randomDefault: 0,
  randomCustom: 0,
  randomPlan: 0,
  negativeTotalExtra: 0,
  kDistribution: new Map()
};

function setPageState(input) {
  const {
    members,
    sponsorIndex = 0,
    prices = DEFAULT_PRICES,
    mode = 'settle',
    shareStyle = 'brief',
    branchAnchorIndex = -1
  } = input;
  api.setState({
    mode,
    shareStyle,
    prices: { ...prices },
    sponsorIndex,
    branchAnchorIndex,
    members: members.map(m => ({ name: m.name, tier: m.tier }))
  });
}

// 独立参考实现：最大零和分组数 g，最少原始笔数 = k - g。
// 与页面实现分开编写（递归记忆化 + Float64Array 余额求和），只依赖输入的分值数组。
function referenceMinRawTransfers(centsList) {
  const nonzero = centsList.filter(c => c !== 0);
  const k = nonzero.length;
  if (k === 0) return 0;
  let total = 0;
  for (const c of nonzero) total += c;
  if (total !== 0) throw new Error('reference DP: 输入余额合计不为 0');

  const size = 1 << k;
  const sums = new Float64Array(size);
  for (let mask = 1; mask < size; mask++) {
    const lowBit = mask & -mask;
    const idx = 31 - Math.clz32(lowBit);
    sums[mask] = sums[mask ^ lowBit] + nonzero[idx];
  }

  const memo = new Int8Array(size).fill(-1);
  function solve(mask) {
    if (mask === 0) return 0;
    const cached = memo[mask];
    if (cached !== -1) return cached;
    let best = 0;
    for (let i = 0; i < k; i++) {
      if ((mask & (1 << i)) !== 0) {
        const candidate = solve(mask ^ (1 << i));
        if (candidate > best) best = candidate;
      }
    }
    if (sums[mask] === 0) best += 1;
    memo[mask] = best;
    return best;
  }

  const maxZeroSumGroups = solve(size - 1);
  return k - maxZeroSumGroups;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// 对一次 calculateRelay() 结果检查全部结算不变量。
function verifySettlement(input, options = {}) {
  setPageState(input);
  const calc = api.calculateRelay();
  const rows = calc.rows;
  const n = input.members.length;
  stats.statesChecked += 1;
  assert.equal(rows.length, n, 'rows 数量应等于成员数');

  if (n === 0) {
    assert.equal(calc.transfers.length, 0);
    assert.equal(calc.totalSpent, 0);
    assert.equal(calc.totalExtra, 0);
    assert.equal(calc.perPersonExtra, 0);
    return calc;
  }

  let totalExtraCheck = 0;
  const centsList = [];
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    assert.ok(Number.isInteger(r.settleDeltaCents), `row ${i}: settleDeltaCents 必须是整数分`);
    assert.equal(r.settleDelta, r.settleDeltaCents / 100, `row ${i}: settleDelta 应为整数分 / 100`);
    assert.equal(
      r.finalCost,
      (Math.round(r.netPaid * 100) + r.settleDeltaCents) / 100,
      `row ${i}: finalCost 应由整数分驱动`
    );
    const exactCents = (calc.perPersonExtra - r.extraPaid) * 100;
    assert.ok(Number.isFinite(exactCents), `row ${i}: exactCents 必须有限`);
    const err = Math.abs(r.settleDeltaCents - exactCents);
    assert.ok(err < 1, `row ${i}: |cents - exact| 必须 < 1，实际 ${err}`);
    totalExtraCheck += r.extraPaid;
    centsList.push(r.settleDeltaCents);
  }
  assert.equal(calc.totalExtra, totalExtraCheck, 'totalExtra 应等于各行 extraPaid 之和');
  assert.equal(calc.perPersonExtra, calc.totalExtra / n, 'perPersonExtra 应保留为总多垫 ÷ 人数');
  if (calc.totalExtra < 0) stats.negativeTotalExtra += 1;

  const sumCents = centsList.reduce((s, c) => s + c, 0);
  assert.equal(sumCents, 0, 'ΣsettleDeltaCents 必须为 0');

  const k = centsList.filter(c => c !== 0).length;
  stats.kDistribution.set(k, (stats.kDistribution.get(k) || 0) + 1);

  const transfers = calc.transfers;
  assert.ok(transfers && typeof transfers.length === 'number', 'transfers 应为数组');
  let rawCount = 0;
  let rawTotal = 0;
  for (const t of transfers) {
    assert.ok(Array.isArray(t.fromList) && t.fromList.length > 0, 'fromList 应为非空数组');
    assert.equal(typeof t.to, 'string', 'to 应为姓名');
    assert.ok(Number.isInteger(t.cents) && t.cents > 0, '转账 cents 必须是正整数分');
    for (const from of t.fromList) assert.equal(typeof from, 'string', 'fromList 元素应为姓名');
    rawCount += t.fromList.length;
    rawTotal += t.cents * t.fromList.length;
  }
  let positiveTotal = 0;
  for (const c of centsList) if (c > 0) positiveTotal += c;
  assert.equal(rawTotal, positiveTotal, '原始转账付款合计应等于应付合计');
  if (k === 0) {
    assert.equal(transfers.length, 0, '无差额时不应产生转账');
  } else {
    assert.ok(rawCount >= 1, '有差额时应有转账');
  }

  if (k <= 20) {
    const expectedRaw = referenceMinRawTransfers(centsList);
    assert.equal(rawCount, expectedRaw, `原始转账笔数应为精确最少 ${expectedRaw}（k=${k}）`);
  }

  if (options.uniqueNames !== false) {
    const net = new Map(rows.map(r => [r.name, 0]));
    assert.equal(net.size, n, '净额重建要求姓名唯一');
    for (const t of transfers) {
      assert.ok(net.has(t.to), `未知收款人 ${t.to}`);
      for (const from of t.fromList) {
        assert.ok(net.has(from), `未知付款人 ${from}`);
        net.set(from, net.get(from) + t.cents);
      }
      // 合并展示行里，每个 fromList 成员各付 t.cents 给 to。
      net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
    }
    for (const r of rows) {
      assert.equal(
        net.get(r.name),
        r.settleDeltaCents,
        `${r.name}: 转账重建净额应等于 settleDeltaCents`
      );
    }
  }

  return calc;
}

function makeRng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function makeRandomMembers(rng, n, prefix) {
  return Array.from({ length: n }, (_, i) => ({
    name: `${prefix}${i + 1}`,
    tier: rng() < 0.5 ? 'deluxe' : 'normal'
  }));
}

const NOTES_NAMES = ['杰克', '提比', '皮皮桐', '薇薇', '可可亚', '二言', '537', '岚岚', '大大呱', '三水', '小段', '小乔'];
const NOTES_TIERS = ['deluxe', 'deluxe', 'deluxe', 'normal', 'deluxe', 'deluxe', 'deluxe', 'deluxe', 'deluxe', 'normal', 'normal', 'normal'];
const NOTES_MEMBERS = NOTES_NAMES.map((name, i) => ({ name, tier: NOTES_TIERS[i] }));

const ZERO_EXTRA_PRICES = {
  normalSingle: 40,
  normalDual: 80,
  normalRelay: 40,
  deluxeSingle: 70,
  deluxeDual: 140,
  deluxeRelay: 70,
  upgradeAndSendDeluxe: 70
};

// ---------------------------------------------------------------------------
// 3. 用例
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('loader: 提取脚本通过语法检查，页面脚本在 VM 中可执行并导出接口', () => {
  assert.equal(typeof api.calculateRelay, 'function');
  assert.equal(typeof api.computeOptimalTransfers, 'function');
  assert.equal(typeof api.allocateSettlementCents, 'function');
  assert.equal(typeof api.buildShareText, 'function');
  assert.equal(typeof api.getState, 'function');
  assert.equal(typeof api.setState, 'function');
  assert.equal(DEFAULT_PRICES.normalSingle, 68);
  assert.equal(DEFAULT_PRICES.normalDual, 108);
  assert.equal(DEFAULT_PRICES.normalRelay, 40);
  assert.equal(DEFAULT_PRICES.deluxeSingle, 98);
  assert.equal(DEFAULT_PRICES.deluxeDual, 168);
  assert.equal(DEFAULT_PRICES.deluxeRelay, 70);
  assert.equal(DEFAULT_PRICES.upgradeAndSendDeluxe, 110);
  // 初始样例状态可正常读取（localStorage 为空时回退到示例车队）
  assert.equal(api.getState().members.length, 4);
});

test('allocateSettlementCents: 最大余数、负数向下取整、稳定破平手', () => {
  // 数学上余数全为 0.5，稳定破平手把 1 分给行号更小的第 1 行。
  const tie = Array.from(api.allocateSettlementCents(
    [{ extraPaid: 0 }, { extraPaid: 0 }, { extraPaid: 0.375 }],
    0.125
  ));
  assert.deepEqual(tie, [13, 12, -25]);
  assert.equal(tie.reduce((s, c) => s + c, 0), 0);

  // 更大的并列集合：need=2，给行 0、行 1；行 2 余数相同但行号更大。
  const tie4 = Array.from(api.allocateSettlementCents(
    [{ extraPaid: 0 }, { extraPaid: 0 }, { extraPaid: 0 }, { extraPaid: 0.5 }],
    0.125
  ));
  assert.deepEqual(tie4, [13, 13, 12, -38]);
  assert.equal(tie4.reduce((s, c) => s + c, 0), 0);

  // 余数不同：0.875 的行优先于 0.125 的行；负差额 floor(-3.125) = -4。
  const mixed = Array.from(api.allocateSettlementCents(
    [{ extraPaid: 0 }, { extraPaid: 0.03125 }, { extraPaid: 0.0625 }],
    0.03125
  ));
  assert.deepEqual(mixed, [3, 0, -3]);
  assert.equal(mixed.reduce((s, c) => s + c, 0), 0);

  // 零行与单行
  assert.deepEqual(Array.from(api.allocateSettlementCents([], 0)), []);
  assert.deepEqual(Array.from(api.allocateSettlementCents([{ extraPaid: 5 }], 5)), [0]);
});

test('allocateSettlementCents: 非有限值与不配平输入显式抛错，不静默', () => {
  assert.throws(() => api.allocateSettlementCents([{ extraPaid: NaN }], 0), /extraPaid/);
  assert.throws(() => api.allocateSettlementCents([{ extraPaid: 0 }], NaN), /perPersonExtra/);
  assert.throws(() => api.allocateSettlementCents([{ extraPaid: 0 }], Infinity), /perPersonExtra/);
  assert.throws(
    () => api.allocateSettlementCents([{ extraPaid: 0 }, { extraPaid: 0 }], 1),
    /合计不为 0/
  );
});

test('NOTES 12 人样例：总额 788 / 多垫 38，整数分平衡且转账净额逐人一致', () => {
  const calc = verifySettlement({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES
  });

  assert.equal(calc.totalSpent, 788);
  assert.equal(calc.totalExtra, 38);
  assert.equal(calc.perPersonExtra, 38 / 12);
  assert.deepEqual(
    calc.rows.map(r => r.settleDeltaCents),
    [317, 317, 317, -683, -2483, 317, 317, 317, 316, 316, 316, 316]
  );

  const payTotal = calc.rows.filter(r => r.settleDeltaCents > 0)
    .reduce((s, r) => s + r.settleDeltaCents, 0);
  const recvTotal = calc.rows.filter(r => r.settleDeltaCents < 0)
    .reduce((s, r) => s - r.settleDeltaCents, 0);
  assert.equal(payTotal, 3166);
  assert.equal(recvTotal, 3166);
  assert.equal(payTotal, recvTotal, '新方案应付合计应等于应收合计');

  const rawPairs = calc.transfers.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(rawPairs, 11);
  assert.equal(rawPairs, referenceMinRawTransfers(calc.rows.map(r => r.settleDeltaCents)));
  assert.equal(calc.transfers.length, 5, '相同 (to,cents) 合并为 5 行展示，但原始笔数仍为 11');

  const xiaoqiao = calc.rows.find(r => r.name === '小乔');
  assert.equal(xiaoqiao.settleDeltaCents, 316);
  assert.equal(xiaoqiao.settleDelta, 3.16);
  assert.equal(xiaoqiao.finalCost, 43.16);
});

test('最少转账反例：+3,+2,-2,-3 产生 2 笔（旧双指针贪心会产生 3 笔）', () => {
  const rows = [
    { name: 'A', settleDeltaCents: 300, settleDelta: 3 },
    { name: 'B', settleDeltaCents: 200, settleDelta: 2 },
    { name: 'C', settleDeltaCents: -200, settleDelta: -2 },
    { name: 'D', settleDeltaCents: -300, settleDelta: -3 }
  ];
  const result = plain(api.computeOptimalTransfers(rows));
  assert.deepEqual(result, [
    { fromList: ['A'], to: 'D', cents: 300 },
    { fromList: ['B'], to: 'C', cents: 200 }
  ]);
  const rawCount = result.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(rawCount, 2);

  // 逐人重建净额；旧贪心在此输入上为 A->C 200、A->D 100、B->D 200 共 3 笔，无法满足 rawCount=2。
  const net = { A: 0, B: 0, C: 0, D: 0 };
  for (const t of result) {
    for (const from of t.fromList) net[from] += t.cents;
    net[t.to] -= t.cents * t.fromList.length;
  }
  assert.deepEqual(net, { A: 300, B: 200, C: -200, D: -300 });
});

test('展示合并：同 (to,cents) 的原始 pair 合并到同一个 fromList，原始笔数仍为 2', () => {
  const rows = [
    { name: 'A', settleDeltaCents: 500, settleDelta: 5 },
    { name: 'B', settleDeltaCents: 500, settleDelta: 5 },
    { name: 'C', settleDeltaCents: -1000, settleDelta: -10 }
  ];
  const result = plain(api.computeOptimalTransfers(rows));
  assert.deepEqual(result, [{ fromList: ['A', 'B'], to: 'C', cents: 500 }]);
  assert.equal(result.length, 1);
  const rawCount = result.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(rawCount, 2);
  const net = { A: 0, B: 0, C: 0 };
  for (const t of result) {
    for (const from of t.fromList) net[from] += t.cents;
    net[t.to] -= t.cents * t.fromList.length;
  }
  assert.deepEqual(net, { A: 500, B: 500, C: -1000 });
});

test('精确边界 k=20：零和分组 DP 达到构造最优的 10 笔', () => {
  const specs = [
    { name: '零和A', cents: 50 },
    { name: '零和B', cents: -50 }
  ];
  for (let i = 0; i < 9; i++) specs.push({ name: `P${i}`, cents: 100 });
  for (let i = 0; i < 9; i++) specs.push({ name: `R${i}`, cents: -100 });
  assert.equal(specs.length, 20);

  const rows = specs.map(s => ({ name: s.name, settleDeltaCents: s.cents, settleDelta: s.cents / 100 }));
  const result = plain(api.computeOptimalTransfers(rows));
  const rawCount = result.reduce((s, t) => s + t.fromList.length, 0);
  // {零和A,零和B} + 9 个 {P_i,R_i} 共 10 个零和组（20 个非零人最多 10 组），最少 20 - 10 = 10 笔。
  assert.equal(rawCount, 10);
  assert.equal(result.length, 10);

  const net = new Map(specs.map(s => [s.name, 0]));
  for (const t of result) {
    for (const from of t.fromList) net.set(from, net.get(from) + t.cents);
    net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
  }
  for (const s of specs) assert.equal(net.get(s.name), s.cents, `${s.name} 净额`);
});

test('上限回退 k=21：超过 20 个非零余额回退贪心，产生 20 笔（精确本可为 19）', () => {
  // 10 个 +100（其中 零和A 与后面的 零和B=-100 可单独配成一组），
  // 其余 9 个 +100 与 10 个 -90 只能整组零和；把 零和B 放在收款人中间，
  // 使贪心过程中直到最后一步才出现双方同时清零，故贪心固定产生 P+R-1 = 20 笔。
  const specs = [
    { name: '零和A', cents: 100 }
  ];
  for (let i = 0; i < 9; i++) specs.push({ name: `P${i}`, cents: 100 });
  for (let i = 0; i < 5; i++) specs.push({ name: `R${i}`, cents: -90 });
  specs.push({ name: '零和B', cents: -100 });
  for (let i = 5; i < 10; i++) specs.push({ name: `R${i}`, cents: -90 });
  assert.equal(specs.length, 21);

  const rows = specs.map(s => ({ name: s.name, settleDeltaCents: s.cents, settleDelta: s.cents / 100 }));
  const result = plain(api.computeOptimalTransfers(rows));
  const rawCount = result.reduce((s, t) => s + t.fromList.length, 0);
  // 精确分组：{零和A(或任一 +100), 零和B} 一组，其余 19 人一组，最多 2 组 → 最少 21 - 2 = 19 笔。
  // 回退贪心没有拆出这 2 组，返回 20 笔；以下断言同时固定“已进入回退分支”的上界行为。
  assert.equal(rawCount, 20);

  const net = new Map(specs.map(s => [s.name, 0]));
  for (const t of result) {
    for (const from of t.fromList) net.set(from, net.get(from) + t.cents);
    net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
  }
  for (const s of specs) assert.equal(net.get(s.name), s.cents, `${s.name} 净额`);
});

test('k=0：全员额外支出相等（全为 0）时无差额、无转账', () => {
  const members = [
    { name: '甲', tier: 'normal' },
    { name: '乙', tier: 'normal' },
    { name: '丙', tier: 'normal' }
  ];
  const calc = verifySettlement({ members, sponsorIndex: 1, prices: ZERO_EXTRA_PRICES });
  assert.ok(calc.rows.every(r => r.extraPaid === 0));
  assert.ok(calc.rows.every(r => r.settleDeltaCents === 0));
  assert.equal(calc.totalExtra, 0);
  assert.equal(calc.perPersonExtra, 0);
  assert.equal(calc.transfers.length, 0);
});

test('n=0 / n=1：空队列与单人两种版本都安全且无转账', () => {
  const empty = verifySettlement({ members: [], sponsorIndex: 0, prices: DEFAULT_PRICES });
  assert.deepEqual(plain(empty.rows), []);
  assert.deepEqual(plain(empty.transfers), []);
  assert.equal(empty.totalSpent, 0);
  assert.equal(empty.perPersonExtra, 0);

  const soloDeluxe = verifySettlement({
    members: [{ name: '独行', tier: 'deluxe' }],
    sponsorIndex: 0,
    prices: DEFAULT_PRICES
  });
  assert.equal(soloDeluxe.totalSpent, 98);
  assert.equal(soloDeluxe.totalExtra, 28);
  assert.equal(soloDeluxe.perPersonExtra, 28);
  assert.equal(soloDeluxe.rows[0].settleDeltaCents, 0);
  assert.equal(soloDeluxe.rows[0].finalCost, 98);
  assert.equal(soloDeluxe.transfers.length, 0);

  const soloNormal = verifySettlement({
    members: [{ name: '独行', tier: 'normal' }],
    sponsorIndex: 0,
    prices: DEFAULT_PRICES
  });
  assert.equal(soloNormal.totalSpent, 68);
  assert.equal(soloNormal.totalExtra, 28);
  assert.equal(soloNormal.perPersonExtra, 28);
  assert.equal(soloNormal.rows[0].settleDeltaCents, 0);
  assert.equal(soloNormal.rows[0].finalCost, 68);
  assert.equal(soloNormal.transfers.length, 0);
});

test('自定义价格：多垫为负时仍正确分配并由整数分驱动 finalCost', () => {
  const prices = { ...DEFAULT_PRICES, deluxeSingle: 50, deluxeDual: 100, deluxeRelay: 70 };
  const calc = verifySettlement({
    members: [{ name: '甲', tier: 'deluxe' }, { name: '乙', tier: 'deluxe' }],
    sponsorIndex: 0,
    prices
  });
  assert.ok(calc.totalExtra < 0);
  assert.equal(calc.totalExtra, -40);
  assert.equal(calc.perPersonExtra, -20);
  assert.deepEqual(calc.rows.map(r => r.settleDeltaCents), [2000, -2000]);
  assert.equal(calc.rows[0].finalCost, 50);
  assert.equal(calc.rows[1].finalCost, 50);
  assert.deepEqual(plain(calc.transfers), [{ fromList: ['甲'], to: '乙', cents: 2000 }]);
});

test('自定义价格：含小数的价格也能得到整数分、零和、误差不足 1 分', () => {
  const prices = {
    ...DEFAULT_PRICES,
    normalSingle: 50.25,
    normalDual: 100.5,
    normalRelay: 40.1
  };
  const members = [
    { name: '甲', tier: 'normal' },
    { name: '乙', tier: 'normal' },
    { name: '丙', tier: 'normal' }
  ];
  const calc = verifySettlement({ members, sponsorIndex: 0, prices });
  assert.ok(Math.abs(calc.totalSpent - 140.6) < 1e-9);
  assert.ok(Math.abs(calc.totalExtra - 20.3) < 1e-9);
  assert.equal(calc.rows.length, 3);
});

test('重名：内部按行分配与结算不崩；输出仍按姓名展示并沿用 (to,cents) 合并', () => {
  const direct = plain(api.computeOptimalTransfers([
    { name: '同名', settleDeltaCents: 250, settleDelta: 2.5 },
    { name: '同名', settleDeltaCents: 250, settleDelta: 2.5 },
    { name: '收款人', settleDeltaCents: -500, settleDelta: -5 }
  ]));
  assert.deepEqual(direct, [{ fromList: ['同名', '同名'], to: '收款人', cents: 250 }]);
  assert.equal(direct.reduce((s, t) => s + t.fromList.length, 0), 2);

  const members = [
    { name: '重名', tier: 'deluxe' },
    { name: '重名', tier: 'deluxe' },
    { name: '重名', tier: 'normal' },
    { name: '重名', tier: 'deluxe' },
    { name: '重名', tier: 'normal' }
  ];
  const first = verifySettlement(
    { members, sponsorIndex: 2, prices: DEFAULT_PRICES },
    { uniqueNames: false }
  );
  const second = verifySettlement(
    { members, sponsorIndex: 2, prices: DEFAULT_PRICES },
    { uniqueNames: false }
  );
  assert.equal(first.rows.length, 5, '重名成员不应被合并成更少的行');
  assert.deepEqual(
    plain(first.transfers),
    plain(second.transfers),
    '同一状态下重名结算输出应确定'
  );
  assert.deepEqual(
    first.rows.map(r => r.settleDeltaCents),
    second.rows.map(r => r.settleDeltaCents)
  );
});

test('异常防护：k=1 的不平衡输入、非整数分、缺字段与空输入', () => {
  assert.deepEqual(plain(api.computeOptimalTransfers([])), []);
  // 零和前提下 k=1 不可能出现；单笔非零余额属于不配平，必须显式抛错。
  assert.throws(
    () => api.computeOptimalTransfers([{ name: 'A', settleDeltaCents: 100, settleDelta: 1 }]),
    /不相等/
  );
  assert.throws(
    () => api.computeOptimalTransfers([
      { name: 'A', settleDeltaCents: 100, settleDelta: 1 },
      { name: 'B', settleDeltaCents: -50, settleDelta: -0.5 }
    ]),
    /不相等/
  );
  assert.throws(
    () => api.computeOptimalTransfers([{ name: 'A', settleDeltaCents: 1.5, settleDelta: 0.015 }]),
    /整数分/
  );
  assert.throws(
    () => api.computeOptimalTransfers([{ name: 'A' }]),
    /缺少可用结算分值/
  );
});

test('全量枚举：默认价格 n=2..8 的所有版本序列 × 所有 sponsorIndex', () => {
  let count = 0;
  for (let n = 2; n <= 8; n++) {
    for (let mask = 0; mask < (1 << n); mask++) {
      const members = [];
      for (let i = 0; i < n; i++) {
        members.push({
          name: `枚举${i + 1}`,
          tier: (mask & (1 << i)) !== 0 ? 'deluxe' : 'normal'
        });
      }
      for (let sponsorIndex = 0; sponsorIndex < n; sponsorIndex++) {
        verifySettlement({ members, sponsorIndex, prices: DEFAULT_PRICES, mode: 'settle' });
        count += 1;
      }
    }
  }
  assert.equal(count, 3584);
  stats.enumeratedDefault = count;
});

test('固定种子随机：默认价格 120 组 + 自定义整数价格 160 组', () => {
  const rngDefault = makeRng(0x5E771E01);
  for (let s = 0; s < 120; s++) {
    const n = randInt(rngDefault, 2, 12);
    const members = makeRandomMembers(rngDefault, n, '默');
    const sponsorIndex = randInt(rngDefault, 0, n - 1);
    verifySettlement({ members, sponsorIndex, prices: DEFAULT_PRICES, mode: 'settle' });
    stats.randomDefault += 1;
  }

  const rngCustom = makeRng(0xC0570A11);
  for (let s = 0; s < 160; s++) {
    const n = randInt(rngCustom, 2, 12);
    const members = makeRandomMembers(rngCustom, n, '自');
    const sponsorIndex = randInt(rngCustom, 0, n - 1);
    const prices = {
      normalSingle: randInt(rngCustom, 0, 200),
      normalDual: randInt(rngCustom, 0, 300),
      normalRelay: randInt(rngCustom, 0, 150),
      deluxeSingle: randInt(rngCustom, 0, 250),
      deluxeDual: randInt(rngCustom, 0, 350),
      deluxeRelay: randInt(rngCustom, 0, 180),
      upgradeAndSendDeluxe: randInt(rngCustom, 0, 350)
    };
    verifySettlement({ members, sponsorIndex, prices, mode: 'settle' });
    stats.randomCustom += 1;
  }
});

test('排单模式共享结算层：含分支的随机状态同样平衡且转账最少', () => {
  const rng = makeRng(0x91A4BEEF);
  for (let s = 0; s < 24; s++) {
    const n = randInt(rng, 3, 9);
    const members = makeRandomMembers(rng, n, '排');
    const sponsorIndex = randInt(rng, 0, n - 1);
    const branchAnchorIndex = rng() < 0.5 ? -1 : randInt(rng, 0, n - 1);
    verifySettlement({
      members,
      sponsorIndex,
      branchAnchorIndex,
      prices: DEFAULT_PRICES,
      mode: 'plan'
    });
    stats.randomPlan += 1;
  }
});

test('文案：群分享写明“平均每人…按分取整”，转账金额与整数分一致', () => {
  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    shareStyle: 'brief'
  });
  const calc = api.calculateRelay();
  const brief = api.buildShareText(calc);
  assert.ok(brief.includes('结束平摊（平均每人3.17元，按分取整）：'));
  assert.ok(!brief.includes('结束平摊（每人'));
  assert.ok(brief.includes('- 杰克、提比 -> 转给 薇薇 3.17 元'));
  assert.ok(brief.includes('- 皮皮桐 -> 转给 薇薇 0.49 元'));
  assert.ok(brief.includes('- 皮皮桐 -> 转给 可可亚 2.68 元'));
  assert.ok(brief.includes('- 二言、537、岚岚 -> 转给 可可亚 3.17 元'));
  assert.ok(brief.includes('- 大大呱、三水、小段、小乔 -> 转给 可可亚 3.16 元'));
  // 汇总的最终人均取各版本成员整数分结算后 finalCost 的平均，与明细行一致：
  // 豪华 9 人平均 (8×73.17 + 73.16) / 9 → 显示 73.17；普通 3 人均为 43.16。
  const deluxeRows = calc.rows.filter(r => r.finalTier === 'deluxe');
  const normalRows = calc.rows.filter(r => r.finalTier === 'normal');
  const avgDeluxe = deluxeRows.reduce((s, r) => s + Math.round(r.finalCost * 100), 0) / deluxeRows.length / 100;
  const avgNormal = normalRows.reduce((s, r) => s + Math.round(r.finalCost * 100), 0) / normalRows.length / 100;
  assert.equal(avgDeluxe.toFixed(2), '73.17');
  assert.equal(avgNormal.toFixed(2), '43.16');
  assert.ok(brief.includes('最终人均：豪华 73.17 元 ｜ 普通 43.16 元'));

  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    shareStyle: 'detail'
  });
  const detail = api.buildShareText(api.calculateRelay());
  assert.ok(detail.includes('结束平摊（平均每人3.17元，按分取整）：'));
  assert.ok(!detail.includes('结束平摊（每人'));

  setPageState({
    members: [
      { name: '甲', tier: 'normal' },
      { name: '乙', tier: 'normal' },
      { name: '丙', tier: 'normal' }
    ],
    sponsorIndex: 1,
    prices: ZERO_EXTRA_PRICES,
    shareStyle: 'brief'
  });
  const noTransferText = api.buildShareText(api.calculateRelay());
  assert.ok(!noTransferText.includes('结束平摊'));
});

// ---------------------------------------------------------------------------
// 4. 运行并输出 PASS / FAIL 摘要
// ---------------------------------------------------------------------------

let passed = 0;
const failures = [];
const startedAt = Date.now();

for (const t of tests) {
  try {
    t.fn();
    passed += 1;
    console.log(`ok ${passed + failures.length} - ${t.name}`);
  } catch (err) {
    failures.push({ name: t.name, err });
    console.error(`not ok ${passed + failures.length} - ${t.name}`);
    console.error(err && err.stack ? err.stack : String(err));
  }
}

const elapsedMs = Date.now() - startedAt;
const kSummary = [...stats.kDistribution.entries()]
  .sort((a, b) => a[0] - b[0])
  .map(([k, count]) => `k=${k}:${count}`)
  .join(', ');

if (failures.length > 0) {
  console.error(`\nFAIL: ${failures.length} failed, ${passed} passed (${stats.statesChecked} states checked, ${elapsedMs} ms)`);
  process.exitCode = 1;
} else {
  console.log('\nPASS: settlement tests');
  console.log(`- test groups: ${passed}/${tests.length}`);
  console.log(`- states checked: ${stats.statesChecked} (full default enumeration n=2..8: ${stats.enumeratedDefault}; random default: ${stats.randomDefault}; random custom: ${stats.randomCustom}; random plan: ${stats.randomPlan})`);
  console.log(`- negative totalExtra states: ${stats.negativeTotalExtra}`);
  console.log(`- k distribution: ${kSummary}`);
  console.log(`- elapsed: ${elapsedMs} ms`);
}
