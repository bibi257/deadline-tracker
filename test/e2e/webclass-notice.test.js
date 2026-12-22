// WebClass の取り込みに関わる画面（締切が変わったお知らせ・取り込みの状況）を、実際に動かして確かめる。データはすべて架空。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { NOW, at, startApp } from '../support/appPage.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

const item = (id, title, due, extra = {}) => ({ id, title, due: at(due), cat: '課題', rep: 'none', done: false, ...extra });
const first = (page) => page.evaluate(() => { const { due, start, wcNewDue, seq } = db.items[0]; return { due, start, wcNewDue, seq }; });

test('締切が早まったことがカードに出る。「この締切にする」で締切が変わり、「元に戻す」で戻る（#227）', async () => {
  const { page, card, done } = await app.open({
    items: [item('a', '架空レポート', '12-28 23:59', { wcNewDue: at('12-26 23:59'), start: at('12-27 09:00') }), item('b', 'ふつうの課題', '12-29 10:00')],
  });
  assert.match(await card('架空レポート').locator('.wc-due').innerText(), /WebClass の締切が早まりました：12\/26.* 23:59/);
  assert.equal(await card('ふつうの課題').locator('.wc-due').count(), 0);
  await card('架空レポート').getByRole('button', { name: 'この締切にする' }).click();
  assert.deepEqual(await first(page), { due: at('12-26 23:59'), start: undefined, wcNewDue: undefined, seq: 1 }, '新しい締切より後の開始は外す（残すと同期が止まる）');
  assert.equal(await page.locator('.wc-due').count(), 0);
  assert.equal(await page.evaluate(() => store.get('sync-dirty')), '1', '他の端末へ送る変更として記録する');
  await page.getByRole('button', { name: '元に戻す' }).click();
  assert.deepEqual(await first(page), { due: at('12-28 23:59'), start: at('12-27 09:00'), wcNewDue: at('12-26 23:59'), seq: 2 });
  await done();
});

test('「このまま」は締切を変えずに、お知らせだけを消す（#227）', async () => {
  const { page, card, done } = await app.open({ items: [item('a', '架空レポート', '12-26 23:59', { wcNewDue: at('12-28 23:59') })] });
  assert.match(await card('架空レポート').locator('.wc-due').innerText(), /WebClass の締切が変わりました：12\/28/);
  await card('架空レポート').getByRole('button', { name: 'このまま' }).click();
  assert.deepEqual(await first(page), { due: at('12-26 23:59'), wcNewDue: undefined, start: undefined, seq: 1 });
  assert.equal(await page.locator('.wc-due').count(), 0);
  await done();
});

test('設定で、取り込みの状況を確かめられる。失敗の文字は、HTML として解釈しない（#226）', async () => {
  const { page, done } = await app.open();
  const sec = NOW.getTime() / 1000;
  let reply = { ok: true, state: 'failed', lastTryAt: sec, lastOkAt: sec - 86400, items: 12, failures: [{ text: '「架空<b>概論</b>」：取得に失敗しました', since: sec - 86400, count: 3 }] };
  await page.route('**/api/webclass/summary', (r) => r.fulfill({ json: reply }));
  await page.evaluate(() => { CF = true; window.getStoredCfConfig = () => Promise.resolve({ api: `${location.origin}/api/data`, headers: {} }); });
  await page.locator('#gearBtn').click();
  const button = page.getByRole('button', { name: '取り込みの状況を確かめる' });
  const out = page.locator('.sec', { has: button }).locator('.notify-log');
  await button.click();
  await out.getByText('今学期の取り込み済み').waitFor();
  assert.deepEqual((await out.innerText()).split('\n'), [
    '取り込めていません（最後に試した日時：12/22 10:00）', '最後にすべて読み取れた日時：12/21 10:00', '今学期の取り込み済み：12件', '「架空<b>概論</b>」：取得に失敗しました（12/21 10:00 から 3回）',
  ]);
  reply = { ok: true, state: 'ok', lastTryAt: sec, lastOkAt: sec, items: 12, failures: [] };
  await button.click();
  await out.getByText('すべて読み取れました').waitFor();
  assert.deepEqual((await out.innerText()).split('\n'), ['最後の取り込み：12/22 10:00（すべて読み取れました）', '今学期の取り込み済み：12件']);
  await done();
});
