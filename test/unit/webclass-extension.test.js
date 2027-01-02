// ブラウザ拡張機能（アダプター・モジュールレジストリ・同期エンジン）のダミー HTML テスト＋固有情報混入検査。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import worker from '../../worker/src/index.js';
import { createAdapterRegistry } from '../../extension/src/adapters/registry.js';
import { defaultWebclassAdapter, extractClientRedirectUrl, normalizeKind, normalizeSubmissionStatus, parsePeriodText, sanitizeUrl } from '../../extension/src/adapters/default-webclass.js';
import { createModuleRegistry } from '../../extension/src/modules/registry.js';
import { runDeadlineSync } from '../../extension/src/modules/deadline-sync.js';
import { parseMiniHtml } from '../support/miniDom.js';
import { createD1 } from '../support/d1Shim.js';

const WC_ORIGIN = 'https://webclass.example.invalid';
const TR_ORIGIN = 'https://tracker.example.invalid';
const APP_KEY = 'a'.repeat(32);
const WC_TOKEN = 'w'.repeat(32);

const TOP_HTML = `<!doctype html><html><body>
  <section data-term-label="2026年度 後期">
    <a href="/webclass/course.php/c101/" data-course-id="c101">架空ソフトウェア工学(202600000000000101)</a>
    <a href="/webclass/course.php/c102/" data-course-id="c102">架空データ構造(202600000000000102)</a>
    <a href="/webclass/course.php/c101/logout">ログアウト</a>
  </section>
  <section data-term-label="2025年度 前期">
    <a href="/webclass/course.php/old01/" data-course-id="old01">過去期テスト科目(202500000000000001)</a>
  </section>
</body></html>`;

const COURSE_C101_HTML = `<!doctype html><html><body>
  <section data-contents-id="rep01" data-contents-name="第1回 レポート" data-contents-kind="レポート" data-due="2026/12/10 09:00 - 2026/12/20 23:59" data-status="未提出">
    <h4><a href="/webclass/do_contents.php?course=c101&contents_id=rep01&PHPSESSID=secret123">第1回 レポート</a></h4>
    <a class="detail" href="/webclass/show_info.php?course=c101&contents_id=rep01&acs_key=tmp">詳細</a>
  </section>
  <section data-contents-id="quiz01" data-contents-name="第1回 小テスト" data-contents-kind="小テスト" data-due="2026/12/21 18:00" data-status="未受験">
    <h4><a href="/webclass/do_contents.php?course=c101&contents_id=quiz01">第1回 小テスト</a></h4>
    <div class="cm-contentsList_description">制限時間15分。開始ボタンを押すと受験が始まります。</div>
  </section>
  <section data-contents-id="surv01" data-contents-name="授業アンケート" data-contents-kind="アンケート" data-due="2026/12/25 23:59" data-status="回答済み">
    <h4><a href="/webclass/do_contents.php?course=c101&contents_id=surv01">授業アンケート</a></h4>
  </section>
  <section data-contents-id="mat01" data-contents-name="第1回 講義資料" data-contents-kind="資料" data-due="-" data-status="">
    <h4><a href="/webclass/do_contents.php?course=c101&contents_id=mat01">第1回 講義資料</a></h4>
    <a class="detail" href="/webclass/show_info.php?course=c101&contents_id=mat01">詳細</a>
  </section>
  <section data-contents-id="unk01" data-contents-name="特別掲示" data-contents-kind="独自カテゴリ" data-due="" data-status="">
    <h4><a href="/webclass/do_contents.php?course=c101&contents_id=unk01">特別掲示</a></h4>
  </section>
</body></html>`;

const COURSE_C102_HTML = `<!doctype html><html><body>
  <section data-contents-id="rep02" data-contents-name="木構造の実装" data-contents-kind="課題" data-due="2026/12/22 23:59" data-status="提出済み">
    <h4><a href="/webclass/do_contents.php?course=c102&contents_id=rep02">木構造の実装</a></h4>
  </section>
</body></html>`;

const DETAIL_REP01_HTML = `<!doctype html><html><body>
  <main data-detail-body>
    <p>仕様書を読み、設計意図をまとめて提出してください。</p>
    <p>- [ ] 擬似チェック行</p>
    <a href="/webclass/file_down.php?file_name=spec.pdf&id=99&token=dropme">課題仕様書.pdf</a>
    <script>alert("xss")</script>
  </main>
  <form action="/webclass/start_test.php" method="post"><input type="submit" value="開始"></form>
</body></html>`;

const DETAIL_MAT01_HTML = `<!doctype html><html><body>
  <main data-detail-body>
    <p>第1回講義の配布資料です。復習に使ってください。</p>
    <a href="/webclass/files/lecture01.pdf">lecture01.pdf</a>
  </main>
</body></html>`;

function memoryStorage(init = {}) {
  const data = { ...init };
  return {
    data,
    async get(keys) {
      if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, data[k]]));
      return { [keys]: data[keys] };
    },
    async set(obj) {
      Object.assign(data, obj);
    },
  };
}

test('URL サニタイズ・種別正規化・提出状況正規化・期間日時解析', () => {
  assert.equal(
    sanitizeUrl('/webclass/do_contents.php?course=c1&PHPSESSID=abc&acs_t=1&id=5#top', `${WC_ORIGIN}/webclass/`),
    `${WC_ORIGIN}/webclass/do_contents.php?course=c1&id=5`,
  );
  assert.equal(sanitizeUrl('javascript:alert(1)', WC_ORIGIN), '');
  assert.equal(sanitizeUrl('http://insecure.example.invalid/a', WC_ORIGIN), '');

  assert.equal(normalizeKind('レポート'), '課題');
  assert.equal(normalizeKind('確認テスト'), '小テスト');
  assert.equal(normalizeKind('授業アンケート'), 'アンケート');
  assert.equal(normalizeKind('講義スライド資料'), '教材資料');
  assert.equal(normalizeKind('謎の独自種別'), 'その他');

  assert.equal(normalizeSubmissionStatus('提出済み'), 'submitted');
  assert.equal(normalizeSubmissionStatus('未提出'), 'unsubmitted');
  assert.equal(normalizeSubmissionStatus('Unsubmitted'), 'unsubmitted');
  assert.equal(normalizeSubmissionStatus('unanswered'), 'unsubmitted');
  assert.equal(normalizeSubmissionStatus('Not submitted'), 'unsubmitted');
  assert.equal(normalizeSubmissionStatus('閲覧済み'), 'viewed');
  assert.equal(normalizeSubmissionStatus(''), 'unknown');

  const p = parsePeriodText('2026/12/10 09:00 - 2026/12/20 23:59');
  assert.equal(p.dueAt, '2026-12-20T14:59:00.000Z');
  assert.equal(p.publishedDate, '2026-12-10');
  assert.equal(p.parseError, false);
  assert.equal(parsePeriodText('2026/02/30 10:00').parseError, true);
});

test('拡張ポイント: アダプターレジストリとモジュールレジストリへ追加登録し共存実行・無効化スキップできる', async () => {
  const adapters = createAdapterRegistry();
  adapters.register(defaultWebclassAdapter);
  adapters.register({
    ...defaultWebclassAdapter,
    id: 'custom-campus',
    name: '別キャンパス向けアダプター',
  });
  assert.deepEqual(adapters.list().map((a) => a.id), ['default-webclass', 'custom-campus']);
  assert.throws(() => adapters.register({ id: 'broken' }), /必須メソッド/);

  const modules = createModuleRegistry();
  const order = [];
  modules.register({
    id: 'deadline-sync',
    onAlarm: () => order.push('sync'),
    onMessage: (ctx) => ({ handled: ctx.opts.message.type === 'ping' }),
  });
  modules.register({ id: 'extra-helper', onAlarm: () => order.push('extra') });

  // enabledModules: null なら全登録モジュールが実行される
  const resAll = await modules.dispatch('onAlarm', {}, null);
  assert.equal(resAll.length, 2);
  assert.deepEqual(order, ['sync', 'extra']);

  // onMessage フックの応答も受け取れる
  const msgRes = await modules.dispatch('onMessage', { opts: { message: { type: 'ping' } } }, ['deadline-sync']);
  assert.equal(msgRes[0].result.handled, true);
});

test('パーサー安全性: NodeList script 除去・同一オリジン制限・logout.php 除外・termLabel 0件返却・リンク無し重複ID識別', () => {
  // miniDom が Array ではなく NodeList 互換であることを確認しつつ script 除去を検査
  const detailDoc = parseMiniHtml(DETAIL_REP01_HTML, `${WC_ORIGIN}/webclass/show_info.php`);
  assert.equal(Array.isArray(detailDoc.querySelector('[data-detail-body]').childNodes), false);
  const parsedDetail = defaultWebclassAdapter.parseDetailPage(detailDoc, {
    origin: WC_ORIGIN,
    baseUrl: `${WC_ORIGIN}/webclass/show_info.php`,
  });
  assert.ok(!parsedDetail.bodyText.includes('alert("xss")'));

  // 外部オリジン・/logout.php は除外され、termSections があって 0 件一致時は [] を返す（全期フォールバックしない）
  const topHtml = `<!doctype html><html><body>
    <section data-term-label="2026年度 後期">
      <a href="https://evil.example.invalid/phish" data-course-id="evil">外部リンク</a>
      <a href="/lms/logout.php" data-course-id="out1">ログアウト</a>
      <a href="/lms/course.php/c999/" data-course-id="c999">別パス科目</a>
    </section>
  </body></html>`;
  const topDoc = parseMiniHtml(topHtml, `${WC_ORIGIN}/lms/`);
  const coursesMatched = defaultWebclassAdapter.parseCourseList(topDoc, {
    origin: WC_ORIGIN,
    baseUrl: `${WC_ORIGIN}/lms/`,
    termLabel: '2026年度 後期',
  });
  assert.deepEqual(coursesMatched.map((c) => c.courseId), ['c999']);
  const coursesZero = defaultWebclassAdapter.parseCourseList(topDoc, {
    origin: WC_ORIGIN,
    baseUrl: `${WC_ORIGIN}/lms/`,
    termLabel: '2099年度 後期',
  });
  assert.deepEqual(coursesZero, []);

  // リンクも contents_id も無い重複項目でも一意な wcKey が生成され制御文字が除去される
  const courseDoc = parseMiniHtml(`<!doctype html><html><body>
    <section class="cl-contentsList_listGroupItem" data-contents-kind="資料" data-due=""><h4>配布\u0000資料</h4></section>
    <section class="cl-contentsList_listGroupItem" data-contents-kind="資料" data-due=""><h4>配布資料</h4></section>
  </body></html>`, `${WC_ORIGIN}/webclass/course.php/c1/`);
  const parsedCourse = defaultWebclassAdapter.parseCoursePage(courseDoc, {
    origin: WC_ORIGIN,
    baseUrl: `${WC_ORIGIN}/webclass/course.php/c1/`,
    courseId: 'c1',
    courseName: 'テスト科目',
  });
  assert.equal(parsedCourse.items.length, 2);
  assert.notEqual(parsedCourse.items[0].wcKey, parsedCourse.items[1].wcKey);
  assert.ok(!parsedCourse.items[0].wcKey.includes('\u0000'));
});

test('エンドツーエンド同期: ダミー HTML 抽出 → ホワイトリスト安全弁（詳細リンク無し do_contents 非取得・POST 0回）→ Worker D1 保存 → 差分キャッシュで詳細再取得スキップ', async () => {
  const env = { DB: createD1(), APP_KEY, WEBCLASS_SYNC_TOKEN: WC_TOKEN, NOW: () => 1_797_496_200 };
  await worker.fetch(new Request('https://x.test/api/health'), env);
  await worker.fetch(new Request('https://x.test/api/data', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${APP_KEY}`, 'If-Match': '0', 'CF-Connecting-IP': '1.1.1.1' },
    body: JSON.stringify({ items: [], categories: ['課題', '提出物', 'その他'], completions: [], updatedAt: '2026-12-16T00:00:00.000Z' }),
  }), env);

  const webclassCalls = [];
  const pages = new Map([
    [`${WC_ORIGIN}/webclass/`, TOP_HTML],
    [`${WC_ORIGIN}/webclass/course.php/c101/`, COURSE_C101_HTML],
    [`${WC_ORIGIN}/webclass/course.php/c102/`, COURSE_C102_HTML],
    [`${WC_ORIGIN}/webclass/show_info.php?course=c101&contents_id=rep01&acs_key=tmp`, DETAIL_REP01_HTML],
    [`${WC_ORIGIN}/webclass/show_info.php?course=c101&contents_id=mat01`, DETAIL_MAT01_HTML],
  ]);

  const fetchFn = async (url, init = {}) => {
    if (url.startsWith(TR_ORIGIN)) {
      const path = new URL(url).pathname + new URL(url).search;
      return worker.fetch(new Request(`https://x.test${path}`, {
        method: init.method || 'GET',
        headers: { 'CF-Connecting-IP': '1.1.1.1', ...(init.headers || {}) },
        body: init.body,
      }), env);
    }
    webclassCalls.push({ method: init.method || 'GET', url });
    const html = pages.get(url);
    if (!html) return new Response('not found', { status: 404 });
    return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  };

  const storage = memoryStorage();
  const settings = {
    webclassOrigin: WC_ORIGIN,
    trackerOrigin: TR_ORIGIN,
    syncToken: WC_TOKEN,
    term: '2026-fall',
    termLabel: '2026年度 後期',
  };
  const deps = {
    fetchFn,
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage,
    sleep: async () => {},
  };

  // 1回目同期
  const out1 = await runDeadlineSync(settings, deps, { trigger: 'manual' });
  assert.equal(out1.ok, true);
  assert.equal(out1.courses.length, 2, '過去期 old01 は除外され今期2科目のみ');
  assert.ok(out1.courses.every((c) => c.status === 'ok'), '詳細リンク無しの c102 もエラーにならず ok になる');
  assert.equal(out1.itemCount, 6, '全4種類＋未知種別＋2科目目の計6件が抜けなく取得される');
  assert.ok(webclassCalls.every((c) => c.method === 'GET'), 'WebClass へは GET 以外を一切送らない');
  assert.ok(!webclassCalls.some((c) => c.url.includes('do_contents.php')), '一覧の do_contents.php へ詳細取得しない');
  assert.ok(!webclassCalls.some((c) => c.url.includes('quiz01') || c.url.includes('surv01')), '小テスト・アンケートの詳細ページへ踏み込まない');
  assert.ok(!webclassCalls.some((c) => c.url.includes('file_down.php') || c.url.endsWith('.pdf')), '添付ファイル本体をダウンロードしない');

  // 期日帳 D1 の保存中身を検証
  const dataRes = await worker.fetch(new Request('https://x.test/api/data', {
    headers: { Authorization: `Bearer ${APP_KEY}`, 'CF-Connecting-IP': '1.1.1.1' },
  }), env);
  const saved = await dataRes.json();
  assert.equal(saved.data.items.length, 6);
  const rep1 = saved.data.items.find((x) => x.title === '第1回 レポート');
  assert.ok(rep1.memo.includes('課題仕様書.pdf: https://webclass.example.invalid/webclass/file_down.php?file_name=spec.pdf&id=99'));
  assert.ok(!rep1.memo.includes('token=dropme') && !rep1.memo.includes('acs_key=tmp'), 'URL のトークン系クエリは除去される');
  assert.ok(!rep1.memo.includes('alert("xss")'), 'script タグは本文に入らない');

  // 2回目同期：差分なしなので詳細ページ（show_info.php）は再取得しない
  const beforeCalls = webclassCalls.length;
  const out2 = await runDeadlineSync(settings, deps, { trigger: 'daily' });
  assert.equal(out2.ok, true);
  assert.equal(out2.server.docsChanged, false);
  const secondCalls = webclassCalls.slice(beforeCalls);
  assert.equal(secondCalls.length, 3, '2回目はトップ1回＋2科目のみ（詳細ページ再取得なし）');
  assert.ok(!secondCalls.some((c) => c.url.includes('show_info.php')));
});

test('ログイン切れ(画面・opaqueredirect)・件数急減・429停止・詳細失敗非キャッシュを正しく制御する', async () => {
  const failures = [];
  const baseDeps = (wcHandler, initStore = {}) => ({
    fetchFn: async (url, init = {}) => {
      if (url.startsWith(TR_ORIGIN)) {
        failures.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true, count: failures.length }), { status: 200 });
      }
      return wcHandler(url, init);
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage: memoryStorage(initStore),
    sleep: async () => {},
  });
  const settings = { webclassOrigin: WC_ORIGIN, trackerOrigin: TR_ORIGIN, syncToken: WC_TOKEN, term: '2026-fall', termLabel: '2026年度 後期' };

  // パスワード入力画面（ログイン切れ）
  const authOut = await runDeadlineSync(settings, baseDeps(() => new Response('<form action="/login.php"><input type="password" name="pw"></form>', { status: 200 })));
  assert.equal(authOut.ok, false);
  assert.equal(authOut.reason, 'auth_expired');
  assert.equal(failures.at(-1).body.reason, 'auth_expired');

  // 外部 SSO リダイレクト（opaqueredirect）も auth_expired 扱い
  const redirOut = await runDeadlineSync(settings, baseDeps(() => ({
    type: 'opaqueredirect',
    ok: false,
    status: 0,
    headers: new Headers({ Location: 'https://idp.example.invalid/sso' }),
  })));
  assert.equal(redirOut.ok, false);
  assert.equal(redirOut.reason, 'auth_expired');

  // 429 受信時はリトライせず即時停止し rate_limited を返す
  let rateCalls = 0;
  const rateOut = await runDeadlineSync(settings, baseDeps(() => {
    rateCalls += 1;
    return new Response('too many requests', { status: 429 });
  }));
  assert.equal(rateOut.ok, false);
  assert.equal(rateOut.reason, 'rate_limited');
  assert.equal(rateCalls, 1, '429 ではリトライせず即時終了する');

  // 件数急減（前回 4 科目あったのに今回 1 科目に急減）
  const dropOut = await runDeadlineSync(
    settings,
    baseDeps(() => new Response('<a href="/webclass/course.php/c1/">科目1</a>', { status: 200 }), {
      dtWcLastCounts: { term: '2026-fall', courses: 4, items: 20, at: 1 },
    }),
  );
  assert.equal(dropOut.ok, false);
  assert.equal(dropOut.reason, 'count_drop');
  assert.equal(failures.at(-1).body.reason, 'count_drop');

  // 詳細取得失敗時は detailCache に記録せず、成功時は inlineBody より詳細本文を優先保持する
  let detailCalls = 0;
  let lastSyncedPayload = null;
  const storage = memoryStorage();
  const detailCourseHtml = `<!doctype html><html><body>
    <section data-contents-id="rep9" data-contents-name="詳細リトライ課題" data-contents-kind="課題" data-due="2026/12/24 23:59" data-status="未提出">
      <div class="cm-contentsList_description">短い概要</div>
      <a class="detail" href="/webclass/show_info.php?course=c101&contents_id=rep9">詳細</a>
    </section>
  </body></html>`;
  const oneCourseTop = `<!doctype html><html><body>
    <section data-term-label="2026年度 後期"><a href="/webclass/course.php/c101/" data-course-id="c101">テスト科目</a></section>
  </body></html>`;

  const failDetailDeps = {
    fetchFn: async (url, init = {}) => {
      if (url.startsWith(TR_ORIGIN)) {
        if (url.includes('/api/webclass/sync')) lastSyncedPayload = JSON.parse(init.body);
        return new Response(JSON.stringify({ ok: true, docsChanged: true, summary: {} }), { status: 200 });
      }
      if (url.endsWith('/webclass/')) return new Response(oneCourseTop, { status: 200 });
      if (url.includes('/course.php/c101/')) return new Response(detailCourseHtml, { status: 200 });
      detailCalls += 1;
      if (detailCalls === 1) return new Response('not found', { status: 404 });
      return new Response('<main data-detail-body>詳細ページの本文です。</main>', { status: 200 });
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage,
    sleep: async () => {},
  };
  await runDeadlineSync(settings, failDetailDeps);
  assert.deepEqual(storage.data.dtWcItemCache, {}, '詳細取得失敗時はキャッシュに保存しない');
  assert.equal(lastSyncedPayload.items[0].detailMissing, true, '控えも無いので、未取得の印を付けて送る（#218）');

  const okRetry = await runDeadlineSync(settings, failDetailDeps);
  assert.equal(okRetry.ok, true);
  assert.equal(detailCalls, 2, '前回失敗した詳細はキャッシュされず再取得される');
  const cachedKey = Object.keys(storage.data.dtWcItemCache)[0];
  assert.equal(storage.data.dtWcItemCache[cachedKey].bodyText, '詳細ページの本文です。');

  // 3回目もキャッシュから詳細本文を優先復元する（概要で上書きしない）
  const cachedOut = await runDeadlineSync(settings, failDetailDeps);
  assert.equal(cachedOut.ok, true);
  assert.equal(detailCalls, 2, 'キャッシュ済み詳細は再取得しない');
  assert.equal(cachedOut.courses[0].status, 'ok');
  assert.equal(lastSyncedPayload.items[0].bodyText, '詳細ページの本文です。');
});

test('コース入室URL(/course.php/.../login?acs_=...)のトークン保持・誤判定防止と CORS越境SSOプローブ', async () => {
  // 1. detectLoginRequired: コース入室 URL / フォームはログイン切れにせず、本来の login.php 等のみ検知する
  const courseLoginDoc = parseMiniHtml(
    '<!doctype html><html><body><form action="/webclass/course.php/c101/login" method="post"></form></body></html>',
    `${WC_ORIGIN}/webclass/course.php/c101/login?acs_=tok123`,
  );
  assert.equal(defaultWebclassAdapter.detectLoginRequired({
    doc: courseLoginDoc,
    responseUrl: `${WC_ORIGIN}/webclass/course.php/c101/login?acs_=tok123`,
    expectedOrigin: WC_ORIGIN,
    status: 200,
  }), false);

  const realLoginDoc = parseMiniHtml(
    '<!doctype html><html><body><form action="/webclass/login.php" method="post"></form></body></html>',
    `${WC_ORIGIN}/webclass/login.php`,
  );
  assert.equal(defaultWebclassAdapter.detectLoginRequired({
    doc: realLoginDoc,
    responseUrl: `${WC_ORIGIN}/webclass/course.php/c101/`,
    expectedOrigin: WC_ORIGIN,
    status: 200,
  }), true);
  assert.equal(defaultWebclassAdapter.detectLoginRequired({
    doc: parseMiniHtml('<html></html>', `${WC_ORIGIN}/webclass/login.php`),
    responseUrl: `${WC_ORIGIN}/webclass/login.php`,
    expectedOrigin: WC_ORIGIN,
    status: 200,
  }), true);

  // 2. courseFetchUrl / detailFetchUrl は acs_ を保持して redirect:'follow' で GET し、送信データとキャッシュには acs_ や FetchUrl を残さない
  const storage = memoryStorage();
  const calls = [];
  let sentSyncPayload = null;
  const topWithAcs = `<!doctype html><html><body>
    <section data-term-label="2026年度 後期">
      <a href="/webclass/course.php/c101/login?acs_=tok123" data-course-id="c101">架空科目A</a>
    </section>
  </body></html>`;
  const courseWithAcsDetail = `<!doctype html><html><body>
    <form action="/webclass/course.php/c101/login" method="get"></form>
    <section data-contents-id="rep01" data-contents-name="レポート1" data-contents-kind="課題" data-due="2026/12/24 23:59" data-status="未提出">
      <a href="/webclass/do_contents.php?course=c101&contents_id=rep01&acs_=itok">レポート1</a>
      <a class="detail" href="/webclass/show_info.php?course=c101&contents_id=rep01&acs_=dtok">詳細</a>
    </section>
  </body></html>`;

  const followDeps = {
    fetchFn: async (url, init = {}) => {
      if (url.startsWith(TR_ORIGIN)) {
        if (url.includes('/api/webclass/sync')) sentSyncPayload = JSON.parse(init.body);
        return new Response(JSON.stringify({ ok: true, docsChanged: true, summary: {} }), { status: 200 });
      }
      calls.push({ url, redirect: init.redirect });
      if (url.endsWith('/webclass/')) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => topWithAcs };
      }
      if (url === `${WC_ORIGIN}/webclass/course.php/c101/login?acs_=tok123`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => courseWithAcsDetail };
      }
      if (url === `${WC_ORIGIN}/webclass/show_info.php?course=c101&contents_id=rep01&acs_=dtok`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => DETAIL_MAT01_HTML };
      }
      return new Response('unexpected url: ' + url, { status: 404 });
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage,
    sleep: async () => {},
  };
  const settings = { webclassOrigin: WC_ORIGIN, trackerOrigin: TR_ORIGIN, syncToken: WC_TOKEN, term: '2026-fall', termLabel: '2026年度 後期' };
  const okOut = await runDeadlineSync(settings, followDeps);
  assert.equal(okOut.ok, true);
  assert.ok(calls.length === 3 && calls.every((c) => c.redirect === 'follow'));
  assert.ok(calls.some((c) => c.url.includes('acs_=tok123')));
  assert.ok(calls.some((c) => c.url.includes('acs_=dtok')));

  const rawPayloadStr = JSON.stringify(sentSyncPayload);
  const rawCacheStr = JSON.stringify(storage.data.dtWcItemCache);
  assert.ok(!rawPayloadStr.includes('acs_'), '同期ペイロードに acs_ クエリを含めない');
  assert.ok(!rawPayloadStr.includes('detailFetchUrl') && !rawPayloadStr.includes('courseFetchUrl'));
  assert.ok(!rawCacheStr.includes('acs_') && !rawCacheStr.includes('detailFetchUrl'));

  // 3. redirect:'follow' が CORS 例外 (TypeError) を投げた後、redirect:'manual' プローブが opaqueredirect なら即座に auth_expired
  const ssoCalls = [];
  const ssoOut = await runDeadlineSync(settings, {
    fetchFn: async (url, init = {}) => {
      if (url.startsWith(TR_ORIGIN)) return new Response(JSON.stringify({ ok: true, count: 1 }), { status: 200 });
      ssoCalls.push(init.redirect);
      if (init.redirect === 'follow') throw new TypeError('Failed to fetch');
      return { type: 'opaqueredirect', ok: false, status: 0, headers: new Headers() };
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage: memoryStorage(),
    sleep: async () => {},
  });
  assert.equal(ssoOut.ok, false);
  assert.equal(ssoOut.reason, 'auth_expired');
  assert.deepEqual(ssoCalls, ['follow', 'manual'], 'SSO 越境リダイレクト時はリトライせず 1 回のプローブで終了');

  // 4. follow と manual の両方が TypeError を投げる純粋な通信断では fetch_error にフォールバックする
  const netOut = await runDeadlineSync(settings, {
    fetchFn: async (url) => {
      if (url.startsWith(TR_ORIGIN)) return new Response(JSON.stringify({ ok: true, count: 1 }), { status: 200 });
      throw new TypeError('Failed to fetch');
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage: memoryStorage(),
    sleep: async () => {},
  });
  assert.equal(netOut.ok, false);
  assert.equal(netOut.reason, 'fetch_error');
});

test('JS/metaリダイレクト追跡・外部SSO遮断・4KB超ページ非誤爆・acsローテーション・着地失敗検知', async () => {
  const baseCourseUrl = `${WC_ORIGIN}/webclass/course.php/c101/login?acs_=tok1`;
  // 1. 短い JS / meta リダイレクト抽出・拒否条件の検証
  assert.deepEqual(
    extractClientRedirectUrl('<script>window.location.href="/webclass/course.php/c101/?acs_=tok2";</script>', baseCourseUrl, WC_ORIGIN),
    { url: `${WC_ORIGIN}/webclass/course.php/c101/?acs_=tok2`, authRedirect: false },
  );
  assert.deepEqual(
    extractClientRedirectUrl('<meta content="0; url=/webclass/course.php/c101/?acs_=meta1" http-equiv="refresh">', baseCourseUrl, WC_ORIGIN),
    { url: `${WC_ORIGIN}/webclass/course.php/c101/?acs_=meta1`, authRedirect: false },
  );
  assert.deepEqual(
    extractClientRedirectUrl('<script>location.replace("https://idp.example.invalid/sso");</script>', baseCourseUrl, WC_ORIGIN),
    { url: 'https://idp.example.invalid/sso', authRedirect: true },
  );
  assert.deepEqual(
    extractClientRedirectUrl('<script>location.assign("/webclass/login.php");</script>', baseCourseUrl, WC_ORIGIN),
    { url: `${WC_ORIGIN}/webclass/login.php`, authRedirect: true },
  );
  assert.equal(
    extractClientRedirectUrl('<script>location.href="javascript:alert(1)";</script>', baseCourseUrl, WC_ORIGIN),
    null,
  );
  const largeWithLocation = `<!doctype html><html><body>${'a'.repeat(4200)}<script>location.href="/webclass/other";</script></body></html>`;
  assert.equal(extractClientRedirectUrl(largeWithLocation, baseCourseUrl, WC_ORIGIN), null);

  // 2. コース巡回時の JS リダイレクト追跡 + セッション共通 acs_ ローテーション追従 + 4KB超ページ誤爆防止
  const topHtml = `<!doctype html><html><body>
    <section data-term-label="2026年度 後期">
      <a href="/webclass/course.php/c101/login?acs_=tok1" data-course-id="c101">科目1</a>
      <a href="/webclass/course.php/c102/login?acs_=tok1" data-course-id="c102">科目2</a>
    </section>
  </body></html>`;
  const courseBodyHtml = (cid, title) => `<!doctype html><html><body>
    <script>/* ダミー制御スクリプト: 4KB超なのでリダイレクト扱いしない */ var dummy="x"; if(false){location.href="/webclass/ignored";}</script>
    <div style="display:none">${'x'.repeat(4200)}</div>
    <section class="list-group-item cl-contentsList_listGroupItem" data-contents-id="${cid}">
      <h4 class="cm-contentsList_contentName"><a href="/webclass/do_contents.php?set_contents_id=${cid}&acs_=tok2">${title}</a></h4>
      <div class="cl-contentsList_categoryLabel">レポート</div>
    </section>
  </body></html>`;

  const requestedUrls = [];
  let sentPayload = null;
  const storage = memoryStorage();
  const settings = { webclassOrigin: WC_ORIGIN, trackerOrigin: TR_ORIGIN, syncToken: WC_TOKEN, term: '2026-fall', termLabel: '2026年度 後期' };
  const okOut = await runDeadlineSync(settings, {
    fetchFn: async (url, init = {}) => {
      if (url.startsWith(TR_ORIGIN)) {
        if (url.includes('/api/webclass/sync')) sentPayload = JSON.parse(init.body);
        return new Response(JSON.stringify({ ok: true, docsChanged: true, summary: { added: 2 } }), { status: 200 });
      }
      requestedUrls.push(url);
      if (url === `${WC_ORIGIN}/webclass/`) return new Response(topHtml, { status: 200 });
      if (url === `${WC_ORIGIN}/webclass/course.php/c101/login?acs_=tok1`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => '<script>window.location.href="/webclass/course.php/c101/?acs_=tok2";</script>' };
      }
      if (url === `${WC_ORIGIN}/webclass/course.php/c101/?acs_=tok2`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => courseBodyHtml('rep101', '課題101') };
      }
      if (url === `${WC_ORIGIN}/webclass/course.php/c102/login?acs_=tok2`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => '<meta http-equiv="refresh" content="0;url=/webclass/course.php/c102/?acs_=tok2">' };
      }
      if (url === `${WC_ORIGIN}/webclass/course.php/c102/?acs_=tok2`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => courseBodyHtml('rep102', '課題102') };
      }
      return new Response('unexpected: ' + url, { status: 404 });
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage,
    sleep: async () => {},
  });
  assert.equal(okOut.ok, true);
  assert.equal(okOut.itemCount, 2);
  assert.ok(requestedUrls.includes(`${WC_ORIGIN}/webclass/course.php/c102/login?acs_=tok2`), '2科目目でローテーション済み acs_ が使われる');
  assert.ok(!JSON.stringify(sentPayload).includes('acs_'), '同期ペイロードに acs_ が残らない');
  assert.ok(!JSON.stringify(storage.data.dtWcItemCache).includes('acs_'), 'キャッシュに acs_ が残らない');

  // 3. JS リダイレクトで外部 SSO へ飛ぶ場合は即 auth_expired（外部 URL へ GET しない）
  const ssoCalled = [];
  const authOut = await runDeadlineSync(settings, {
    fetchFn: async (url) => {
      if (url.startsWith(TR_ORIGIN)) return new Response(JSON.stringify({ ok: true, count: 1 }), { status: 200 });
      ssoCalled.push(url);
      if (url === `${WC_ORIGIN}/webclass/`) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => topHtml };
      }
      if (url.includes('/course.php/c101/')) {
        return { ok: true, status: 200, url, headers: new Headers(), text: async () => '<script>location.href="https://idp.example.invalid/sso";</script>' };
      }
      return new Response('unexpected', { status: 404 });
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage: memoryStorage(),
    sleep: async () => {},
  });
  assert.equal(authOut.ok, false);
  assert.equal(authOut.reason, 'auth_expired');
  assert.ok(!ssoCalled.some((u) => u.includes('idp.example.invalid')));

  // 4. コース取得がトップ画面へ戻された場合は 0 件成功とせず failed 扱い
  const oneCourseTop = '<!doctype html><html><body><section data-term-label="2026年度 後期"><a href="/webclass/course.php/c101/" data-course-id="c101">科目1</a></section></body></html>';
  const bouncedOut = await runDeadlineSync(settings, {
    fetchFn: async (url) => {
      if (url.startsWith(TR_ORIGIN)) return new Response(JSON.stringify({ ok: true, docsChanged: false, summary: {} }), { status: 200 });
      if (url === `${WC_ORIGIN}/webclass/`) return new Response(oneCourseTop, { status: 200 });
      return { ok: true, status: 200, url: `${WC_ORIGIN}/webclass/`, headers: new Headers(), text: async () => oneCourseTop };
    },
    parseHtml: async (html, url) => parseMiniHtml(html, url),
    storage: memoryStorage(),
    sleep: async () => {},
  });
  assert.equal(bouncedOut.ok, true);
  assert.equal(bouncedOut.courses[0].status, 'failed');
  assert.equal(bouncedOut.courses[0].reason, 'fetch_error');
});

test('実WebClass互換DOM構造（種別ラベル・利用可能期間・開放期間・data-end-date・提出回数/再提出・set_contents_id）とWorker保存状態', async () => {
  const openPeriod = parsePeriodText('2026/12/01 09:00:00 -');
  assert.equal(openPeriod.dueAt, null);
  assert.equal(openPeriod.publishedDate, '2026-12-01');
  assert.equal(openPeriod.parseError, false);

  const endUnix = String(Math.floor(Date.UTC(2026, 11, 29, 14, 59, 0) / 1000)); // 2026/12/29 23:59 JST
  const topHtml = '<!doctype html><html><body><section data-term-label="2026年度 後期"><a href="/webclass/course.php/c201/">架空演習</a></section></body></html>';
  const courseHtml = `<!doctype html><html><body>
    <section class="list-group-item cl-contentsList_listGroupItem" data-contents-id="repA" data-contents-name="第1回 レポート" data-end-date="0" data-exec-count="0" data-resubmit-available="0">
      <div class="cl-contentsList_content">
        <div class="cl-contentsList_contentInfo">
          <h4 class="cm-contentsList_contentName"><a href="/webclass/do_contents.php?reset_status&amp;set_contents_id=repA">第1回 レポート</a></h4>
          <div class="cl-contentsList_categoryLabel">レポート</div>
          <div class="cm-contentsList_contentDetailListItem">
            <div class="cm-contentsList_contentDetailListItemLabel">利用可能期間</div>
            <div class="cm-contentsList_contentDetailListItemData">2026/12/01 09:00 - 2026/12/28 23:59:59</div>
          </div>
        </div>
      </div>
    </section>
    <section class="list-group-item cl-contentsList_listGroupItem" data-contents-id="repB" data-contents-name="再提出レポート" data-end-date="${endUnix}" data-exec-count="1" data-resubmit-available="1">
      <div class="cl-contentsList_content">
        <div class="cl-contentsList_contentInfo">
          <h4 class="cm-contentsList_contentName"><a href="/webclass/do_contents.php?reset_status&amp;set_contents_id=repB">再提出レポート</a></h4>
          <div class="cl-contentsList_categoryLabel">課題</div>
        </div>
        <div class="cl-contentsList_contentDetail">
          <div class="cl-contentsList_contentDetailList">
            <div class="cl-contentsList_contentDetailListItem"><div class="cl-contentsList_contentDetailListItemData">再提出可（提出済み1回）</div></div>
          </div>
        </div>
      </div>
    </section>
    <section class="list-group-item cl-contentsList_listGroupItem" data-contents-id="repC" data-contents-name="完了レポート" data-exec-count="1" data-resubmit-available="0">
      <div class="cl-contentsList_content">
        <div class="cl-contentsList_contentInfo">
          <h4 class="cm-contentsList_contentName"><a href="/webclass/do_contents.php?set_contents_id=repC">完了レポート</a></h4>
          <div class="cl-contentsList_categoryLabel">課題</div>
          <div class="cm-contentsList_contentDetailListItem">
            <div class="cm-contentsList_contentDetailListItemLabel">利用可能期間</div>
            <div class="cm-contentsList_contentDetailListItemData">2026/12/01 09:00 - 2026/12/27 23:59</div>
          </div>
        </div>
      </div>
    </section>
    <section class="list-group-item cl-contentsList_listGroupItem" data-contents-id="matD" data-contents-name="開放資料" data-end-date="0" data-exec-count="1" data-resubmit-available="0">
      <div class="cl-contentsList_content">
        <div class="cl-contentsList_contentInfo">
          <h4 class="cm-contentsList_contentName"><a href="/webclass/do_contents.php?set_contents_id=matD">開放資料</a></h4>
          <div class="cl-contentsList_categoryLabel">資料</div>
          <div class="cm-contentsList_contentDetailListItem">
            <div class="cm-contentsList_contentDetailListItemLabel">利用可能期間</div>
            <div class="cm-contentsList_contentDetailListItemData">2026/12/01 09:00 -</div>
          </div>
        </div>
      </div>
    </section>
    <section class="list-group-item cl-contentsList_listGroupItem" data-contents-id="matE" data-contents-name="未読資料" data-end-date="0" data-exec-count="0" data-resubmit-available="0">
      <div class="cl-contentsList_content">
        <div class="cl-contentsList_contentInfo">
          <h4 class="cm-contentsList_contentName"><a href="/webclass/do_contents.php?set_contents_id=matE">未読資料</a></h4>
          <div class="cl-contentsList_categoryLabel">資料</div>
        </div>
      </div>
    </section>
  </body></html>`;

  const env = { DB: createD1(), APP_KEY, WEBCLASS_SYNC_TOKEN: WC_TOKEN, NOW: () => 1_797_496_200 };
  await worker.fetch(new Request('https://x.test/api/health'), env);
  await worker.fetch(new Request('https://x.test/api/data', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${APP_KEY}`, 'If-Match': '0', 'CF-Connecting-IP': '1.1.1.1' },
    body: JSON.stringify({ items: [], categories: ['課題', '提出物', 'その他'], completions: [], updatedAt: '2026-12-16T00:00:00.000Z' }),
  }), env);

  const out = await runDeadlineSync(
    { webclassOrigin: WC_ORIGIN, trackerOrigin: TR_ORIGIN, syncToken: WC_TOKEN, term: '2026-fall', termLabel: '2026年度 後期' },
    {
      fetchFn: async (url, init = {}) => {
        if (url.startsWith(TR_ORIGIN)) {
          const path = new URL(url).pathname + new URL(url).search;
          return worker.fetch(new Request(`https://x.test${path}`, {
            method: init.method || 'GET',
            headers: { 'CF-Connecting-IP': '1.1.1.1', ...(init.headers || {}) },
            body: init.body,
          }), env);
        }
        if (url === `${WC_ORIGIN}/webclass/`) return new Response(topHtml, { status: 200 });
        if (url === `${WC_ORIGIN}/webclass/course.php/c201/`) return new Response(courseHtml, { status: 200 });
        return new Response('not found', { status: 404 });
      },
      parseHtml: async (html, url) => parseMiniHtml(html, url),
      storage: memoryStorage(),
      sleep: async () => {},
    },
  );
  assert.equal(out.ok, true);
  assert.equal(out.itemCount, 5);

  const dataRes = await worker.fetch(new Request('https://x.test/api/data', {
    headers: { Authorization: `Bearer ${APP_KEY}`, 'CF-Connecting-IP': '1.1.1.1' },
  }), env);
  const saved = await dataRes.json();
  const byTitle = Object.fromEntries(saved.data.items.map((it) => [it.title, it]));
  assert.equal(byTitle['第1回 レポート'].done, false);
  assert.equal(byTitle['第1回 レポート'].cat, '課題');
  assert.ok(byTitle['第1回 レポート'].due.startsWith('2026-12-28'));
  assert.ok(byTitle['第1回 レポート'].wcKey.endsWith(':c201:repA'));

  assert.equal(byTitle['再提出レポート'].done, false, '再提出可の課題は提出回数1でも自動完了しない');
  assert.ok(byTitle['再提出レポート'].due.startsWith('2026-12-29'));

  assert.equal(byTitle['完了レポート'].done, true);
  assert.equal(byTitle['開放資料'].done, true, '開始日のみの開放期間資料は締切超過扱いにならない');
  assert.equal(byTitle['開放資料'].allDay, true);
  assert.equal(byTitle['開放資料'].due.slice(0, 10), '2026-12-01');
  assert.equal(byTitle['未読資料'].done, true);
});

test('公開リポジトリ保護: extension/ と docs/WEBCLASS-IMPORT.md に固有大学ドメイン・実在学籍番号・秘密トークンが含まれない', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const walk = (dir) => {
    const out = [];
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
  const targets = [...walk(join(root, 'extension')), join(root, 'docs/WEBCLASS-IMPORT.md')];
  for (const file of targets) {
    const text = readFileSync(file, 'utf8');
    // example.ac.jp 以外の実在大学ドメインが含まれないこと
    const acDomains = text.match(/[a-z0-9.-]+\.ac\.jp/gi) || [];
    for (const d of acDomains) assert.match(d, /(?:^|\.)example\.ac\.jp$/i, `${file} に固有ドメイン ${d} が含まれている`);
    assert.doesNotMatch(text, /\b\d{2}[A-Z]{2}\d{3}\b/, `${file} に実在学籍番号形式が含まれない`);
    assert.doesNotMatch(text, /\b(?:ghp_|github_pat_|sk-)[A-Za-z0-9_-]{10,}/, `${file} に秘密トークンが含まれない`);
  }
});

test('取り込みを始めるのは毎日の自動実行と手動だけ: ログイン・ページを開いた通知では WebClass へ一切アクセスせず、手動の同期と毎日の自動実行は動く', async (t) => {
  const manifest = JSON.parse(readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.content_scripts, undefined, 'WebClass のページにスクリプトを入れない');
  assert.ok(!manifest.permissions.includes('scripting'), 'ページへスクリプトを登録する権限を持たない');

  const listeners = {};
  const on = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  // 以前の版で「WebClass を開いたときに実行」をオンにして保存した設定が残っている端末
  const storage = memoryStorage({
    dtWcSettings: { webclassOrigin: WC_ORIGIN, trackerOrigin: TR_ORIGIN, syncToken: WC_TOKEN, term: '2026-fall', dailyHourJst: 0, pageTriggerEnabled: true },
  });
  const registered = [];
  const fetched = [];
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  t.after(() => { globalThis.chrome = saved.chrome; globalThis.fetch = saved.fetch; });
  globalThis.fetch = async (url) => { fetched.push(String(url)); return new Response('unauthorized', { status: 401 }); };
  globalThis.chrome = {
    storage: { local: storage },
    alarms: { get: async () => null, create: async () => {}, onAlarm: on('alarm') },
    permissions: { contains: async () => true },
    // 権限は外したが、登録が呼ばれないことを確かめるために代用品を残す（無いと、登録の処理が戻っても例外で気づけない）
    scripting: { unregisterContentScripts: async () => {}, registerContentScripts: async (list) => { registered.push(...list); } },
    runtime: { onInstalled: on('installed'), onStartup: on('startup'), onMessage: on('message'), getURL: (p) => p, getContexts: async () => [{}], sendMessage: async () => ({ ok: true, loginRequired: true }) },
    offscreen: { closeDocument: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };
  await import('../../extension/src/background.js');
  const send = (message) => new Promise((resolve) => { if (!listeners.message(message, { url: `${WC_ORIGIN}/webclass/` }, resolve)) resolve(null); });

  listeners.installed();
  listeners.startup();
  await send({ type: 'dt-wc:page-opened', url: `${WC_ORIGIN}/webclass/` });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(registered, [], 'ページにスクリプトを登録しない');
  assert.deepEqual(fetched, [], 'ログイン後のページ表示では何も取りに行かない');

  // 対照：手動の同期と毎日の自動実行は、今までどおり動く
  await send({ type: 'dt-wc:run-sync' });
  assert.ok(fetched.some((u) => u.startsWith(`${WC_ORIGIN}/webclass/`)), '「今すぐ同期」は動く');
  assert.equal(storage.data.dtWcLastRun.trigger, 'manual');
  assert.match(storage.data.dtWcLastRun.error, /ログインしてから「今すぐ同期」/, 'ログイン切れの表示に、次の操作を添える');
  assert.equal((await send({ type: 'dt-wc:get-state' })).dailyEnabled, true, '自動の取り込みのオン・オフをポップアップに渡す');
  delete storage.data.dtWcLastRun;
  listeners.alarm({ name: 'dt-wc-daily-check' });
  for (let i = 0; i < 50 && !storage.data.dtWcLastRun; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(storage.data.dtWcLastRun?.trigger, 'daily', '毎日の自動実行は動く');
});

test('締切の読み取り: 年月日・全角・24:00 を読み、読めない形は締切なしにせず解析失敗にする（#216）', () => {
  const read = (t) => { const p = parsePeriodText(t); return p.parseError ? 'error' : p.dueAt; };
  const due = '2026-12-20T14:59:00.000Z';
  for (const t of [
    '2026/12/20 23:59', '2026-12-20T23:59:00', '2026年12月20日 23:59', '2026年12月20日(日)23時59分', '2026/12/20（日） 23:59',
    '２０２６/１２/２０ ２３：５９', '2026/12/20 24:00', '締切：2026/12/20 23:59', '2026/12/20 23:59 (Exam)', '2026年12月1日 9時 ～ 2026年12月20日 23時59分',
  ]) assert.equal(read(t), due, t);
  assert.equal(read('2026年12月20日 9時'), '2026-12-20T00:00:00.000Z');
  for (const t of ['', '-', '－', '～', 'なし', '設定なし', '期限：なし', '締切なし', '無期限', '常時公開', '2026/12/01 09:00 -', '2026年12月1日 9時から', '2026/12/01 09:00 - なし']) {
    assert.equal(read(t), null, `締切なし: ${t}`);
  }
  for (const t of [
    '12/20 23:59', '2026/12/20', '2026年12月20日', '2026/12/20 25:00', '2026年12月20日 午後11:59', '2026/12/20 9:00 午後', '2026/12/20 11:59 PM', '次回の授業まで',
    '2026/12/01 09:00 - 12/20 23:59', '2026/12/01 09:00 - 2026/12/20', // 開始日時を締切にしない
    '2026/12/01 09:00 - 未定', '2026/12/01 09:00〜後日', '2026/12/01 09:00 - TBD', '2026/12/01 09:00 - ?', // 未認識の終了側で開始日時を締切にしない
    '2026/12/20 23:59 (更新 2026/12/01 09:00)', // 前後が逆：あとに並ぶ更新日を締切にしない
    '2026/12/01 09:00 - 2026/12/20 23:59 (2026/12/25 12:00 採点)', // 3つ以上の日時：どれが締切か決められない
  ]) assert.equal(read(t), 'error', t);
});

test('締切の読み取り: 表示の文字が読めなくても data-end-date があれば使い、日付らしいのに読めない値は解析失敗にする（#216）', () => {
  const parse = (attr, text) => defaultWebclassAdapter.parseCoursePage(parseMiniHtml(`<html><body>
    <section class="cl-contentsList_listGroupItem" data-contents-id="a1" data-contents-name="架空レポート" ${attr}>
      <div class="cl-contentsList_categoryLabel">課題</div><div class="cm-contentsList_period">${text}</div>
    </section></body></html>`, WC_ORIGIN), { origin: WC_ORIGIN, courseId: 'c1', courseName: '架空演習', baseUrl: `${WC_ORIGIN}/webclass/` }).items[0];
  const unix = String(Date.UTC(2026, 11, 20, 14, 59) / 1000);
  const viaAttr = parse(`data-end-date="${unix}"`, '12/20 23:59');
  assert.equal(viaAttr.dueAt, '2026-12-20T14:59:00.000Z');
  assert.equal(viaAttr.dueParseError, false);
  const badAttr = parse('data-end-date="12/20 23:59"', '2026/10/01 09:00 -');
  assert.equal(badAttr.dueParseError, true);
  assert.equal(badAttr.publishedDate, null, 'data-end-date の解析失敗時は古い公開日を残さない');
  assert.equal(parse('data-end-date="12/20 23:59"', '').dueParseError, true);
  for (const none of ['0', '-1', 'null', '0000-00-00 00:00:00']) assert.equal(parse(`data-end-date="${none}"`, '').dueParseError, false, none);
});

/** 架空の WebClass（科目の一覧・科目ページ・詳細ページ）を動かす。返す options で、詳細ページの応答や提出状況を変えられる */
function fakeWebclass({ courses = 1, itemsPerCourse = 1 } = {}) {
  const w = { status: '未提出', detail: () => new Response('<main data-detail-body>指示：800字で書く。<a href="/webclass/file_down.php?id=1">要項.pdf</a></main>', { status: 200 }), sent: [], details: 0, clock: 0, tick: 0 };
  const ids = Array.from({ length: courses }, (_, i) => `k${i + 1}00`);
  w.storage = memoryStorage();
  w.deps = {
    fetchFn: async (url, init = {}) => {
      if (url.startsWith(TR_ORIGIN)) {
        if (url.includes('/api/webclass/sync')) w.sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, docsChanged: true, summary: {} }), { status: 200 });
      }
      w.clock += w.tick;
      if (url.endsWith('/webclass/')) return new Response(`<section data-term-label="2026年度 後期">${ids.map((id) => `<a href="/webclass/course.php/${id}/" data-course-id="${id}">架空科目${id}</a>`).join('')}</section>`, { status: 200 });
      if (url.includes('/course.php/')) {
        const id = /course\.php\/(\w+)/.exec(url)[1];
        return new Response(Array.from({ length: itemsPerCourse }, (_, i) => `<section data-contents-id="${id}r${i}" data-contents-name="架空課題${i}" data-contents-kind="課題" data-due="2026/12/24 23:59" data-status="${w.status}"><a class="detail" href="/webclass/show_info.php?course=${id}&contents_id=${id}r${i}">詳細</a></section>`).join(''), { status: 200 });
      }
      w.details += 1;
      return w.detail(w.details);
    },
    parseHtml: async (html, url) => parseMiniHtml(`<!doctype html><html><body>${html}</body></html>`, url),
    storage: w.storage, sleep: async () => {}, now: () => w.clock,
  };
  w.run = (opts) => runDeadlineSync({ webclassOrigin: WC_ORIGIN, trackerOrigin: TR_ORIGIN, syncToken: WC_TOKEN, term: '2026-fall', termLabel: '2026年度 後期' }, w.deps, opts);
  return w;
}

test('詳細ページだけ取れなかった回は、前の控えの本文・添付で送る（#218）', async () => {
  const w = fakeWebclass();
  await w.run();
  const [before] = w.sent.at(-1).items;
  assert.match(before.bodyText, /800字で書く/);
  assert.equal(before.attachments.length, 1);
  assert.equal(before.detailMissing, undefined);

  const good = w.detail;
  w.status = '提出済み'; // 一覧が変わると、詳細も取り直す
  w.detail = () => new Response('not found', { status: 404 });
  const out = await w.run();
  const [failed] = w.sent.at(-1).items;
  assert.equal(failed.submissionStatus, 'submitted');
  assert.equal(failed.bodyText, before.bodyText);
  assert.deepEqual(failed.attachments, before.attachments);
  assert.equal(failed.detailMissing, undefined, '控えがあるので、未取得ではない');
  assert.equal(out.courses[0].status, 'partial');

  w.detail = good;
  const count = w.details;
  await w.run();
  assert.equal(w.details, count + 1, '取れなかった詳細は、次の回に取り直す');
});

test('時間切れで回れなかった科目があるときは、partialRun を付けて送る。詳細だけの時間切れには付けない（#225）', async () => {
  const w = fakeWebclass({ courses: 4 });
  w.tick = 100_000; // 1回の通信に100秒かかることにする
  const out = await w.run();
  assert.equal(out.ok, true);
  assert.equal(out.budgetExceeded, true);
  assert.equal(w.sent.at(-1).partialRun, true);
  assert.ok(w.sent.at(-1).courses.length < 4);
  assert.equal(out.unvisitedCourses, 4 - w.sent.at(-1).courses.length);

  const d = fakeWebclass({ courses: 1, itemsPerCourse: 5 });
  d.tick = 50_000;
  const out2 = await d.run();
  assert.equal(out2.budgetExceeded, true);
  assert.equal(d.sent.at(-1).partialRun, undefined, '科目の一覧は全部見られている');
  assert.ok(d.sent.at(-1).items.some((it) => it.detailMissing), '取れなかった詳細には、未取得の印が付く');
});

test('詳細の控えは途中でも保存し、止められても次の回は続きから取る。試し実行では保存しない（#225）', async () => {
  const w = fakeWebclass({ itemsPerCourse: 15 });
  const good = w.detail;
  w.detail = (n) => (n > 12 ? new Response('busy', { status: 429 }) : good());
  assert.equal((await w.run({ dry: true })).ok, false);
  assert.equal(w.storage.data.dtWcItemCache, undefined);
  w.details = 0;
  assert.equal((await w.run()).reason, 'rate_limited');
  assert.equal(Object.keys(w.storage.data.dtWcItemCache).length, 10);
  w.details = 0;
  w.detail = good;
  assert.equal((await w.run()).ok, true);
  assert.equal(w.details, 5, '残りの5件だけを取る');
});

test('詳細の控えの途中の保存に失敗しても、取れた詳細はそのまま送り、取得の失敗に数えない（#225）', async () => {
  const w = fakeWebclass({ itemsPerCourse: 12 });
  const set = w.storage.set;
  let failed = 0;
  w.storage.set = async (v) => {
    if (!failed && v.dtWcItemCache) { failed += 1; throw new Error('QUOTA_BYTES quota exceeded'); }
    return set.call(w.storage, v);
  };
  const out = await w.run();
  assert.equal(failed, 1);
  assert.equal(out.courses[0].status, 'ok');
  assert.equal(w.sent.at(-1).items.filter((it) => /800字で書く/.test(it.bodyText)).length, 12);
});

test('除外科目の設定で科目が半分以下になっても同期でき、設定を変えずに急減したときは従来どおり止める（#253）', async () => {
  const w = fakeWebclass({ courses: 6, itemsPerCourse: 2 });
  // 1回目: 6科目すべてで正常同期
  const out1 = await w.run();
  assert.equal(out1.ok, true);
  assert.equal(out1.courses.length, 6);
  assert.equal(w.storage.data.dtWcLastCounts.courses, 6);
  assert.ok(w.storage.data.dtWcLastCounts.scopeKey, '対象設定の指紋を保存する');

  // 2回目: 除外科目に 3 科目を追加（6 → 3 科目、半分）しても急減にならず同期できる
  const baseSettings = {
    webclassOrigin: WC_ORIGIN,
    trackerOrigin: TR_ORIGIN,
    syncToken: WC_TOKEN,
    term: '2026-fall',
    termLabel: '2026年度 後期',
    excludedCourseIds: ['k100', 'k200', 'k300'],
  };
  const out2 = await runDeadlineSync(baseSettings, w.deps);
  assert.equal(out2.ok, true, '設定変更による減少は count_drop で止めない');
  assert.equal(out2.courses.length, 3);
  assert.equal(w.sent.at(-1).courses.length, 3);
  assert.equal(w.storage.data.dtWcLastCounts.courses, 3, '基準を新しい3科目に更新する');

  // 3回目: 設定を変えずに科目数が 3 → 1 に急減したら count_drop で止める
  const out3 = await runDeadlineSync(baseSettings, {
    ...w.deps,
    fetchFn: async (url, init) => {
      if (String(url).endsWith('/webclass/')) {
        return new Response('<section data-term-label="2026年度 後期"><a href="/webclass/course.php/k400/" data-course-id="k400">架空科目k400</a></section>', { status: 200 });
      }
      return w.deps.fetchFn(url, init);
    },
  });
  assert.equal(out3.ok, false);
  assert.equal(out3.reason, 'count_drop');
});

test('background.js: sender.id 検証・getContexts 未定義フォールバック・Offscreen タイムアウト時のロック解除（#267）', async (t) => {
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const listeners = { message: null };
  let createCalls = 0;
  let closeCalls = 0;
  let sendMessageMode = 'hang';
  const storageData = {
    dtWcSettings: {
      webclassOrigin: WC_ORIGIN,
      trackerOrigin: TR_ORIGIN,
      syncToken: WC_TOKEN,
      term: '2026-fall',
      termLabel: '2026年度 後期',
      enabledModules: ['deadline-sync'],
      adapterId: 'default-webclass',
    },
  };

  let onSendMessage = null;
  globalThis.chrome = {
    runtime: {
      id: 'ext-self-id',
      getURL: (p) => `chrome-extension://ext-self-id/${p}`,
      // getContexts を意図的に未定義にして Chrome 116 未満を模擬
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => { listeners.message = fn; } },
      sendMessage: () => {
        if (onSendMessage) onSendMessage();
        return sendMessageMode === 'hang' ? new Promise(() => {}) : Promise.resolve({ ok: true, loginRequired: false, data: [] });
      },
    },
    alarms: {
      get: async () => ({ name: 'dt-wc-daily' }),
      create: async () => {},
      onAlarm: { addListener: () => {} },
    },
    permissions: { contains: async () => true },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    storage: {
      local: {
        get: async (keys) => {
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, storageData[k]]));
          return { [keys]: storageData[keys] };
        },
        set: async (obj) => { Object.assign(storageData, obj); },
      },
    },
    offscreen: {
      createDocument: async () => { createCalls += 1; },
      closeDocument: async () => { closeCalls += 1; },
    },
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/webclass/failure')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(TOP_HTML, { status: 200 });
  };

  t.after(() => {
    globalThis.chrome = prevChrome;
    globalThis.fetch = prevFetch;
  });

  const { MSG } = await import('../../extension/src/constants.js');
  await import(`../../extension/src/background.js?t=${Date.now()}`);
  assert.equal(typeof listeners.message, 'function');

  // 1. 他拡張など sender.id が異なるメッセージは拒否する
  let responded = false;
  const retOther = listeners.message({ type: MSG.getState }, { id: 'other-ext-id' }, () => { responded = true; });
  assert.equal(retOther, false);
  assert.equal(responded, false);

  // 2. 自拡張の getState は応答する
  const state1 = await new Promise((resolve) => {
    const ret = listeners.message({ type: MSG.getState }, { id: 'ext-self-id' }, resolve);
    assert.equal(ret, true);
  });
  assert.equal(state1.ok, true);
  assert.equal(state1.running, false);

  // 3. Offscreen が応答不能になってもタイムアウトで終了し、running = false に戻り Offscreen も閉じられる
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = new Promise((resolve) => { onSendMessage = resolve; });
  const runPromise = new Promise((resolve) => {
    listeners.message({ type: MSG.runSync, dry: true }, { id: 'ext-self-id' }, resolve);
  });
  await sent;
  // parsePageViaOffscreen が setTimeout を登録した直後に 15 秒進める
  await Promise.resolve();
  t.mock.timers.tick(15001);
  const runRes = await runPromise;
  t.mock.timers.reset();

  assert.equal(createCalls, 1, 'getContexts 未定義でも Offscreen を生成できる');
  assert.ok(closeCalls >= 1, 'タイムアウト後に Offscreen を閉じる');
  assert.equal(runRes.ok, true);
  assert.equal(runRes.results[0].ok, false);
  assert.match(runRes.results[0].error, /タイムアウト/);

  // 同期完了後は running が false に戻っている
  const state2 = await new Promise((resolve) => {
    listeners.message({ type: MSG.getState }, { id: 'ext-self-id' }, resolve);
  });
  assert.equal(state2.running, false, 'タイムアウト後も running = true のまま残らない');
});


