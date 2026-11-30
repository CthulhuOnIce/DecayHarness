/** The model catalog and server settings, loaded once and shared. */
import { findModel, priceLabel } from "$core/models";
import type { ModelCatalog, ModelOption, Settings } from "$core/types";
import { api } from "./api";
import { live } from "./live.svelte";

class Models {
  catalog = $state<ModelCatalog | null>(null);
  settings = $state<Settings>({});
  loading = $state(false);
  private started = false;

  ensure() {
    if (this.started) return;
    this.started = true;
    void this.load();
    live.subscribe((e) => {
      if (e.type === "settings") this.settings = e.settings;
    });
  }

  async load(refresh = false) {
    this.loading = true;
    try {
      const [catalog, settings] = await Promise.all([api.models(refresh), api.settings()]);
      this.catalog = catalog;
      this.settings = settings;
    } catch (err) {
      this.catalog = { models: [], opencodeDefault: null, fetched: Date.now(), error: (err as Error).message };
    } finally {
      this.loading = false;
    }
  }

  get list(): ModelOption[] {
    return this.catalog?.models ?? [];
  }

  find(ref: string | undefined | null): ModelOption | undefined {
    return findModel(this.list, ref);
  }

  /** "Claude Sonnet 5.5 ($3.00 in · $15.00 out)" or the bare ref if unknown. */
  describe(ref: string | undefined | null): string {
    if (!ref) return "unknown";
    const m = this.find(ref);
    return m ? `${m.name} (${priceLabel(m)})` : ref;
  }

  /** What a pipeline-level "default" resolves to, and where it comes from. */
  fallback(): { ref: string | null; source: "decayharness" | "opencode" } {
    if (this.settings.defaultModel) return { ref: this.settings.defaultModel, source: "decayharness" };
    return { ref: this.catalog?.opencodeDefault ?? null, source: "opencode" };
  }
}

export const models = new Models();
