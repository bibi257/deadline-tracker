// 写真からの取り込みの試作（docs/PHOTO-IMPORT.md）。画像の中身はすべて架空。
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { createD1 } from '../support/d1Shim.js';

before(() => { mock.method(console, 'error', () => {}); });
after(() => mock.restoreAll());

const APP_KEY = 'k'.repeat(32);
const TOKEN = 't'.repeat(32);
const env = { DB: createD1(), APP_KEY, DISCORD_IMPORT_TOKEN: TOKEN };
const get = (query, key = TOKEN) => worker.fetch(new Request(`https://x.test/api/discord/photo-sample${query}`, {
  headers: { 'CF-Connecting-IP': '1.1.1.1', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
}), env);

test('架空の画像を PNG のまま返す。as=json なら、同じ中身を base64 で返す', async () => {
  for (const name of ['shift', 'notice']) {
    const res = await get(`?name=${name}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'image/png');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    const body = await (await get(`?name=${name}&as=json`)).json();
    assert.equal(body.type, 'image/png');
    assert.ok(Buffer.from(body.base64, 'base64').equals(bytes));
  }
});

test('取り込み専用の鍵だけで通る。知らない名前は 400', async () => {
  assert.equal((await get('?name=shift', null)).status, 401);
  assert.equal((await get('?name=shift', APP_KEY)).status, 401);
  for (const q of ['', '?name=x', '?name=constructor']) assert.equal((await get(q)).status, 400, q);
});
