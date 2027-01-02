// 完了した項目のメモと検索、キーボードでの操作を、画面を動かして確かめる（npm run test:e2e）。データはすべて架空。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startApp } from '../support/appPage.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

const item = (id, title, due, extra = {}) => ({ id, title, due: at(due), cat: '課題', rep: 'none', done: false, ...extra });
const MEMO = [
  '=== WebClass自動取得（ここから下は自動更新） ===', '【科目】架空情報システム概論',
  '【本文】', '<b>太字ではない</b> 参考: https://example.com/a?x=1&y=2。',
  '【添付URL】', '・講義スライド.pdf: https://webclass.example.invalid/file.php?id=1',
  '【WebClassリンク】', 'https://webclass.example.invalid/do.php?c=1', '=== WebClass自動取得ここまで ===',
].join('\n');

test('完了した項目は、開くとメモを読める。https の URL だけがリンクになり、ほかの文字はそのまま出る（#222）', async () => {
  const { page, card, tab, done } = await app.open({
    items: [
      item('a', '第3回 講義スライド', '12-20 23:59', { done: true, cat: '資料', memo: MEMO }),
      item('b', '手順つき', '12-19 10:00', { done: true, memo: '- [x] https://example.com/step を見る' }),
    ],
  });
  await tab('done');
  const memo = card('第3回 講義スライド').locator('.memo-view');
  assert.equal(await memo.isVisible(), false);
  await card('第3回 講義スライド').locator('.done-summary').click();
  const text = await memo.innerText();
  assert.match(text, /^【科目】架空情報システム概論/, '自動取得の区切りの行は出さない');
  assert.match(text, /<b>太字ではない<\/b>/);
  const links = memo.locator('a');
  assert.deepEqual(await links.evaluateAll((list) => list.map((a) => a.href)), [
    'https://example.com/a?x=1&y=2', 'https://webclass.example.invalid/file.php?id=1', 'https://webclass.example.invalid/do.php?c=1',
  ]);
  assert.deepEqual(await links.first().evaluate((a) => [a.target, a.rel]), ['_blank', 'noopener noreferrer']);

  await card('手順つき').locator('.done-summary').click();
  assert.equal(await card('手順つき').locator('.chk-text a').getAttribute('href'), 'https://example.com/step');
  await done();
});

test('完了の画面で、検索（メモも対象）とカテゴリの絞り込みができる（#222）', async () => {
  const { page, card, tab, done } = await app.open({
    categories: ['課題', '資料'],
    items: [
      item('a', '第3回 講義スライド', '12-20 23:59', { done: true, cat: '資料', memo: MEMO }),
      item('b', '統計のレポート', '12-19 10:00', { done: true }),
      item('c', '未完了の予定', '12-24 10:00'),
    ],
  });
  await tab('done');
  await page.getByRole('button', { name: 'タイトル・場所・メモで検索' }).click();
  await page.locator('#searchBox').fill('情報システム');
  await card('統計のレポート').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#doneBody .card').count(), 1);
  assert.match(await page.locator('#doneBody [role="status"]').innerText(), /2件のうち、1件/);
  await page.locator('#searchBox').fill('どこにも無い言葉');
  await page.getByText('見つかりません').waitFor();
  await page.locator('.search-row button').click();
  await page.locator('main .chip', { hasText: '課題' }).click();
  await card('第3回 講義スライド').waitFor({ state: 'detached' });
  await card('統計のレポート').waitFor();
  await done();
});

test('完了の画面は50件ずつ出し、「もっと見る」で足す。絞り込みを変えたら最初の50件に戻す', async () => {
  const items = Array.from({ length: 120 }, (_, i) => item(`d${i}`, `済んだ予定${i}`, '12-01 10:00', { done: true }));
  const { page, tab, done } = await app.open({ items });
  await tab('done');
  const count = () => page.locator('#doneBody .card').count();
  assert.equal(await count(), 50);
  await page.getByRole('button', { name: 'もっと見る（残り 70件）' }).click();
  assert.equal(await count(), 100);
  const focused = await page.evaluate(() => [...document.querySelectorAll('#doneBody .done-summary')].indexOf(document.activeElement));
  assert.equal(focused, 50, 'フォーカスは、足した最初の1件へ');
  await page.getByRole('button', { name: 'もっと見る（残り 20件）' }).click();
  assert.equal(await count(), 120);
  assert.equal(await page.getByRole('button', { name: /もっと見る/ }).count(), 0);
  await page.locator('main .chip', { hasText: '課題' }).click();
  assert.equal(await count(), 50);
  await done();
});

test('未完了の項目は、編集の画面でメモのリンクを押せる。打ち込むと一覧も変わる（#222）', async () => {
  const { page, card, done } = await app.open({ items: [item('a', '統計の課題', '12-24 10:00', { memo: MEMO })] });
  await card('統計の課題').locator('.memo-mark').click();
  const links = page.locator('#fMemoLinks a');
  assert.deepEqual(await links.allInnerTexts(), ['<b>太字ではない</b> 参考', '講義スライド.pdf', 'WebClassリンク']);
  await page.locator('#fMemo').fill('提出先 https://example.com/new');
  assert.deepEqual(await links.allInnerTexts(), ['提出先']);
  await page.locator('#fMemo').fill('リンクなし');
  assert.equal(await page.locator('#fMemoLinks').isVisible(), false);
  await done();
});

const week = () => [
  item('a', '統計の課題', '12-22 15:00'),
  item('b', '終日の予定', '12-22 23:59', { allDay: true }),
  item('c', '毎週の会議', '12-22 13:00', { rep: 'weekly', repCount: 0 }),
];

test('どの画面でも、押せる要素はボタンか、フォーカスと role を持つ。名前も付いている（#228）', async () => {
  const { page, tab, done } = await app.open({ items: week() });
  const problems = (view) => page.evaluate((name) => [...document.querySelectorAll('main *')]
    .filter((el) => el.onclick && el.checkVisibility())
    .filter((el) => !el.closest('[role="img"]')) // 達成カレンダーのマス。全体を1枚の図として要約を読み上げる（182マスに Tab で止まると使いにくい）
    .filter((el) => {
      const native = /^(BUTTON|A|INPUT|SELECT|SUMMARY|LABEL)$/.test(el.tagName);
      const label = (el.getAttribute('aria-label') || el.textContent).trim();
      const named = /[^‹›\s]/.test(label); // 矢印の記号だけでは、読み上げで何のボタンか分からない
      return !((native || (el.tabIndex >= 0 && el.getAttribute('role'))) && named);
    })
    .map((el) => `${name}: <${el.tagName.toLowerCase()} class="${el.className}">`), view);
  for (const view of ['list', 'week', 'cal', 'tt', 'done']) {
    await tab(view);
    assert.deepEqual(await problems(view), []);
  }
  await page.evaluate(() => openDayView('2026-12-22'));
  assert.deepEqual(await problems('day'), []);
  await done();
});

test('今週と日の表示を、キーボードだけで開ける（#228）', async () => {
  const { page, tab, done } = await app.open({ items: week() });
  const view = () => page.evaluate(() => document.body.dataset.view);
  await tab('week');
  await page.locator('.witem', { hasText: '統計の課題' }).focus();
  await page.keyboard.press('Alt+ArrowDown'); // 今までの操作：翌日へ移す
  assert.equal(await page.evaluate(() => db.items[0].due), at('12-23 15:00'));
  for (const key of ['Enter', 'Space']) {
    await tab('week');
    await page.locator('.witem', { hasText: '毎週の会議' }).first().focus();
    await page.keyboard.press(key);
    assert.equal(await view(), 'cal', key);
  }
  await tab('week');
  await page.locator('.wday-head').first().focus();
  await page.keyboard.press('Enter');
  assert.equal(await view(), 'day');
  await page.getByRole('button', { name: '次の日' }).click();
  await page.getByRole('button', { name: '前の日' }).click();
  await page.locator('.dv-band', { hasText: '終日の予定' }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#fTitle').inputValue(), '終日の予定');
  await page.keyboard.press('Escape');
  await page.evaluate(() => openDayView('2026-12-23'));
  await page.getByRole('button', { name: /統計の課題、15:00 締切/ }).focus();
  await page.keyboard.press('Space');
  assert.equal(await page.locator('#fTitle').inputValue(), '統計の課題');
  await done();
});

test('日付ピッカーで矢印・PageUp/PageDown・Home/End が閉じずに動き、Enter で選べる（#256）', async () => {
  const { page, card, done } = await app.open({
    items: [item('a', '統計の課題', '12-22 15:00')],
  });
  await page.getByRole('button', { name: '登録' }).click();
  await page.locator('#fDate').evaluate((el) => { el.value = '2026-01-31'; });
  const btn = page.locator('#fDate-mdate');
  const pop = page.locator('#fDate-calendar');
  await btn.focus();
  await page.keyboard.press('Enter');
  assert.equal(await pop.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-01-31');

  await page.keyboard.press('PageDown');
  assert.equal(await pop.isVisible(), true, 'PageDown で閉じない');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-02-28', '1/31 の翌月は 2/28 に丸める');

  await page.keyboard.press('PageUp');
  assert.equal(await pop.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-01-28');

  await page.keyboard.press('ArrowRight');
  assert.equal(await pop.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-01-29');

  await page.keyboard.press('ArrowDown');
  assert.equal(await pop.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-02-05');

  await page.keyboard.press('Home');
  assert.equal(await pop.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-02-01');

  await page.keyboard.press('End');
  assert.equal(await pop.isVisible(), true);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), '2026-02-07');

  await page.keyboard.press('Enter');
  assert.equal(await pop.isVisible(), false);
  assert.equal(await page.locator('#fDate').inputValue(), '2026-02-07');

  // Escape と Tab と外クリックで閉じる
  await btn.focus();
  await page.keyboard.press('Enter');
  assert.equal(await pop.isVisible(), true);
  await page.keyboard.press('Escape');
  assert.equal(await pop.isVisible(), false);

  await btn.focus();
  await page.keyboard.press('Enter');
  assert.equal(await pop.isVisible(), true);
  await page.keyboard.press('Tab');
  assert.equal(await pop.isVisible(), false, 'Tab で外に出ると閉じる');

  await btn.click();
  assert.equal(await pop.isVisible(), true);
  await page.locator('#fTitle').click();
  assert.equal(await pop.isVisible(), false, '外を押すと閉じる');
  await page.keyboard.press('Escape');

  // カードの「別の日へ」でも矢印キーで動かして Enter で選べる
  await card('統計の課題').getByRole('button', { name: 'ほかの操作' }).click();
  await card('統計の課題').getByRole('button', { name: '別の日へ' }).click();
  const movePop = card('統計の課題').locator('.mdate-pop');
  assert.equal(await movePop.isVisible(), true);
  const initialDate = await page.evaluate(() => document.activeElement?.dataset?.date);
  await page.keyboard.press('ArrowRight');
  assert.equal(await movePop.isVisible(), true, '別の日へでも矢印キーで閉じない');
  const nextDate = await page.evaluate(() => document.activeElement?.dataset?.date);
  assert.notEqual(nextDate, initialDate);
  await page.keyboard.press('Enter');
  assert.equal(await movePop.isVisible(), false);
  await done();
});

test('深藍v4: 同日2件目の半券省略・タブの矢印キー移動・今週の時間軸グリッド（PC7日／スマホ3日）が動く', async () => {
  const { page, card, tab, done } = await app.open({
    items: [
      item('a', '午前レポート', '12-22 11:00'),
      item('b', '夕方ゼミ発表', '12-22 16:00', { start: at('12-22 15:00') }),
      item('c', '終日イベント', '12-23 23:59', { allDay: true }),
    ],
  });
  // 同日2件目のみ見た目「〃 同じ日」、読み上げ名（aria-label）は全文
  assert.equal(await card('午前レポート').locator('.left').innerText().then((s) => s.includes('同じ日')), false);
  assert.match(await card('夕方ゼミ発表').locator('.left').innerText(), /〃\s*同じ日/);
  assert.match(await card('夕方ゼミ発表').getAttribute('aria-label'), /^12\/22（火）、今日、夕方ゼミ発表$/);

  // WAI-ARIA tablist の左右矢印・End・Home キー移動
  await page.locator('.tab[data-view="list"]').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'week');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.view), 'week');
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'done');
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'list');

  // 今週の時間軸グリッド切替（PC 7日 + 終日帯 + 予定タップで編集）
  await tab('week');
  await page.locator('.wk-mode-btn[data-mode="grid"]').click();
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.mode), 'grid', '切替後もフォーカスを保持');
  assert.equal(await page.locator('.wgrid-col').count(), 7);
  assert.equal(await page.locator('.wgrid-band', { hasText: '終日イベント' }).count(), 1);
  await page.locator('.wgrid-ev', { hasText: '夕方ゼミ発表' }).click();
  assert.equal(await page.locator('#fTitle').inputValue(), '夕方ゼミ発表');
  await page.keyboard.press('Escape');

  // スマホ幅では 3日スライダーに切り替わり、前後ボタンで移動できる
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.wgrid-col').first().waitFor();
  assert.equal(await page.locator('.wgrid-col').count(), 3);
  const beforeRange = await page.locator('.wk-range').innerText();
  await page.locator('.wk-next').click();
  assert.notEqual(await page.locator('.wk-range').innerText(), beforeRange);
  await page.locator('.wk-prev').click();
  assert.equal(await page.locator('.wk-range').innerText(), beforeRange);
  await done();
});


