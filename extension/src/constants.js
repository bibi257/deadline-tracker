// 期日帳 WebClass 連携拡張の共通定数・名前空間（他の WebClass 拡張と衝突しないよう dt-wc: / dtWc プレフィックスで分離する）
export const MSG_PREFIX = 'dt-wc:';
export const SCHEMA_VERSION = 1;
export const SOURCE_ID = 'webclass-ext';
export const DAILY_ALARM_NAME = 'dt-wc-daily-check';

export const STORAGE_KEYS = {
  settings: 'dtWcSettings',
  cache: 'dtWcItemCache',
  lastCounts: 'dtWcLastCounts',
  lastRun: 'dtWcLastRun',
  lastDryRun: 'dtWcLastDryRun',
};

export const DEFAULT_SETTINGS = {
  webclassOrigin: '',
  webclassTopPath: '/webclass/',
  trackerOrigin: '',
  syncToken: '',
  term: '',
  termLabel: '',
  adapterId: 'default-webclass',
  // 安全ホワイトリスト：初期版は課題・教材資料のみ詳細ページから本文取得（小テスト・アンケートは一覧・案内情報まで）
  detailKinds: ['課題', '教材資料'],
  dailyEnabled: true,
  dailyHourJst: 8,
  excludedCourseIds: [],
  // null のときは登録済み全モジュールを有効化（配列を指定すると明示ホワイトリスト）
  enabledModules: null,
};

export const RATE_LIMIT = {
  courseDelayMinMs: 1500,
  courseDelayMaxMs: 2500,
  detailDelayMinMs: 1000,
  detailDelayMaxMs: 2000,
  maxRequestsPerRun: 350,
  maxDetailFetchesPerRun: 80,
  // Chrome は、1つのイベントの処理が5分を超えると拡張の Service Worker を止める。最後の通信の待ち時間（長くて約1分：15秒×3回と、やり直しまでの3秒・10秒）を足しても
  // 収まる長さにし、取れた分を自分で送って終わる。残りの詳細は、保存した控えの続きから次の回に取る
  maxRunMs: 4 * 60 * 1000,
  requestTimeoutMs: 15000,
  retryDelaysMs: [3000, 10000],
  dailyRetryCooldownMs: 50 * 60 * 1000,
};

export const MSG = {
  runSync: `${MSG_PREFIX}run-sync`,
  getState: `${MSG_PREFIX}get-state`,
  parseHtml: `${MSG_PREFIX}parse-html`,
  parsePage: `${MSG_PREFIX}parse-page`,
};
