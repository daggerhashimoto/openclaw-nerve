/** Short-lived views owned by the signed-in app. Always revalidate on return. */
export class RecentWorkspaces<T> {
  private entries = new Map<string, { value: T; expires: number }>();

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    return entry && entry.expires > Date.now() ? entry.value : undefined;
  }

  put(key: string, value: T | undefined) {
    this.entries.delete(key);
    if (value === undefined) return;
    this.entries.set(key, { value, expires: Date.now() + 120_000 });
    if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value as string);
  }

  clear() {
    this.entries.clear();
  }
}
