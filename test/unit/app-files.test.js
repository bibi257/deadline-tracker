// 画面のスクリプトを機能ごとのファイル（app-*.js）に分けたあとの構造を守る。
// 再発検出: 新しいファイルを足したときに index.html・service-worker.js・APP_SCRIPTS のどれかを直し忘れる／
// 分けたファイルが即時関数で包まれて名前が共有できなくなる／同じ名前を2つのファイルで宣言して、後から読んだほうで黙って上書きされる／
// 名前が window の既存の名前（location・name など）とぶつかって、ブラウザの機能を壊す。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { APP_SCRIPTS } from '../../scripts/build.mjs';
import { loadAppFunctions } from '../support/appFns.js';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('一覧券: 残りだけの半券・同日2件目の省略・読み上げ名・題名編集・メモ印・完了の折り畳みを描画する', () => {
  const view = read('js/app-view.js');
  assert.match(view, /sameDay/);
  assert.match(view, /同じ日/);
  assert.match(view, /var accessible=dateLabel\+"、"\+statusLabel\+"、"\+it\.title/);
  assert.match(view, /class="title-open" aria-label="'\+escHtml\("編集: "\+it\.title\)/);
  assert.match(view, /class="memo-mark" aria-label="メモあり/);
  assert.match(view, /class="done-summary" aria-expanded="false"/);
  assert.match(view, /el\.classList\.toggle\("expanded"\)/);
  assert.match(view, /stub-pre/);
  assert.match(view, /memoChecklistHtml\(it\.memo/);
  assert.match(view, /\.title"\)\.appendChild\(doneBtn\)/);
});

test('cardOf を vm で動かす: 締切半券・同日2件目省略の読み上げ名と、完了券の開閉ボタンを確認', () => {
  function node(){ return { children:[], attrs:{}, appendChild(x){ this.children.push(x); }, setAttribute(k,v){ this.attrs[k]=v; }, getAttribute(k){ return this.attrs[k]; }, querySelector(){ return null; } }; }
  let article, summary, titleNode;
  function h(html){
    if(html.startsWith('<article')){
      titleNode=node();
      article={html, classList:{values:new Set(),toggle(k){ if(this.values.has(k)){this.values.delete(k);return false;}this.values.add(k);return true;}}, style:{setProperty(){}}, querySelector(sel){ if(sel==='.title-open')return node(); if(sel==='.memo-mark')return null; if(sel==='.title')return titleNode; if(sel==='.acts'){if(!this.acts){this.acts=node();this.acts.parentNode=node();this.acts.querySelector=()=>null;}return this.acts;} if(sel==='.body'){if(!this.body){this.body=node();this.body.insertBefore=(x)=>{summary=x;};}return this.body;} return null; }};
      return article;
    }
    const out=node();
    if(html.includes('done-summary')){ summary=out; out.attrs['aria-expanded']='false'; }
    return out;
  }
  const ctx=loadAppFunctions(['cardOf'], {
    h, DOW:['日','月','火','水','木','金','土'], cardStateOf:(it)=>({cls:it.done?'done':(Math.round((new Date(it.due).setHours(0,0,0,0)-new Date(2026,11,17))/86400000)<=3?'soon':'near'),badge:null}), remainText:(it)=>it.remain||({n:3,u:'日後',w:'水曜'}), daysBetween:(a,b)=>Math.round((new Date(b.getFullYear(),b.getMonth(),b.getDate())-new Date(2026,11,17))/86400000),
    tileNumClass:()=>'', progressOf:()=>20, isRepeating:()=>false, isStale:()=>false, parseItemDate:(it)=>new Date(it.due),
    escHtml:(x)=>String(x), fmtDay:(d)=>`${d.getMonth()+1}/${d.getDate()}`, isTimeBlock:()=>false, fmtTime:()=>'', fmtDue:()=> '締切',
    aiTagHtml:()=>'', itemColor:()=> '#123456', swatch:()=>'', catIcon:()=>'', classTagHtml:()=>'', wcDueHtml:()=>'', wireChecklist(){}, techoStyle:()=>false,
    toLocalISO:()=> '2026-12-17', tomorrowKey:()=> '2026-12-18', isRepeating:()=>false, isStale:()=>false,
    openDialog(){}, saveAsTemplate(){}, downloadICS(){}, complete(){}, confirm:()=>false, animateCardOut(){}, deleteItem(){},
    db:{completions:[],items:[]}, save(){}, render(){}, scheduleAutoSync(){}, unnotePickDone(){},
  });
  const due='2026-12-19T12:00:00';
  ctx.cardOf({id:'a',title:'予定A',due,cat:'仕事'});
  assert.match(article.html,/aria-label="12\/19、近い、予定A"/);
  assert.match(article.html,/<div class="left" aria-hidden="true"><span class="u stub-pre">あと<\/span><b class="n num">3<\/b><span class="u">日<\/span><\/div>/,'半券は「あと N日」だけ');
  assert.doesNotMatch(article.html,/12月|曜|同じ日/,'1件目の半券に日付・曜日・同じ日を出さない');
  ctx.cardOf({id:'a2',title:'予定A2',due,cat:'仕事'}, {sameDay:true});
  assert.match(article.html,/aria-label="12\/19、近い、予定A2"/,'同日2件目も読み上げは全文');
  assert.match(article.html,/class="card soon same-day"/);
  assert.match(article.html,/<div class="left" aria-hidden="true"><b class="n word">〃<\/b><span class="u">同じ日<\/span><\/div>/,'同日2件目の半券は見た目だけ「〃 同じ日」');
  const stubOf=(remain)=>{ ctx.cardOf({id:'x',title:'x',due,cat:'仕事',remain}); return article.html.match(/<div class="left"[^>]*>(.*?)<\/div>/)[1].replace(/<[^>]+>/g,' ').trim().replace(/\s+/g,' '); };
  assert.equal(stubOf({n:'999+',u:'日後'}),'あと 999+ 日','999+ にも「あと」を付ける');
  assert.equal(stubOf({n:0,u:'時間後',w:'今日'}),'まもなく 締切','1時間未満は「あと 0 時間」にしない');
  assert.equal(stubOf({n:5,u:'時間後',w:'今日'}),'あと 5 時間');
  assert.equal(stubOf({n:4,u:'日後開始'}),'あと 4 日で開始');
  assert.equal(stubOf({n:9,u:'日超過'}),'9 日超過');
  assert.equal(stubOf({n:'明日',u:'締切'}),'明日 締切');
  ctx.cardOf({id:'b',title:'完了予定',due,cat:'仕事',done:true});
  assert.ok(summary, '完了券に開閉ボタンを描画する');
  assert.equal(summary.attrs['aria-expanded'],'false');
  summary.onclick();
  assert.equal(summary.attrs['aria-expanded'],'true');
  assert.equal(article.classList.values.has('expanded'),true);
});
// 分けたファイル：app-*.js のうち app-calc.js（即時関数で DTCalc だけを出す）を除き、app.js を含める
const SPLIT = APP_SCRIPTS.filter((f) => (f.startsWith('js/app-') && f !== 'js/app-calc.js') || f === 'js/app.js');

test('index.html の script の並びは、theme-boot.js を除いて APP_SCRIPTS と同じ（?v= の有無を問わず全部拾う。読み込み順が一覧と食い違わない）', () => {
  const html = read('index.html').replace(/<!--[\s\S]*?-->/g, ''); // コメントの中の書き方の例（<script> など）は数えない
  const tags = [...html.matchAll(/<script src="([^"?]+)(?:\?v=[^"]*)?"><\/script>/g)].map((m) => m[1]);
  // 上の形に合わない script（属性の追加・インライン）があれば数が合わない
  assert.equal((html.match(/<script\b/g) || []).length, tags.length, 'この形に合わない <script> がある（属性つき・インラインなど）');
  assert.ok(tags.includes('js/theme-boot.js'), 'theme-boot.js が index.html に無い');
  assert.deepEqual(tags.filter((f) => f !== 'js/theme-boot.js'), APP_SCRIPTS);
});

test('js/ の中身は、APP_SCRIPTS と theme-boot.js のちょうど同じ集合（足し忘れも、余計なファイルが Worker から配信されるのも防ぐ）', () => {
  const listed = readdirSync(new URL('../../js/', import.meta.url)).map((f) => `js/${f}`).sort();
  assert.deepEqual(listed, ['js/theme-boot.js', ...APP_SCRIPTS].sort());
});

test('service-worker.js の CORE_FILES に、画面のスクリプトがすべて入っている（オフラインで開けるように）', () => {
  const core = /const CORE_FILES = \[([\s\S]*?)\];/.exec(read('service-worker.js'));
  assert.ok(core, 'CORE_FILES が見つからない');
  const files = [...core[1].matchAll(/"\.\/([^"]+)"/g)].map((m) => m[1]);
  for (const f of APP_SCRIPTS) assert.ok(files.includes(f), `${f} が CORE_FILES に無い`);
});

test('分けたファイル: 先頭の文は "use strict";（説明のコメントの後）。即時関数で包まない。それ単独で構文として読める', () => {
  for (const f of SPLIT) {
    const src = read(f);
    const body = src.replace(/^(\s*\/\/[^\n]*\n)*/, '');
    assert.match(body, /^"use strict";/, `${f}: 先頭が "use strict"; ではない`);
    assert.doesNotMatch(src, /^\(function/m, `${f}: 即時関数で包んでいる（名前が共有できなくなる）`);
    assert.doesNotMatch(src, /^\}\)\(\);\s*$/m, `${f}: 即時関数の閉じが残っている`);
    new vm.Script(src, { filename: f }); // 構文の誤りがあれば SyntaxError
  }
});

// 行頭の宣言（function・var・let・const）の名前を取り出す。var の1行に並ぶ名前（a=1, b=2）も、深さ0のカンマで分けて取る。
// 文字列とコメントは先に消す（中のカンマや = を名前と取り違えないため）
function topLevelNames(src) {
  const names = [];
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const fn = /^function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(lines[i]);
    if (fn) { names.push(fn[1]); continue; }
    if (!/^(var|let|const)\s/.test(lines[i])) continue;
    let stmt = '';
    for (let j = i; j < lines.length; j++) {
      stmt += `${lines[j]}\n`;
      if (/;\s*(\/\/.*)?$/.test(lines[j])) break;
    }
    const clean = stmt
      .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""')
      .replace(/^(\s*\/\/[^\n]*)$/gm, '')
      .replace(/\/\/[^\n]*/g, '');
    const decl = clean.replace(/^\s*(var|let|const)\s+/, '');
    let depth = 0, seg = '';
    const segs = [];
    for (const ch of decl) {
      if ('([{'.includes(ch)) depth++;
      if (')]}'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { segs.push(seg); seg = ''; } else seg += ch;
    }
    segs.push(seg.replace(/;\s*$/, ''));
    for (const s of segs) {
      const m = /^\s*([A-Za-z_$][\w$]*)/.exec(s);
      if (m) names.push(m[1]);
    }
  }
  return names;
}

test('一番上で宣言した名前（function・var）は、ファイルをまたいで重ならない（重なると後のファイルが黙って上書きする）', () => {
  const owner = new Map();
  for (const f of SPLIT) {
    for (const name of topLevelNames(read(f))) {
      assert.ok(!owner.has(name) || owner.get(name) === f, `${name} が ${owner.get(name)} と ${f} の両方で宣言されている`);
      owner.set(name, f);
    }
  }
  assert.ok(owner.has('render') && owner.has('db') && owner.has('playSfx'), '名前を読み取れている（取り出しの確かめ）');
});

test('一番上で宣言した名前は、window の既存の名前（location・name・open など）とぶつからない', () => {
  const WINDOW_NAMES = ['addEventListener', 'alert', 'blur', 'caches', 'close', 'closed', 'confirm', 'console', 'crypto', 'document', 'event', 'fetch', 'find', 'focus', 'frames', 'history', 'length', 'localStorage', 'location', 'name', 'navigator', 'opener', 'origin', 'parent', 'performance', 'print', 'prompt', 'screen', 'scroll', 'self', 'sessionStorage', 'status', 'stop', 'top', 'window', 'open', 'external', 'Image', 'Audio', 'Option', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'matchMedia', 'getComputedStyle', 'requestAnimationFrame', 'postMessage', 'scrollTo', 'scrollBy', 'undefined', 'NaN', 'Infinity', 'eval', 'Date', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Promise', 'Intl', 'Symbol', 'Map', 'Set', 'indexedDB', 'atob', 'btoa', 'getSelection', 'customElements', 'scrollX', 'scrollY', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'screenX', 'screenY', 'pageXOffset', 'pageYOffset', 'visualViewport', 'toolbar', 'menubar', 'locationbar', 'personalbar', 'statusbar', 'scrollbars', 'speechSynthesis', 'structuredClone', 'queueMicrotask', 'URL', 'URLSearchParams', 'TextDecoder', 'TextEncoder', 'AbortController', 'Headers', 'FormData', 'Request', 'Response', 'Blob', 'File', 'Event', 'Node', 'Element', 'Text', 'Notification', 'Worker'];
  const clash = [];
  for (const f of SPLIT) {
    for (const name of topLevelNames(read(f))) {
      if (WINDOW_NAMES.includes(name)) clash.push(`${name}（${f}）`);
      // on で始まる名前（onload・onclick など）は、window のイベント属性と同じ名前になるので使わない
      if (/^on[a-z]+$/.test(name)) clash.push(`${name}（${f}・on で始まる名前）`);
    }
  }
  assert.deepEqual(clash, [], '窓の既存の名前（または on で始まる名前）と同じ宣言がある');
});

// 読み込み順を実際に確かめる。偽の DOM（何を触っても自分自身を返す Proxy）の中で、theme-boot.js と APP_SCRIPTS を順に vm で実行する。
// 前のファイルで宣言されていない名前をトップレベルで使うと ReferenceError、let/const の再宣言は SyntaxError になり、ここで止まる。
// 偽の DOM が返すのは Proxy だけ。保存（localStorage）は空を返し、タイマー・通信・画面の描き直しは呼ばない（起動時の処理は動いても、外には何も出ない）。
function fakeObject() {
  const target = function () {};
  const proxy = new Proxy(target, {
    get(_t, key) {
      if (key === 'then') return undefined; // await されても止まらないように
      if (key === Symbol.toPrimitive) return () => '';
      if (key === Symbol.iterator) return function* () {};
      return proxy;
    },
    set() { return true; },
    apply() { return proxy; },
    construct() { return proxy; },
  });
  return proxy;
}
function makeSandbox() {
  const dom = fakeObject();
  const storage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {}, key: () => null, length: 0 };
  const noop = () => 0;
  // 起動処理は fetch(...).then や caches.x(...).then のように、戻り値に本物の Promise を期待する。
  // 偽の Proxy は Promise ではないので、決して解決しない Promise を返す（通信も保存もせず、then の連なりも止まる）。
  const pending = () => new Promise(() => {});
  const fakeCaches = { match: pending, open: pending, has: pending, delete: pending, keys: pending };
  // location は URL として読まれる（new URL(location.href) など）ので、Proxy ではなく実物の形にする
  const fakeLocation = { href: 'https://example.invalid/', origin: 'https://example.invalid', protocol: 'https:', host: 'example.invalid', hostname: 'example.invalid', pathname: '/', search: '', hash: '', assign() {}, replace() {}, reload() {}, toString: () => 'https://example.invalid/' };
  const sandbox = {
    document: dom, navigator: dom, location: fakeLocation, history: dom, screen: dom, matchMedia: dom, fetch: pending,
    crypto: dom, indexedDB: dom, caches: fakeCaches, Notification: dom, Image: dom, Audio: dom, Option: dom,
    localStorage: storage, sessionStorage: storage,
    setTimeout: noop, clearTimeout() {}, setInterval: noop, clearInterval() {},
    requestAnimationFrame: noop, cancelAnimationFrame() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    alert() {}, confirm: () => false, prompt: () => null, open: dom, postMessage() {}, scrollTo() {}, scrollBy() {},
    getComputedStyle: dom, getSelection: dom,
    URL, URLSearchParams, TextDecoder, TextEncoder, atob, btoa,
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
  };
  // ブラウザでは window が全体の名前空間。分けたファイルが root.X = … で出す名前を、ほかのファイルからトップレベルの名前として使えるようにする
  sandbox.window = sandbox.self = sandbox.top = sandbox.parent = sandbox.frames = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

test('theme-boot.js と分けたファイルを読み込み順に vm で実行しても例外が出ない（前のファイルの名前の使い忘れ・let/const の再宣言を検出する）', () => {
  const ctx = makeSandbox();
  for (const f of ['js/theme-boot.js', ...APP_SCRIPTS]) {
    try {
      new vm.Script(read(f), { filename: f }).runInContext(ctx);
    } catch (e) {
      assert.fail(`${f} の読み込み中に例外: ${e.name}: ${e.message}`);
    }
  }
});

test('theme-boot.js・app-calc.js・webclass-import.js が出す名前（THEMES・DTCalc・DTWebClass など）は、分けたファイルの宣言とぶつからない', () => {
  // theme-boot.js は即時関数の中で root.X = … として出すので、宣言の読み取りでは拾えない。出す名前は一覧で持つ
  const EXPORTED = ['THEMES', 'THEME_NAMES', 'resolveTheme', 'readSavedTheme', 'saveTheme', 'bootTheme', 'themePrefersDark', 'DTCalc', 'DTWebClass'];
  const EXPORTED_FROM = { THEMES: 'js/theme-boot.js', THEME_NAMES: 'js/theme-boot.js', resolveTheme: 'js/theme-boot.js', readSavedTheme: 'js/theme-boot.js', saveTheme: 'js/theme-boot.js', bootTheme: 'js/theme-boot.js', themePrefersDark: 'js/theme-boot.js', DTCalc: 'js/app-calc.js', DTWebClass: 'js/webclass-import.js' };
  // 一覧が実際の出し方と合っているか（出している行が無くなったら、このテストを直す）
  for (const name of EXPORTED) assert.match(read(EXPORTED_FROM[name]), new RegExp(`root\\.${name}\\s*=`), `${EXPORTED_FROM[name]} に root.${name} = の出し方が無い`);
  const declared = new Map();
  for (const f of SPLIT) for (const name of topLevelNames(read(f))) declared.set(name, f);
  for (const name of EXPORTED) assert.ok(!declared.has(name), `${name} が ${declared.get(name)} で宣言されている（${EXPORTED_FROM[name]} が出す名前と重なる）`);
});

test('DTCalc の名前: 画面のファイルが使う名前は、すべて app-store.js で受け取っている（受け取り忘れはブラウザで ReferenceError になる）', () => {
  const calc = read('js/app-calc.js');
  const m = /root\.DTCalc=\{([\s\S]*?)\};/.exec(calc);
  assert.ok(m, 'DTCalc の出す名前が見つからない');
  const keys = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split(':')[0].trim());
  const store = read('js/app-store.js');
  const received = new Set([...store.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*DTCalc\./g)].map((x) => x[1]));
  for (const f of SPLIT) {
    if (f === 'js/app-store.js') continue;
    const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const key of keys) {
      if (received.has(key)) continue;
      if (new RegExp(`\\b(function|var|let|const)\\s+${key}\\b`).test(src)) continue; // そのファイルで宣言している
      assert.ok(!new RegExp(`\\b${key}\\b`).test(src), `${f} が ${key} を使っているが、app-store.js で受け取っていない`);
    }
  }
});

test('cleanWcConfig と syncPayload: WebClass 取り込み設定の正規化と同期ペイロードへの含有', () => {
  const ctx = makeSandbox();
  for (const f of ['js/theme-boot.js', ...APP_SCRIPTS]) {
    new vm.Script(read(f), { filename: f }).runInContext(ctx);
  }
  const def = ctx.defaultWcConfig();
  assert.equal(def.kinds['課題'], true);
  assert.equal(def.cats['教材資料'], '資料');
  assert.equal(def.noDue, 'done');

  const cleaned = ctx.cleanWcConfig({
    kinds: { '小テスト': false, '不明': false },
    cats: { '課題': '  レポート  ', '不明': 'X' },
    noDue: 'skip',
    importSubmitted: false,
    autoComplete: false,
    skipSelfStudy: true,
    skipOptional: 'invalid',
  });
  assert.equal(cleaned.kinds['小テスト'], false);
  assert.equal(cleaned.kinds['課題'], true);
  assert.equal('不明' in cleaned.kinds, false);
  assert.equal(cleaned.cats['課題'], 'レポート');
  assert.equal(cleaned.noDue, 'skip');
  assert.equal(cleaned.importSubmitted, false);
  assert.equal(cleaned.autoComplete, false);
  assert.equal(cleaned.skipSelfStudy, true);
  assert.equal(cleaned.skipOptional, false);

  ctx.db.wcConfig = cleaned;
  const payload = JSON.parse(JSON.stringify(ctx.syncPayload()));
  assert.deepEqual(payload.wcConfig, JSON.parse(JSON.stringify(cleaned)));
});
