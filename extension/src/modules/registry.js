// 機能モジュール・レジストリ。
// 期日帳同期（deadline-sync）を1モジュールとして扱い、将来別の WebClass 拡張機能を追加しても疎結合に共存できる。
//
// モジュール契約:
//   { id, name, description?, onAlarm?(ctx), onManualRun?(ctx), onMessage?(ctx) }（onMessage の中身は ctx.opts.message・ctx.opts.sender）
// enabledModules が null/undefined のときは登録済み全モジュールが有効になる。配列を指定したときは含まれる id のみ有効。

export function createModuleRegistry() {
  const map = new Map();
  return {
    register(mod) {
      if (!mod || typeof mod.id !== 'string' || !mod.id.trim()) {
        throw new Error('モジュールには id（空でない文字列）が必要です');
      }
      map.set(mod.id, mod);
      return mod;
    },
    get(id) {
      return map.get(id) || null;
    },
    list() {
      return [...map.values()].map((m) => ({ id: m.id, name: m.name || m.id, description: m.description || '' }));
    },
    active(enabledIds) {
      const set = Array.isArray(enabledIds) ? new Set(enabledIds) : null;
      return [...map.values()].filter((m) => !set || set.has(m.id));
    },
    async dispatch(hookName, payload, enabledIds) {
      const results = [];
      for (const mod of this.active(enabledIds)) {
        if (typeof mod[hookName] !== 'function') continue;
        try {
          const res = await mod[hookName](payload);
          results.push({ id: mod.id, ok: true, result: res });
        } catch (e) {
          results.push({ id: mod.id, ok: false, error: e?.message || String(e) });
        }
      }
      return results;
    },
  };
}

export const moduleRegistry = createModuleRegistry();
