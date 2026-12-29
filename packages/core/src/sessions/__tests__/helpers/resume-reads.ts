/** Counts the rows a resume reads; only types are imported, so a mock factory can load it (T16376). */

/** Every row-returning accessor read: its name, its argument and how many rows came back. */
export const reads: { method: string; arg: unknown; rows: number }[] = [];

/** The accessor module with every row-returning read recorded in {@link reads}. */
export function watchReads(actual: typeof import('../../../store/data-accessor.js')) {
  const watched = new Set(['queryTasks', 'loadTasks', 'loadSessions', 'getSubtree', 'getChildren']);
  return {
    ...actual,
    getTaskAccessor: async (...args: Parameters<typeof actual.getTaskAccessor>) => {
      const accessor = await actual.getTaskAccessor(...args);
      return new Proxy(accessor, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== 'function') return value;
          if (typeof prop === 'string' && watched.has(prop))
            return async (arg: unknown) => {
              const result: unknown = await value.call(target, arg);
              const rows = Array.isArray(result)
                ? result.length
                : ((result as { tasks?: unknown[] }).tasks?.length ?? 0);
              reads.push({ method: prop, arg, rows });
              return result;
            };
          return value.bind(target);
        },
      });
    },
  };
}
