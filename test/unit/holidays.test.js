// js/app-ics.js に直書きしている祝日データの期限切れ・更新漏れを CI で検知する（#264）
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const src = readFileSync(new URL('../../js/app-ics.js', import.meta.url), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(src, ctx);
const { HOLIDAYS } = ctx;

test('HOLIDAYS: 全エントリが実在する YYYY-MM-DD 日付と非空の祝日名を持つ（#264）', () => {
  assert.ok(HOLIDAYS && typeof HOLIDAYS === 'object');
  const keys = Object.keys(HOLIDAYS);
  assert.ok(keys.length > 0);
  for (const k of keys) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k);
    assert.ok(m, `日付キーの形式が不正: ${k}`);
    const [, y, mo, d] = m.map(Number);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    assert.equal(dt.getUTCFullYear(), y, `実在しない日付: ${k}`);
    assert.equal(dt.getUTCMonth(), mo - 1, `実在しない日付: ${k}`);
    assert.equal(dt.getUTCDate(), d, `実在しない日付: ${k}`);
    assert.ok(typeof HOLIDAYS[k] === 'string' && HOLIDAYS[k].trim().length > 0, `祝日名が空: ${k}`);
  }
});

test('HOLIDAYS: 現在年から少なくとも2年先まで祝日データが定義されている（#264）', () => {
  const nowYear = new Date().getFullYear();
  const keys = Object.keys(HOLIDAYS);
  for (let y = nowYear; y <= nowYear + 2; y += 1) {
    const yearKeys = keys.filter((k) => k.startsWith(`${y}-`));
    assert.ok(
      yearKeys.length >= 15,
      `${y}年の祝日データが不足しています（${yearKeys.length}件）。js/app-ics.js の HOLIDAYS を更新してください`,
    );
    assert.equal(HOLIDAYS[`${y}-01-01`], '元日', `${y}年の元日が定義されていること`);
    assert.equal(HOLIDAYS[`${y}-11-03`], '文化の日', `${y}年の文化の日が定義されていること`);
  }
});
