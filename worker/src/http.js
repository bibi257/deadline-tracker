export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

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
