// テスト・動作確認用の D1 互換シム（node:sqlite）。Worker が使う範囲（prepare/bind/first/all/run/batch）だけを実装
import { DatabaseSync } from 'node:sqlite';

export function createD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    first: async (col) => {
      const row = db.prepare(sql).get(...params);
      if (!row) return null;
      return col ? row[col] : { ...row };
    },
    all: async () => ({ results: db.prepare(sql).all(...params).map((r) => ({ ...r })), success: true }),
    run: async () => runSync(sql, params),
    _runSync: () => runSync(sql, params),
  });
  const runSync = (sql, params) => {
    const r = db.prepare(sql).run(...params);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  };
  return {
    prepare: (sql) => stmt(sql),
    // D1 の batch は、途中で他の処理が割り込まない1つのトランザクション。同期で実行して、同じ性質にする
    // （await をはさむと、同時に送った2つの batch が割り込み合い、BEGIN が入れ子になる）
    batch: async (list) => {
      const out = [];
      db.exec('BEGIN');
      try {
        for (const s of list) out.push(s._runSync());
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return out;
    },
    _raw: db,
  };
}

/**
 * テスト用: SQL が pattern に合う書き込みを、最初の times 回だけ失敗させ、それ以降は成功させる（一時的な失敗の再現）。
 * run も batch の中の文も対象。batch は途中で失敗すると全体が戻る（D1 と同じ）
 */
export function withTransientWriteFailures(db, pattern, times) {
  let left = times;
  const failOnce = () => {
    if (left > 0) {
      left -= 1;
      throw new Error('D1 の書き込みに失敗（テスト・一時的）');
    }
  };
  const wrap = (s) => ({
    bind: (...p) => wrap(s.bind(...p)),
    first: (col) => s.first(col),
    all: () => s.all(),
    run: async () => {
      failOnce();
      return s.run();
    },
    _runSync: () => {
      failOnce();
      return s._runSync();
    },
  });
  return {
    prepare: (sql) => (pattern.test(sql) ? wrap(db.prepare(sql)) : db.prepare(sql)),
    batch: (list) => db.batch(list),
    _raw: db._raw,
  };
}

/**
 * テスト用: SQL が pattern に合う文だけ、書き込みを失敗させる（run も batch の中の文も）。
 * それ以外の文は、渡した D1 シム（createD1 の結果）にそのまま流す。
 */
export function withFailingWrites(db, pattern) {
  const boom = () => { throw new Error('D1 の書き込みに失敗（テスト）'); };
  return {
    prepare: (sql) => {
      if (!pattern.test(sql)) return db.prepare(sql);
      const stmt = { bind: () => stmt, run: async () => boom(), _runSync: boom };
      return stmt;
    },
    batch: (list) => db.batch(list),
    _raw: db._raw,
  };
}
