// 設定（通知）の「エラー通知を試す」を、実際に動かして確かめる。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../support/appPage.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

test('「エラー通知を試す」は POST で送り、結果か、送れなかった理由を出す', async () => {
  const { page, done } = await app.open();
  const methods = [];
  let reply = { json: { ok: true } };
  await page.route('**/api/error-test', (r) => { methods.push(r.request().method()); return r.fulfill(reply); });
  await page.evaluate(() => { CF = true; window.getStoredCfConfig = () => Promise.resolve({ api: `${location.origin}/api/data`, headers: {} }); });
  await page.locator('#gearBtn').click();
  const button = page.getByRole('button', { name: 'エラー通知を試す' });
  const section = page.locator('.sec', { has: button });
  await button.click();
  await section.getByText('試しの1通を送りました').waitFor();
  reply = { status: 400, json: { ok: false, error: 'Cloudflare のシークレット DISCORD_ERROR_WEBHOOK_URL が未設定です' } };
  await button.click();
  await section.getByText('DISCORD_ERROR_WEBHOOK_URL が未設定です').waitFor();
  assert.deepEqual(methods, ['POST', 'POST']);
  await done();
});
