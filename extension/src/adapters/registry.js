// サイトアダプター・レジストリ。
// 大学ごとの WebClass HTML 構造の差異や、別の WebClass 拡張向けパーサーを差し替え・追加登録できるようにする。
//
// 必須メソッドの契約（戻り値はシリアライズ可能な JSON、Offscreen 内で async/sync どちらも可）:
//   sanitizeUrl(rawUrl, baseUrl) -> string（https:// の正規化 URL、不正時は ''）
//   detectLoginRequired({ doc, responseUrl, expectedOrigin, status, redirectType? }) -> boolean
//   parseCourseList(doc, { origin, baseUrl?, termLabel?, excludedCourseIds? }) -> [{ courseId, courseRaw, courseName, courseUrl, courseFetchUrl? }]
//   parseCoursePage(doc, { origin, baseUrl?, courseId, courseName, courseRaw? }) -> { candidateCount, parsedCount, parseErrors, items } （各 item に detailFetchUrl? を付与可）
//   parseDetailPage(doc, { origin, baseUrl? }) -> { bodyText, attachments: [{ name, url }] }
//
// 任意メソッド:
//   extractClientRedirectUrl?(html, baseUrl, expectedOrigin) -> { url, authRedirect } | null（短い JS/meta リダイレクト HTML 追跡用）

const REQUIRED_METHODS = [
  'detectLoginRequired',
  'parseCourseList',
  'parseCoursePage',
  'parseDetailPage',
  'sanitizeUrl',
];

export function createAdapterRegistry() {
  const map = new Map();
  return {
    register(adapter) {
      if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
        throw new Error('アダプターには id（空でない文字列）が必要です');
      }
      for (const method of REQUIRED_METHODS) {
        if (typeof adapter[method] !== 'function') {
          throw new Error(`アダプター ${adapter.id} に必須メソッド ${method} がありません`);
        }
      }
      map.set(adapter.id, adapter);
      return adapter;
    },
    get(id) {
      return map.get(id) || null;
    },
    list() {
      return [...map.values()].map((a) => ({ id: a.id, name: a.name || a.id, description: a.description || '' }));
    },
    has(id) {
      return map.has(id);
    },
  };
}

export const adapterRegistry = createAdapterRegistry();
