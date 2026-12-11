/**
 * The usage view keeps the most recently inspected summaries and task pages.
 * Snapshots never outlive the authenticated team view session they came from.
 */
export const TEAM_USAGE_SNAPSHOT_CAPACITY = 8;

export class SessionSnapshotCache<T> {
  private session: string;
  private readonly capacity: number;
  private readonly values = new Map<string, T>();

  constructor(session: string, capacity = TEAM_USAGE_SNAPSHOT_CAPACITY) {
    this.session = session;
    this.capacity = capacity;
  }

  bind(session: string): boolean {
    if (session === this.session) return false;
    this.session = session;
    this.values.clear();
    return true;
  }

  get(key: string): T | undefined {
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    this.values.delete(key);
    this.values.set(key, value);
    return value;
  }

  set(key: string, value: T): void {
    this.values.delete(key);
    this.values.set(key, value);
    while (this.values.size > this.capacity) {
      const oldest = this.values.keys().next().value;
      if (oldest === undefined) break;
      this.values.delete(oldest);
    }
  }

  get size() {
    return this.values.size;
  }
}
