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
const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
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
  '  peelOppositePairs,',
  '  allocateSettlementCents,',
  '  buildShareText,',
  '  renderSummaryHero,',
  '  isValidExactSettleLimit,',
  '  normalizeExactSettleLimit,',
  '  openPriceModal,',
  '  closePriceModal,',
  '  resetDefaultPrices,',
  '  savePriceModal,',
  '  cloneSample,',
  '  saveState,',
  '  getState: () => state,',
  '  setState: (next) => { state = next; },',
  '  DEFAULT_PRICES,',
  '  DEFAULT_EXACT_SETTLE_LIMIT,',
  '  MIN_EXACT_SETTLE_LIMIT,',
  '  MAX_EXACT_SETTLE_LIMIT,',
  '  SETTLE_EXACT_MAX_K',
  '};',
  ''
].join('\n');

// 最小 DOM 桩：只服务 renderSummaryHero 的标题/提示/转账列表断言，不引入 jsdom。
function makeStubElement() {
  const classes = new Set();
  const attributes = new Map();
  let value = '';
  const element = {
    style: {},
    innerHTML: '',
    textContent: '',
    className: '',
    focused: false,
    get value() { return value; },
    set value(next) { value = next == null ? '' : String(next); },
    focus() { element.focused = true; },
    setAttribute(name, attrValue) { attributes.set(name, String(attrValue)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); },
    hasAttribute(name) { return attributes.has(name); },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) { return classes.has(name); }
    }
  };
  return element;
}

const domElements = new Map();
const documentStub = {
  getElementById(id) {
    if (!domElements.has(id)) domElements.set(id, makeStubElement());
    return domElements.get(id);
  }
};

const context = vm.createContext({
  localStorage: {
    getItem() { return null; },
    setItem() {}
  },
  document: documentStub,
  console
});
new vm.Script(instrumented, { filename: 'index.html#settlement-instrumented' }).runInContext(context);
const api = context[EXPORTS_KEY];
const DEFAULT_PRICES = { ...api.DEFAULT_PRICES };

// 设置弹窗行为测试用的最小 DOM/VM 桩：每次新建独立上下文与元素表，避免测试间串状态。
function createPriceModalHarness() {
  const elements = new Map();
  function el(id) {
    if (!elements.has(id)) {
      const node = makeStubElement();
      if (id === 'newMemberTier') {
        // render() 会重写这两个选项的文案。
        node.options = [{ textContent: '' }, { textContent: '' }];
      }
      elements.set(id, node);
    }
    return elements.get(id);
  }
  const writes = [];
  let stored = null;
  const storage = {
    getItem() { return stored; },
    setItem(key, value) { stored = value; writes.push({ key, value }); }
  };
  const ctx = vm.createContext({
    localStorage: storage,
    document: { getElementById: el },
    console,
    setTimeout() { return 0; },
    clearTimeout() {}
  });
  new vm.Script(instrumented, { filename: 'index.html#price-modal-test' }).runInContext(ctx);
  return { api: ctx[EXPORTS_KEY], el, writes };
}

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
  fallbackStates: 0,
  peeledStates: 0,
  exactViaPeelingStates: 0,
  fallbackPeeledStates: 0,
  heuristicRandomGroups: 0,
  heuristicRandomImproved: 0,
  kDistribution: new Map()
};

function setPageState(input) {
  const {
    members,
    sponsorIndex = 0,
    prices = DEFAULT_PRICES,
    mode = 'settle',
    shareStyle = 'brief',
    branchAnchorIndex = -1,
    exactSettleLimit = 20
  } = input;
  api.setState({
    mode,
    shareStyle,
    prices: { ...prices },
    sponsorIndex,
    branchAnchorIndex,
    exactSettleLimit,
    members: members.map(m => ({ name: m.name, tier: m.tier }))
  });
}

// 独立参考：按金额计数得到相反对数 P 与未配对余额的多重集（不依赖页面配对顺序）。
function referencePeelShape(centsList) {
  const pos = new Map();
  const neg = new Map();
  for (const c of centsList) {
    if (c > 0) pos.set(c, (pos.get(c) || 0) + 1);
    else if (c < 0) neg.set(-c, (neg.get(-c) || 0) + 1);
  }
  let pairs = 0;
  const remainingCents = [];
  const amounts = new Set([...pos.keys(), ...neg.keys()]);
  for (const amt of amounts) {
    const pc = pos.get(amt) || 0;
    const nc = neg.get(amt) || 0;
    const m = Math.min(pc, nc);
    pairs += m;
    for (let i = 0; i < pc - m; i++) remainingCents.push(amt);
    for (let i = 0; i < nc - m; i++) remainingCents.push(-amt);
  }
  return { pairs, remainingCents };
}

// 独立参考实现：最大零和分组数 g，最少原始笔数 = k - g。
// 与页面实现分开编写（递归记忆化 + Float64Array 余额求和），只依赖输入的分值数组。
const referenceDpCache = new Map();
function referenceMinRawTransfers(centsList) {
  const nonzero = centsList.filter(c => c !== 0);
  const k = nonzero.length;
  if (k === 0) return 0;
  let total = 0;
  for (const c of nonzero) total += c;
  if (total !== 0) throw new Error('reference DP: 输入余额合计不为 0');
  const cacheKey = nonzero.slice().sort((a, b) => a - b).join(',');
  if (referenceDpCache.has(cacheKey)) return referenceDpCache.get(cacheKey);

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
  const result = k - maxZeroSumGroups;
  referenceDpCache.set(cacheKey, result);
  return result;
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
    assert.equal(calc.nonzeroCount, 0, '空队伍 nonzeroCount 应为 0');
    assert.equal(calc.peeledPairs, 0, '空队伍 peeledPairs 应为 0');
    assert.equal(calc.reducedCount, 0, '空队伍 reducedCount 应为 0');
    assert.equal(calc.fallback, false, '空队伍不应回退');
    assert.equal(calc.usedExact, true, '空队伍 usedExact 应为 true');
    assert.ok(Number.isInteger(calc.exactLimit), '空队伍 exactLimit 应为整数');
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
  assert.equal(calc.nonzeroCount, k, 'nonzeroCount 应等于非零差额人数');
  const peelShape = referencePeelShape(centsList);
  assert.equal(calc.peeledPairs, peelShape.pairs, `peeledPairs 应等于独立参考对数 P=${peelShape.pairs}`);
  assert.equal(calc.reducedCount, k - 2 * calc.peeledPairs, 'reducedCount 应等于 k - 2*peeledPairs');
  assert.ok(calc.reducedCount >= 0 && calc.reducedCount <= k, 'reducedCount 应在 0..k');
  assert.equal(calc.peeledPairs * 2 + calc.reducedCount, k, '剥离对数与剩余人数应覆盖全部非零差额');
  assert.ok(
    Number.isInteger(calc.exactLimit) && calc.exactLimit >= 5 && calc.exactLimit <= 20,
    `exactLimit 应为 5..20 的整数，实际 ${calc.exactLimit}`
  );
  assert.equal(
    calc.fallback,
    calc.reducedCount > 0 && calc.reducedCount > calc.exactLimit,
    'fallback 应仅在剥离后仍有剩余且 R > exactLimit 时为真'
  );
  assert.equal(calc.usedExact, !calc.fallback, 'usedExact 应为 !fallback');
  if (calc.fallback) stats.fallbackStates += 1;
  if (calc.peeledPairs > 0) stats.peeledStates += 1;
  if (calc.usedExact && calc.peeledPairs > 0) stats.exactViaPeelingStates += 1;
  if (calc.fallback && calc.peeledPairs > 0) stats.fallbackPeeledStates += 1;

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

  if (calc.usedExact) {
    // k≤20 直接对原始余额跑独立子集 DP；更大的 k 只可能靠剥离后剩余 ≤ 上限，
    // 用「剥离对数 P + 剩余余额独立 DP」对拍（避免 2^21 级参考开销）。
    const expectedRaw = k <= 20
      ? referenceMinRawTransfers(centsList)
      : peelShape.pairs + referenceMinRawTransfers(peelShape.remainingCents);
    assert.equal(
      rawCount,
      expectedRaw,
      `原始转账笔数应为精确最少 ${expectedRaw}（k=${k}, P=${calc.peeledPairs}, R=${calc.reducedCount}, limit=${calc.exactLimit}）`
    );
  } else {
    assert.ok(calc.reducedCount > 0 && calc.reducedCount > calc.exactLimit, '回退状态必须满足 R > 0 且 R > exactLimit');
    assert.ok(rawCount >= 1 && rawCount <= k - 1, `贪心原始笔数应在 1..k-1，实际 ${rawCount}（k=${k}）`);
    assert.ok(
      rawCount >= calc.peeledPairs + Math.ceil(calc.reducedCount / 2),
      `回退原始笔数 ${rawCount} 应不少于 P + ceil(R/2)`
    );
    assert.ok(
      rawCount <= calc.peeledPairs + calc.reducedCount - 1,
      `回退原始笔数 ${rawCount} 应不超过 P + R - 1`
    );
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

// 独立参考实现：当前行序下的双指针贪心原始笔数（只用于验证“新启发式不劣于行序基线”）。
function referenceRowOrderRawCount(centsList) {
  const payers = centsList.filter(c => c > 0);
  const receivers = centsList.filter(c => c < 0).map(c => -c);
  let pi = 0;
  let ri = 0;
  let payLeft = pi < payers.length ? payers[pi] : 0;
  let recvLeft = ri < receivers.length ? receivers[ri] : 0;
  let pairs = 0;
  while (pi < payers.length && ri < receivers.length) {
    const amt = Math.min(payLeft, recvLeft);
    pairs += 1;
    payLeft -= amt;
    recvLeft -= amt;
    if (payLeft === 0) {
      pi += 1;
      if (pi < payers.length) payLeft = payers[pi];
    }
    if (recvLeft === 0) {
      ri += 1;
      if (ri < receivers.length) recvLeft = receivers[ri];
    }
  }
  if (pi !== payers.length || ri !== receivers.length) {
    throw new Error('referenceRowOrderRawCount: 行序基线参考实现未配平');
  }
  return pairs;
}

// 固定种子生成 k 个非零整数分余额：合计为 0，且正负都有。
function randomZeroSumCents(rng, k) {
  if (k < 4) throw new Error('randomZeroSumCents 需要 k >= 4');
  for (;;) {
    const cents = [];
    let sum = 0;
    for (let i = 0; i < k - 1; i++) {
      let c = randInt(rng, 1, 5000);
      if (rng() < 0.5) c = -c;
      cents.push(c);
      sum += c;
    }
    const last = -sum;
    if (last === 0) continue;
    cents.push(last);
    if (!cents.some(c => c > 0) || !cents.some(c => c < 0)) continue;
    for (let i = k - 1; i > 0; i--) {
      const j = randInt(rng, 0, i);
      const tmp = cents[i];
      cents[i] = cents[j];
      cents[j] = tmp;
    }
    return cents;
  }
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

// 真实 calculateRelay 状态夹具（自定义整数价格，均满足页面全部输入校验）：
// 1) 剥离后精确：原始 k=8 > 上限 5，P=2 对，剩余 R=4 ≤ 5；
const PEEL_EXACT_STATE = {
  members: ['normal', 'deluxe', 'normal', 'normal', 'deluxe', 'normal', 'deluxe', 'normal']
    .map((tier, i) => ({ name: `剥精${i + 1}`, tier })),
  sponsorIndex: 0,
  prices: {
    normalSingle: 60,
    normalDual: 143,
    normalRelay: 68,
    deluxeSingle: 96,
    deluxeDual: 146,
    deluxeRelay: 110,
    upgradeAndSendDeluxe: 115
  },
  exactSettleLimit: 5
};

// 2) 剥离后仍回退：原始 k=9 > 上限 5，P=1 对，剩余 R=7 > 5；
const PEEL_FALLBACK_STATE = {
  members: ['normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'normal', 'deluxe']
    .map((tier, i) => ({ name: `剥回${i + 1}`, tier })),
  sponsorIndex: 8,
  prices: {
    normalSingle: 78,
    normalDual: 76,
    normalRelay: 28,
    deluxeSingle: 158,
    deluxeDual: 52,
    deluxeRelay: 98,
    upgradeAndSendDeluxe: 238
  },
  exactSettleLimit: 5
};

// 3) 默认上限 20 下的大队伍精确：原始 k=21 > 20，P=4 对，剩余 R=13 ≤ 20。
const PEEL_BIG_EXACT_STATE = {
  members: ['normal', 'deluxe', 'deluxe', 'deluxe', 'normal', 'normal', 'deluxe', 'normal', 'normal', 'deluxe', 'normal', 'normal', 'normal', 'normal', 'deluxe', 'deluxe', 'deluxe', 'normal', 'deluxe', 'deluxe', 'deluxe']
    .map((tier, i) => ({ name: `剥大${i + 1}`, tier })),
  sponsorIndex: 13,
  prices: {
    normalSingle: 116,
    normalDual: 149,
    normalRelay: 24,
    deluxeSingle: 28,
    deluxeDual: 117,
    deluxeRelay: 143,
    upgradeAndSendDeluxe: 236
  },
  exactSettleLimit: 20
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
  assert.equal(typeof api.peelOppositePairs, 'function');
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
  assert.equal(api.DEFAULT_EXACT_SETTLE_LIMIT, 20);
  assert.equal(api.MIN_EXACT_SETTLE_LIMIT, 5);
  assert.equal(api.MAX_EXACT_SETTLE_LIMIT, 20);
  assert.equal(api.SETTLE_EXACT_MAX_K, 20);
  assert.equal(typeof api.normalizeExactSettleLimit, 'function');
  assert.equal(typeof api.renderSummaryHero, 'function');
  assert.equal(typeof api.cloneSample, 'function');
  assert.equal(typeof api.saveState, 'function');
  // 初始样例状态可正常读取（localStorage 为空时回退到示例车队）
  assert.equal(api.getState().members.length, 4);
  assert.equal(api.getState().exactSettleLimit, 20);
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

test('peelOppositePairs：按原顺序一对一配对，重名/重复金额按对象引用，引用保持且输入不变', () => {
  const items = [
    { name: '同名', cents: 500 },
    { name: '同名', cents: -500 },
    { name: '甲', cents: -500 },
    { name: '乙', cents: 500 },
    { name: '丙', cents: -500 },
    { name: '丁', cents: 300 },
    { name: '戊', cents: -100 },
    { name: '己', cents: 300 }
  ];
  const before = JSON.stringify(items);
  const refsBefore = items.slice();
  const first = api.peelOppositePairs(items);
  assert.deepEqual(plain(first.pairs), [
    { from: '同名', to: '同名', cents: 500 },
    { from: '乙', to: '甲', cents: 500 }
  ], '按正数原顺序配 bucket 中最早的未用负数；同金额配 min(正,负) 对');
  assert.deepEqual(first.remaining.map(item => item.name), ['丙', '丁', '戊', '己'], '未配对项按原顺序保留');
  assert.equal(first.remaining.length, 4);
  assert.equal(first.remaining[0], items[4], 'remaining 应浅引用原 item 对象');
  assert.equal(first.remaining[1], items[5]);
  assert.equal(first.remaining[2], items[6]);
  assert.equal(first.remaining[3], items[7]);
  assert.equal(JSON.stringify(items), before, '不得修改传入的成员对象');
  assert.equal(items.length, refsBefore.length, '不得增删传入数组元素');
  items.forEach((item, i) => assert.equal(item, refsBefore[i], `输入数组第 ${i} 项引用不变`));
  assert.notEqual(first.pairs[0], items[0], '配出对象应为新对象');

  const second = api.peelOppositePairs(items);
  assert.deepEqual(plain(second), plain(first), '相同输入重复调用结果应完全一致');

  const noPairItems = [
    { name: 'P', cents: 700 },
    { name: 'N', cents: -500 },
    { name: 'N2', cents: -200 }
  ];
  const noPair = api.peelOppositePairs(noPairItems);
  assert.deepEqual(plain(noPair.pairs), []);
  assert.equal(noPair.remaining.length, 3);
  noPair.remaining.forEach((item, i) => assert.equal(item, noPairItems[i]));
  assert.deepEqual(plain(api.peelOppositePairs([])), { pairs: [], remaining: [] });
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

test('上限剥离精确 k=21：原始 k=21 超过默认上限 20，但先剥离 1 对后剩余 19 位走精确 DP，得到最优 19 笔', () => {
  // 10 个 +100（其中 零和A 与后面的 零和B=-100 可单独配成一组），
  // 其余 9 个 +100 与 10 个 -90 只能整组零和；把 零和B 放在收款人中间，
  // 使纯行序贪心直到最后一步才出现双方同时清零，故旧行序贪心固定产生 P+R-1 = 20 笔。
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
  // 精确分组：{零和A(或任一 +100), 零和B} 一组，其余 18 人（9×+100 与 9×-90? 实为剩余 9 个 +100
  // 与 10 个 -90 整组）一组，最多 2 组 → 最少 21 - 2 = 19 笔。新逻辑先精确剥离
  // +100/-100 这 1 对（1 笔），剩余 19 位（9×+100 与 10×-90）R=19 ≤ 20 走精确 DP，
  // 整组只能成 1 组产生 18 笔，合计 1 + 18 = 19 笔，严格最优且不再回退。
  assert.equal(rawCount, 19);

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
  assert.equal(calc.nonzeroCount, 0);
  assert.equal(calc.exactLimit, 20);
  assert.equal(calc.peeledPairs, 0);
  assert.equal(calc.reducedCount, 0);
  assert.equal(calc.fallback, false);
  assert.equal(calc.usedExact, true);
});

test('n=0 / n=1：空队列与单人两种版本都安全且无转账', () => {
  const empty = verifySettlement({ members: [], sponsorIndex: 0, prices: DEFAULT_PRICES });
  assert.deepEqual(plain(empty.rows), []);
  assert.deepEqual(plain(empty.transfers), []);
  assert.equal(empty.totalSpent, 0);
  assert.equal(empty.perPersonExtra, 0);
  assert.equal(empty.peeledPairs, 0);
  assert.equal(empty.reducedCount, 0);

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
  assert.equal(soloDeluxe.peeledPairs, 0);
  assert.equal(soloDeluxe.reducedCount, 0);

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
  assert.equal(calc.peeledPairs, 1, '二人互为相反数应被精确剥离为 1 对');
  assert.equal(calc.reducedCount, 0);
  assert.equal(calc.fallback, false);
  assert.equal(calc.usedExact, true);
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

test('阈值直调：k=6 全部成对，上限 5 也先剥离 3 对精确得到 3 笔；默认/显式 20 同样 3 笔且不读页面上限', () => {
  const specs = [
    { name: 'A', cents: 300 },
    { name: 'B', cents: 200 },
    { name: 'C', cents: -200 },
    { name: 'D', cents: -300 },
    { name: 'E', cents: 100 },
    { name: 'F', cents: -100 }
  ];
  const rows = specs.map(s => ({ name: s.name, settleDeltaCents: s.cents, settleDelta: s.cents / 100 }));
  const rawCountOf = result => result.reduce((s, t) => s + t.fromList.length, 0);
  const pairsOf = result => result
    .flatMap(t => t.fromList.map(from => `${from}->${t.to}:${t.cents}`))
    .sort();
  const netOf = result => {
    const net = new Map(specs.map(s => [s.name, 0]));
    for (const t of result) {
      for (const from of t.fromList) net.set(from, net.get(from) + t.cents);
      net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
    }
    return net;
  };

  // 即使页面状态里的上限是 5，不传第二个参数时仍按默认 20 精确求解。
  api.setState({ ...api.getState(), exactSettleLimit: 5 });
  const exactDefault = plain(api.computeOptimalTransfers(rows));
  assert.equal(rawCountOf(exactDefault), 3, '默认上限 20 下 k=6 应精确得到 3 笔');
  assert.deepEqual(pairsOf(exactDefault), ['A->D:300', 'B->C:200', 'E->F:100']);

  const exactExplicit = plain(api.computeOptimalTransfers(rows, 20));
  assert.equal(rawCountOf(exactExplicit), 3, '显式传 20 同样精确得到 3 笔');
  assert.deepEqual(pairsOf(exactExplicit), ['A->D:300', 'B->C:200', 'E->F:100']);

  // 上限 5：原始 k=6 虽超过阈值，但先精确剥离 +300/-300、+200/-200、+100/-100 共 3 对，
  // 剩余 R=0，直接返回 3 笔（P 笔即 k/2 下界），不再进入启发式。
  const peeledExact = plain(api.computeOptimalTransfers(rows, 5));
  assert.deepEqual(peeledExact, [
    { fromList: ['A'], to: 'D', cents: 300 },
    { fromList: ['B'], to: 'C', cents: 200 },
    { fromList: ['E'], to: 'F', cents: 100 }
  ]);
  assert.equal(rawCountOf(peeledExact), 3, '剥离 3 对后精确得到 3 笔，不劣于旧行序基线的 4 笔');
  assert.deepEqual(peeledExact, plain(api.computeOptimalTransfers(rows, 5)), '相同输入重复调用结果应完全一致');

  for (const result of [exactDefault, exactExplicit, peeledExact]) {
    const net = netOf(result);
    for (const s of specs) assert.equal(net.get(s.name), s.cents, `${s.name} 净额应保持正确`);
  }
});

test('computeOptimalTransfers：先精确剥离相反数对，k≤上限 / k>上限但R≤上限 / k>22 大批量均严格最优', () => {
  const rawCountOf = result => result.reduce((s, t) => s + t.fromList.length, 0);
  const makeRows = centsList => centsList.map((cents, i) => ({
    name: `C${i + 1}`,
    settleDeltaCents: cents,
    settleDelta: cents / 100
  }));
  const checkOptimal = (centsList, limit, expectedRaw) => {
    const result = plain(api.computeOptimalTransfers(makeRows(centsList), limit));
    const rawCount = rawCountOf(result);
    assert.equal(rawCount, expectedRaw, `limit=${limit}: 原始笔数应为 ${expectedRaw}，实际 ${rawCount}`);
    const net = new Map(centsList.map((_, i) => [`C${i + 1}`, 0]));
    for (const t of result) {
      for (const from of t.fromList) net.set(from, net.get(from) + t.cents);
      net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
    }
    centsList.forEach((c, i) => assert.equal(net.get(`C${i + 1}`), c, `C${i + 1} 净额应正确`));
    return result;
  };

  // 用例1（k=10 ≤ 默认上限20，P=3 对 + 残差4人）：与完整独立 DP 参考一致，最少 6 笔。
  const mixed = [500, -500, 900, 500, -300, -500, 300, 400, -600, -700];
  assert.equal(mixed.reduce((s, c) => s + c, 0), 0);
  const mixedPeel = referencePeelShape(mixed);
  assert.equal(mixedPeel.pairs, 3);
  assert.equal(mixedPeel.remainingCents.length, 4);
  const mixedFullRef = referenceMinRawTransfers(mixed);
  assert.equal(mixedFullRef, 6);
  checkOptimal(mixed, 20, mixedFullRef);

  // 用例2（同一原始 k=10 但上限5 < k，P=3 剥离后 R=4 ≤ 5）：仍走精确分支，结果等于完整参考最优。
  checkOptimal(mixed, 5, mixedFullRef);

  // 用例3（k=14 ≤ 22，P=5 对 + 残差4人，上限5）：与完整独立 DP 参考一致，最少 8 笔。
  const manyPairs = [500, -500, 500, -500, 300, -300, 200, -200, 100, -100, 900, 400, -600, -700];
  assert.equal(manyPairs.reduce((s, c) => s + c, 0), 0);
  const manyPeel = referencePeelShape(manyPairs);
  assert.equal(manyPeel.pairs, 5);
  assert.equal(manyPeel.remainingCents.length, 4);
  const manyFullRef = referenceMinRawTransfers(manyPairs);
  assert.equal(manyFullRef, 8);
  checkOptimal(manyPairs, 5, manyFullRef);

  // 用例4（k=24 > 22 且 > 默认上限20，P=6，剩余 R=12 ≤ 20）：剩余12人按精确 DP；
  // 独立参考 = P + 剩余残差 DP（4 组 (+500,+700,-1200) 各 2 笔 → 6 + 8 = 14 笔）。
  const bigPairs = [];
  for (let i = 0; i < 6; i++) bigPairs.push(300, -300);
  const residual12 = [];
  for (let i = 0; i < 4; i++) residual12.push(500, 700, -1200);
  const bigAll = bigPairs.concat(residual12);
  assert.equal(bigAll.length, 24);
  assert.equal(bigAll.reduce((s, c) => s + c, 0), 0);
  const bigPeel = referencePeelShape(bigAll);
  assert.equal(bigPeel.pairs, 6);
  assert.equal(bigPeel.remainingCents.length, 12);
  const bigResidualRef = referenceMinRawTransfers(bigPeel.remainingCents);
  assert.equal(bigResidualRef, 8);
  checkOptimal(bigAll, 20, bigPeel.pairs + bigResidualRef);
});

test('阈值状态：exactSettleLimit=5 时 NOTES 12 人回退启发式（仍 11 笔），恢复 20 后精确；k=0 与空队伍不回退', () => {
  const fallbackCalc = verifySettlement({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 5
  });
  assert.equal(fallbackCalc.nonzeroCount, 12);
  assert.equal(fallbackCalc.exactLimit, 5);
  assert.equal(fallbackCalc.peeledPairs, 0, 'NOTES 样例无相反数对可剥离');
  assert.equal(fallbackCalc.reducedCount, 12);
  assert.equal(fallbackCalc.fallback, true);
  assert.equal(fallbackCalc.usedExact, false);
  const fallbackRaw = fallbackCalc.transfers.reduce((s, t) => s + t.fromList.length, 0);
  // 回退启发式取各候选里原始笔数较少者，此处恰好与精确同为 11 笔；笔数改善由 k=21 反例验证。
  assert.equal(fallbackRaw, 11);

  const exactCalc = verifySettlement({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 20
  });
  assert.equal(exactCalc.nonzeroCount, 12);
  assert.equal(exactCalc.exactLimit, 20);
  assert.equal(exactCalc.peeledPairs, 0);
  assert.equal(exactCalc.reducedCount, 12);
  assert.equal(exactCalc.fallback, false);
  assert.equal(exactCalc.usedExact, true);
  const exactRaw = exactCalc.transfers.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(exactRaw, 11);
  assert.deepEqual(
    plain(fallbackCalc.rows.map(r => r.settleDeltaCents)),
    plain(exactCalc.rows.map(r => r.settleDeltaCents)),
    '阈值只切换转账求解器，不改变整数分平摊结果'
  );

  const zero = verifySettlement({
    members: [
      { name: '甲', tier: 'normal' },
      { name: '乙', tier: 'normal' },
      { name: '丙', tier: 'normal' }
    ],
    sponsorIndex: 1,
    prices: ZERO_EXTRA_PRICES,
    exactSettleLimit: 5
  });
  assert.equal(zero.nonzeroCount, 0);
  assert.equal(zero.exactLimit, 5);
  assert.equal(zero.peeledPairs, 0);
  assert.equal(zero.reducedCount, 0);
  assert.equal(zero.fallback, false, 'k=0 不算 fallback');
  assert.equal(zero.usedExact, true);
  assert.equal(zero.transfers.length, 0);

  const empty = verifySettlement({ members: [], exactSettleLimit: 5 });
  assert.equal(empty.nonzeroCount, 0);
  assert.equal(empty.exactLimit, 5);
  assert.equal(empty.peeledPairs, 0);
  assert.equal(empty.reducedCount, 0);
  assert.equal(empty.fallback, false);
  assert.equal(empty.usedExact, true);
});

test('阈值状态：21 人全豪华无相反数对（P=0,R=21>20），默认上限 20 仍回退启发式且按整数分结清', () => {
  const members = Array.from({ length: 21 }, (_, i) => ({ name: `大队伍${i + 1}`, tier: 'deluxe' }));
  const calc = verifySettlement({ members, sponsorIndex: 0, prices: DEFAULT_PRICES, mode: 'settle' });
  assert.equal(calc.exactLimit, 20);
  assert.equal(calc.nonzeroCount, 21);
  assert.equal(calc.peeledPairs, 0);
  assert.equal(calc.reducedCount, 21);
  assert.equal(calc.fallback, true);
  assert.equal(calc.usedExact, false);
  // verifySettlement 已逐人重建净额并检查整数分、零和与原始笔数上界。
  const rawCount = calc.transfers.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(rawCount, 20, '21 位全部向车头付款，启发式原始笔数 20');
});

test('真实 calculateRelay 状态：原始 k>上限但剥离后 R≤上限，fallback=false、usedExact=true 且笔数等于独立参考最优', () => {
  // 小队伍（真实状态夹具 1）：k=8 > 上限5，P=2，R=4 ≤ 5。
  const small = verifySettlement(PEEL_EXACT_STATE);
  assert.equal(small.nonzeroCount, 8);
  assert.equal(small.exactLimit, 5);
  assert.equal(small.peeledPairs, 2);
  assert.equal(small.reducedCount, 4);
  assert.equal(small.fallback, false);
  assert.equal(small.usedExact, true);
  const smallCents = small.rows.map(r => r.settleDeltaCents);
  assert.deepEqual(smallCents, [5550, -1850, -1850, 1850, -1850, 1850, -1850, -1850]);
  const smallRaw = small.transfers.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(smallRaw, 5);
  assert.equal(smallRaw, referenceMinRawTransfers(smallCents), '原始 8 人完整参考 DP 为 5 笔');

  // 默认上限 20 的大队伍（真实状态夹具 3）：k=21 > 20，P=4，R=13 ≤ 20。
  const big = verifySettlement(PEEL_BIG_EXACT_STATE);
  assert.equal(big.nonzeroCount, 21);
  assert.equal(big.exactLimit, 20);
  assert.equal(big.peeledPairs, 4);
  assert.equal(big.reducedCount, 13);
  assert.equal(big.fallback, false);
  assert.equal(big.usedExact, true);
  const bigCents = big.rows.map(r => r.settleDeltaCents);
  const bigShape = referencePeelShape(bigCents);
  assert.equal(bigShape.pairs, 4);
  assert.equal(bigShape.remainingCents.length, 13);
  const bigRaw = big.transfers.reduce((s, t) => s + t.fromList.length, 0);
  const bigExpected = bigShape.pairs + referenceMinRawTransfers(bigShape.remainingCents);
  assert.equal(bigRaw, bigExpected, '原始 21 人超过默认上限仍经剥离后精确达到最优');
  assert.equal(bigRaw, 16);
});

test('真实 calculateRelay 状态：剥离后仍回退（P>0,R>上限），字段准确、整数分平衡、净额正确且可复现', () => {
  const calc = verifySettlement(PEEL_FALLBACK_STATE);
  assert.equal(calc.nonzeroCount, 9);
  assert.equal(calc.exactLimit, 5);
  assert.equal(calc.peeledPairs, 1);
  assert.equal(calc.reducedCount, 7);
  assert.equal(calc.fallback, true);
  assert.equal(calc.usedExact, false);
  assert.deepEqual(
    calc.rows.map(r => r.settleDeltaCents),
    [1000, 1000, 1000, 1000, 1000, 1000, 1000, -6000, -1000]
  );
  const rawCount = calc.transfers.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(rawCount, 7);
  setPageState(PEEL_FALLBACK_STATE);
  const again = plain(api.calculateRelay().transfers);
  assert.deepEqual(plain(calc.transfers), again, '相同输入重复调用结果应完全一致');
});

test('分享文案：回退时在转账列表前标注启发式近似且不出现“最简”，精确与 k=0 不追加说明', () => {
  for (const shareStyle of ['brief', 'detail']) {
    setPageState({
      members: NOTES_MEMBERS,
      sponsorIndex: 4,
      prices: DEFAULT_PRICES,
      shareStyle,
      exactSettleLimit: 5
    });
    const fbCalc = api.calculateRelay();
    assert.equal(fbCalc.fallback, true);
    const fbText = api.buildShareText(fbCalc);
    assert.equal(fbCalc.peeledPairs, 0);
    assert.equal(fbCalc.reducedCount, 12);
    const algorithmLine = '转账算法：剩余非零差额 12 位超过精确求解上限 5 位，以下为图论启发式近似方案（随机顺序贪心 + 相反数配对，能结清，不保证最少笔数）。';
    assert.ok(fbText.includes(algorithmLine), `${shareStyle}: 应含完整算法回退说明`);
    assert.ok(!fbText.includes('已先精确剥离'), `${shareStyle}: P=0 时省略剥离说明`);
    assert.ok(fbText.includes('启发式近似'));
    assert.ok(fbText.includes('随机顺序贪心'));
    assert.ok(fbText.includes('相反数配对'));
    assert.ok(fbText.includes('不保证最少笔数'));
    assert.ok(!fbText.includes('最简'), `${shareStyle}: 回退文案不得出现“最简”承诺`);
    assert.ok(fbText.includes('结束平摊（平均每人3.17元，按分取整）：'));
    assert.ok(fbText.includes('- 杰克、提比 -> 转给 薇薇 3.17 元'));
    const transferListStart = fbText.indexOf('- 杰克、提比 -> 转给 薇薇');
    const algorithmAt = fbText.indexOf(algorithmLine);
    assert.ok(algorithmAt >= 0 && algorithmAt < transferListStart, '算法说明应位于转账列表之前');
  }

  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    shareStyle: 'brief',
    exactSettleLimit: 20
  });
  const exactCalc = api.calculateRelay();
  assert.equal(exactCalc.fallback, false);
  const exactText = api.buildShareText(exactCalc);
  assert.ok(!exactText.includes('转账算法：'), '精确求解不追加算法说明');
  assert.ok(!exactText.includes('启发式近似'));
  assert.ok(!exactText.includes('随机顺序贪心'));
  assert.ok(!exactText.includes('相反数配对'));
  assert.ok(!exactText.includes('不保证最少'));
  assert.ok(!exactText.includes('最简'));
  assert.ok(exactText.includes('结束平摊（平均每人3.17元，按分取整）：'));

  setPageState({
    members: [
      { name: '甲', tier: 'normal' },
      { name: '乙', tier: 'normal' },
      { name: '丙', tier: 'normal' }
    ],
    sponsorIndex: 1,
    prices: ZERO_EXTRA_PRICES,
    shareStyle: 'brief',
    exactSettleLimit: 5
  });
  const zeroText = api.buildShareText(api.calculateRelay());
  assert.ok(!zeroText.includes('转账算法：'));
  assert.ok(!zeroText.includes('启发式近似'));
  assert.ok(!zeroText.includes('随机顺序贪心'));
});

test('分享文案口径：剥离后仍回退写明 P/R/L 且位于转账前；剥离后精确与 R=0 不追加回退说明', () => {
  for (const shareStyle of ['brief', 'detail']) {
    setPageState({ ...PEEL_FALLBACK_STATE, shareStyle });
    const calc = api.calculateRelay();
    assert.equal(calc.fallback, true);
    assert.equal(calc.nonzeroCount, 9);
    assert.equal(calc.peeledPairs, 1);
    assert.equal(calc.reducedCount, 7);
    assert.equal(calc.exactLimit, 5);
    const text = api.buildShareText(calc);
    const algorithmLine = '转账算法：先精确剥离 1 对相反数；剩余非零差额 7 位超过精确求解上限 5 位，以下为图论启发式近似方案（随机顺序贪心 + 相反数配对，能结清，不保证最少笔数）。';
    assert.ok(text.includes(algorithmLine), `${shareStyle}: 回退文案应含剥离对数、剩余人数与上限`);
    assert.ok(!text.includes('最简'), `${shareStyle}: 回退文案不得出现“最简”`);
    assert.ok(text.includes('启发式近似'));
    assert.ok(text.includes('不保证最少笔数'));
    const transferListStart = text.indexOf('- ');
    const algorithmAt = text.indexOf(algorithmLine);
    assert.ok(transferListStart > 0 && algorithmAt >= 0 && algorithmAt < transferListStart, '算法说明应位于转账列表之前');
  }

  for (const fixture of [PEEL_EXACT_STATE, PEEL_BIG_EXACT_STATE]) {
    setPageState({ ...fixture, shareStyle: 'brief' });
    const calc = api.calculateRelay();
    assert.equal(calc.fallback, false);
    assert.ok(calc.peeledPairs > 0);
    const text = api.buildShareText(calc);
    assert.ok(!text.includes('转账算法：'), '剥离后精确分支不追加回退算法说明');
    assert.ok(!text.includes('已先精确剥离'), '分享文案不为精确分支追加剥离说明');
    assert.ok(!text.includes('启发式近似'));
    assert.ok(!text.includes('最简'));
    assert.ok(text.includes('结束平摊'));
  }

  // 全部成对（R=0）的精确状态：同样不追加回退说明。
  setPageState({
    members: [{ name: '甲', tier: 'deluxe' }, { name: '乙', tier: 'deluxe' }],
    sponsorIndex: 0,
    prices: { ...DEFAULT_PRICES, deluxeSingle: 50, deluxeDual: 100, deluxeRelay: 70 },
    shareStyle: 'brief',
    exactSettleLimit: 5
  });
  const allPaired = api.calculateRelay();
  assert.equal(allPaired.peeledPairs, 1);
  assert.equal(allPaired.reducedCount, 0);
  assert.equal(allPaired.fallback, false);
  const allPairedText = api.buildShareText(allPaired);
  assert.ok(!allPairedText.includes('转账算法：'));
  assert.ok(!allPairedText.includes('已先精确剥离'));
  assert.ok(!allPairedText.includes('启发式近似'));
  assert.ok(!allPairedText.includes('最简'));
});

test('localStorage：旧状态缺字段回退 20，非法/越界/字符串/NaN 回退 20，合法 5/13/20 保留并随保存写回', () => {
  const base = {
    mode: 'settle',
    shareStyle: 'detail',
    prices: { ...DEFAULT_PRICES },
    sponsorIndex: 0,
    branchAnchorIndex: -1,
    members: [{ name: '甲', tier: 'deluxe' }, { name: '乙', tier: 'normal' }]
  };
  function loadFrom(obj) {
    let stored = JSON.stringify(obj);
    const writes = [];
    const storage = {
      getItem(key) { return key === 'star_valley_pass_public_calc_v6' || key === 'star_valley_pass_public_calc_v4' ? stored : null; },
      setItem(key, value) { stored = value; writes.push({ key, value }); }
    };
    const ctx = vm.createContext({ localStorage: storage, console });
    new vm.Script(instrumented, { filename: 'index.html#storage-test' }).runInContext(ctx);
    return { api: ctx[EXPORTS_KEY], writes };
  }

  const old = loadFrom(base);
  assert.equal(old.api.getState().exactSettleLimit, 20, '旧存储无此字段应回退默认 20');
  assert.equal(old.api.getState().members.length, 2, '旧存储其余字段保持读取');
  assert.equal(old.api.getState().shareStyle, 'detail');
  assert.equal(old.writes.length, 0, '仅加载不应写回存储');

  for (const bad of [0, 4, 21, -1, 5.5, '13', '5', 'abc', true, null]) {
    const { api: pageApi } = loadFrom({ ...base, exactSettleLimit: bad });
    assert.equal(pageApi.getState().exactSettleLimit, 20, `非法上限 ${JSON.stringify(bad)} 应回退 20`);
  }
  // JSON 无法表示 NaN（序列化为 null），同时直接验证规范化函数对 NaN/Infinity/字符串的处理。
  const nanClone = JSON.parse(JSON.stringify({ ...base, exactSettleLimit: NaN }));
  assert.equal(loadFrom(nanClone).api.getState().exactSettleLimit, 20);
  assert.equal(api.normalizeExactSettleLimit(NaN), 20);
  assert.equal(api.normalizeExactSettleLimit(Infinity), 20);
  assert.equal(api.normalizeExactSettleLimit(undefined), 20);
  assert.equal(api.normalizeExactSettleLimit('13'), 20);

  for (const good of [5, 13, 20]) {
    const { api: pageApi } = loadFrom({ ...base, exactSettleLimit: good });
    assert.equal(pageApi.getState().exactSettleLimit, good, `合法上限 ${good} 应保留`);
    assert.equal(pageApi.normalizeExactSettleLimit(good), good);
  }

  assert.equal(api.cloneSample().exactSettleLimit, 20, '无存储时示例状态默认 20');

  const page = loadFrom(base);
  page.api.setState({ ...page.api.getState(), exactSettleLimit: 13 });
  page.api.saveState();
  assert.equal(page.writes.length, 1);
  assert.equal(page.writes[0].key, 'star_valley_pass_public_calc_v6', '存储 key 不变');
  assert.equal(JSON.parse(page.writes[0].value).exactSettleLimit, 13, '保存时自动写入 exactSettleLimit');
});

test('结算区提示（DOM 桩）：fallback 切换标题/显示提示，恢复精确与空队伍时复位隐藏', () => {
  const el = id => documentStub.getElementById(id);

  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 5
  });
  const fbCalc = api.calculateRelay();
  assert.equal(fbCalc.fallback, true);
  api.renderSummaryHero(fbCalc);
  assert.equal(el('transferBox').style.display, 'block');
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束转账（启发式近似，不保证最少笔数）'));
  assert.ok(!el('transferBoxTitle').innerHTML.includes('最简'));
  assert.ok(!el('transferBoxTitle').innerHTML.includes('贪心近似'));
  assert.equal(el('transferBoxTitle').classList.contains('fallback'), true);
  assert.equal(el('solverNotice').style.display, 'block');
  assert.equal(el('solverNotice').classList.contains('info'), false, '回退提示保持警示态，不带 info 类');
  assert.ok(el('solverNotice').innerHTML.includes('原始有 <strong>12</strong> 位成员存在非零差额'));
  assert.ok(!el('solverNotice').innerHTML.includes('已先精确剥离'), 'P=0 时省略剥离说明');
  assert.ok(el('solverNotice').innerHTML.includes('剩余 <strong>12</strong> 位非零差额超过精确求解上限 <strong>5</strong> 位'));
  assert.ok(el('solverNotice').innerHTML.includes('已自动切换为<strong>图论启发式近似</strong>'));
  assert.ok(el('solverNotice').innerHTML.includes('随机顺序贪心 + 先配相反数对再随机贪心，取笔数较少者'));
  assert.ok(el('solverNotice').innerHTML.includes('账目仍按整数分结清'));
  assert.ok(el('solverNotice').innerHTML.includes('不保证最少笔数'));
  assert.ok(el('solverNotice').innerHTML.includes('严格最少请把剥离后的剩余非零差额降到 5 位以内（可在「设置」中调整上限）'));
  assert.ok(!el('solverNotice').innerHTML.includes('贪心近似算法'));
  assert.ok(el('transferList').innerHTML.includes('transfer-line'));

  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 20
  });
  const exactCalc = api.calculateRelay();
  assert.equal(exactCalc.fallback, false);
  api.renderSummaryHero(exactCalc);
  assert.equal(el('transferBox').style.display, 'block');
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束最简转账（照着转就好）'));
  assert.equal(el('transferBoxTitle').classList.contains('fallback'), false);
  assert.equal(el('solverNotice').style.display, 'none');
  assert.equal(el('solverNotice').innerHTML, '');
  assert.equal(el('solverNotice').classList.contains('info'), false);

  // 先渲染一次回退状态，再清空，确认早返回分支确实复位。
  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 5
  });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('solverNotice').style.display, 'block');
  setPageState({ members: [], exactSettleLimit: 5 });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('transferBox').style.display, 'none');
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束最简转账（照着转就好）'));
  assert.equal(el('transferBoxTitle').classList.contains('fallback'), false);
  assert.equal(el('solverNotice').style.display, 'none');
  assert.equal(el('solverNotice').innerHTML, '');
  assert.equal(el('solverNotice').classList.contains('info'), false);

  // 单人无转账：同样隐藏并复位。
  setPageState({
    members: [{ name: '独行', tier: 'deluxe' }],
    sponsorIndex: 0,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 5
  });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('transferBox').style.display, 'none');
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束最简转账（照着转就好）'));
  assert.equal(el('solverNotice').style.display, 'none');
  assert.equal(el('solverNotice').innerHTML, '');
  assert.equal(el('solverNotice').classList.contains('info'), false);
});

test('结算区提示（DOM 桩）：剥离后精确显示 info 信息态且标题仍“最简”，剥离后回退与 P=0 复位/清理 info 类', () => {
  const el = id => documentStub.getElementById(id);

  // 精确且剥离（P=2,R=4）：info 态，标题保持“最简”。
  setPageState({ ...PEEL_EXACT_STATE, shareStyle: 'brief' });
  const exactPeeled = api.calculateRelay();
  assert.equal(exactPeeled.fallback, false);
  assert.equal(exactPeeled.peeledPairs, 2);
  assert.equal(exactPeeled.reducedCount, 4);
  api.renderSummaryHero(exactPeeled);
  assert.equal(el('transferBox').style.display, 'block');
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束最简转账（照着转就好）'));
  assert.equal(el('transferBoxTitle').classList.contains('fallback'), false);
  assert.equal(el('solverNotice').style.display, 'block');
  assert.equal(el('solverNotice').classList.contains('info'), true);
  assert.ok(el('solverNotice').innerHTML.includes('已先精确剥离 <strong>2</strong> 对相反数（每对 1 笔，共 2 笔），剩余 <strong>4</strong> 位用精确子集 DP 求最少转账笔数。'));
  assert.ok(!el('solverNotice').innerHTML.includes('启发式'));
  assert.ok(!el('solverNotice').innerHTML.includes('不保证'));
  assert.ok(el('transferList').innerHTML.includes('transfer-line'));

  // 精确且全部成对（P=1,R=0）：info 态，说明其余成员均已成对结清。
  setPageState({
    members: [{ name: '甲', tier: 'deluxe' }, { name: '乙', tier: 'deluxe' }],
    sponsorIndex: 0,
    prices: { ...DEFAULT_PRICES, deluxeSingle: 50, deluxeDual: 100, deluxeRelay: 70 },
    shareStyle: 'brief',
    exactSettleLimit: 5
  });
  const allPaired = api.calculateRelay();
  assert.equal(allPaired.peeledPairs, 1);
  assert.equal(allPaired.reducedCount, 0);
  assert.equal(allPaired.fallback, false);
  assert.equal(allPaired.usedExact, true);
  api.renderSummaryHero(allPaired);
  assert.equal(el('transferBox').style.display, 'block');
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束最简转账（照着转就好）'));
  assert.equal(el('solverNotice').style.display, 'block');
  assert.equal(el('solverNotice').classList.contains('info'), true);
  assert.equal(
    el('solverNotice').innerHTML,
    '已先精确剥离 <strong>1</strong> 对相反数（每对 1 笔，共 1 笔），其余成员均已成对结清。'
  );

  // 剥离后仍回退（P=1,R=7>5）：警示态，无 info 类，同时写出原始 k、P、R、L。
  setPageState({ ...PEEL_FALLBACK_STATE, shareStyle: 'brief' });
  const fbPeeled = api.calculateRelay();
  assert.equal(fbPeeled.fallback, true);
  assert.equal(fbPeeled.nonzeroCount, 9);
  api.renderSummaryHero(fbPeeled);
  assert.ok(el('transferBoxTitle').innerHTML.includes('结束转账（启发式近似，不保证最少笔数）'));
  assert.ok(!el('transferBoxTitle').innerHTML.includes('最简'));
  assert.equal(el('transferBoxTitle').classList.contains('fallback'), true);
  assert.equal(el('solverNotice').style.display, 'block');
  assert.equal(el('solverNotice').classList.contains('info'), false, '从 info 态切到回退必须移除 info 类');
  assert.ok(el('solverNotice').innerHTML.includes('原始有 <strong>9</strong> 位成员存在非零差额；已先精确剥离 <strong>1</strong> 对相反数（每对 1 笔，共 1 笔）；剩余 <strong>7</strong> 位非零差额超过精确求解上限 <strong>5</strong> 位'));
  assert.ok(el('solverNotice').innerHTML.includes('因此已自动切换为<strong>图论启发式近似</strong>'));
  assert.ok(el('solverNotice').innerHTML.includes('随机顺序贪心 + 先配相反数对再随机贪心，取笔数较少者'));
  assert.ok(el('solverNotice').innerHTML.includes('账目仍按整数分结清'));
  assert.ok(el('solverNotice').innerHTML.includes('不保证最少笔数'));
  assert.ok(el('solverNotice').innerHTML.includes('可能比真正最少多几笔'));
  assert.ok(el('solverNotice').innerHTML.includes('严格最少请把剥离后的剩余非零差额降到 5 位以内（可在「设置」中调整上限）'));
  assert.ok(el('transferList').innerHTML.includes('transfer-line'));

  // 精确 P=0（NOTES12 默认上限20）：隐藏并清理 info/文本。
  setPageState({
    members: NOTES_MEMBERS,
    sponsorIndex: 4,
    prices: DEFAULT_PRICES,
    shareStyle: 'brief',
    exactSettleLimit: 20
  });
  const exactNoPeel = api.calculateRelay();
  assert.equal(exactNoPeel.peeledPairs, 0);
  assert.equal(exactNoPeel.fallback, false);
  api.renderSummaryHero(exactNoPeel);
  assert.equal(el('solverNotice').style.display, 'none');
  assert.equal(el('solverNotice').innerHTML, '');
  assert.equal(el('solverNotice').classList.contains('info'), false);

  // 先渲染 info 态，再空队伍：早返回隐藏并清理 info 类与文本。
  setPageState({ ...PEEL_EXACT_STATE, shareStyle: 'brief' });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('solverNotice').classList.contains('info'), true);
  setPageState({ members: [], exactSettleLimit: 5 });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('transferBox').style.display, 'none');
  assert.equal(el('solverNotice').style.display, 'none');
  assert.equal(el('solverNotice').innerHTML, '');
  assert.equal(el('solverNotice').classList.contains('info'), false);

  // 先渲染 info 态，再单人无转账：同样隐藏并清理 info 类与文本。
  setPageState({ ...PEEL_EXACT_STATE, shareStyle: 'brief' });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('solverNotice').classList.contains('info'), true);
  setPageState({
    members: [{ name: '独行', tier: 'deluxe' }],
    sponsorIndex: 0,
    prices: DEFAULT_PRICES,
    exactSettleLimit: 5
  });
  api.renderSummaryHero(api.calculateRelay());
  assert.equal(el('transferBox').style.display, 'none');
  assert.equal(el('solverNotice').style.display, 'none');
  assert.equal(el('solverNotice').innerHTML, '');
  assert.equal(el('solverNotice').classList.contains('info'), false);
});

test('静态结构：设置输入、提示容器与文案锚点齐全，仍为单段内联脚本且无外部脚本依赖', () => {
  assert.ok(html.includes('id="cfgExactSettleLimit"'));
  assert.ok(/<input type="number" id="cfgExactSettleLimit" min="5" max="20" step="1" aria-describedby="cfgExactSettleLimitHint cfgExactSettleLimitError">/.test(html));
  assert.ok(html.includes('精确求解上限（剥离相反数对后的剩余非零人数）'));
  assert.ok(html.includes('可设 5–20 的整数，默认 20；本网页上限最高 20（高于 20 的精确求解请用离线 GPU 求解器）。先精确剥离 +c/−c 相反数对（每对 1 笔），再按剩余非零差额人数判断：剩余 ≤ 上限用精确子集 DP 求最少笔数；剩余 > 上限才改用图论启发式近似（随机顺序贪心 + 相反数配对，取各候选里笔数较少者；能结清但不保证最少笔数；上限越高越慢）。'));
  const hintEl = html.match(/<small class="field-hint" id="cfgExactSettleLimitHint">([\s\S]*?)<\/small>/);
  assert.ok(hintEl, '上限输入应带可定位的 field-hint');
  assert.ok(hintEl[1].includes('5–20'), 'hint 写明可设 5–20 的整数');
  assert.ok(hintEl[1].includes('默认 20'));
  assert.ok(hintEl[1].includes('最高 20'));
  assert.ok(hintEl[1].includes('离线 GPU 求解器'));
  assert.ok(hintEl[1].includes('先精确剥离 +c/−c 相反数对（每对 1 笔）'));
  assert.ok(hintEl[1].includes('不保证最少笔数；上限越高越慢'));
  // 弹窗内错误容器、样式与描述关联。
  assert.ok(html.includes('<small id="cfgExactSettleLimitError" class="field-error" style="display:none;" role="alert"></small>'));
  assert.ok(
    html.indexOf('id="cfgExactSettleLimitError"') > html.indexOf('id="cfgExactSettleLimitHint"'),
    '错误容器应位于 .field-hint 之后'
  );
  assert.ok(/\.field-error\s*\{[^}]*color:\s*var\(--coral\)/.test(html), '.field-error 使用页面红色变量');
  assert.ok(/\.field-error\s*\{[^}]*font-size:\s*12px/.test(html), '.field-error 字号约 12px');
  assert.ok(html.includes('function isValidExactSettleLimit(value)'));
  assert.ok(html.includes('下方可同时调整结算的精确求解上限（按剥离相反数对后的剩余非零人数判断）。'));
  assert.ok(html.includes('<div id="solverNotice" class="solver-notice" style="display:none;"></div>'));
  assert.ok(html.includes('id="transferBoxTitle"'));
  assert.ok(html.includes('.transfer-box-title.fallback'));
  assert.ok(html.includes('.solver-notice'));
  assert.ok(html.includes('.solver-notice.info'));
  assert.ok(html.includes('自定义单价与结算设置'));
  assert.ok(html.includes('单价 / 设置'));
  assert.ok(html.includes('>恢复默认<'));
  assert.ok(html.includes('结束转账（启发式近似，不保证最少笔数）'));
  assert.ok(html.includes('已自动切换为<strong>图论启发式近似</strong>'));
  assert.ok(html.includes('随机顺序贪心 + 先配相反数对再随机贪心，取笔数较少者'));
  assert.ok(html.includes('原始有 <strong>'));
  assert.ok(html.includes('位成员存在非零差额；'));
  assert.ok(html.includes('已先精确剥离 <strong>'));
  assert.ok(html.includes('对相反数（每对 1 笔，共 '));
  assert.ok(html.includes('位非零差额超过精确求解上限 <strong>'));
  assert.ok(html.includes('剩余 <strong>'));
  assert.ok(html.includes('位用精确子集 DP 求最少转账笔数。'));
  assert.ok(html.includes('其余成员均已成对结清。'));
  assert.ok(html.includes('转账算法：${peeledPart}剩余非零差额'));
  assert.ok(html.includes('先精确剥离 ${calc.peeledPairs} 对相反数；'));
  assert.ok(html.includes('以下为图论启发式近似方案（随机顺序贪心 + 相反数配对，能结清，不保证最少笔数）。'));
  assert.ok(!html.includes('贪心近似'), '页面旧文案“贪心近似”应全部替换为启发式表述');
  assert.ok(!/Math\.random\s*\(/.test(extracted), '页面脚本不得引入 Math.random');
  assert.ok(html.includes('function peelOppositePairs(items)'));
  assert.ok(html.includes("id=\"priceModal\""));
  assert.equal(scriptMatches.length, 1, '仍然只有一段内联脚本');
  assert.ok(!/<script[^>]+src=/i.test(html), '不引入外部脚本依赖');
  assert.ok(!/\p{Extended_Pictographic}/u.test(html.replace(/<i class="fa[^"]*"><\/i>/g, '')), '页面不新增 emoji');
  // README 的结算说明与页面口径同步。
  assert.ok(readme.includes('图论启发式近似（随机顺序贪心 + 相反数配对，取各候选里笔数较少者）'));
  assert.ok(readme.includes('不保证最少笔数'));
  assert.ok(readme.includes('先精确剥离全部'));
  assert.ok(readme.includes('不破坏最优性'));
  assert.ok(readme.includes('再按剥离后剩余非零差额人数判断'));
  assert.ok(readme.includes('并非所有大队伍都能精确'));
  assert.ok(readme.includes('可设 5–20 的整数，默认 20，网页最高 20'));
  assert.ok(readme.includes('越界输入会提示且不保存'));
  assert.ok(readme.includes('离线 GPU 求解器'));
  assert.ok(!readme.includes('贪心近似'));
});

test('k=21 剥离 3 对后剩 15 位：上限 12 回退启发式仍 13 笔 < 行序基线 14；默认 20 走精确同为 13 笔', () => {
  const specs = [
    { name: 'A', cents: 300 },
    { name: 'B', cents: 200 },
    { name: 'C', cents: -200 },
    { name: 'D', cents: -300 },
    { name: 'E', cents: 100 },
    { name: 'F', cents: -100 }
  ];
  for (let g = 0; g < 5; g++) {
    specs.push(
      { name: `G${g}P500`, cents: 500 },
      { name: `G${g}P700`, cents: 700 },
      { name: `G${g}N1200`, cents: -1200 }
    );
  }
  assert.equal(specs.length, 21);
  const rows = specs.map(s => ({ name: s.name, settleDeltaCents: s.cents, settleDelta: s.cents / 100 }));
  const centsList = specs.map(s => s.cents);

  // 独立参考：行序双指针基线 = 前 6 人 4 笔 + 后 15 人每组 (+500,+700,-1200) 2 笔 × 5 = 14 笔。
  const baselineRaw = referenceRowOrderRawCount(centsList);
  assert.equal(baselineRaw, 14, '行序基线原始笔数应为 14');

  // 前 6 人先剥离 3 对（300/200/100），剩余 15 人无相反数对，R=15。
  const peeledRef = referencePeelShape(centsList);
  assert.equal(peeledRef.pairs, 3);
  assert.equal(peeledRef.remainingCents.length, 15);
  // 独立参考：剥离 3 对 + 剩余 15 人独立 DP（五组 (+500,+700,-1200) 各 2 笔）= 13 笔。
  assert.equal(peeledRef.pairs + referenceMinRawTransfers(peeledRef.remainingCents), 13);

  // 上限 12 < R=15：回退启发式，前面剥离 3 对 + 剩余 15 人随机贪心找到 5 组各 2 笔 = 13 笔。
  const first = plain(api.computeOptimalTransfers(rows, 12));
  const second = plain(api.computeOptimalTransfers(rows, 12));
  const rawCount = first.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(rawCount, 13, `k=21 上限 12 回退实际应得到 13 笔，实际 ${rawCount}`);
  assert.ok(rawCount <= 13 && rawCount < baselineRaw, '回退原始笔数应 ≤13 且严格优于行序基线 14 笔');
  assert.deepEqual(second, first, '相同输入重复调用结果应完全一致');

  // 默认/显式上限 20 ≥ R=15：对剩余 15 人走精确 DP，总笔数同为最优 13 笔。
  const exactFirst = plain(api.computeOptimalTransfers(rows, 20));
  const exactSecond = plain(api.computeOptimalTransfers(rows, 20));
  const exactRawCount = exactFirst.reduce((s, t) => s + t.fromList.length, 0);
  assert.equal(exactRawCount, 13, `k=21 剥离后精确应得到最优 13 笔，实际 ${exactRawCount}`);
  assert.deepEqual(exactSecond, exactFirst, '精确分支重复调用结果应完全一致');

  for (const result of [first, exactFirst]) {
    const net = new Map(specs.map(s => [s.name, 0]));
    for (const t of result) {
      for (const from of t.fromList) net.set(from, net.get(from) + t.cents);
      net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
    }
    for (const s of specs) assert.equal(net.get(s.name), s.cents, `${s.name} 净额应保持正确`);
  }
});

test('回退不劣于基线且确定：20 组 k=21..30 固定种子随机零和余额，原始笔数 ≤ 行序基线，净额正确', () => {
  const rng = makeRng(0x5a17c0de);
  for (let g = 0; g < 20; g++) {
    const k = 21 + (g % 10);
    const centsList = randomZeroSumCents(rng, k);
    const names = centsList.map((_, i) => `随${g}_${i + 1}`);
    const rows = centsList.map((cents, i) => ({
      name: names[i],
      settleDeltaCents: cents,
      settleDelta: cents / 100
    }));
    const baselineRaw = referenceRowOrderRawCount(centsList);
    const first = plain(api.computeOptimalTransfers(rows, 20));
    const second = plain(api.computeOptimalTransfers(rows, 20));
    const rawCount = first.reduce((s, t) => s + t.fromList.length, 0);
    assert.ok(
      rawCount <= baselineRaw,
      `第 ${g + 1} 组（k=${k}）：启发式原始笔数 ${rawCount} 应 ≤ 行序基线 ${baselineRaw}`
    );
    assert.equal(JSON.stringify(first), JSON.stringify(second), `第 ${g + 1} 组（k=${k}）：两次调用结果应一致`);
    const net = new Map(names.map(name => [name, 0]));
    for (const t of first) {
      assert.ok(Number.isInteger(t.cents) && t.cents > 0, '转账金额应为正整数分');
      assert.ok(net.has(t.to), `未知收款人 ${t.to}`);
      for (const from of t.fromList) {
        assert.ok(net.has(from), `未知付款人 ${from}`);
        net.set(from, net.get(from) + t.cents);
      }
      net.set(t.to, net.get(t.to) - t.cents * t.fromList.length);
    }
    for (let i = 0; i < k; i++) {
      assert.equal(net.get(names[i]), centsList[i], `第 ${g + 1} 组 ${names[i]} 净额应保持正确`);
    }
    stats.heuristicRandomGroups += 1;
    if (rawCount < baselineRaw) stats.heuristicRandomImproved += 1;
  }
  assert.equal(stats.heuristicRandomGroups, 20, '应检查 20 组随机零和余额');
});

test('回退结果独立校验：真实 21 人结算经 verifySettlement 复核零和/净额/整数分，不劣于独立行序基线且可复现', () => {
  const members = Array.from({ length: 21 }, (_, i) => ({ name: `复核${i + 1}`, tier: 'deluxe' }));
  const calc = verifySettlement({ members, sponsorIndex: 0, prices: DEFAULT_PRICES, exactSettleLimit: 20 });
  assert.equal(calc.nonzeroCount, 21);
  assert.equal(calc.peeledPairs, 0, '21 人全豪华余额只有 -2667 与 +133/+134，无相反数对');
  assert.equal(calc.reducedCount, 21);
  assert.equal(calc.fallback, true);
  assert.equal(calc.usedExact, false);
  const centsList = calc.rows.map(r => r.settleDeltaCents);
  assert.equal(centsList.reduce((s, c) => s + c, 0), 0, '回退结果 Σ差额应为 0');
  const baselineRaw = referenceRowOrderRawCount(centsList);
  const rawCount = calc.transfers.reduce((s, t) => s + t.fromList.length, 0);
  assert.ok(rawCount >= 1 && rawCount <= baselineRaw, `回退原始笔数 ${rawCount} 应在 1..基线 ${baselineRaw}`);
  setPageState({ members, sponsorIndex: 0, prices: DEFAULT_PRICES, exactSettleLimit: 20 });
  const again = plain(api.calculateRelay().transfers);
  assert.deepEqual(plain(calc.transfers), again, '相同输入的启发式转账方案应可复现');
});

test('精确上限校验函数：5–20 整数合法；越界、非整数、空、NaN、非数字类型均不合法；normalize 仍只做旧值回退', () => {
  assert.equal(api.MIN_EXACT_SETTLE_LIMIT, 5);
  assert.equal(api.MAX_EXACT_SETTLE_LIMIT, 20);
  assert.equal(api.DEFAULT_EXACT_SETTLE_LIMIT, 20);
  for (const good of [5, 6, 13, 19, 20]) {
    assert.equal(api.isValidExactSettleLimit(good), true, `合法上限 ${good}`);
    assert.equal(api.normalizeExactSettleLimit(good), good);
  }
  for (const bad of [4, 21, 30, 5.5, 20.5, '', ' ', '5', '13', '30', true, null, undefined, NaN, Infinity, -Infinity, 0, -5]) {
    assert.equal(api.isValidExactSettleLimit(bad), false, `非法上限 ${String(bad)} 应判不合法`);
    assert.equal(api.normalizeExactSettleLimit(bad), 20, `旧存储容错：${String(bad)} 仍规范化为 20`);
  }
});

test('savePriceModal 行为：上限 30 明确拒绝（不改状态与价格、不关弹窗、错误/aria-invalid/聚焦、无成功 toast）；改 20 保存生效并清错', () => {
  const h = createPriceModalHarness();
  const initialPrices = { ...DEFAULT_PRICES, deluxeSingle: 111, normalSingle: 61, upgradeAndSendDeluxe: 99 };
  h.api.setState({
    ...h.api.cloneSample(),
    mode: 'settle',
    prices: { ...initialPrices },
    exactSettleLimit: 13
  });
  h.api.openPriceModal();

  const input = h.el('cfgExactSettleLimit');
  const errorEl = h.el('cfgExactSettleLimitError');
  const modal = h.el('priceModal');
  const toast = h.el('toast');

  assert.equal(modal.classList.contains('open'), true, 'openPriceModal 应打开弹窗');
  assert.equal(input.value, '13', '打开弹窗应填入当前合法上限');
  assert.equal(errorEl.style.display, 'none', '打开弹窗应清除旧错误显示');
  assert.equal(errorEl.textContent, '');
  assert.equal(input.hasAttribute('aria-invalid'), false);

  // 同时改动一个价格输入：验证上限非法时不会把价格部分保存。
  h.el('cfgNormalSingle').value = '999';
  input.value = '30';
  h.api.savePriceModal();

  const afterReject = plain(h.api.getState());
  assert.equal(afterReject.exactSettleLimit, 13, '越界 30 不得修改 exactSettleLimit，也不得静默回退 20');
  assert.deepEqual(afterReject.prices, initialPrices, '上限非法时 prices 必须原样保留，不发生部分保存');
  assert.equal(afterReject.prices.normalSingle, 61);
  assert.equal(modal.classList.contains('open'), true, '校验失败不得关闭弹窗');
  assert.equal(errorEl.style.display, 'block', '错误容器应显示');
  assert.ok(errorEl.textContent.includes('最高'), '文案说明最高上限');
  assert.ok(errorEl.textContent.includes('20'), '文案写明上限 20');
  assert.ok(errorEl.textContent.includes('30'), '文案显示实际输入的 30');
  assert.ok(errorEl.textContent.includes('未保存'), '文案说明未保存');
  assert.ok(errorEl.textContent.includes('离线 GPU 求解器'), '文案给出更高人数的离线 GPU 求解器出路');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.equal(input.hasAttribute('aria-invalid'), true);
  assert.equal(input.focused, true, '校验失败后焦点回到上限输入框');
  assert.equal(h.writes.length, 0, '非法输入不得写入 localStorage');
  assert.equal(toast.textContent, '', '非法输入不得弹出成功 toast');
  assert.equal(toast.classList.contains('show'), false);
  assert.equal(h.el('heroRuleBar').innerHTML, '', '非法输入不得调用 render');

  // 改成合法值 20 后保存：先前一并填写的价格在此刻才随生效值保存。
  input.value = '20';
  h.api.savePriceModal();
  const afterSave = plain(h.api.getState());
  assert.equal(afterSave.exactSettleLimit, 20, '合法 20 应生效');
  assert.equal(afterSave.prices.normalSingle, 999, '合法保存时单价修改一并生效');
  assert.equal(modal.classList.contains('open'), false, '保存成功后应关闭弹窗');
  assert.equal(errorEl.style.display, 'none', '保存成功后错误隐藏');
  assert.equal(errorEl.textContent, '', '保存成功后错误文本清除');
  assert.equal(input.hasAttribute('aria-invalid'), false, '保存成功后 aria-invalid 清除');
  assert.equal(toast.textContent, '设置已更新：精确求解上限 20 人', '成功 toast 显示实际生效值 20');
  assert.equal(toast.classList.contains('show'), true);
  assert.equal(h.writes.length, 1, '合法保存应写入一次 localStorage');
  assert.equal(h.writes[0].key, 'star_valley_pass_public_calc_v6');
  const stored = JSON.parse(h.writes[0].value);
  assert.equal(stored.exactSettleLimit, 20);
  assert.equal(stored.prices.normalSingle, 999);
  assert.ok(h.el('heroRuleBar').innerHTML.includes('单人 999'), '保存后 render 已按新价格重新渲染');
});

test('savePriceModal 行为：4/空/21/5.5/非数字同样拒绝且不部分保存；合法 5 生效；open/close/reset 清理错误并回到合法值', () => {
  const h = createPriceModalHarness();
  const initialPrices = { ...DEFAULT_PRICES };
  h.api.setState({
    ...h.api.cloneSample(),
    mode: 'settle',
    prices: { ...initialPrices },
    exactSettleLimit: 13
  });
  const input = h.el('cfgExactSettleLimit');
  const errorEl = h.el('cfgExactSettleLimitError');
  const modal = h.el('priceModal');
  const toast = h.el('toast');
  const genericError = '请输入 5–20 的整数（默认 20）。';

  for (const bad of ['4', '', '21', '5.5', 'abc', ' ']) {
    h.api.openPriceModal();
    assert.equal(input.value, '13', `重新打开弹窗应填入当前合法值 13（待测输入 ${JSON.stringify(bad)}）`);
    assert.equal(errorEl.style.display, 'none');
    assert.equal(errorEl.textContent, '');
    assert.equal(input.hasAttribute('aria-invalid'), false);

    h.el('cfgDeluxeSingle').value = '888';
    input.value = bad;
    const beforeState = JSON.stringify(h.api.getState());
    const writesBefore = h.writes.length;
    const toastBefore = toast.textContent;
    const toastShownBefore = toast.classList.contains('show');

    h.api.savePriceModal();

    assert.equal(JSON.stringify(h.api.getState()), beforeState, `输入 ${JSON.stringify(bad)} 后 state 应完全不变`);
    const after = plain(h.api.getState());
    assert.equal(after.exactSettleLimit, 13);
    assert.equal(after.prices.deluxeSingle, initialPrices.deluxeSingle, '价格输入 888 不得被部分保存');
    assert.equal(modal.classList.contains('open'), true, `输入 ${JSON.stringify(bad)} 不得关闭弹窗`);
    assert.equal(errorEl.style.display, 'block', `输入 ${JSON.stringify(bad)} 应显示错误`);
    if (bad === '21') {
      assert.ok(errorEl.textContent.includes('最高'));
      assert.ok(errorEl.textContent.includes('21'));
      assert.ok(errorEl.textContent.includes('离线 GPU 求解器'));
    } else {
      assert.equal(errorEl.textContent, genericError, `输入 ${JSON.stringify(bad)} 应提示 5–20 整数`);
    }
    assert.equal(input.hasAttribute('aria-invalid'), true);
    assert.equal(h.writes.length, writesBefore, `输入 ${JSON.stringify(bad)} 不得写存储`);
    assert.equal(toast.textContent, toastBefore, `输入 ${JSON.stringify(bad)} 不得弹新 toast`);
    assert.equal(toast.classList.contains('show'), toastShownBefore);
    assert.ok(!toast.textContent.includes('设置已更新') || toastBefore.includes('设置已更新'));
    assert.equal(h.el('heroRuleBar').innerHTML, '', `输入 ${JSON.stringify(bad)} 不得 render`);
  }

  // 合法值 5 生效，且此时才把价格与上限一起保存。
  h.api.openPriceModal();
  h.el('cfgNormalSingle').value = '222';
  input.value = '5';
  const writesBeforeValid = h.writes.length;
  h.api.savePriceModal();
  let state = plain(h.api.getState());
  assert.equal(state.exactSettleLimit, 5);
  assert.equal(state.prices.normalSingle, 222);
  assert.equal(modal.classList.contains('open'), false);
  assert.equal(errorEl.style.display, 'none');
  assert.equal(errorEl.textContent, '');
  assert.equal(input.hasAttribute('aria-invalid'), false);
  assert.equal(toast.textContent, '设置已更新：精确求解上限 5 人');
  assert.equal(toast.classList.contains('show'), true);
  assert.equal(h.writes.length, writesBeforeValid + 1);
  assert.equal(JSON.parse(h.writes[h.writes.length - 1].value).exactSettleLimit, 5);

  // 出错后关闭弹窗：错误与 aria-invalid 清除，再次打开仍填当前合法值 5。
  h.api.openPriceModal();
  input.value = '30';
  h.api.savePriceModal();
  assert.equal(errorEl.style.display, 'block');
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  h.api.closePriceModal();
  assert.equal(modal.classList.contains('open'), false);
  assert.equal(errorEl.style.display, 'none', 'closePriceModal 应清除错误显示');
  assert.equal(errorEl.textContent, '');
  assert.equal(input.hasAttribute('aria-invalid'), false, 'closePriceModal 应清除 aria-invalid');
  assert.equal(plain(h.api.getState()).exactSettleLimit, 5, '被拒绝的 30 仍不得改动状态');

  h.api.openPriceModal();
  assert.equal(input.value, '5', '再次打开填当前合法值 5，而不是被拒绝的 30');
  assert.equal(errorEl.style.display, 'none');
  assert.equal(errorEl.textContent, '');
  assert.equal(input.hasAttribute('aria-invalid'), false);
  input.value = '30';
  h.api.savePriceModal();
  assert.equal(errorEl.style.display, 'block');

  // 出错后恢复默认：仍回到 normal 20，错误清除，关闭后重开填 20。
  const writesBeforeReset = h.writes.length;
  h.api.resetDefaultPrices();
  state = plain(h.api.getState());
  assert.deepEqual(state.prices, initialPrices, '恢复默认单价');
  assert.equal(state.exactSettleLimit, 20, '恢复默认后上限为 20');
  assert.equal(modal.classList.contains('open'), false);
  assert.equal(errorEl.style.display, 'none', 'resetDefaultPrices 应清除错误显示');
  assert.equal(errorEl.textContent, '');
  assert.equal(input.hasAttribute('aria-invalid'), false, 'resetDefaultPrices 应清除 aria-invalid');
  assert.equal(toast.textContent, '已恢复默认单价与结算设置');
  assert.equal(toast.classList.contains('show'), true);
  assert.equal(h.writes.length, writesBeforeReset + 1);
  assert.equal(JSON.parse(h.writes[h.writes.length - 1].value).exactSettleLimit, 20);

  h.api.openPriceModal();
  assert.equal(input.value, '20', '恢复默认后重开弹窗填 20');
  assert.equal(h.el('cfgNormalSingle').value, '68');
  assert.equal(errorEl.style.display, 'none');
  assert.equal(errorEl.textContent, '');
  assert.equal(input.hasAttribute('aria-invalid'), false);
  h.api.closePriceModal();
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
  console.log(`- fallback solver states: ${stats.fallbackStates}`);
  console.log(`- states with peeled opposite pairs: ${stats.peeledStates} (exact after peeling: ${stats.exactViaPeelingStates}; fallback after peeling: ${stats.fallbackPeeledStates})`);
  console.log(`- heuristic random groups: ${stats.heuristicRandomGroups} (strictly better than row-order baseline: ${stats.heuristicRandomImproved})`);
  console.log(`- k distribution: ${kSummary}`);
  console.log(`- elapsed: ${elapsedMs} ms`);
}
