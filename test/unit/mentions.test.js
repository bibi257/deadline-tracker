// 端末から Discord・GitHub へ直接送る経路が無いこと（app.js）を確かめる。
// Worker の経路（@everyone・@here を通知にしない allowed_mentions を含む）は digest.test.js・jobs.test.js で確かめている。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('app.js: Discord へも GitHub へも直接送らない（通知の送信は Worker だけ。Webhook URL・GitHub のトークンを端末に持たない）', () => {
  const src = read('app.js');
  // 段階5b で、端末から Discord・GitHub へ直接送る経路を消した。戻さないための確認
  for (const word of ['allowed_mentions', 'discord.com', 'discordapp.com', 'api.github.com', 'dc-hook', 'gh-token']) {
    const hits = src.split('\n').filter((l) => l.includes(word) && !/forgetLegacySettings|^\s*\/\//.test(l) && !l.includes('["gh-token","dc-hook"'));
    assert.deepEqual(hits, [], `app.js に ${word} が残っている`);
  }
  assert.doesNotMatch(read('index.html'), /connect-src[^;]*(github|discord)/, 'CSP の connect-src に GitHub・Discord を許さない');
});
