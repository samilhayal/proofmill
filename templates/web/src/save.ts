/** Keeps one value between visits. Broken or old data is dropped, never thrown at the user. */
export function createSave<T>(key: string, version: number, isValid: (value: unknown) => value is T, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
  return {
    load(fallback: T): T {
      try {
        const saved = JSON.parse(storage.getItem(key) ?? 'null') as { version?: number; value?: unknown } | null;
        return saved?.version === version && isValid(saved.value) ? saved.value : fallback;
      } catch {
        return fallback;
      }
    },
    /** False when the browser refuses to store (private window, full disk). */
    store(value: T): boolean {
      try {
        storage.setItem(key, JSON.stringify({ version, value }));
        return true;
      } catch {
        return false;
      }
    },
  };
}
