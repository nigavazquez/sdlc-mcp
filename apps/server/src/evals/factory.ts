import { InMemoryEvalStore } from './in-memory.js';
import { PostgresEvalStore } from './postgres.js';
import type { EvalStore } from './types.js';

export interface EvalStoreHandle {
  store: EvalStore;
  kind: 'in-memory' | 'postgres';
  close: () => Promise<void>;
}

/** Selects the eval store impl based on DATABASE_URL (mirrors createGateStore). */
export function createEvalStore(opts: { databaseUrl?: string | undefined }): EvalStoreHandle {
  if (opts.databaseUrl) {
    const pg = new PostgresEvalStore({ databaseUrl: opts.databaseUrl });
    return { store: pg, kind: 'postgres', close: () => pg.close() };
  }
  return { store: new InMemoryEvalStore(), kind: 'in-memory', close: async () => {} };
}
