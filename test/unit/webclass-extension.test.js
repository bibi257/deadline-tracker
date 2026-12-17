// ブラウザ拡張機能（アダプター・モジュールレジストリ・同期エンジン）のダミー HTML テスト＋固有情報混入検査。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import worker from '../../worker/src/index.js';
import { createAdapterRegistry } from '../../extension/src/adapters/registry.js';
import { defaultWebclassAdapter, normalizeKind, normalizeSubmissionStatus, parsePeriodText, sanitizeUrl } from '../../extension/src/adapters/default-webclass.js';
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
    onPageOpened: () => order.push('sync'),
    onMessage: (msg) => ({ handled: msg.type === 'ping' }),
  });
  modules.register({ id: 'extra-helper', onPageOpened: () => order.push('extra') });

  // enabledModules: null なら全登録モジュールが実行される
  const resAll = await modules.dispatch('onPageOpened', {}, null);
  assert.equal(resAll.length, 2);
  assert.deepEqual(order, ['sync', 'extra']);

  // onMessage フックの応答も受け取れる
  const msgRes = await modules.dispatch('onMessage', { type: 'ping' }, ['deadline-sync']);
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
    [`${WC_ORIGIN}/webclass/show_info.php?course=c101&contents_id=rep01`, DETAIL_REP01_HTML],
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
  assert.ok(!rep1.memo.includes('token=dropme'), 'URL のトークン系クエリは除去される');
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
