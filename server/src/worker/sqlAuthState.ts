import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from 'baileys';
import type { AuthStore } from '../repos/authStore.js';

export type SqlAuthState = {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  /** Resolves when every queued write has been attempted. */
  flush: () => Promise<void>;
};

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Baileys auth state backed by SQL Server instead of a local folder.
 * Writes are serialized per session (Baileys fires many concurrent key updates) and retried,
 * and reads wait for pending writes so they never observe stale keys.
 */
export async function useSqlAuthState(
  store: AuthStore,
  sessionId: string,
  onWriteError: (err: unknown) => void,
): Promise<SqlAuthState> {
  const stored = await store.read(sessionId, 'creds', ['creds']);
  const raw = stored.get('creds');
  const creds: AuthenticationCreds = raw ? JSON.parse(raw, BufferJSON.reviver) : initAuthCreds();

  let chain: Promise<void> = Promise.resolve();

  const writeWithRetry = async (items: { category: string; id: string; value: string | null }[]) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await store.write(sessionId, items);
        return;
      } catch (err) {
        if (attempt >= 5) {
          onWriteError(err);
          throw err;
        }
        await delay(200 * 2 ** attempt);
      }
    }
  };

  const enqueue = (items: { category: string; id: string; value: string | null }[]) => {
    const p = chain.then(() => writeWithRetry(items));
    chain = p.catch(() => undefined);
    return p;
  };

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        await chain;
        const found = await store.read(sessionId, type, ids);
        const out: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const json = found.get(id);
          if (!json) continue;
          let value = JSON.parse(json, BufferJSON.reviver);
          if (type === 'app-state-sync-key') value = proto.Message.AppStateSyncKeyData.fromObject(value);
          out[id] = value;
        }
        return out;
      },
      set: async (data) => {
        const items: { category: string; id: string; value: string | null }[] = [];
        for (const category of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
          const entries = data[category] ?? {};
          for (const id of Object.keys(entries)) {
            const value = entries[id];
            items.push({ category, id, value: value ? JSON.stringify(value, BufferJSON.replacer) : null });
          }
        }
        await enqueue(items);
      },
    },
  };

  return {
    state,
    saveCreds: () => enqueue([{ category: 'creds', id: 'creds', value: JSON.stringify(creds, BufferJSON.replacer) }]),
    flush: () => chain,
  };
}
