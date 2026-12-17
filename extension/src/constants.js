// 期日帳 WebClass 連携拡張の共通定数・名前空間（他の WebClass 拡張と衝突しないよう dt-wc: / dtWc プレフィックスで分離する）
export const MSG_PREFIX = 'dt-wc:';
export const SCHEMA_VERSION = 1;
export const SOURCE_ID = 'webclass-ext';
export const DAILY_ALARM_NAME = 'dt-wc-daily-check';
export const CONTENT_SCRIPT_ID = 'dt-wc-page-trigger';

export const STORAGE_KEYS = {
  settings: 'dtWcSettings',
  cache: 'dtWcItemCache',
  lastCounts: 'dtWcLastCounts',
  lastRun: 'dtWcLastRun',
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
  pageTriggerEnabled: true,
  excludedCourseIds: [],
  enabledModules: ['deadline-sync'],
};

export const RATE_LIMIT = {
  courseDelayMinMs: 1500,
  courseDelayMaxMs: 2500,
  detailDelayMinMs: 1000,
  detailDelayMaxMs: 2000,
  maxRequestsPerRun: 200,
  maxRunMs: 5 * 60 * 1000,
  retryDelaysMs: [3000, 10000],
  pageCooldownSuccessMs: 20 * 60 * 1000,
  pageCooldownTryMs: 5 * 60 * 1000,
  dailyRetryCooldownMs: 60 * 60 * 1000,
};

export const MSG = {
  pageOpened: `${MSG_PREFIX}page-opened`,
  runSync: `${MSG_PREFIX}run-sync`,
  getState: `${MSG_PREFIX}get-state`,
  settingsUpdated: `${MSG_PREFIX}settings-updated`,
  parseHtml: `${MSG_PREFIX}parse-html`,
};
