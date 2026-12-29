export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// 外への通信で応答を待つ上限（ミリ秒）。定時の処理は、合計で Cron の実行時間の上限（15分）に収める
// Discord（送信・読み取り・画像）：npm のライブラリ discord.js の既定値と同じ。いちばん多い30通ほどの送信が全部遅くても、約7分半
export const DISCORD_TIMEOUT_MS = 15_000;
// Google（認証・Gmail の送信）：送信はやり直さないので、届いたのに失敗と扱うことが減るように長めにする。認証と送信を3回ずつ試しても、約3分
export const GOOGLE_TIMEOUT_MS = 30_000;

/** AbortSignal.timeout による時間切れか */
export const isTimeout = (e) => !!e && e.name === 'TimeoutError';

export async function readJson(request, maxChars) {
  const text = await request.text();
  if (text.length > maxChars) throw new HttpError(413, 'データが大きすぎます');
  try {
    return JSON.parse(text || '{}');
  } catch {
    throw new HttpError(400, '送られたデータの形式が正しくありません');
  }
}
