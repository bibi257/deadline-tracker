// よく使うもの（設定画面の先頭の欄）。アクセスキーの読み取り（actionCfConfig）・Discord への送信（sendDigest）・欄の状態（quickState）・
// トグルを外した節（sec-flat）が開け閉めされないこと（settingsAccordion）・4つのボタンの置き場所を確かめる。
// 同期・読み込みが終わってから解決する Promise は cf-sync.test.js で確かめている。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appSourceAll, loadAppFunctions } from '../support/appFns.js';

const ORIGIN = 'https://x.test';

// ---- actionCfConfig：入力欄があればそれ、無ければ保存したキー。キーの保存・削除・_cfAuthStopped の解除はしない ----
function keyCtx({ input, stored }) {
  const calls = { set: [], del: [] };
  const box = input === undefined ? null : { value: input };
  const ctx = loadAppFunctions(['actionCfConfig', 'cfConfigFor', 'getStoredCfConfig'], {
    document: { getElementById: (id) => (id === 'syncKey' ? box : null) },
    location: { origin: ORIGIN },
    secretGet: async (k) => (k === 'cf-key' ? (stored ?? null) : null),
    secretSet: async (...a) => { calls.set.push(a); return true; },
    secretDel: (...a) => { calls.del.push(a); },
    _cfAuthStopped: true,
  });
  return { ctx, calls };
}

test('actionCfConfig: 入力欄に値があれば、それで cfg を作る（保存はしない）', async () => {
  const { ctx, calls } = keyCtx({ input: '  typed-key  ', stored: 'stored-key' });
  const cfg = await ctx.actionCfConfig();
  assert.equal(cfg.kind, 'cf');
  assert.equal(cfg.api, `${ORIGIN}/api/data`);
  assert.equal(cfg.headers.Authorization, 'Bearer typed-key', '前後の空白を除いたキーを使う');
  assert.deepEqual(calls.set, [], '入力欄のキーは保存しない（secretSet を呼ばない）');
  assert.deepEqual(calls.del, [], 'secretDel も呼ばない');
  assert.equal(ctx._cfAuthStopped, true, '_cfAuthStopped は解除しない');
});

test('actionCfConfig: 入力欄が空なら、この端末に保存したキーを使う', async () => {
  const { ctx } = keyCtx({ input: '   ', stored: 'stored-key' });
  const cfg = await ctx.actionCfConfig();
  assert.equal(cfg.headers.Authorization, 'Bearer stored-key');
});

test('actionCfConfig: 入力欄が無く、保存したキーも無ければ null', async () => {
  const { ctx, calls } = keyCtx({ input: undefined, stored: undefined });
  assert.equal(await ctx.actionCfConfig(), null);
  assert.deepEqual(calls.set, []);
  assert.deepEqual(calls.del, []);
});

// ---- sendDigest：Worker の /api/digest に送り、結果を statusEl に書く ----
function digestCtx(respond) {
  const toasts = [];
  const seen = [];
  const ctx = loadAppFunctions(['sendDigest', 'syncHint'], {
    location: { origin: ORIGIN },
    toast: (m) => toasts.push(m),
    fetch: async (url, opts) => { seen.push({ url, opts }); return respond(); },
    Response,
  });
  return { ctx, toasts, seen };
}

test('sendDigest: 成功したら「送信しました（N通）」と書き、トーストを出す。送信先は /api/digest（POST）', async () => {
  const { ctx, toasts, seen } = digestCtx(() => new Response(JSON.stringify({ ok: true, sent: 2 }), { status: 200 }));
  const status = { textContent: '' };
  const cfg = { headers: { Authorization: 'Bearer k' } };
  await ctx.sendDigest(cfg, status);
  assert.equal(seen[0].url, `${ORIGIN}/api/digest`);
  assert.equal(seen[0].opts.method, 'POST');
  assert.equal(seen[0].opts.headers.Authorization, 'Bearer k');
  assert.equal(status.textContent, '送信しました（2通）。');
  assert.deepEqual(toasts, ['Discordへ送信しました']);
});

test('sendDigest: Worker がエラーを返したら、理由と次に確かめることを書く（トーストは出さない）', async () => {
  const { ctx, toasts } = digestCtx(() => new Response(JSON.stringify({ ok: false, error: 'アクセスキーが違います' }), { status: 401 }));
  const status = { textContent: '' };
  await ctx.sendDigest({ headers: {} }, status);
  assert.equal(status.textContent, '送信に失敗しました：アクセスキーが違います　→ 設定のアクセスキーが正しいか確認してください。');
  assert.deepEqual(toasts, []);
});

test('sendDigest: 通信そのものが失敗したら、通信状況を確かめるよう書く（例外にしない）', async () => {
  const { ctx } = digestCtx(() => { throw new Error('offline'); });
  const status = { textContent: '' };
  await ctx.sendDigest({ headers: {} }, status); // 解決する（呼び出し側の欄が止まらない）
  assert.equal(status.textContent, '送信に失敗しました。通信状況を確認してください。');
});

// ---- quickState：欄の状態（純粋な関数） ----
const stateOf = (cf, hasKey, authStopped) => {
  const { quickState } = loadAppFunctions(['quickState']);
  const s = quickState(cf, hasKey, authStopped);
  return { show: s.show, cloud: s.cloud, keyBtn: s.keyBtn, line: s.line };
};

test('quickState: Cloudflare から配信されていない（CF=false）ときは、同期の3つを出さず、理由だけ書く', () => {
  const s = stateOf(false, true, false);
  assert.equal(s.show, false);
  assert.equal(s.cloud, false);
  assert.match(s.line, /Worker の URL/);
});

test('quickState: 保存先を確かめている途中（CF=null）は、同期の3つを出すが押せない', () => {
  const s = stateOf(null, true, false);
  assert.equal(s.show, true);
  assert.equal(s.cloud, false);
  assert.equal(s.line, '保存先を確認しています…');
});

test('quickState: キーが止まっている（_cfAuthStopped）ときは押せず、キーを入れ直す案内と「入れる」を出す', () => {
  const s = stateOf(true, true, true);
  assert.equal(s.cloud, false);
  assert.equal(s.keyBtn, true);
  assert.match(s.line, /停止中/);
});

test('quickState: キーが保存されていないときも押せる（入力欄のキーで実行できるため）。状態の行で未設定を示し「入れる」を出す', () => {
  const s = stateOf(true, false, false);
  assert.equal(s.cloud, true);
  assert.equal(s.keyBtn, true);
  assert.equal(s.line, 'アクセスキーが未設定です。');
});

test('quickState: 普通の状態（キーあり・止まっていない）は、押せて「入れる」は出さない。状態の行は最終同期に任せる（空）', () => {
  const s = stateOf(true, true, false);
  assert.equal(s.show, true);
  assert.equal(s.cloud, true);
  assert.equal(s.keyBtn, false);
  assert.equal(s.line, '');
});

// ---- settingsAccordion：sec-flat の節は、見出しを押しても開け閉めしない ----
function fakeSec(classes, title) {
  const cls = new Set(classes);
  const head = { textContent: title, attrs: {}, tabIndex: -1, onclick: null, onkeydown: null, setAttribute(k, v) { this.attrs[k] = v; } };
  return {
    head,
    cls,
    classList: {
      contains: (c) => cls.has(c),
      add: (c) => { cls.add(c); },
      toggle: (c, on) => { const v = on === undefined ? !cls.has(c) : !!on; if (v) cls.add(c); else cls.delete(c); return v; },
    },
    querySelector: (sel) => (sel === ':scope > h3' ? head : null),
  };
}

test('settingsAccordion: sec-flat の節は開け閉めの見出しにしない（acc も見出しの操作も付けない）', () => {
  const { settingsAccordion } = loadAppFunctions(['settingsAccordion'], {}, ['_secOpen']);
  const flat = fakeSec(['sec', 'sec-flat'], '表示テーマ');
  settingsAccordion(flat);
  assert.equal(flat.cls.has('acc'), false, 'acc を付けない');
  assert.equal(flat.head.onclick, null, '見出しを押しても何も起きない');
  assert.equal(flat.head.attrs.role, undefined);

  const normal = fakeSec(['sec'], 'テンプレート'); // 対照：ふつうの節は今まで通り開け閉めになる
  settingsAccordion(normal);
  assert.equal(normal.cls.has('acc'), true);
  assert.equal(typeof normal.head.onclick, 'function');
});

// ---- 置き場所・節の並び（画面の組み立ては DOM が無いと動かせないので、ソースの並びで確かめる） ----
test('よく使うものの欄は、設定画面の先頭（目次とグループより前）に置き、4つのボタンの文言を持つ', () => {
  const src = appSourceAll();
  const at = src.indexOf('main.appendChild(quickActionsPanel());');
  assert.ok(at > 0, 'renderSettings の先頭で欄を置く');
  assert.ok(at < src.indexOf('settingsAssemble(groups);'), '目次・グループより前');
  for (const label of ['Cloudflareに同期', 'Cloudflareから読み込む', 'Discordへ送る', 'WebClass の CSV を取り込む']) {
    assert.ok(src.includes(`"${label}"`), `ボタン「${label}」`);
  }
});

test('「Discordへ今すぐ送信」の節と sendToDiscord は消えている（送信は欄の「Discordへ送る」に移った）', () => {
  const src = appSourceAll();
  assert.doesNotMatch(src, /function sendToDiscord\(/);
  assert.doesNotMatch(src, /今すぐ送信/);
});

test('トグルを外す節（sec-flat）は、決めた7つだけ', () => {
  const found = [...appSourceAll().matchAll(/class="sec sec-flat"><h3>([^<]+)<\/h3>/g)].map((m) => m[1]).sort();
  assert.deepEqual(found, [
    'WebClass の除外リスト', '当日リマインドの時刻', '効果音', '広い画面の並び',
    '表示テーマ', '登録したときの自動処理', '定時の通知が届いたか',
  ].sort());
});
