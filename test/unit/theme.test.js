// テーマの仕組み（D21）：theme-boot.js の選び方と、styles.css が「見た目の値は変数」の約束を守っているかを確かめる。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const BOOT = read('js/theme-boot.js');
const CSS = read('css/styles.css');

/** theme-boot.js を、偽の window の中で動かす */
function boot({ saved, dark = false, lsThrows = false, mmThrows = false } = {}) {
  const attrs = {};
  const store = saved === undefined ? {} : { 'deadline-tracker-theme': saved };
  const win = {
    document: { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } },
    localStorage: {
      getItem: (k) => { if (lsThrows) throw new Error('denied'); return k in store ? store[k] : null; },
      setItem: (k, v) => { if (lsThrows) throw new Error('denied'); store[k] = String(v); },
    },
    matchMedia: () => { if (mmThrows) throw new Error('no mm'); return { matches: dark }; },
  };
  vm.runInNewContext(BOOT, win);
  return { win, attrs, store };
}

test('テーマ: まだ選んでいない端末は、端末がダークなら墨、それ以外は抹茶', () => {
  assert.equal(boot({ dark: true }).attrs['data-theme'], 'dark');
  assert.equal(boot({ dark: false }).attrs['data-theme'], 'matcha');
});

test('テーマ: 選んだテーマは保存され、次回は端末の設定より優先する', () => {
  const b = boot({ dark: true });
  assert.equal(b.win.saveTheme('stone'), true);
  assert.equal(b.store['deadline-tracker-theme'], 'stone');
  assert.equal(boot({ saved: 'stone', dark: true }).attrs['data-theme'], 'stone');
  assert.equal(boot({ saved: 'matcha', dark: true }).attrs['data-theme'], 'matcha');
});

test('テーマ: 旧設定の値や知らない値が保存されていても既定で開く。3つ以外は保存しない', () => {
  for (const v of ['light', 'auto', '', 'x']) {
    assert.equal(boot({ saved: v, dark: false }).attrs['data-theme'], 'matcha', v);
    assert.equal(boot({ saved: v, dark: true }).attrs['data-theme'], 'dark', v);
  }
  const b = boot();
  assert.equal(b.win.saveTheme('light'), false);
  assert.deepEqual(b.store, {});
});

test('テーマ: localStorage や matchMedia が使えない環境でも、例外を出さずに既定で開く', () => {
  assert.equal(boot({ lsThrows: true, dark: true }).attrs['data-theme'], 'dark');
  assert.equal(boot({ lsThrows: true }).attrs['data-theme'], 'matcha');
  assert.equal(boot({ mmThrows: true }).attrs['data-theme'], 'matcha');
  const b = boot({ lsThrows: true });
  assert.equal(b.win.saveTheme('stone'), false);
  assert.equal(b.win.readSavedTheme(), null);
});

/* ---- styles.css ---- */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const css = stripComments(CSS);
const split = css.indexOf('*{box-sizing');
const head = css.slice(0, split);
const components = css.slice(split);

/** セレクタに完全一致するブロックの中身（先頭のブロック群から探す） */
function block(selector) {
  const i = head.indexOf(`${selector}{`);
  assert.ok(i >= 0, `${selector} のブロックがある`);
  return head.slice(i + selector.length + 1, head.indexOf('\n}', i));
}
const declared = (b) => Object.fromEntries([...b.matchAll(/(--[a-z0-9-]+):([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const THEME_BLOCKS = {
  matcha: declared(block(':root, html[data-theme="matcha"]')),
  stone: declared(block('html[data-theme="stone"]')),
  dark: declared(block('html[data-theme="dark"]')),
};

test('styles.css: 部品の CSS に、色コードと px の文字サイズを書かない', () => {
  assert.deepEqual(components.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) || [], []);
  assert.deepEqual(components.match(/font-size:\s*[\d.]+px/g) || [], []);
});

test('styles.css: 残り日数タイルは単位を折らず、3桁数字と超過印を欄に合わせる', () => {
  assert.match(components, /\.left \.u\{[^}]*white-space:\s*nowrap/);
  assert.match(components, /\.left \.n\.long\{font-size:var\(--font-size-4xl\)\}/);
  const mobileBlocks = [...components.matchAll(/@media \(max-width:420px\)\{[^]*?\n\}/g)];
  assert.ok(mobileBlocks.length);
  const mobile = mobileBlocks.map((m) => m[0]).join('\n');
  assert.match(mobile, /\.left \.n\.long\{font-size:var\(--font-size-3xl\)\}/);
  const enemy = [...components.matchAll(/body\[data-view="over"\] \.card\.over:not\(\.done\) \.left::before\{([^}]*)\}/g)]
    .map((m) => m[1]).find((body) => /letter-spacing:/.test(body));
  assert.ok(enemy);
  assert.ok(parseFloat(/letter-spacing:([\d.]+)em/.exec(enemy)[1]) <= 0.06);
  const baseEnemyIndex = components.indexOf('body[data-view="over"] .card.over:not(.done) .left::before{content:"⚠ ENEMY"');
  const mobileEnemyIndex = components.indexOf('body[data-view="over"] .card.over:not(.done) .left::before{content:"ENEMY"');
  const mobileMediaIndex = components.indexOf('@media (max-width:420px){', baseEnemyIndex);
  const mobileBlockEnd = components.indexOf('\n}', mobileMediaIndex);
  const overMobileBlock = components.slice(mobileMediaIndex, mobileBlockEnd + 2);
  assert.ok(baseEnemyIndex >= 0 && mobileMediaIndex > baseEnemyIndex);
  assert.ok(mobileEnemyIndex > mobileMediaIndex && mobileEnemyIndex < mobileBlockEnd);
  assert.ok(overMobileBlock.includes('html.techo body[data-view="over"] .card.over:not(.done) .left::before{content:"⚠ 超過"}'));
});

test('styles.css: カード・週・日表示・注記に太い左線を戻さず、期限切れの停止指定をタイルに適用する', () => {
  assert.deepEqual(components.match(/border-left(?:-width)?:\s*(?:[2-9]|\d{2,})(?:\.\d+)?px/g) || [], []);
  assert.doesNotMatch(components, /border-width:\s*(?:\d+(?:\.\d+)?px\s+){3}(?:[2-9]|\d{2,})(?:\.\d+)?px/);
  assert.doesNotMatch(components, /box-shadow:\s*inset\s+-?(?:[2-9]|\d{2,})(?:\.\d+)?px\s+0/);
  for (const selector of ['.card', '.dv-band', '.dv-ev', '.wday', '.memo', '.ai-info', '.stale-note', '.quick-help']) {
    const re = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\{([^}]*)\\}`);
    const match = re.exec(components);
    assert.ok(match, `${selector} の定義がある`);
    assert.doesNotMatch(match[1], /border-left(?:-[a-z]+)?\s*:/, `${selector} に左線がない`);
  }
  const pulse = /@keyframes over-pulse\{(?:[^{}]*\{[^{}]*\})+\}/.exec(components);
  assert.ok(pulse);
  assert.doesNotMatch(pulse[0], /border-left-color/);
  assert.match(components, /\.no-motion[^{}]*\.card\.over:not\(\.done\) \.left/);
  assert.match(components, /@media \(prefers-reduced-motion:reduce\)\{[^}]*\.card\.over:not\(\.done\) \.left/);
});

test('styles.css: 3つのテーマのブロックが、同じ名前の色・影の変数をすべて定義している', () => {
  const names = Object.keys(THEME_BLOCKS.matcha);
  assert.ok(names.length > 30, '変数の数');
  for (const [t, vars] of Object.entries(THEME_BLOCKS)) {
    assert.deepEqual(names.filter((n) => !(n in vars)), [], `${t} に無い変数`);
    assert.deepEqual(Object.keys(vars).filter((n) => !names.includes(n)), [], `${t} だけにある変数`);
  }
});

test('styles.css: 部品が参照している変数は、すべて定義されている（部品の中の局所の変数と、app.js が data-st で渡す変数を除く）', () => {
  const defined = new Set([...css.matchAll(/(?:^|[;{\s])(--[a-z0-9-]+):/g)].map((m) => m[1]));
  const LOCAL = new Set(['--cc', '--d', '--from', '--to', '--x', '--y', '--hh', '--wrap']);
  const used = new Set([...components.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
  assert.deepEqual([...used].filter((v) => !defined.has(v) && !LOCAL.has(v)), []);
});

/* ---- 配色の比（WCAG） ---- */
function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const mixSrgb = (a, b, amountA) => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * amountA + parseInt(b.slice(i, i + 2), 16) * (1 - amountA)).toString(16).padStart(2, '0')).join('')}`;

test('styles.css: どのテーマも、文字・状態色・バッジ・ボタンが WCAG AA（本文 4.5 以上・枠とフォーカス 3 以上）を満たす', () => {
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const body = v['--color-background-body'];
    const surf = v['--color-background-surface'];
    const check = (fg, bg, min, what) => assert.ok(ratio(v[fg], v[bg]) >= min, `${t}: ${what} ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)}`);
    for (const f of ['text-primary', 'text-secondary', 'text-tertiary', 'danger', 'warning', 'info', 'routine']) {
      check(`--color-${f}`, '--color-background-body', 4.5, 'ページ');
      check(`--color-${f}`, '--color-background-surface', 4.5, 'カード');
    }
    check('--color-border-strong', '--color-background-surface', 3, '入力欄の枠');
    check('--color-focus', '--color-background-body', 3, 'フォーカス');
    check('--color-on-accent', '--color-accent', 4.5, '主ボタン');
    check('--color-on-danger', '--color-danger', 4.5, '赤い地');
    check('--color-on-mark', '--color-mark', 4.5, '蛍光ペン');
    for (const s of ['overdue', 'today', 'soon', 'later']) check(`--color-status-${s}-text`, `--color-status-${s}-bg`, 4.5, 'バッジ');
    for (const s of ['overdue', 'today', 'soon', 'later']) check('--color-text-tertiary', `--color-status-${s}-bg`, 4.5, '残り日数の単位');
    assert.doesNotMatch(components, /[^{}]*\.left \.n[^{}]*\{[^}]*color:\s*var\(--color-(?:danger|warning|info)\)/);
    const routineTile = mixSrgb(v['--color-routine'], surf, 0.12);
    assert.ok(ratio(v['--color-text-tertiary'], routineTile) >= 4.5, `${t}: 定期タイルの単位`);
    assert.ok(ratio(v['--color-routine'], routineTile) >= 4.5, `${t}: 定期タイルの定期色`);
    const pulseMid = mixSrgb(v['--color-danger'], v['--color-status-overdue-bg'], 0.18);
    assert.ok(ratio(v['--color-status-overdue-text'], pulseMid) >= 4.5, `${t}: 脈動中間色`);
    check('--color-text-secondary', '--color-background-muted', 4.5, 'メモ');
    for (const c of ['--color-text-tertiary', '--color-danger']) check(c, '--color-background-muted', 4.5, 'AI 情報');
    assert.ok(body && surf);
  }
});

test('styles.css: ボタンのホバーの動きは、ホバーできる端末（hover:hover と pointer:fine）の中だけにあり、transform を使わない', () => {
  const at = css.indexOf('@media (hover:hover) and (pointer:fine){');
  assert.ok(at >= 0, 'ホバーの端末だけのメディアがある');
  const block = css.slice(at, css.indexOf('\n}', at));
  for (const sel of ['.btn:hover', '.chip:hover', '.fab:hover', '.gear:hover', '.nav:hover', '.tab:hover', '.act.main:hover']) assert.ok(block.includes(sel), sel);
  assert.ok(!/animation:btn-hop/.test(css.slice(0, at)), 'メディアの外でホバーの動きを付けない');
  const kf = /@keyframes btn-hop\{([^}]*\}){3}\}/.exec(css);
  assert.ok(kf && !kf[0].includes('transform'), '.fab の位置決め（transform）を上書きしない');
});

/* ---- 日数タイル（D24）：サイズをそろえ、印紙風の装飾を付ける ---- */
/** 部品側（components）から、セレクタに完全一致する最初のブロックの中身を取る */
const compBlock = (selector) => {
  const re = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`);
  const m = re.exec(components);
  assert.ok(m, `${selector} のブロックがある`);
  return m[1];
};

test('styles.css: 日数タイルは幅と最小の高さを変数でそろえ、420px 以下では小さくする', () => {
  const card = compBlock('.card');
  assert.match(card, /grid-template-columns:\s*var\(--tile-w\) 1fr/);
  assert.match(card, /--tile-w:70px/);
  assert.match(card, /--tile-h:88px/);
  assert.match(components, /\.card\{--tile-w:60px;--tile-h:82px;/);
  assert.doesNotMatch(components, /54px 1fr/);
  assert.match(components, /\.left\{padding:6px 5px\}/);
});

test('styles.css: 日数タイルの箱は固定の幅・最小の高さ・角丸・内側の枠と破線を持つ', () => {
  const tile = compBlock('.left');
  assert.match(tile, /width:var\(--tile-w\)/);
  assert.match(tile, /min-height:var\(--tile-h\)/);
  assert.match(tile, /border-radius:var\(--radius-container\)/);
  assert.match(tile, /box-shadow:inset 0 0 0 1px color-mix\(in srgb,var\(--tile-ink\) 40%,transparent\)/);
  assert.match(tile, /outline:1px dashed color-mix\(in srgb,var\(--tile-ink\) 45%,transparent\)/);
  assert.match(tile, /outline-offset:-4px/);
  assert.match(components, /\.left \.u\{[^}]*line-height:1\.4/);
});

test('styles.css: 日数タイルの状態ごとに --tile-ink（枠の色）が決まり、完了は墨色の枠になる', () => {
  const ink = (sel) => {
    const re = new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`);
    const m = re.exec(components);
    assert.ok(m, `${sel} の定義がある`);
    return m[1];
  };
  assert.match(ink('.card.over .left,.card.today .left'), /--tile-ink:var\(--color-status-overdue-text\)/);
  assert.match(ink('.card.soon .left'), /--tile-ink:var\(--color-status-today-text\)/);
  assert.match(ink('.card.near .left'), /--tile-ink:var\(--color-status-soon-text\)/);
  assert.match(ink('.card.routine:not(.over):not(.today) .left'),/--tile-ink:var\(--color-routine\)/);
  assert.match(ink('.card.done .left'), /--tile-ink:var\(--color-text-tertiary\)/);
  assert.match(components, /(?:^|\n)\.left\{\s*--tile-ink:var\(--color-status-later-text\)/);
});
