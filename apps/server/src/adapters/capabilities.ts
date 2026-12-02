import {
  assertCapability,
  hasCapability,
  type TaskItem,
  type TenantCtx,
  type TaskSystemAdapter,
  type TaskSystemCapability,
} from '@sdlc/adapters-contracts';

const CAPABILITY_OF_METHOD: Record<string, TaskSystemCapability> = {
  getItem: 'read',
  getItems: 'read',
  search: 'read',
  createEpic: 'create',
  createStory: 'create',
  createSubtask: 'create',
  linkChildToParent: 'create',
  transition: 'transition',
  annotate: 'comment',
};

/**
 * Devuelve el adapter limitado a `capabilities`: llamar a un método de una capacidad que no
 * tiene tira `CapabilityNotSupportedError`. Sirve para tests y para adapters parciales.
 */
export function restrictCapabilities(
  inner: TaskSystemAdapter,
  capabilities: Iterable<TaskSystemCapability>,
): TaskSystemAdapter {
  const restricted: TaskSystemAdapter = {
    kind: inner.kind,
    capabilities: new Set(capabilities),
    createEpic: (...a) => guard('createEpic', () => inner.createEpic(...a)),
    createStory: (...a) => guard('createStory', () => inner.createStory(...a)),
    createSubtask: (...a) => guard('createSubtask', () => inner.createSubtask(...a)),
    linkChildToParent: (...a) => guard('linkChildToParent', () => inner.linkChildToParent(...a)),
    getItem: (...a) => guard('getItem', () => inner.getItem(...a)),
    getItems: (...a) => guard('getItems', () => inner.getItems(...a)),
    transition: (...a) => guard('transition', () => inner.transition(...a)),
    search: (...a) => guard('search', () => inner.search(...a)),
    annotate: (...a) => guard('annotate', () => inner.annotate(...a)),
  };
  function guard<T>(method: string, run: () => Promise<T>): Promise<T> {
    try {
      assertCapability(restricted, CAPABILITY_OF_METHOD[method]!, method);
    } catch (err) {
      return Promise.reject(err);
    }
    return run();
  }
  return restricted;
}

/** El adapter, ¿tiene la capacidad? Es el nombre que usa el RFC para quien llama. */
export function supports(
  adapter: Pick<TaskSystemAdapter, 'capabilities'>,
  capability: TaskSystemCapability,
): boolean {
  return hasCapability(adapter, capability);
}

/**
 * `getItems` para adapters sin lectura en lote: un `getItem` por id, en paralelo. Si algún
 * id no existe, falla igual que `getItem`.
 */
export function getItemsOneByOne(
  adapter: Pick<TaskSystemAdapter, 'getItem'>,
  ids: string[],
  ctx: TenantCtx,
): Promise<TaskItem[]> {
  return Promise.all(ids.map((id) => adapter.getItem(id, ctx)));
}
