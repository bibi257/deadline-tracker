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

test('テーマ: まだ選んでいない端末は、端末がダークなら墨、それ以外は柿', () => {
  assert.equal(boot({ dark: true }).attrs['data-theme'], 'dark');
  assert.equal(boot({ dark: false }).attrs['data-theme'], 'kaki');
});

test('テーマ: 選んだテーマは保存され、次回は端末の設定より優先する', () => {
  const b = boot({ dark: false });
  assert.equal(b.win.saveTheme('dark'), true);
  assert.equal(b.store['deadline-tracker-theme'], 'dark');
  assert.equal(boot({ saved: 'dark', dark: false }).attrs['data-theme'], 'dark');
  assert.equal(boot({ saved: 'kaki', dark: true }).attrs['data-theme'], 'kaki');
});

test('テーマ: 旧設定の値や知らない値（抹茶・石を含む）が保存されていても既定で開く。2つ以外は保存しない', () => {
  for (const v of ['light', 'auto', '', 'x', 'matcha', 'stone']) {
    assert.equal(boot({ saved: v, dark: false }).attrs['data-theme'], 'kaki', v);
    assert.equal(boot({ saved: v, dark: true }).attrs['data-theme'], 'dark', v);
  }
  const b = boot();
  assert.equal(b.win.saveTheme('light'), false);
  assert.equal(b.win.saveTheme('matcha'), false);
  assert.deepEqual(b.store, {});
});

test('テーマ: localStorage や matchMedia が使えない環境でも、例外を出さずに既定で開く', () => {
  assert.equal(boot({ lsThrows: true, dark: true }).attrs['data-theme'], 'dark');
  assert.equal(boot({ lsThrows: true }).attrs['data-theme'], 'kaki');
  assert.equal(boot({ mmThrows: true }).attrs['data-theme'], 'kaki');
  const b = boot({ lsThrows: true });
  assert.equal(b.win.saveTheme('kaki'), false);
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
  kaki: declared(block(':root, html[data-theme="kaki"]')),
  dark: declared(block('html[data-theme="dark"]')),
};

test('styles.css: 旧テーマ（抹茶・石）の名前を、画面の属性にも css にも残さない', () => {
  assert.doesNotMatch(head, /data-theme="(?:matcha|stone)"/);
  assert.doesNotMatch(BOOT, /matcha|stone/);
});

test('styles.css: 部品の CSS に、色コードと px の文字サイズを書かない', () => {
  assert.deepEqual(components.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) || [], []);
  assert.deepEqual(components.match(/font-size:\s*[\d.]+px/g) || [], []);
});

test('styles.css: 残り日数タイルは、カードの左端いっぱいの列で、単位を折らず、3桁の数字を欄に収める', () => {
  assert.match(components, /\.left \.u\{[^}]*white-space:\s*nowrap/);
  // 数字は 15px（--font-size-xl）の1段。3桁でも欄に収まるよう、画面の幅で大きさを変えない（一覧の文字は 15px と 13px の2段）
  assert.match(compBlock('.left .n'), /font-size:var\(--font-size-xl\)/);
  const mobile = [...components.matchAll(/@media \(max-width:420px\)\{[^]*?\n\}/g)].map((m) => m[0]).join('\n');
  assert.doesNotMatch(mobile, /\.left \.n/);
  assert.doesNotMatch(components, /ENEMY/);
  assert.doesNotMatch(components, /⚠/);
});

test('styles.css: カード・週・日表示・注記に太い左線を戻さず、期限切れの停止指定をタイルに適用する', () => {
  assert.deepEqual(components.match(/border-left(?:-width)?:\s*(?:[2-9]|\d{2,})(?:\.\d+)?px/g) || [], []);
  assert.doesNotMatch(components, /border-width:\s*(?:\d+(?:\.\d+)?px\s+){3}(?:[2-9]|\d{2,})(?:\.\d+)?px/);
  assert.doesNotMatch(components, /box-shadow:\s*inset\s+-?(?:[2-9]|\d{2,})(?:\.\d+)?px\s+0/);
  for (const selector of ['.card', '.dv-band', '.dv-ev', '.wday', '.memo', '.ai-info', '.stale-note']) {
    const re = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\{([^}]*)\\}`);
    const match = re.exec(components);
    assert.ok(match, `${selector} の定義がある`);
    assert.doesNotMatch(match[1], /border-left(?:-[a-z]+)?\s*:/, `${selector} に左線がない`);
  }
  // 超過の脈動は外した（超過は赤い文字だけ）。脈動の規則も、その止め方も残さない
  assert.doesNotMatch(components, /over-pulse/);
  assert.doesNotMatch(components, /\.card\.over:not\(\.done\) \.left/);
});

test('styles.css: 2つのテーマのブロックが、同じ名前の色・影の変数をすべて定義している', () => {
  const names = Object.keys(THEME_BLOCKS.kaki);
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
    check('--color-border-strong', '--color-background-muted', 3, '沈み面の上の枠');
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
    check('--color-danger', '--color-status-overdue-bg', 4.5, '超過面の危険色');
    check('--color-text-secondary', '--color-background-muted', 4.5, 'メモ');
    for (const c of ['--color-text-tertiary', '--color-danger']) check(c, '--color-background-muted', 4.5, 'AI 情報');
    assert.ok(body && surf);
  }
});

test('styles.css: 2つのテーマで、選択・今日・通知の帯の文字が WCAG AA を満たす', () => {
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const check = (fg, bg, min, what) => assert.ok(ratio(v[fg], v[bg]) >= min, `${t}: ${what} ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)}`);
    check('--color-accent-ink', '--color-background-body', 4.5, '今日の印');
    check('--color-accent-ink', '--color-background-surface', 4.5, '今日の印');
    check('--color-accent-ink', '--color-accent-soft', 4.5, '選んだ文字');
    check('--color-text-tertiary', '--color-accent-soft', 4.5, '選んだチップの件数');
    check('--color-band-text', '--color-band-bg', 4.5, '通知の帯');
    check('--color-band-sub', '--color-band-bg', 4.5, '通知の帯の補足');
    check('--color-band-mark', '--color-band-bg', 3, '通知の帯の印');
  }
});

test('styles.css: 主要ボタンの動きはホバー端末だけで、reduced-motion では止まる', () => {
  const at = css.indexOf('@media (hover:hover) and (pointer:fine){');
  assert.ok(at >= 0, 'ホバーの端末だけのメディアがある');
  const block = css.slice(at, css.indexOf('\n}', at));
  for (const sel of ['.btn:hover', '.chip:hover', '.fab:hover', '.gear:hover', '.nav:hover', '.tab:hover', '.act.main:hover', '.rec-do:hover', '.msel-btn:hover', '.mdate-btn:hover']) assert.ok(block.includes(sel), sel);
  assert.match(block, /translate:0 -1px/);
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)\{[^}]*transition:none!important/);
  assert.match(css, /:active\{scale:\.97\}/);
});

/* ---- 日数タイル（D24）：サイズをそろえ、印紙風の装飾を付ける ---- */
/** 部品側（components）から、セレクタに完全一致する最初のブロックの中身を取る */
const compBlock = (selector) => {
  const re = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`);
  const m = re.exec(components);
  assert.ok(m, `${selector} のブロックがある`);
  return m[1];
};
// テープ（::before）を傾けたとき、端が上下にずれる量（px）＝ (テープの幅/2)·sin(角度)。
// tapeWidth はテープの幅（px）、rules はテープの CSS ブロック（1つ以上）。角度はその中の rotate の絶対値の最大
const tapeTiltShift = (tapeWidth, ...rules) => {
  const degs = rules.flatMap((r) => [...r.matchAll(/rotate\((-?[\d.]+)deg\)/g)].map((m) => Math.abs(Number(m[1]))));
  assert.ok(degs.length > 0, 'テープのブロックに rotate(…deg) がある（傾きのずれを計算できない）');
  return (tapeWidth / 2) * Math.sin((Math.max(...degs) * Math.PI) / 180);
};

test('styles.css: 予定カードは日付半券・ミシン目・本文・完了操作の4列', () => {
  const card = compBlock('.card');
  assert.match(card, /grid-template-columns:60px 12px minmax\(0,1fr\) 48px/);
  assert.match(card, /--tile-w:60px/);
  assert.match(card, /min-height:80px/);
  const tile = compBlock('.left');
  assert.match(tile, /width:var\(--tile-w\)/);
  assert.match(tile, /background:var\(--color-background-muted\)/);
  assert.match(components, /\.perforation\{[^}]*radial-gradient/);
  assert.match(components, /\.left \.u\{[^}]*line-height:1\.4/);
});

test('半券: 半券の列は60px、残りの単位は1語で折らず、日付・曜日を出さない。墨紺青の券は不透明な面と影', () => {
  assert.match(components, /grid-template-columns:60px 12px minmax\(0,1fr\) 48px/);
  assert.match(components, /\.left \.u\{[^}]*white-space:nowrap/);
  const view = read('js/app-view.js');
  assert.match(view, /stub-pre/);
  assert.match(view, /同じ日/);
  assert.doesNotMatch(view, /stub-month|DOW\[d\.getDay\(\)\]\+'曜/);
  assert.doesNotMatch(view, /r\.n\+" "\+r\.u\+\(r\.w\?/);
  assert.match(components, /\.card\.stale \.left\{background-image:repeating-linear-gradient/);
  assert.match(components, /html\[data-theme="dark"\] \.card\{background:var\(--color-card-bg\);box-shadow:var\(--shadow-sticky\)/);
  assert.match(components, /\.dv-ev\.soon\{border-color:var\(--color-status-soon-text\);background:var\(--color-status-soon-bg\)\}/);
});

test('styles.css: 半券の着色は超過（赤）と今日（橙）だけ、それ以外は無彩色。操作ボタンは44pxを保つ', () => {
  assert.match(components, /\.card\.over \.left\{[^}]*background:var\(--color-status-overdue-bg\)/);
  assert.match(components, /\.card\.today \.left\{[^}]*background:var\(--color-status-today-bg\)/);
  assert.match(compBlock('.left'), /background:var\(--color-background-muted\)/);
  assert.doesNotMatch(compBlock('.left'), /--card-col/);
  assert.doesNotMatch(components, /\.card\.(?:soon|near|far) \.left\{/);
  assert.match(compBlock('.card .done-btn'), /width:var\(--target-min\);height:var\(--target-min\)/);
  assert.match(components, /\.acts \.more-btn\{[^}]*min-width:44px;min-height:44px/);
});

test('styles.css: 影（--shadow-rec）は今日の一手の主役の欄（.picks.has-rec）だけに付く', () => {
  const blocks = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[2].includes('var(--shadow-rec)'))
    .map((m) => m[1].trim());
  assert.deepEqual(blocks, ['.picks.has-rec']);
});

test('今日の一手: 空のときは案内つきの見出し1行を保つ', () => {
  const list = read('js/app-list.js');
  assert.match(list, /\(slim\?'<small class="pk-hint pk-hint-inline">カードの「…」から選ぶ<\/small>':''\)/);
  assert.match(list, /if\(slim\) return el/);
});

test('styles.css: 通知の帯（.toast）は画面の上に出る。top を持ち、下の位置（bottom）を持たない', () => {
  const toast = compBlock('.toast');
  assert.match(toast, /(?:^|[;{\s])top:0/);
  assert.doesNotMatch(toast, /(?:^|[;{\s])bottom:/);
});

test('styles.css: 主ボタンの面（--color-accent）は、主ボタン・登録・今日の一手の完了ボタンだけに使う', () => {
  const blocks = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => /var\(--color-accent\)(?![\w-])/.test(m[2]))
    .map((m) => m[1].trim());
  assert.ok(blocks.length > 0);
  for (const sel of blocks) assert.match(sel, /^(?:\.fab|\.btn\.fill|\.rec-do|\.chip\[aria-pressed="true"\])/, sel);
});

test('styles.css: タブはPC幅・スマホ幅ともに浮きバー＋縦並びで、選択中は面と文字色で示す', () => {
  const mobile = [...components.matchAll(/@media \(max-width:720px\)\{[^]*?\n\}/g)].map((m) => m[0]).join('\n');
  const sel = /\.tab\[aria-selected="true"\]\{([^}]*)\}/.exec(mobile);
  assert.ok(sel, '720px 以下に選んだタブの規則がある');
  assert.match(sel[1], /background:var\(--color-accent-soft\)/);
  assert.match(sel[1], /color:var\(--color-accent-ink\)/);
  const desktop = /@media \(min-width:721px\)\{([^]*?)\n\}/.exec(components);
  assert.ok(desktop, '721px 以上にタブバーの規則がある');
  const dtabs = /header \.tabs\{([^}]*)\}/.exec(desktop[1]);
  assert.ok(dtabs, '721px 以上に header .tabs の規則がある');
  assert.match(dtabs[1], /background:var\(--color-dock-bg\)/);
  assert.match(dtabs[1], /box-shadow:var\(--shadow-gear\)/);
  const dtab = /header \.tab\{([^}]*)\}/.exec(desktop[1]);
  assert.ok(dtab, '721px 以上に header .tab の規則がある');
  assert.match(dtab[1], /flex-direction:column/);
  const dsel = /header \.tab\[aria-selected="true"\]\{([^}]*)\}/.exec(desktop[1]);
  assert.ok(dsel, '721px 以上に選んだタブの規則がある');
  assert.match(dsel[1], /background:var\(--color-accent-soft\)/);
  assert.match(dsel[1], /color:var\(--color-accent-ink\)/);
});

test('styles.css: 選んだチップは変数で示し、今日の一手・モバイルドックは立体面変数を使う', () => {
  const chip = compBlock('.chip[aria-pressed="true"]');
  assert.match(chip, /background:var\(--color-chip-sel-bg\)/);
  assert.match(chip, /color:var\(--color-accent-ink\)/);
  assert.match(components, /html\[data-theme="dark"\] \.chip\[aria-pressed="true"\]\{background:transparent/);
  assert.match(compBlock('.picks.has-rec'), /background:var\(--color-hero-bg\)/);
  const mobile = [...components.matchAll(/@media \(max-width:720px\)\{[^]*?\n\}/g)].map((m) => m[0]).join('\n');
  assert.match(mobile, /\.tabs\{[^}]*background:var\(--color-dock-bg\)/);
  assert.match(components, /\.filters \.chip,\.rem-row \.chip\{min-height:var\(--target-min\)\}/);
  assert.match(components, /\.sum-cells\{grid-column:1\/-1;display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(read('js/app-list.js'), /cell\(t\.due\.length[\s\S]*?cell\(t\.over\.length/);
});

test('styles.css: 隠れている通知の帯は visibility:hidden でボタンにも触れない。切り替えは visibility も滑らかに', () => {
  const toast = compBlock('.toast');
  assert.match(toast, /visibility:\s*hidden/);
  assert.match(toast, /transition:[^;]*visibility/);
  assert.match(compBlock('.toast.on'), /visibility:\s*visible/);
});

test('styles.css: 白い帯（通知・読み込み中）の中のフォーカス枠と、オフラインの星の赤は、帯の上で届く色', () => {
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    assert.ok(ratio(v['--color-band-focus'], v['--color-band-bg']) >= 3, `${t}: 帯のフォーカス枠`);
    assert.ok(ratio(v['--color-band-danger'], v['--color-band-bg']) >= 4.5, `${t}: 帯の赤`);
  }
  assert.match(compBlock('.toast'), /--color-focus:\s*var\(--color-band-focus\)/);
  assert.match(compBlock('.srvbar'), /--color-focus:\s*var\(--color-band-focus\)/);
  assert.match(compBlock('.srvbar.srv-off::before'), /background:\s*var\(--color-band-danger\)/);
});

test('styles.css: 今日のマスは混み具合の地を付けない（柿では薄いオレンジの文字が地の上で AA を割るため）', () => {
  assert.match(compBlock('.day.is-today:not(.sel)'), /background:\s*var\(--color-background-surface\)/);
  assert.ok(components.indexOf('.day.is-today:not(.sel){') > components.indexOf('.day.load3,'), '混み具合の地より後に書く');
  assert.doesNotMatch(components, /\.day\.is-today[^{}]*\.load\d[^{}]*\{[^}]*background/);
});

test('styles.css: チップの列は1行に並び、横にスクロールする（touch-action は pan-x）', () => {
  const f = compBlock('.filters');
  assert.match(f, /flex-wrap:\s*nowrap/);
  assert.match(f, /touch-action:\s*pan-x/);
  assert.match(f, /overflow-x:\s*auto/);
});

test('styles.css: 注意の印（超過ではないもの）は赤を使わず、太字の文字で示す', () => {
  const warn = ['.lg-warn', '.wk.warn', '.ai-conf.low', '.lv-streak.warn', '.lv-streak.warn .lv-cells i.today', '.lv-todo', '.hs-btn:hover'];
  const blocks = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
  for (const sel of warn) {
    const hits = blocks.filter(([s]) => s === sel);
    assert.ok(hits.length > 0, `${sel} の定義がある`);
    for (const [, body] of hits) assert.doesNotMatch(body, /var\(--color-danger\)/, sel);
  }
});

/* ---- 書体（memo-style）：手書き風の書体は、自分が書いた言葉だけに使う ---- */
test('styles.css: 手書き風の書体（--font-family-hand）を、数字・日付・時刻の部品に使わない', () => {
  const hand = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[2].includes('var(--font-family-hand)'))
    .map((m) => m[1].trim());
  assert.ok(hand.length > 0, '手書き風の書体を使う規則がある');
  const NUMERIC = /\.num|\.left \.n|\.day \.d|\.count|input\[type=date\]|input\[type=time\]|\.dv-ev/;
  assert.deepEqual(hand.filter((s) => NUMERIC.test(s)), []);
});

test('styles.css: 部品の CSS に書体名の直書き（font-family:"…"）を書かない（書体は変数経由）', () => {
  assert.doesNotMatch(components, /font-family:\s*["']/);
});

test('書体: 自作プルダウンの値と一覧は、どの場所でも本文の書体（数字・アプリの言葉は手書きにしない）', () => {
  assert.match(compBlock('.msel-val'), /font-family:\s*var\(--font-family-body\)/);
  assert.match(compBlock('.msel-opt'), /font-family:\s*var\(--font-family-body\)/);
  const hand = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => /\.msel/.test(m[1]) && m[2].includes('var(--font-family-hand)'));
  assert.deepEqual(hand.map((m) => m[1].trim()), []);
});

test('部品: .rem-row と .ico-row は横幅いっぱいに積まれる（flex:0 0 100%）', () => {
  for (const sel of ['.rem-row', '.ico-row']) {
    assert.match(compBlock(sel), /flex:\s*0 0 100%/, sel);
  }
});

test('数字: .num は tabular-nums を使わず、本文と同じ書体で描く', () => {
  const blocks = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)];
  const hits = blocks.filter((m) => /(^|[\s,])\.num(?![\w-])/.test(m[1]) && /font-variant-numeric/.test(m[2]));
  assert.deepEqual(hits.map((m) => m[1].trim()), []);
  assert.match(compBlock('.num'), /font-family:\s*var\(--font-family-num\)/);
});

test('用紙の位置: dialog.paper は fixed（計算後の position）。.paper の規則は position を持たず、dialog 以外の .paper だけ relative', () => {
  // 部品の CSS の規則から、dialog.paper に当たる position のうち最も強いものを取る（同じ強さなら後の規則が勝つ）
  const RANK = { '*': 0, dialog: 1, '.paper': 10, 'dialog.paper': 11 };
  let best = null;
  for (const m of components.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const pos = /(?:^|;)\s*position:\s*([a-z-]+)/.exec(m[2]);
    if (!pos) continue;
    for (const s of m[1].split(',').map((x) => x.trim())) {
      if (!(s in RANK)) continue;
      if (!best || RANK[s] >= best.rank) best = { rank: RANK[s], value: pos[1], sel: s };
    }
  }
  assert.ok(best, 'dialog.paper に当たる position の規則がある');
  assert.equal(best.sel, 'dialog.paper');
  assert.equal(best.value, 'fixed', `dialog.paper の position は fixed（今は ${best.value}）`);
  assert.doesNotMatch(compBlock('.paper'), /position:/);
  assert.match(compBlock('.paper:not(dialog)'), /position:relative/);
});

/* ---- メモ用紙（memo-style）：飾りの配分 ---- */
test('ダイアログ: 登録・時間割・WebClass は紙の穴・テープ・ストライプ・シールを持たない', () => {
  const html = read('index.html');
  const dlgStart = html.indexOf('<dialog id="dlg"');
  const dlgEnd = html.indexOf('</dialog>', dlgStart);
  assert.ok(dlgStart >= 0 && dlgEnd > dlgStart, '#dlg がある');
  for (const cls of ['paper-tape', 'paper-corner', 'paper-stripe', 'paper-holes', 'paper-seal', 'paper-deco', 'paper-dot'])
    assert.doesNotMatch(html.slice(dlgStart, dlgEnd), new RegExp(`\\b${cls}\\b`), `${cls} を登録ダイアログに残さない`);
  assert.doesNotMatch(read('js/app-timetable.js'), /tt-dlg[^\n]*paper-tape/);
  assert.doesNotMatch(read('js/app-webclass.js'), /wc-dlg[^\n]*paper-tape|<h2><span class="star paper-deco"/);
  for (const f of ['js/app-timetable.js', 'js/app-webclass.js'])
    assert.doesNotMatch(read(f), /paper-(?:tape|corner|stripe|holes|seal|dot)/, `${f} に紙の装飾クラスを残さない`);
  assert.doesNotMatch(compBlock('.card'), /paper-|\.paper/, '一覧券に用紙の飾りを付けない');
});

test('影: --shadow-paper は dialog の規則だけ（用紙の影）', () => {
  const blocks = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[2].includes('var(--shadow-paper)'))
    .map((m) => m[1].trim());
  assert.deepEqual([...new Set(blocks)].sort(), ['dialog', 'dialog.paper']);
});

test('影: 半券カードは縁取りなしで穏やかな立体影を持ち、完了券は影を消す', () => {
  const card = compBlock('.card');
  assert.match(card, /border:0/);
  assert.match(card, /box-shadow:var\(--shadow-sticky\)/);
  assert.match(compBlock('.card.done'), /box-shadow:none/);
});

test('付箋: 予定カードはテープを持たない（.card::before なし）。付箋の外へ出る部品もない', () => {
  assert.doesNotMatch(components, /\.card::before/);
  assert.doesNotMatch(components, /\.card\.done::before/);
  assert.doesNotMatch(compBlock('.card'), /overflow:hidden/);
});

test('ダイアログ: 飾りを外した用紙で保存操作を下端に固定し、今日の一手は内側切り欠き半券で示す', () => {
  assert.doesNotMatch(read('js/app-list.js'), /has-rec paper-tape/);
  assert.match(compBlock('.picks.has-rec'), /padding:var\(--spacing-4\)/);
  assert.doesNotMatch(components, /\.picks\.has-rec::(?:before|after)/);
  assert.match(components, /\.rec-left::before,[^{}]*\.rec-left::after\{[^}]*width:12px;height:12px;border-radius:50%/);
  assert.doesNotMatch(read('js/app-calendar.js'), /paper-tape/);
  assert.match(compBlock('dialog.paper[open]'), /display:flex/);
  const inner = compBlock('dialog.paper>.dlg-in');
  assert.match(inner, /overflow-y:auto/);
  assert.match(inner, /min-height:0/);
  assert.match(inner, /padding-bottom:0/);
  assert.doesNotMatch(inner, /max-height/);
  const acts = compBlock('dialog.paper .dlg-acts');
  assert.match(acts, /position:sticky/);
  assert.match(acts, /margin:var\(--spacing-3\) -18px 0/);
  assert.match(compBlock('.paper-form'), /padding:var\(--spacing-4\) var\(--spacing-5\) var\(--spacing-4\)/);
});

test('付箋の影は、畳む演出でも切れない（切る線は付箋の外）', () => {
  const fold = compBlock('.card.folding');
  assert.doesNotMatch(fold, /overflow:hidden/);
  const [ct, cr, cb, cl] = /clip-path:inset\((-\d+)px (-\d+)px (-\d+)px (-\d+)px\)/.exec(fold).slice(1).map((v) => -Number(v));
  // 上：付箋は上へ出るもの（テープ・傾き）を持たない。影は上へほとんど出ないので、空きが負でなければよい
  assert.ok(ct >= 0, `上の空き ${ct}px が 0 以上（付箋は上へ出ない）`);
  // 下・左右：付箋の影（--shadow-sticky の2つ目：y オフセット＋ぼかし＋広がり）が届く範囲
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const m = /0 (\d+)px (\d+)px (-?\d+)px rgba\([^)]*\)\s*$/.exec(v['--shadow-sticky']);
    assert.ok(m, `${t}: --shadow-sticky の2段目から到達範囲を計算できる`);
    const [, y, blur, spread] = m.map(Number);
    assert.ok(cb >= y + blur + spread, `${t}: 下の空き ${cb}px が影の届く ${y + blur + spread}px 以上`);
    assert.ok(Math.min(cl, cr) >= blur + spread, `${t}: 左右の空きが影の届く ${blur + spread}px 以上`);
  }
  assert.doesNotMatch(compBlock('.card.leaving'), /overflow:hidden/);
});

/* 付箋の文字は、実際の地（予定の色を --sticky-tint の割合でカード基本色に混ぜた色）の上で見る。CAT_PALETTE の全色について */
const CAT_PALETTE = JSON.parse(/var CAT_PALETTE=(\[[^\]]*\])/.exec(read('js/app-view.js'))[1]);
const pctIn = (re, what) => { const m = re.exec(components); assert.ok(m, what); return Number(m[1]) / 100; };
const CAT_SHARE = pctIn(/\.meta-attr \.cat\{color:color-mix\(in srgb,var\(--card-col,var\(--color-text-primary\)\) (\d+)%/, 'カテゴリ名の混ぜ率');
const BTN_SHARE = pctIn(/\.card \.done-btn\{[^}]*border:1\.5px solid color-mix\(in srgb,var\(--card-col,var\(--color-sticky\)\) (\d+)%/, '完了の丸の枠の混ぜ率');

test('付箋: 実際の地と半券の上で、題名・日時・単位・超過・カテゴリ名は WCAG AA（4.5 以上）、完了の丸の枠は 3 以上（CAT_PALETTE の全色・2つのテーマ）', () => {
  assert.ok(CAT_PALETTE.length >= 30, 'CAT_PALETTE を app-view.js から読めている');
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const tint = Number(v['--sticky-tint'].replace('%', '')) / 100;
    const stubTint = Number(v['--stub-tint'].replace('%', '')) / 100;
    const unitVar = v['--stub-unit-text'].match(/var\((--[^)]+)\)/)[1];
    for (const c of CAT_PALETTE) {
      const bg = mixSrgb(c, v['--color-card-bg'], tint);
      const check = (fg, min, what) => assert.ok(ratio(fg, bg) >= min, `${t} ${c}: ${what} = ${ratio(fg, bg).toFixed(2)}（${min} 以上）`);
      check(v['--color-text-primary'], 4.5, '題名・本文');
      check(v['--color-text-secondary'], 4.5, '日時・メモ・単位');
      check(mixSrgb(c, v['--color-text-primary'], CAT_SHARE), 4.5, 'カテゴリ名');
      check(mixSrgb(c, v['--color-text-primary'], BTN_SHARE), 3, '完了の丸の枠');
      const stubBg = mixSrgb(c, v['--color-card-bg'], stubTint);
      assert.ok(ratio(v['--color-text-primary'], stubBg) >= 4.5, `${t} ${c}: 半券の日数`);
      assert.ok(ratio(v[unitVar], stubBg) >= 4.5, `${t} ${c}: 半券の単位`);
    }
    // 超過の地は混ぜず元の付箋色のままなので、赤い文字はその上で見る
    assert.ok(ratio(v['--color-status-overdue-text'], v['--color-card-bg']) >= 4.5, `${t}: 超過 on --color-card-bg = ${ratio(v['--color-status-overdue-text'], v['--color-card-bg']).toFixed(2)}（4.5 以上）`);
  }
});

test('付箋: 補足と判子の文字は secondary（tertiary は付箋の地の上で割れるため使わない）', () => {
  assert.match(components, /\.meta-attr\{[^}]*color:var\(--color-text-secondary\)/);
  assert.match(components, /\.card \.badge i\{color:var\(--color-text-secondary\)\}/);
  assert.match(components, /\.badge\.ok\{[^}]*color:var\(--color-text-secondary\)/);
});

test('付箋: 完了の地の上の文字は、2つのテーマで WCAG AA を満たす', () => {
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    for (const fg of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-danger']) {
      assert.ok(ratio(v[fg], v['--color-sticky-done']) >= 4.5, `${t}: ${fg} on --color-sticky-done = ${ratio(v[fg], v['--color-sticky-done']).toFixed(2)}`);
    }
  }
});

test('刊頭: 左の列（題字と1行の日付）は、右の歯車2つ分（104px）を空けて、歯車の下に潜らない', () => {
  assert.match(components, /\.head-in>div:first-child\{padding-right:104px\}/);
});

test('半券: 券の縁・面・完了操作の寸法を守り、装飾は件数に比例させない', () => {
  const card = compBlock('.card');
  assert.match(card, /border-radius:var\(--radius-glass-item\)/);
  assert.match(card, /border:0/);
  assert.match(card, /background:var\(--color-card-bg\)/);
  assert.doesNotMatch(card, /background-image|rotate/);
  assert.doesNotMatch(components, /\.card:not\(\.done\):nth-child/);
  assert.doesNotMatch(head, /--img-fold/);
  assert.match(components, /\.perforation\{[^}]*radial-gradient/);
  assert.match(components, /\.card\.over \.left\{[^}]*background:var\(--color-status-overdue-bg\)/);
  assert.match(components, /\.card\.today \.left\{[^}]*background:var\(--color-status-today-bg\)/);
});

test('半券: 完了と「…」は44px以上の操作領域を持つ', () => {
  const btn = compBlock('.card .done-btn');
  assert.match(btn, /width:var\(--target-min\)/);
  assert.match(btn, /height:var\(--target-min\)/);
  assert.match(btn, /border-radius:var\(--radius-full\)/);
  assert.match(btn, /--card-col/);
  assert.match(components, /\.card\{[^}]*grid-template-columns:60px 12px minmax\(0,1fr\) 48px/);
  assert.match(components, /\.acts \.more-btn\{[^}]*min-width:44px;min-height:44px/);
});

test('設定の紙（.sec。設定の節と書き出しの案内）: 用紙の地に紙の繊維の画像・角の小さい四角・枠なし・低い影。画像のテープは上端をまたぐ。紙は傾けない', () => {
  const sec = compBlock('.sec');
  assert.match(sec, /background:var\(--color-paper\)/, '地は不透明（背景の装飾を透かさない）');
  assert.match(sec, /background-image:var\(--img-sticky-grain\)/);
  assert.match(sec, /border-radius:var\(--radius-sticky\)/);
  assert.match(sec, /border:1px solid transparent/, '枠は透明（.bd-blue などの色の枠は残せる）');
  assert.match(sec, /box-shadow:var\(--shadow-sheet\)/);
  assert.match(sec, /position:relative/);
  assert.doesNotMatch(sec, /rotate|transform/, '入力欄とボタンを傾けない');
  const tape = compBlock('.sec::before');
  assert.match(tape, /background:var\(--color-tape\)/);
  assert.match(tape, /mask:var\(--img-tape\)/);
  assert.match(tape, /pointer-events:none/);
  // テープは紙の上端をまたぐ。下端（傾きの分を含む）は見出しより上の余白の中、上へ出る分（同じく傾きの分を含む）は前の部品との空きより小さい
  const px = (re, src, what) => {
    const m = re.exec(src);
    assert.ok(m, `${what} は px の数で書く（この検査は数で比べる）`);
    return Number(m[1]);
  };
  const top = px(/top:(-?\d+)px/, tape, '.sec::before の top');
  const height = px(/height:(\d+)px/, tape, '.sec::before の height');
  const width = px(/width:(\d+)px/, tape, '.sec::before の width');
  const pad = px(/padding:(\d+)px/, sec, '.sec の padding（先頭の値＝上）');
  assert.ok(top < 0 && top + height > 0, 'テープが紙の上端をまたぐ（付箋・用紙のテープと同じ貼り方）');
  // テープの角度は兄弟の並びの偶奇で2通りなので、偶数番目のブロックも渡し、大きい方の角度で見る
  const tilt = tapeTiltShift(width, tape, compBlock('.sec:nth-child(even)::before'));
  const bottom = top + height + tilt;
  assert.ok(bottom <= pad, `テープの下端 ${bottom.toFixed(1)}px が上の余白 ${pad}px の中に収まる`);
  // 上へ出る分は、節の上の空きのいちばん狭いところ（.set-group + .sec。ほかの節と書き出しの案内は .sec の margin）より小さく、前の部品に掛けない
  const over = -top + tilt;
  const gap = Math.min(
    px(/margin-top:(\d+)px/, compBlock('.set-group + .sec'), '.set-group + .sec の margin-top'),
    px(/margin:(\d+)px/, sec, '.sec の margin（先頭の値＝上）'),
  );
  assert.ok(over < gap, `テープの上へ出る分 ${over.toFixed(1)}px が節の上の空き ${gap}px より小さい`);
  assert.doesNotMatch(sec, /overflow:hidden/, '外へ出たテープを切り取らない');
  // 用紙の地の上の文字（見出し・説明・欄の名前・赤の判子）は、2つのテーマで WCAG AA。
  // 紙の繊維は文字の後ろに入るので、無地の地に加えて、暗い繊維・明るい繊維をそれぞれ透明度の上限で重ねた地でも見る。
  // 繊維の色と透明度の上限は、画像を作る2つのスクリプト（import-textures.py・make-textures.py）から読み、2つが同じ値であることも確かめる
  const grainSpec = (path) => {
    const src = read(path);
    const num = (name) => { const m = new RegExp(`^${name} = ([\\d.]+)$`, 'm').exec(src); assert.ok(m, `${path} に ${name} = 数 がある`); return Number(m[1]); };
    // 繊維の色（rgba[dark, :3] が暗い繊維、rgba[~dark, :3] が明るい繊維）を #RRGGBB で返す
    const fiberHex = (light) => {
      const all = [...src.matchAll(/rgba\[(~?)dark, :3\] = \((\d+), (\d+), (\d+)\)/g)];
      const m = all.find((x) => x[1] === (light ? '~' : ''));
      assert.ok(m, `${path} に ${light ? '明るい' : '暗い'}繊維の色がある`);
      return '#' + m.slice(2, 5).map((c) => Number(c).toString(16).padStart(2, '0')).join('');
    };
    return { dark: num('GRAIN_DARK'), light: num('GRAIN_LIGHT'), darkHex: fiberHex(false), lightHex: fiberHex(true) };
  };
  const grain = grainSpec('scripts/import-textures.py');
  assert.deepEqual(grainSpec('scripts/make-textures.py'), grain, '2つのスクリプトの繊維の色と濃さの上限が同じ');
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const paper = v['--color-paper'];
    const grounds = {
      無地: paper,
      暗い繊維: mixSrgb(grain.darkHex, paper, grain.dark), // 暗い繊維の色を透明度 GRAIN_DARK で地に重ねた色
      明るい繊維: mixSrgb(grain.lightHex, paper, grain.light),
    };
    for (const fg of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-danger']) {
      for (const [name, bg] of Object.entries(grounds)) {
        assert.ok(ratio(v[fg], bg) >= 4.5, `${t}: ${fg} on --color-paper（${name} ${bg}） = ${ratio(v[fg], bg).toFixed(2)}`);
      }
    }
  }
});

test('背景の装飾が貫通しない: 予定カード（完了を含む）と日数の列は透明にしない', () => {
  // ページの地（html::before の和紙）は内容の後ろの固定の層。カードが透明だと、スクロールしたときにカードの上に透けて見える
  const done = compBlock('.card.done');
  assert.match(done, /background:var\(--color-sticky-done\)/);
  assert.doesNotMatch(done, /background(?:-color)?:\s*(?:transparent|none)/);
  assert.doesNotMatch(compBlock('.card'), /background(?:-color)?:\s*(?:transparent|none)/);
  for (const v of Object.values(THEME_BLOCKS)) assert.match(v['--color-sticky-done'], /^#[0-9A-Fa-f]{6}$/, '完了の地は不透明の色');
});

test('背景の図形（水彩の円・点・✦）は置かない。body::before・::after の層もない（ページの地は和紙だけ）', () => {
  assert.doesNotMatch(components, /body::before|body::after/);
  assert.doesNotMatch(head, /--img-deco-/);
  assert.doesNotMatch(components, /--img-deco-/);
});

test('画像の素材: 部品は場所を直接書かず、先頭の --img-* の変数だけが assets/texture/ の WebP を指す。ファイルは実在し、オフライン用に CORE_FILES に入り、docs/ASSETS.md に出典がある', () => {
  // 部品の CSS には url( を書かない（data: の SVG のマスクを除く）。画像の場所は変数にまとめる
  assert.doesNotMatch(components, /url\((?!["']?data:image\/svg\+xml)/);
  const urls = [...head.matchAll(/(--img-[a-z0-9-]+):url\("([^"]+)"\)/g)].map((m) => [m[1], m[2]]);
  // 紙の繊維・テープ・和紙（2つのテーマ）。折れ・背景の図形は外した
  assert.ok(urls.length >= 3, '残す画像の変数がある');
  const core = /const CORE_FILES = \[([\s\S]*?)\];/.exec(read('service-worker.js'))[1];
  const assetsDoc = read('docs/ASSETS.md');
  for (const [name, url] of urls) {
    assert.match(url, /^\.\.\/assets\/texture\/[a-z0-9-]+\.webp$/, `${name} は assets/texture/ の WebP`);
    const file = url.slice(3);
    assert.ok(readFileSync(new URL(`../../${file}`, import.meta.url)).length > 0, `${file} がある`);
    assert.ok(core.includes(`"./${file}"`), `${file} が CORE_FILES にある`);
    assert.ok(assetsDoc.includes(file.split('/').pop()), `${file} が docs/ASSETS.md にある`);
  }
  // 1枚の大きさの上限（軽量化の目安）
  for (const [, url] of urls) assert.ok(readFileSync(new URL(`../../${url.slice(3)}`, import.meta.url)).length < 40000, `${url} は 40KB 未満`);
});

test('ページの地: 柿は単色、墨は和紙画像を固定層に敷き、刊頭は立体ヘッダー面を使う（子タブの fixed を壊す指定を置かない）', () => {
  const layer = compBlock('html::before');
  assert.match(layer, /position:fixed/);
  assert.match(layer, /inset:0/);
  assert.match(layer, /z-index:-2/, '背景の図形（-1）より後ろ');
  assert.match(layer, /pointer-events:none/);
  const bg = 'background:var(--bg-ambient),var(--color-background-body) var(--img-washi) 0 0/var(--washi-size) repeat';
  const header = compBlock('header');
  assert.equal(THEME_BLOCKS.kaki['--img-washi'], 'none');
  assert.ok(layer.includes(bg), '固定層は微光グラデとテーマの画像変数を使う');
  assert.match(header, /background:var\(--color-header-bg\)/);
  assert.match(header, /box-shadow:var\(--shadow-header\)/);
  assert.doesNotMatch(header, /backdrop-filter|transform:|contain:/);
  assert.match(header, /position:sticky;top:0/);
  assert.ok(THEME_BLOCKS.dark['--img-washi'].startsWith('url('));
});

test('ページの地: パンチ穴の色と index.html の theme-color が、css の地の色（--color-background-body）と同じ値を使う', () => {
  // パンチ穴は、地の色とそろっていないと、和紙の上で丸の色違いに見える
  // （和紙の画像を作る scripts/prep-washi.py は、地の色を css から読むので、ここでは見ない）
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    assert.equal(v['--color-hole'], v['--color-background-body'], `${t}: パンチ穴は地の色`);
  }
  assert.match(read('index.html'), new RegExp(`<meta name="theme-color" content="${THEME_BLOCKS.kaki['--color-background-body']}">`));
});

test('ページの地の和紙: 和紙のいちばん暗い点・いちばん明るい点の上でも、ページの文字は2つのテーマで WCAG AA を満たす', () => {
  // 点の色は scripts/prep-washi.py が書き出すときに docs/ASSETS.md の表に書いたもの。
  // 文字の色だけを変えたときにも、和紙の上で読みにくくならないかをここで見張る。
  // 文字の色の一覧と 4.5 は、prep-washi.py の TEXT_COLORS・MIN_RATIO と同じ。表の行の名前と列の順は、
  // prep-washi.py の THEME_LABEL と render() の行と同じ（どれも、片方を変えたら、もう片方も変える）
  // 表は「## 和紙の背景」の節の中だけで探す（prep-washi.py の doc_section() と同じ切り方。同じファイルの
  // 紙の繊維の表に当たらないように）。見出しは行全体が一致する行、終わりは次の行頭の「## 」（``` の中は除く）
  const lines = read('docs/ASSETS.md').split('\n');
  let fenced = false;
  const heads = [];
  lines.forEach((line, i) => {
    const text = line.replace(/\r$/, '');
    if (text.startsWith('```')) fenced = !fenced;
    else if (!fenced && text.startsWith('## ')) heads.push([i, text]);
  });
  const starts = heads.filter(([, text]) => text === '## 和紙の背景');
  assert.equal(starts.length, 1, 'docs/ASSETS.md に「## 和紙の背景」の見出しが1つだけある');
  const from = starts[0][0];
  const next = heads.find(([i]) => i > from);
  const doc = lines.slice(from, next ? next[0] : lines.length).join('\n');
  const names = { kaki: '柿', dark: '墨' };
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    if (t === 'kaki') {
      for (const fg of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-danger', '--color-accent-ink']) {
        assert.ok(ratio(v[fg], v['--color-background-body']) >= 4.5, `kaki: ${fg} on 単色の地 = ${ratio(v[fg], v['--color-background-body']).toFixed(2)}`);
      }
      continue;
    }
    const row = new RegExp(`^\\| ${names[t]} \\| \`(#[0-9A-F]{6})\` \\| \`(#[0-9A-F]{6})\` \\| \`(#[0-9A-F]{6})\` \\|`, 'm').exec(doc);
    assert.ok(row, `docs/ASSETS.md に ${names[t]} の和紙の行がある`);
    assert.equal(row[1], v['--color-background-body'].toUpperCase(), `${t}: 表の地の色が css と同じ`);
    for (const bg of [row[2], row[3]]) {
      for (const fg of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-danger', '--color-accent-ink']) {
        assert.ok(ratio(v[fg], bg) >= 4.5, `${t}: ${fg} on 和紙 ${bg} = ${ratio(v[fg], bg).toFixed(2)}`);
      }
    }
  }
});

test('影: --shadow-popover は自作プルダウンと日付カレンダーのパネルだけ', () => {
  const blocks = [...components.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[2].includes('var(--shadow-popover)'))
    .map((m) => m[1].trim());
  assert.deepEqual([...new Set(blocks)].sort(), ['.mdate-pop', '.msel-list', '.msel-list,.mdate-pop']);
});

test('ガラス層: header 本体には backdrop-filter を付けず、大面積のカレンダーとインライン日付ピッカーはぼかさず、非対応・透過軽減で不透明に戻す', () => {
  assert.match(compBlock('.lv-streak'), /background:var\(--color-streak-bg\)/, '.lv-streak の非対応時は不透明面');
  const supportsAt = components.indexOf('@supports ((backdrop-filter:blur(1px))');
  assert.ok(supportsAt >= 0, 'backdrop-filter の @supports ブロックがある');
  const reducedAt = components.indexOf('@media (prefers-reduced-transparency:reduce){');
  assert.ok(reducedAt > supportsAt, 'prefers-reduced-transparency のフォールバックがある');
  const supports = components.slice(supportsAt, reducedAt);
  const sHeader = /\n\s*header\{([^}]*)\}/.exec(supports);
  assert.ok(sHeader, '@supports 内に header の背景透明化がある');
  assert.doesNotMatch(sHeader[1], /backdrop-filter|transform:|contain:/, 'スマホの .tabs fixed を壊す指定を header 本体に書かない');
  assert.match(supports, /header::before\{[^}]*backdrop-filter:var\(--glass-blur-header\)/);
  assert.match(supports, /\.lv-streak\{background:var\(--color-glass-streak\)\}/);
  assert.match(supports, /header \.tabs\{[^}]*backdrop-filter:var\(--glass-blur-dock\)/);
  assert.match(supports, /\.msel-list\{[^}]*backdrop-filter:var\(--glass-blur-pop\)/);
  assert.doesNotMatch(supports, /\.cal-main\.paper\{[^}]*backdrop-filter/, 'カレンダー大面積パネルは backdrop-filter を掛けない');
  assert.doesNotMatch(supports, /\.msel-list,\.mdate-pop\{[^}]*backdrop-filter/, 'インラインの .mdate-pop は backdrop-filter を掛けない');
  assert.match(supports, /\.mtime-band\{[^}]*background:var\(--color-glass-band\)/);
  const reduced = components.slice(reducedAt);
  assert.match(reduced, /header\{background:var\(--color-header-bg\)/);
  assert.match(reduced, /header::before\{[^}]*backdrop-filter:none/);
  assert.match(reduced, /\.lv-streak\{background:var\(--color-streak-bg\)\}/);
  assert.match(reduced, /header \.tabs,\.tabs\{[^}]*backdrop-filter:none/);
  assert.match(reduced, /\.cal-main\.paper\{[^}]*backdrop-filter:none/);
  assert.match(reduced, /dialog\.paper\{[^}]*backdrop-filter:none/);
  assert.match(reduced, /\.msel-list,\.mdate-pop\{[^}]*backdrop-filter:none/);
});

test('配色の比（ガラス面）: 微光グラデ・超過面・カード地の上に半透明ガラスを合成しても、本文・副文字が WCAG AA（4.5 以上）を満たす', () => {
  const blendRgba = (rgbaStr, baseHex) => {
    const m = /^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)$/.exec(rgbaStr);
    assert.ok(m, `rgba 形式: ${rgbaStr}`);
    const [, r, g, b, a] = m.map(Number);
    const hex = `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
    return mixSrgb(hex, baseHex, a);
  };
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const ambientColors = [...v['--bg-ambient'].matchAll(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*[\d.]+\s*\)/g)].map((m) => m[0]);
    assert.ok(ambientColors.length >= 2, `${t}: --bg-ambient の色を抽出できる`);
    const bases = [
      v['--color-background-body'],
      v['--color-card-bg'],
      v['--color-status-overdue-bg'],
      ...ambientColors.map((c) => blendRgba(c, v['--color-background-body'])),
    ];
    for (const base of bases) {
      const hdr = blendRgba(v['--color-glass-header'], base);
      const dock = blendRgba(v['--color-glass-dock'], base);
      const pop = blendRgba(v['--color-glass-popover'], base);
      const dlg = blendRgba(v['--color-glass-dialog'], base);
      const acts = blendRgba(v['--color-glass-dialog-acts'], base);
      const gear = blendRgba(v['--color-glass-gear'], base);
      const chip = blendRgba(v['--color-glass-chip-tool'], base);
      const panel = blendRgba(v['--color-glass-panel'], base);
      const inner = blendRgba(v['--color-glass-inner'], pop);
      const band = blendRgba(v['--color-glass-band'], inner);
      const streak = blendRgba(v['--color-glass-streak'], hdr);
      const activeTab = blendRgba(v['--color-glass-tab-active'], dock);
      for (const fg of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary']) {
        assert.ok(ratio(v[fg], hdr) >= 4.5, `${t}: header glass ${fg} on ${hdr} (base ${base}) = ${ratio(v[fg], hdr).toFixed(2)}`);
        assert.ok(ratio(v[fg], dock) >= 4.5, `${t}: dock glass ${fg} on ${dock} (base ${base}) = ${ratio(v[fg], dock).toFixed(2)}`);
        assert.ok(ratio(v[fg], pop) >= 4.5, `${t}: popover glass ${fg} on ${pop} (base ${base}) = ${ratio(v[fg], pop).toFixed(2)}`);
        assert.ok(ratio(v[fg], dlg) >= 4.5, `${t}: dialog glass ${fg} on ${dlg} (base ${base}) = ${ratio(v[fg], dlg).toFixed(2)}`);
        assert.ok(ratio(v[fg], panel) >= 4.5, `${t}: panel glass ${fg} on ${panel} (base ${base}) = ${ratio(v[fg], panel).toFixed(2)}`);
      }
      for (const fg of ['--color-text-primary', '--color-text-secondary']) {
        assert.ok(ratio(v[fg], chip) >= 4.5, `${t}: chip tool glass ${fg} on ${chip} (base ${base}) = ${ratio(v[fg], chip).toFixed(2)}`);
        assert.ok(ratio(v[fg], gear) >= 4.5, `${t}: gear glass ${fg} on ${gear} (base ${base}) = ${ratio(v[fg], gear).toFixed(2)}`);
      }
      assert.ok(ratio(v['--color-text-primary'], acts) >= 4.5, `${t}: dialog acts glass`);
      assert.ok(ratio(v['--color-text-primary'], inner) >= 4.5, `${t}: inner glass ${inner} = ${ratio(v['--color-text-primary'], inner).toFixed(2)}`);
      assert.ok(ratio(v['--color-text-primary'], band) >= 4.5, `${t}: band glass ${band} = ${ratio(v['--color-text-primary'], band).toFixed(2)}`);
      assert.ok(ratio(v['--color-text-primary'], streak) >= 4.5, `${t}: streak glass`);
      assert.ok(ratio(v['--color-accent-ink'], activeTab) >= 4.5, `${t}: active tab glass ${activeTab} = ${ratio(v['--color-accent-ink'], activeTab).toFixed(2)}`);
    }
  }
});

test('配色の比（用紙）: 2つのテーマで、本文の字は用紙・ダイアログ・2つの帯の上で 4.5 以上、点線の下線は 3 以上', () => {
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const check = (fg, bg, min, what) => assert.ok(ratio(v[fg], v[bg]) >= min, `${t}: ${what} ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)}`);
    for (const bg of ['--color-paper', '--color-dialog-bg', '--color-strip-date-bg', '--color-strip-field-bg']) {
      check('--color-text-primary', bg, 4.5, '本文');
      check('--color-text-secondary', bg, 4.5, '注記');
      check('--color-rule-dotted', bg, 3, '点線の下線');
    }
    if (t === 'kaki') check('--color-rule-dotted', '--color-background-body', 3, '点線の下線とページの地');
  }
});

test('配色の比（v6 立体面）: ヘッダー・タブ・ゲージ・入力欄・サマリー・今日の一手・ドック・チップが WCAG AA を満たす', () => {
  for (const [t, v] of Object.entries(THEME_BLOCKS)) {
    const check = (fg, bg, min, what) => assert.ok(ratio(v[fg], v[bg]) >= min, `${t}: ${what} ${fg} on ${bg} = ${ratio(v[fg], v[bg]).toFixed(2)}`);
    for (const fg of ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary']) {
      check(fg, '--color-header-bg', 4.5, '刊頭');
      check(fg, '--color-sum-bg', 4.5, '今日のサマリー');
      check(fg, '--color-hero-bg', 4.5, '今日の一手');
      check(fg, '--color-dock-bg', 4.5, 'タブバー・ドック');
    }
    check('--color-text-primary', '--color-streak-bg', 4.5, '連続日数');
    check('--color-text-tertiary', '--color-streak-bg', 4.5, '連続日数の文字');
    check('--color-gauge-fill', '--color-gauge-track', 3, 'Lvゲージ');
    check('--color-text-primary', '--color-quick-btn-bg', 4.5, 'クイック入力ボタン');
    check('--color-text-primary', '--color-quick-btn-hover', 4.5, 'クイック入力ボタン hover');
    check('--color-text-primary', '--color-chip-tool-bg', 4.5, '絞り込みツール');
    check('--color-rec-do-text', '--color-rec-do-bg', 4.5, '今日の一手の完了ボタン');
    check('--color-rec-do-text', '--color-rec-do-hover', 4.5, '今日の一手の完了ボタン hover');
    check('--color-on-accent', '--color-accent-hover', 4.5, '主ボタン hover');
    check('--color-accent-ink', '--color-accent-soft', 4.5, '選択タブ（PC・モバイル共通）');
    check('--color-border-strong', '--color-quick-bg', 3, 'クイック入力の枠');
    check('--color-border-strong', '--color-dialog-bg', 3, 'ダイアログ内の枠');
    check('--color-border-strong', '--color-sum-bg', 3, 'サマリー内の枠');
    if (t === 'kaki') check('--color-accent-ink', '--color-chip-sel-bg', 4.5, '柿・選択チップ');
    if (t === 'dark') check('--color-rec-do-border', '--color-hero-bg', 3, '墨・今日の一手ボタン輪郭');
  }
});

test('減らす設定（prefers-reduced-motion）: 動きだけを止め、静止時の影（box-shadow）と配置（transform）を消さない', () => {
  const reduced = [...components.matchAll(/@media \(prefers-reduced-motion:reduce\)\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/g)]
    .map((m) => m[1])
    .join('\n');
  assert.match(reduced, /transition:none!important/);
  assert.doesNotMatch(reduced, /box-shadow:\s*none/, '静止時の立体影を hover 解除などで消さない');
  assert.doesNotMatch(reduced, /transform:\s*none/, '中央寄せや配置用 transform を消さない');
});

test('index.html: Google Fonts は IBM Plex Sans JP だけを読み、Zen Maru Gothic・Klee One を読まない（display=swap）', () => {
  const html = read('index.html');
  const link = html.match(/<link href="(https:\/\/fonts\.googleapis\.com\/css2\?[^"]*)"/);
  assert.ok(link, 'Google Fonts の読み込みがある');
  assert.match(link[1], /IBM\+Plex\+Sans\+JP/);
  assert.equal(link[1].match(/family=/g).length, 1, '読み込む書体は1つだけ');
  assert.match(link[1], /display=swap/);
  for (const re of [/Klee/, /Zen\+?\s?Maru/, /Maru Gothic/]) {
    assert.doesNotMatch(html, re);
    assert.doesNotMatch(CSS, re);
  }
});

test('書体: 本文・数字・自分が書いた言葉は、どれも IBM Plex Sans JP（丸ゴシックに落ちない）', () => {
  assert.match(head, /--font-family-body:"IBM Plex Sans JP",/);
  assert.match(head, /--font-family-num:var\(--font-family-body\);/);
  assert.match(head, /--font-family-hand:var\(--font-family-body\);/);
});

test('書体: CSS で使う太さは、どれも Google Fonts の IBM Plex Sans JP で読み込んでいる（合成の太字にしない）', () => {
  const link = read('index.html').match(/IBM\+Plex\+Sans\+JP:wght@([\d;]+)/);
  assert.ok(link, 'IBM Plex Sans JP の太さの指定がある');
  const loaded = new Set(link[1].split(';'));
  const vars = Object.fromEntries([...head.matchAll(/(--font-weight-[\w-]+):(\d+)/g)].map((m) => [m[1], m[2]]));
  const used = new Set(['400', '700']); // 既定の本文と、見出し・b・strong の太字
  for (const m of CSS.matchAll(/font-weight:\s*(\d+|var\((--font-weight-[\w-]+)\))/g)) {
    used.add(m[2] ? vars[m[2]] : m[1]);
  }
  assert.ok(!used.has(undefined), '定義のない太さの変数を使っていない');
  assert.deepEqual([...used].filter((w) => !loaded.has(w)).sort(), []);
});

test('深藍v4: ライト深藍(#3649B8)・ダーク墨紺青(#6F85EE/#101219/#1B1E2A)とテーマ表示名を保つ', () => {
  assert.equal(THEME_BLOCKS.kaki['--color-accent'].toUpperCase(), '#3649B8');
  assert.equal(THEME_BLOCKS.kaki['--color-background-body'].toUpperCase(), '#E8ECF3');
  assert.equal(THEME_BLOCKS.dark['--color-accent'].toUpperCase(), '#6F85EE');
  assert.equal(THEME_BLOCKS.dark['--color-background-body'].toUpperCase(), '#101219');
  assert.equal(THEME_BLOCKS.dark['--color-card-bg'].toUpperCase(), '#1B1E2A');
  const b = boot({ dark: false });
  assert.deepEqual({ ...b.win.THEME_NAMES }, { kaki: '深藍', dark: '墨紺青' });
});

test('深藍v4: 今週の時間軸グリッドは上部固定帯・左固定時刻軸・44px操作領域と重なり列割り当てを持つ', async () => {
  assert.match(compBlock('.wgrid-head'), /position:sticky;top:0/);
  assert.match(compBlock('.wgrid-hours'), /position:sticky;left:0/);
  assert.match(compBlock('.wk-mode-btn'), /min-height:var\(--target-min\)/);
  assert.match(compBlock('.wgrid-day-btn'), /min-height:var\(--target-min\)/);
  assert.match(compBlock('.two'), /minmax\(0,1fr\)/);
  const { loadAppFunctions } = await import('../support/appFns.js');
  const ctx = loadAppFunctions(['layoutDayEvents'], {
    timeRangeOf: (i) => ({ start: new Date(i.s), end: new Date(i.e) }),
  });
  const res = ctx.layoutDayEvents([
    { id: '1', s: '2027-01-02T09:00:00', e: '2027-01-02T10:30:00' },
    { id: '2', s: '2027-01-02T10:00:00', e: '2027-01-02T11:00:00' },
    { id: '3', s: '2027-01-02T14:00:00', e: '2027-01-02T15:00:00' },
  ]);
  assert.equal(res.length, 3);
  assert.equal(res[0].ncol, 2);
  assert.equal(res[1].ncol, 2);
  assert.notEqual(res[0].col, res[1].col);
  assert.equal(res[2].ncol, 1);
  assert.equal(res[2].col, 0);
});

test('深藍v4 A11y: タブの左右矢印・Home/End移動とロービングtabindex、集計カウントアップの読み上げ保護を持つ', () => {
  const appJs = read('js/app.js');
  const viewJs = read('js/app-view.js');
  const listJs = read('js/app-list.js');
  assert.match(appJs, /ArrowRight/);
  assert.match(appJs, /ArrowLeft/);
  assert.match(appJs, /Home/);
  assert.match(appJs, /End/);
  assert.match(viewJs, /setAttribute\("tabindex"/);
  assert.match(listJs, /data-to="\+n\+'" aria-hidden="true"[^>]*>'\+n\+'<\/span><span class="visually-hidden"[^>]*>'\+n\+'件<\/span>|data-to="'\+n\+'" aria-hidden="true">'\+n\+'<\/span><span class="visually-hidden">'\+n\+'件<\/span>/);
});

