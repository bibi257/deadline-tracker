// よく使うもの（設定画面の先頭の欄）。アクセスキーの読み取り（actionCfConfig）・Discord への送信（sendDigest）・欄の状態（quickState）・
// 設定の節にトグルが無いこと・openSyncKeyEntry（キーの欄へのスクロール）・4つのボタンの置き場所を確かめる。
// 同期・読み込みが終わってから解決する Promise は cf-sync.test.js で確かめている。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

// ---- sendMail：Worker の /api/mail（target=auto）に POST し、結果を statusEl に書く ----
function mailCtx(respond) {
  const toasts = [];
  const seen = [];
  const ctx = loadAppFunctions(['sendMail', 'syncHint'], {
    location: { origin: ORIGIN },
    toast: (m) => toasts.push(m),
    fetch: async (url, opts) => { seen.push({ url, opts }); return respond(); },
    Response,
  });
  return { ctx, toasts, seen };
}

test('sendMail: 成功したら件名つきで「送信しました」と書き、トーストを出す。送信先は /api/mail?target=auto（POST）', async () => {
  const { ctx, toasts, seen } = mailCtx(() => new Response(JSON.stringify({ ok: true, subject: '締切（今日）3件' }), { status: 200 }));
  const status = { textContent: '' };
  await ctx.sendMail({ headers: { Authorization: 'Bearer k' } }, status);
  assert.equal(seen[0].url, `${ORIGIN}/api/mail?target=auto`);
  assert.equal(seen[0].opts.method, 'POST');
  assert.equal(seen[0].opts.headers.Authorization, 'Bearer k');
  assert.equal(status.textContent, '送信しました（件名：締切（今日）3件）。');
  assert.deepEqual(toasts, ['メールを送信しました']);
});

test('sendMail: 送信中は「Cloudflareから送信しています…」と書く', async () => {
  let during = '';
  const status = { textContent: '' };
  const ctx = loadAppFunctions(['sendMail', 'syncHint'], {
    location: { origin: ORIGIN },
    toast: () => {},
    fetch: async () => { during = status.textContent; return new Response(JSON.stringify({ ok: true, subject: 's' }), { status: 200 }); },
    Response,
  });
  await ctx.sendMail({ headers: {} }, status);
  assert.equal(during, 'Cloudflareから送信しています…');
});

test('sendMail: 失敗したらエラー文と助言を書き、トーストは出さない', async () => {
  const { ctx, toasts } = mailCtx(() => new Response(JSON.stringify({ ok: false, error: 'アクセスキーが違います' }), { status: 401 }));
  const status = { textContent: '' };
  await ctx.sendMail({ headers: {} }, status);
  assert.equal(status.textContent, '送信に失敗しました：アクセスキーが違います　→ 設定のアクセスキーが正しいか確認してください。');
  assert.deepEqual(toasts, []);
});

test('sendMail: 締切がまだ無いなど、Worker が 400 を返したら、そのエラー文を書く', async () => {
  const { ctx } = mailCtx(() => new Response(JSON.stringify({ ok: false, error: 'Gmail の設定が未設定か、締切データがまだありません' }), { status: 400 }));
  const status = { textContent: '' };
  await ctx.sendMail({ headers: {} }, status);
  assert.equal(status.textContent, '送信に失敗しました：Gmail の設定が未設定か、締切データがまだありません　→ Cloudflare のシークレットに GOOGLE_CLIENT_ID・GOOGLE_CLIENT_SECRET・GOOGLE_REFRESH_TOKEN・MAIL_TO が登録されているか、先に『Cloudflareに同期』でデータを保存したかを確認してください。');
});

test('sendMail: 通信そのものが失敗したら、通信状況を確かめるよう書く（例外にしない）', async () => {
  const { ctx } = mailCtx(() => { throw new Error('offline'); });
  const status = { textContent: '' };
  await ctx.sendMail({ headers: {} }, status); // 解決する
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

// ---- 設定の節のトグルを全廃した：settingsAccordion・_secOpen・sec-flat・.sec.acc が残っていないこと ----
test('設定の節に開け閉めのトグルを付けない（settingsAccordion・_secOpen・sec-flat・.sec.acc が無い）', () => {
  const src = appSourceAll();
  assert.doesNotMatch(src, /settingsAccordion/);
  assert.doesNotMatch(src, /_secOpen/);
  assert.doesNotMatch(src, /sec-flat/);
  const css = readFileSync(new URL('../../css/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.sec\.acc/);
});

// ---- openSyncKeyEntry：キーの入力欄まで、スクロールだけで移る（描き直さない） ----
test('openSyncKeyEntry: #syncKey を中央にスクロールし、画面は描き直さない', () => {
  const calls = [];
  const box = { scrollIntoView: (opts) => calls.push(opts) };
  const ctx = loadAppFunctions(['openSyncKeyEntry'], {
    document: { getElementById: (id) => (id === 'syncKey' ? box : null) },
    render: () => { throw new Error('render は呼ばない'); },
  });
  ctx.openSyncKeyEntry();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].block, 'center'); // vm 内で作られたオブジェクトなので、deepEqual ではなく中身で比べる
});

test('openSyncKeyEntry: #syncKey が無いときも例外にならない', () => {
  const ctx = loadAppFunctions(['openSyncKeyEntry'], {
    document: { getElementById: () => null },
    render: () => { throw new Error('render は呼ばない'); },
  });
  assert.doesNotThrow(() => ctx.openSyncKeyEntry());
});

// ---- 置き場所・節の並び（画面の組み立ては DOM が無いと動かせないので、ソースの並びで確かめる） ----
test('よく使うものの欄は、設定画面の先頭（目次とグループより前）に置き、5つのボタンの文言を持つ', () => {
  const src = appSourceAll();
  const at = src.indexOf('main.appendChild(quickActionsPanel());');
  assert.ok(at > 0, 'renderSettings の先頭で欄を置く');
  assert.ok(at < src.indexOf('settingsAssemble(groups);'), '目次・グループより前');
  for (const label of ['Cloudflareに同期', 'Cloudflareから読み込む', 'Discordへ送る', 'メールを送る', 'WebClass の CSV を取り込む']) {
    assert.ok(src.includes(`"${label}"`), `ボタン「${label}」`);
  }
});

test('「Discordへ今すぐ送信」の節と sendToDiscord は消えている（送信は欄の「Discordへ送る」に移った）', () => {
  const src = appSourceAll();
  assert.doesNotMatch(src, /function sendToDiscord\(/);
  assert.doesNotMatch(src, /今すぐ送信/);
});

// ---- quickRun：押したときの共通の動き（実行中の再押し・失敗時の復帰・設定を離れたときの結果の扱い） ----
// quickSink は app-settings.js で複数行の定義なので、同じ書き込み（_quickMsg へ覚える）をここで再現する
function runCtx(view = 'set') {
  const ctx = loadAppFunctions(['quickRun'], {
    _quickMsg: '', _quickBusy: false, view,
    render: () => { ctx.renders = (ctx.renders || 0) + 1; },
    document: { querySelectorAll: () => [] },
  });
  ctx.quickSink = { set textContent(v) { ctx._quickMsg = v; } };
  return ctx;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

test('quickRun: 処理が失敗しても _quickBusy は戻り、結果に理由を書く（次に押せる）', async () => {
  const ctx = runCtx();
  ctx.quickRun(() => Promise.reject(new Error('boom')));
  await flush();
  assert.equal(ctx._quickBusy, false, '失敗しても実行中のまま残らない');
  assert.equal(ctx._quickMsg, '処理できませんでした：boom');
});

test('quickRun: 実行中は2回目の呼び出しを受け付けない（処理は1回だけ動く）', async () => {
  const ctx = runCtx();
  let calls = 0;
  let finish;
  const job = () => { calls++; return new Promise((r) => { finish = r; }); };
  ctx.quickRun(job);
  ctx.quickRun(job);
  await flush();
  assert.equal(calls, 1, '実行中の2回目は job を呼ばない');
  assert.equal(ctx._quickBusy, true);
  finish();
  await flush();
  assert.equal(ctx._quickBusy, false, '終わったら戻る');
  ctx.quickRun(job);
  await flush();
  assert.equal(calls, 2, '終わったあとは再び押せる');
});

test('quickRun: 実行中に設定を離れたら、終わったあとに結果を残さない（次に設定を開いても古い結果が出ない）', async () => {
  const ctx = runCtx('set');
  let finish;
  ctx.quickRun(() => new Promise((r) => { finish = r; }));
  await flush();
  // 設定を離れる：render() が結果を消す（app-view.js の描き直し）。そのあと処理が結果を書いて終わる
  ctx.view = 'list';
  ctx._quickMsg = '';
  ctx.quickSink.textContent = '同期しました';
  finish();
  await flush();
  assert.equal(ctx._quickMsg, '', '設定の外で終わった結果は残さない');
  assert.equal(ctx.renders, undefined, '設定の外では render() を呼ばない');
});

test('quickRun: 設定の画面にいるまま終わったら、結果を残して描き直す', async () => {
  const ctx = runCtx('set');
  ctx.quickRun(() => { ctx.quickSink.textContent = '同期しました'; return Promise.resolve(); });
  await flush();
  assert.equal(ctx._quickMsg, '同期しました');
  assert.equal(ctx.renders, 1, '欄を描き直して結果を出す');
});

// ---- 半券の完了ボタン：未完了・未確認でない予定の、右の列に付き、「…」より前のキーボード順になる ----
test('カードの完了: 完了ボタン（.done-btn）は右列に付き、ほかの操作より先にフォーカスし、押すと complete(it, el)', () => {
  const src = appSourceAll();
  // 丸ボタンを出す条件（未確認でない・未完了・複製でない）と、付箋の右の列への追加
  assert.match(src, /var roundDone=!aiPending && !it\.done && !isCopy;/);
  assert.match(src, /<button type="button" class="done-btn" data-sfx="own" aria-label="完了にする" title="完了にする">✓<\/button>/);
  assert.match(src, /doneBtn\.onclick=function\(\)\{ complete\(it, el\); \};\s*el\.insertBefore\(doneBtn,el\.querySelector\("\.body"\)\);/);
  // 丸ボタンを出すカードは「…」を出して、ほかの操作をそこに畳む（完了は畳まない）
  assert.match(src, /if\(mainAct \|\| roundDone\)\{/);
  assert.doesNotMatch(src, /add\("完了にする",aiPending\?"":"main"/);
  // 未確認のものは、確認するが主の操作のまま。完了はふつうの操作として「…」の中へ
  assert.match(src, /if\(aiPending\) add\("完了にする"/);
});
