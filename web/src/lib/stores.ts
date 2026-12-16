import { createStore, type NoFn, type StoreReturn, untrack } from "solid-js";

/**
 * Creates a writable Solid 2 store whose state resets synchronously whenever `key()` changes.
 * Reads `createInitial` untracked so only `key()` triggers resets, while local mutations via
 * the setter persist until `key()` changes again.
 */
export function createKeyedStore<T extends object>(
  key: () => unknown,
  createInitial: () => NoFn<T>
): StoreReturn<T> {
  const initial = untrack(createInitial);
  let seeded = false;
  const [store, setStore] = createStore<T>(
    () => {
      key();
      if (!seeded) {
        seeded = true;
        return initial;
      }
      return untrack(createInitial);
    },
    initial,
    { key: null }
  );
  return [store, setStore];
}
