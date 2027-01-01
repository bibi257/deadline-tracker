// 端末のタイムゾーンが JST 以外のときの日付ズレ注意表示の単体テスト（#265）
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const src = readFileSync(new URL('../../js/app-settings.js', import.meta.url), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(src, ctx);
const { nonJstNoticeText } = ctx;

test('nonJstNoticeText: JST（-540分）では空文字を返し、それ以外のタイムゾーンでは注意文を返す（#265）', () => {
  assert.equal(nonJstNoticeText(-540), '', 'JST では案内を出さない');

  const utc = nonJstNoticeText(0);
  assert.match(utc, /UTC\+00:00/);
  assert.match(utc, /日本時間（UTC\+09:00）基準/);

  const pst = nonJstNoticeText(480);
  assert.match(pst, /UTC-08:00/);
  assert.match(pst, /1日ずれることがあります/);

  const ist = nonJstNoticeText(-330);
  assert.match(ist, /UTC\+05:30/);

  const nst = nonJstNoticeText(210);
  assert.match(nst, /UTC-03:30/);
});

test('renderSettings: nonJstNoticeText が空でないときだけ設定画面に tz-notice を表示する（#265）', () => {
  assert.match(src, /var tzNote=nonJstNoticeText\(\);[\s\S]*?if\(tzNote\) main\.appendChild\(h\('<div class="sec tz-notice" role="status">/);
});
