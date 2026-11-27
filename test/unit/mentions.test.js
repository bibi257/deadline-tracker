// 端末から Discord・GitHub へ直接送る経路が無いこと（app.js）を確かめる。
// Worker の経路（@everyone・@here を通知にしない allowed_mentions を含む）は digest.test.js・jobs.test.js で確かめている。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appSourceAll } from '../support/appFns.js';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('画面のスクリプト（app-*.js・app.js）: Discord へも GitHub へも直接送らない（通知の送信は Worker だけ。Webhook URL・GitHub のトークンを端末に持たない）', () => {
  // 分割したあとも、全ファイルを確かめる（app.js だけだと、ほかのファイルに入った送信の経路を見逃す）
  const src = appSourceAll();
  // 段階5b で、端末から Discord・GitHub へ直接送る経路を消した。戻さないための確認
  for (const word of ['allowed_mentions', 'discord.com', 'discordapp.com', 'api.github.com', 'dc-hook', 'gh-token']) {
    const hits = src.split('\n').filter((l) => l.includes(word) && !/forgetLegacySettings|^\s*\/\//.test(l) && !l.includes('["gh-token","dc-hook"'));
    assert.deepEqual(hits, [], `画面のスクリプトに ${word} が残っている`);
  }
  assert.doesNotMatch(read('index.html'), /connect-src[^;]*(github|discord)/, 'CSP の connect-src に GitHub・Discord を許さない');
});
