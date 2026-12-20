// 自作の時刻の選択（js/app-timepick.js）：候補の作り方と、元の input type="time" の置き換えの見張り。
// 再発検出: ブラウザの時刻の部品が直接残る（置き換えの漏れ）／ラベルの中に押せる部品を置いて、パネルを押すとまた開く／
// 時と分が別々のボタンに戻る（びびさんの指示「時刻はくっつけて」）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');

/* 先頭で document に触れないので、空の context に読み込める（enhanceTime は DOM が無ければ何もしない） */
const ctx = vm.createContext({});
vm.runInContext(read('js/app-timepick.js'), ctx);
const { mtimeHours, mtimeMinutes, enhanceTime } = ctx;

test('mtimeHours: 00〜23 の24個（2桁）', () => {
  const h = Array.from(mtimeHours());
  assert.equal(h.length, 24);
  assert.equal(h[0], '00');
  assert.equal(h[9], '09');
  assert.equal(h[23], '23');
});

test('mtimeMinutes: 5分おきの12個。今の分が5分おきでなければ足して並べ直す', () => {
  assert.deepEqual(Array.from(mtimeMinutes('')), ['00', '05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55']);
  assert.deepEqual(Array.from(mtimeMinutes('30')).length, 12);
  const m = Array.from(mtimeMinutes('42'));
  assert.equal(m.length, 13);
  assert.equal(m.indexOf('42'), m.indexOf('40') + 1);
  assert.ok(Array.from(mtimeMinutes('59')).includes('59'));
  assert.equal(Array.from(mtimeMinutes('99')).length, 12, '分でない値は足さない');
});

test('enhanceTime: DOM が無い環境では何もしない（例外を出さない）', () => {
  assert.doesNotThrow(() => enhanceTime(null));
});

test('js/app-timepick.js: 名前は3つだけ（enhanceTime・mtimeHours・mtimeMinutes）。先頭で document に触れない', () => {
  const src = read('js/app-timepick.js');
  const top = src.split('\n').filter((l) => /^(function|var|let|const)\b/.test(l)).map((l) => l.match(/^(?:function|var|let|const)\s+(\w+)/)[1]);
  assert.deepEqual(top.sort(), ['enhanceTime', 'mtimeHours', 'mtimeMinutes']);
  assert.match(src, /^"use strict";/m);
  assert.doesNotMatch(src.split('\n').filter((l) => /^\S/.test(l)).join('\n'), /^document\./m);
  // ボタンを開いている間は、画面の描き直しを待つ（editingBusy が見る .msel-btn[aria-expanded]）
  assert.match(src, /btn\.className="msel-btn"/);
  assert.match(src, /aria-expanded/);
});

test('登録画面の時刻の3つの欄は、すべて自作の時刻の選択に置き換える。ラベル（label）の中には置かない', () => {
  const html = read('index.html');
  const dialog = read('js/app-dialog.js');
  for (const [id, lbl] of [['fStartTime', 'startTimeLabel'], ['fTime', 'timeLabel'], ['fEndTime', 'endTimeLabel']]) {
    assert.match(html, new RegExp(`<div class="field [\\w]+"><span id="${lbl}">[^<]+</span><input type="time" id="${id}"`), id);
    assert.match(dialog, new RegExp(`\\["${id}","${lbl}"\\]`), `${id} を enhanceTime に渡す`);
  }
  assert.match(dialog, /enhanceTime\(document\.getElementById\(p\[0\]\),\{labelledby:p\[1\]\}\)/);
  assert.doesNotMatch(html, /<label[^>]*>(?:(?!<\/label>)[\s\S])*type="time"/, 'label の中に時刻の欄がない');
});

test('時間割の設定の時刻も、1つの input type="time" を enhanceTime で置き換える（時と分を別々のプルダウンにしない）', () => {
  const src = read('js/app-timetable.js');
  assert.match(src, /<input type="time" class="'\+cls\+'" required>/);
  assert.match(src, /enhanceTime\(r\.querySelector\("\.tt-s"\)/);
  assert.match(src, /enhanceTime\(r\.querySelector\("\.tt-e"\)/);
  assert.doesNotMatch(src, /tt-hh|tt-mm/);
});

test('アプリの中の input type="time" は、すべて enhanceTime で置き換える（数が合う）', () => {
  const html = read('index.html');
  const tt = read('js/app-timetable.js');
  const inHtml = (html.match(/type="time"/g) || []).length;
  const dialog = read('js/app-dialog.js');
  const listed = (dialog.match(/\["f\w*Time","\w+"\]/g) || []).length;
  assert.equal(inHtml, listed, 'index.html の時刻の欄と、app-dialog.js で置き換える数が同じ');
  assert.equal((tt.match(/type="time"/g) || []).length - (tt.match(/値の置き場は input type="time"/g) || []).length, 1);
});

test('ドラムロール時刻ピッカー: プリセット・ガラス帯・完了ボタン・右端のはみ出し防止を持つ', () => {
  const src = read('js/app-timepick.js');
  const css = read('css/styles.css');
  assert.match(src, /PRESETS=\["09:00","12:00","17:00","23:59"\]/);
  assert.match(src, /mtime-presets/);
  assert.match(src, /mtime-wheel/);
  assert.match(src, /mtime-band/);
  assert.match(src, /mtime-done/);
  assert.match(src, /is-right/);
  assert.match(css, /\.mtime-wheel\{/);
  assert.match(css, /\.mtime-band\{/);
  assert.match(css, /\.mtime-col\{[^}]*scroll-snap-type:y mandatory/);
  assert.match(css, /\.msel\.is-right \.mtime-pop\{left:auto;right:0\}/);
});


test('ドラムロール: 分の一覧を作り直したら、前のスクロール位置ではなく、選んでいる分を帯に合わせる（5分おきでない値が消えると項目がずれ、帯の数字と値が食い違うため）', () => {
  const src = read('js/app-timepick.js');
  const at = src.indexOf('if(minsKey!==lastMinsKey){');
  assert.ok(at >= 0, '分の一覧を作り直す箇所がある');
  const block = src.slice(at, src.indexOf('\n    }', at));
  assert.match(block, /scrollToVal\(colM,\s*p\[1\],\s*false\)/);
  assert.doesNotMatch(block, /^\s*colM\.scrollTop=sm;\s*$/m, '値があるときに、前の位置をそのまま戻さない');
});

test('ドラムロール: 空の欄は、スクロールが止まっても「完了」を押しても値を入れない（任意の「終了」に勝手に 09:00 が入らない）', () => {
  const src = read('js/app-timepick.js');
  const snap = src.slice(src.indexOf('function wireSnap('), src.indexOf('/* パネル：開く・閉じる'));
  assert.doesNotMatch(snap, /if\(!p\s*\|\|/, '空のとき（!p）に put しない');
  assert.equal((snap.match(/if\(p && p\[[01]\]!==v\) put\(/g) || []).length, 2, '時と分のどちらも、値があるときだけ合わせる');
  const done = src.slice(src.indexOf('e.target.closest(".mtime-done")'), src.indexOf('e.target.closest(".mtime-clear")'));
  assert.doesNotMatch(done, /put\(/, '「完了」は値を入れずに閉じる');
});

/* ---- 振る舞いテスト（軽量 DOM スタブで enhanceTime を実際に動かす） ---- */
function makeTimeHarness(initial = '', { required = false } = {}) {
  const timers = new Map();
  let nextTimer = 1;
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  const clearTimer = (id) => timers.delete(id);
  const flushTimers = (maxMs = 500) => {
    for (const [id, t] of [...timers.entries()]) {
      if (t.ms <= maxMs) { timers.delete(id); t.fn(); }
    }
  };
  let activeElement = null;
  function makeClassList(el) {
    const set = new Set();
    const sync = () => { el._className = [...set].join(' '); };
    return {
      add: (...cs) => { cs.forEach((c) => c && set.add(c)); sync(); },
      remove: (...cs) => { cs.forEach((c) => set.delete(c)); sync(); },
      contains: (c) => set.has(c),
      _replace: (str) => { set.clear(); String(str || '').split(/\s+/).filter(Boolean).forEach((c) => set.add(c)); sync(); },
    };
  }
  function makeEl(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      type: '',
      hidden: false,
      disabled: false,
      required: false,
      scrollTop: 0,
      offsetWidth: 268,
      parentNode: null,
      children: [],
      _value: '',
      _text: '',
      _className: '',
      set className(v) { el.classList._replace(v); },
      get className() { return el._className; },
      set textContent(v) {
        el._text = String(v);
        if (v === '') el.children = [];
      },
      get textContent() { return el._text; },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      appendChild: (c) => { c.parentNode = el; el.children.push(c); return c; },
      insertBefore: (n, ref) => {
        n.parentNode = el;
        const i = el.children.indexOf(ref);
        if (i >= 0) el.children.splice(i, 0, n); else el.children.push(n);
        return n;
      },
      contains: (node) => {
        if (node === el) return true;
        return el.children.some((c) => c.contains(node));
      },
      closest: (sel) => {
        let cur = el;
        while (cur) {
          if (sel.startsWith('.') && cur.classList.contains(sel.slice(1))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector: (sel) => {
        const mAttr = /^\[([\w-]+)="([^"]*)"\]$/.exec(sel);
        const match = (n) => {
          if (mAttr) return n.getAttribute(mAttr[1]) === mAttr[2];
          if (sel.startsWith('.')) return n.classList.contains(sel.slice(1));
          return false;
        };
        const walk = (n) => {
          for (const c of n.children) {
            if (match(c)) return c;
            const hit = walk(c);
            if (hit) return hit;
          }
          return null;
        };
        return walk(el);
      },
      getBoundingClientRect: () => ({ left: 20, top: 100, right: 140, bottom: 144, width: 120, height: 44 }),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        if (!listeners.has(ev)) return;
        listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
      },
      dispatchEvent: (ev) => {
        ev.target = ev.target || el;
        let stopped = false;
        const origStop = ev.stopPropagation;
        ev.stopPropagation = () => { stopped = true; if (origStop) origStop.call(ev); };
        let cur = el;
        while (cur && !stopped) {
          (cur._listeners.get(ev.type) || []).forEach((fn) => fn(ev));
          cur = cur.parentNode;
        }
      },
      _listeners: listeners,
      focus: () => { activeElement = el; },
      scrollTo: ({ top }) => { el.scrollTop = top; },
    };
    el.classList = makeClassList(el);
    return el;
  }
  function HTMLInputElement() {}
  Object.defineProperty(HTMLInputElement.prototype, 'value', {
    configurable: true,
    get() { return this._value; },
    set(v) { this._value = String(v); },
  });
  const doc = {
    createElement: (tag) => makeEl(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
    get activeElement() { return activeElement; },
  };
  const win = {
    innerWidth: 390,
    innerHeight: 844,
    document: doc,
    HTMLInputElement,
    Event: function (type) { this.type = type; this.preventDefault = () => {}; this.stopPropagation = () => {}; },
    matchMedia: () => ({ matches: false }),
    setTimeout: setTimer,
    clearTimeout: clearTimer,
  };
  const c = vm.createContext({ ...win, window: win, document: doc, HTMLInputElement, Event: win.Event, setTimeout: setTimer, clearTimeout: clearTimer });
  vm.runInContext(read('js/app-timepick.js'), c);
  const parent = makeEl('div');
  const inp = Object.assign(makeEl('input'), { id: 't1', required, _value: initial });
  Object.setPrototypeOf(inp, HTMLInputElement.prototype);
  parent.appendChild(inp);
  let changes = 0;
  inp.addEventListener('change', () => { changes++; });
  c.enhanceTime(inp, {});
  const btn = parent.querySelector('.msel-btn');
  const pop = parent.querySelector('.mtime-pop');
  const [colH, colM] = pop.querySelector('.mtime-wheel').children.filter((x) => x.classList.contains('mtime-col'));
  const doneBtn = pop.querySelector('.mtime-done');
  return {
    inp, btn, pop, colH, colM, doneBtn, flushTimers,
    get changes() { return changes; },
    get active() { return activeElement; },
  };
}

test('振る舞い: 空の任意欄は開いてスクロールし「完了」を押しても空のまま（change も送らない）', () => {
  const h = makeTimeHarness('', { required: false });
  h.btn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  h.flushTimers(200);
  h.colH.scrollTop = 12 * 44;
  h.colH.dispatchEvent({ type: 'scroll' });
  h.colM.scrollTop = 6 * 44;
  h.colM.dispatchEvent({ type: 'scroll' });
  h.flushTimers(200);
  h.doneBtn.dispatchEvent({ type: 'click', target: h.doneBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(h.inp.value, '');
  assert.equal(h.changes, 0);
  assert.equal(h.pop.hidden, true);
});

test('振る舞い: 10:42 から分を 50 へスクロールすると、42 が消えて繰り上がっても scrollTop が 50 の行（10×44）に合う', () => {
  const h = makeTimeHarness('10:42', { required: true });
  h.btn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  h.flushTimers(200);
  const before = h.colM.children.map((x) => x.getAttribute('data-v'));
  const idx50Before = before.indexOf('50');
  assert.equal(idx50Before, 11, '42 が入っている間、50 は添字 11');
  h.colM.scrollTop = idx50Before * 44;
  h.colM.dispatchEvent({ type: 'scroll' });
  h.flushTimers(200);
  assert.equal(h.inp.value, '10:50');
  const after = h.colM.children.map((x) => x.getAttribute('data-v'));
  assert.ok(!after.includes('42'), '42 が一覧から消える');
  const idx50After = after.indexOf('50');
  assert.equal(idx50After, 10, '50 は添字 10 に繰り上がる');
  assert.equal(h.colM.scrollTop, idx50After * 44, 'scrollTop が繰り上がり後の 50 の位置と一致する');
});

test('振る舞い: 10:00 から 12:00 へ変えても Esc で 10:00 に戻る。矢印キーだけでは値を変えない', () => {
  const h = makeTimeHarness('10:00', { required: true });
  h.btn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  h.flushTimers(200);
  const opt10 = h.colH.querySelector('[data-v="10"]');
  opt10.focus();
  h.pop.dispatchEvent({ type: 'keydown', key: 'ArrowDown', target: opt10, preventDefault() {}, stopPropagation() {} });
  assert.equal(h.active.getAttribute('data-v'), '11');
  assert.equal(h.colH.scrollTop, 11 * 44);
  h.colH.dispatchEvent({ type: 'scroll' });
  h.flushTimers(200);
  assert.equal(h.inp.value, '10:00', '矢印キーのスクロールでは確定しない');
  const opt12 = h.colH.querySelector('[data-v="12"]');
  h.pop.dispatchEvent({ type: 'click', target: opt12, preventDefault() {}, stopPropagation() {} });
  assert.equal(h.inp.value, '12:00');
  h.pop.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(h.inp.value, '10:00', 'Esc で開いたときの値に戻る');
  assert.equal(h.pop.hidden, true);
});

