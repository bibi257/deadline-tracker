// AI が1枚の写真から足した予定を、まとめて確認する画面。データはすべて架空。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startApp } from '../support/appPage.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

const shift = (id, start, due, extra = {}) => ({ id, title: '架空店　バイト', start: at(start), due: at(due), cat: '仕事', rep: 'none', done: false, src: 'discord-ai', unverified: true, dmid: '111', conf: 'high', ev: `根拠${id}`, ...extra });
const items = () => [shift('b', '12-26 21:00', '12-27 01:00'), shift('a', '12-24 09:00', '12-24 17:00'), shift('c', '12-28 10:00', '12-28 15:00', { conf: 'low' }), shift('x', '12-29 10:00', '12-29 12:00', { dmid: '222', title: '1件だけ' })];

test('同じ写真の予定を日付順に並べ、まとめて確定する。チェックを外したものは削除する', async () => {
  const { page, done } = await app.open({ items: items() });
  page.on('dialog', (d) => d.accept());
  assert.equal(await page.locator('.ai-group').count(), 1, '1件だけのメッセージは出さない');
  await page.getByRole('button', { name: 'まとめて確認' }).click();
  const rows = page.locator('.ai-gitem');
  assert.deepEqual(await rows.locator('.ai-gwhen').allInnerTexts(), ['12/24（木） 09:00〜17:00', '12/26（土） 21:00 〜 12/27（日） 01:00', '12/28（月） 10:00〜15:00']);
  assert.match(await rows.nth(2).innerText(), /確度 低/);
  await rows.nth(2).getByRole('checkbox').uncheck();
  await page.getByRole('button', { name: '2件を確定・1件を削除' }).click();
  const s = await page.evaluate(() => ({ left: db.items.map((i) => [i.id, !!i.unverified]), trash: db.trash.map((t) => t.item.id), drop: db.dcDropped, dirty: store.get('sync-dirty') }));
  assert.deepEqual(s, { left: [['b', false], ['a', false], ['x', true]], trash: ['c'], drop: ['111'], dirty: '1' });
  assert.equal(await page.locator('.ai-group').count(), 0);
  await done();
});

test('「直す」はその予定の確認の画面を開き、閉じると一括確認へ戻る。開いている間に変わった・完了した予定は確定しない（#269）', async () => {
  const { page, done } = await app.open({ items: items() });
  const btn = page.getByRole('button', { name: 'まとめて確認' });
  assert.match(await btn.getAttribute('aria-label'), /架空店.*3件/);
  await btn.click();
  await page.locator('.ai-gitem').first().getByRole('button').click();
  assert.equal(await page.locator('#dlgTitle').innerText(), 'AIの追加を確認');
  await page.locator('#dlg button[value="save"]').click();
  assert.equal(await page.evaluate(() => 'unverified' in db.items.find((i) => i.id === 'a')), false);
  // 保存後に残りの未確認が2件以上あるため、自動で一括確認ダイアログへ戻る
  await page.locator('.ai-gitem').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.ai-gitem').count(), 2);
  // seq 変化での競合検知
  await page.evaluate(() => { db.items[0].seq = 9; });
  await page.getByRole('button', { name: '2件を確定' }).click();
  assert.equal(await page.evaluate(() => db.items.filter((i) => i.unverified).length), 3);
  // 他端末で完了（done = true）になった場合も競合検知で確定しない
  await page.getByRole('button', { name: 'まとめて確認' }).click();
  await page.evaluate(() => { db.items.find((i) => i.id === 'b').done = true; });
  await page.getByRole('button', { name: '2件を確定' }).click();
  assert.equal(await page.evaluate(() => db.items.find((i) => i.id === 'c').unverified), true);
  await done();
});

test('1つのメッセージの最大件数（50件）をまとめて削除しても、全部ゴミ箱に残る', async () => {
  const many = Array.from({ length: 50 }, (_, i) => shift(`m${i}`, '12-24 09:00', '12-24 17:00'));
  const { page, done } = await app.open({ items: many });
  page.on('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'まとめて確認' }).click();
  await page.evaluate(() => document.querySelectorAll('.ai-gitem input').forEach((c) => c.click()));
  await page.getByRole('button', { name: '50件を削除' }).click();
  assert.equal(await page.evaluate(() => db.trash.length), 50);
  await page.reload();
  assert.equal(await page.evaluate(() => db.trash.length), 50, '開き直しても残る');
  await done();
});
