/** Short-lived views owned by the signed-in app. Always revalidate on return. */
export class RecentWorkspaces<T> {
  private entries = new Map<string, { value: T; expires: number }>();

  private mounted = new Map<string, T>();
  private listeners = new Set<() => void>();

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };

  /** Search can see a mounted view for its entire lifetime. Only restoration expires. */
  visible(key: string) {
    return this.mounted.get(key) ?? this.get(key);
  }

  mount(key: string, value: T) {
    this.mounted.set(key, value);
    this.listeners.forEach(notify => notify());
    return () => {
      if (this.mounted.get(key) !== value) return;
      this.mounted.delete(key);
      this.listeners.forEach(notify => notify());
    };
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    return entry && entry.expires > Date.now() ? entry.value : undefined;
  }

  put(key: string, value: T | undefined) {
    this.entries.delete(key);
    if (value !== undefined) {
      this.entries.set(key, { value, expires: Date.now() + 120_000 });
      if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value as string);
    }
    this.listeners.forEach(notify => notify());
  }

  clear() {
    this.entries.clear();
    this.mounted.clear();
    this.listeners.forEach(notify => notify());
  }
}
