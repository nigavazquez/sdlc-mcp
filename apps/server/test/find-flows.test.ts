import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { findFlowsSuite } from './helpers/find-flows-suite.js';

/** Historia #659: find_flows contra el store en memoria. */
findFlowsSuite('store en memoria', async () => {
  const store = new InMemoryFlowStore();
  return {
    store,
    archive: async (flowId, from, into) => {
      store.archiveFlow(flowId, from, into);
      store.setWorkspaceMergedInto(from, into);
    },
    setUpdatedAt: async (flowId, iso) => {
      const flows = (store as unknown as { flows: Map<string, Record<string, unknown>> }).flows;
      flows.set(flowId, { ...flows.get(flowId)!, updated_at: iso });
    },
  };
});
