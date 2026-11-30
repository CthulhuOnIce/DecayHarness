/** One shared EventSource for the whole app; components subscribe to it. */
import type { ServerEvent } from "$core/types";

type Listener = (e: ServerEvent) => void;

class Live {
  connected = $state(false);
  private listeners = new Set<Listener>();
  private reconnectListeners = new Set<() => void>();
  private es: EventSource | null = null;
  private retry = 1000;
  private everConnected = false;

  start() {
    if (this.es) return;
    const es = new EventSource("/api/events");
    this.es = es;
    es.addEventListener("hello", () => {
      this.connected = true;
      this.retry = 1000;
      // After a gap, views refetch so nothing missed while offline is lost.
      if (this.everConnected) for (const fn of this.reconnectListeners) fn();
      this.everConnected = true;
    });
    es.onmessage = (m) => {
      let e: ServerEvent;
      try {
        e = JSON.parse(m.data);
      } catch {
        return;
      }
      for (const fn of this.listeners) fn(e);
    };
    es.onerror = () => {
      this.connected = false;
      es.close();
      this.es = null;
      setTimeout(() => this.start(), this.retry);
      this.retry = Math.min(this.retry * 2, 15000);
    };
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onReconnect(fn: () => void): () => void {
    this.reconnectListeners.add(fn);
    return () => this.reconnectListeners.delete(fn);
  }
}

export const live = new Live();
