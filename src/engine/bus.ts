export class Bus<T> {
  private subs = new Set<(e: T) => void>();

  subscribe(fn: (e: T) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  emit(e: T): void {
    for (const fn of this.subs) {
      try {
        fn(e);
      } catch (err) {
        console.error("bus subscriber failed", err);
      }
    }
  }
}
