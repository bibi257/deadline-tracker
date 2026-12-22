// 画面を実際に動かして、よく使う流れを確かめる（npm run test:e2e）。データはすべて架空。
// 見た目の画像比較はしない（フォントの差で壊れやすいため）。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startApp } from '../support/appPage.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

const item = (id, title, due, extra = {}) => ({ id, title, due: at(due), cat: '課題', rep: 'none', done: false, ...extra });
const MINUTE = 61_000;
const focused = (page) => page.evaluate(() => document.activeElement.getAttribute('aria-label') || document.activeElement.textContent || document.activeElement.tagName);
const focusedCard = (page) => page.evaluate(() => document.activeElement.closest('.card')?.dataset.id ?? null);

test('登録すると一覧に出る。完了にすると「完了」の画面へ移り、「戻す」で一覧に戻る', async () => {
  const { page, card, tab, done } = await app.open();
  await page.locator('#fabAdd').click();
  await page.locator('#fTitle').fill('架空レポートを出す');
  await page.locator('#fDate-mdate').click();
  await page.locator('#fDate-calendar .mdate-sc', { hasText: '明日' }).click();
  await page.locator('#dlg button[value="save"]').click();
  await card('架空レポートを出す').waitFor();

  await card('架空レポートを出す').locator('.done-btn').click();
  await tab('done');
  await card('架空レポートを出す').locator('.done-summary').click();
  await card('架空レポートを出す').getByRole('button', { name: '戻す' }).click();
  await tab('list');
  await card('架空レポートを出す').waitFor();
  assert.equal(await page.evaluate(() => db.items[0].done), false);
  await done();
});

test('検索とカテゴリの絞り込み', async () => {
  const { page, card, done } = await app.open({ items: [item('a', '統計の課題', '12-24 10:00'), item('b', '図書の返却', '12-24 10:00', { cat: 'プライベート' })] });
  await page.getByRole('button', { name: 'タイトル・場所・メモで検索' }).click();
  await page.locator('#searchBox').fill('統計');
  await card('図書の返却').waitFor({ state: 'detached' });
  await card('統計の課題').waitFor();
  await page.locator('.search-row button').click();
  await card('図書の返却').waitFor();

  await page.locator('main .chip', { hasText: 'プライベート' }).first().click();
  await card('統計の課題').waitFor({ state: 'detached' });
  await card('図書の返却').waitFor();
  await done();
});

test('今週・時間割・カレンダー・完了・設定を開いても、エラーが出ない', async () => {
  const { page, tab, done } = await app.open({ items: [item('a', '統計の課題', '12-24 10:00'), item('b', '期間のある予定', '12-26 10:00', { start: at('12-23 10:00') })] });
  for (const view of ['week', 'tt', 'cal', 'done', 'list']) {
    await tab(view);
    assert.equal(await page.locator(`.tab[data-view="${view}"]`).getAttribute('aria-selected'), 'true', view);
    assert.notEqual((await page.locator('main').innerText()).trim(), '', view);
  }
  await page.locator('#gearBtn').click();
  await page.getByText('バックアップと復元').first().waitFor({ state: 'attached' });
  await done();
});

test('1分ごとの描き直しで、開いた「…」メニューとフォーカスを保つ。残り時間は進む（#221）', async () => {
  const { page, card, done } = await app.open({ items: [item('a', '今日の課題', '12-22 12:01'), item('b', '別の課題', '12-24 10:00')] });
  assert.match(await card('今日の課題').locator('.left').innerText(), /2\s*時間/);
  await card('別の課題').locator('.more-btn').click();
  const edit = card('別の課題').locator('.more').getByRole('button', { name: '編集' });
  await edit.focus();
  const before = await card('別の課題').elementHandle();

  await page.clock.runFor(MINUTE);
  assert.equal(await before.evaluate((el) => el.isConnected), false, '描き直しは行われている');
  assert.match(await card('今日の課題').locator('.left').innerText(), /1\s*時間/);
  assert.equal(await edit.isVisible(), true, 'メニューは開いたまま');
  assert.equal(await card('今日の課題').locator('.more').isVisible(), false, 'ほかのカードのメニューは開かない');
  assert.match(await focused(page), /編集/);
  assert.equal(await focusedCard(page), 'b');

  await card('別の課題').locator('.more-btn').click(); // 閉じたあとは、閉じたまま
  await page.clock.runFor(MINUTE);
  assert.equal(await edit.isVisible(), false);
  await done();
});

test('1分ごとの描き直しで、「別の日へ」の日付の選択が消えない。選ぶと移る（#221）', async () => {
  const { page, card, done } = await app.open({ items: [item('a', '移す課題', '12-24 10:00')] });
  await card('移す課題').locator('.more-btn').click();
  await card('移す課題').getByRole('button', { name: '別の日へ' }).click();
  const day = card('移す課題').locator('.mdate-day[data-date="2026-12-28"]');
  await day.waitFor();
  await page.clock.runFor(MINUTE * 2);
  assert.equal(await day.isVisible(), true, '日付の選択は開いたまま');
  await day.click();
  assert.equal(await page.evaluate(() => db.items[0].due), at('12-28 10:00'));
  await done();
});

test('日付の選択を Esc で閉じたあと、欄を離れると、止めていた描き直しを行う（#221）', async () => {
  const { page, card, done } = await app.open({ items: [item('a', '今日の課題', '12-22 12:01'), item('b', '移す課題', '12-24 10:00')] });
  await card('移す課題').locator('.more-btn').click();
  await card('移す課題').getByRole('button', { name: '別の日へ' }).click();
  await page.clock.runFor(MINUTE);
  assert.match(await card('今日の課題').locator('.left').innerText(), /2\s*時間/, '選んでいる間は描き直さない');
  await page.keyboard.press('Escape');
  await page.clock.runFor(100);
  assert.equal(await card('移す課題').locator('.move-row').isVisible(), true, '欄に戻っただけでは消えない');
  await page.locator('#themeBtn').focus();
  await page.clock.runFor(100);
  assert.match(await card('今日の課題').locator('.left').innerText(), /1\s*時間/);
  await done();
});

test('同期する内容を変える操作のあとは、自動同期を予約する。隔離の削除は送らない（#224）', async () => {
  const { page, done } = await app.open({
    items: [item('a', '統計の課題', '12-24 10:00')], settings: { dayHour: 9, autoSync: true },
    templates: [{ id: 't1', name: '架空の雛形', title: '雛形', cat: '課題' }],
    trash: ['x', 'y', 'a'].map((id) => ({ trashId: id, item: item(id, '捨てた予定', '12-24 10:00'), deletedAt: at('12-21 10:00') })),
    quarantine: [{ qid: 'q1', reason: '架空', raw: {} }],
  });
  const asked = [];
  page.on('dialog', (d) => { asked.push(d.message()); d.accept(d.defaultValue()); });
  const reset = () => page.evaluate(() => { clearTimeout(_autoSyncTimer); _autoSyncTimer = null; store.set('sync-dirty', '0'); });
  const state = () => page.evaluate(() => ({ timer: _autoSyncTimer !== null, dirty: store.get('sync-dirty') }));
  const scheduled = async (run) => { await reset(); await page.evaluate(run); return state(); };
  const yes = { timer: true, dirty: '1' };
  assert.deepEqual(await scheduled(() => purgeTrashItem('x')), yes, '1件を完全に削除');
  assert.deepEqual(await scheduled(() => restoreFromTrash('a')), yes, '同じ予定が一覧にあり、復元しなかったとき（ゴミ箱は減る）');
  assert.deepEqual(await scheduled(() => purgeAllTrash()), yes, 'ゴミ箱を空にする');
  assert.deepEqual(await scheduled(() => saveAsTemplate(db.items[0])), yes, '雛形に保存');
  // JSON の読み込みは全データが入れ替わるので、保存先の今の内容を世代バックアップに残す印も付ける
  await page.locator('#gearBtn').click();
  await page.evaluate(() => { db.settings.autoSync = false; }); // いまはオフでも、ファイルの設定でオンになる
  await reset();
  await page.locator('input[type="file"][accept*="json"]').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ items: [item('n', '読み込んだ予定', '12-25 10:00')], settings: { autoSync: true } })) });
  await page.waitForFunction(() => db.items[0].id === 'n');
  assert.match(asked.at(-1), /他の端末にも反映されます/);
  assert.deepEqual(await state(), yes, 'JSON の読み込み');
  await page.reload();
  assert.notEqual(await page.evaluate(() => store.get('backup-next-sync') ?? '0'), '0', '送る前に開き直しても、印は残る');

  assert.deepEqual(await scheduled(() => purgeQuarantineItem('q1')), { timer: false, dirty: '0' }, '隔離は、この端末だけのもの');
  await done();
});
