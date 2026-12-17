import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { flowBySlugSuite } from './helpers/flow-by-slug-suite.js';

/** Historia #649: get_flow_state y verify_artifact aceptan el slug solo. */
flowBySlugSuite('store en memoria', async () => {
  const store = new InMemoryFlowStore();
  return {
    store,
    archive: async (flowId, from, into) => {
      store.archiveFlow(flowId, from, into);
      store.setWorkspaceMergedInto(from, into);
    },
  };
});
