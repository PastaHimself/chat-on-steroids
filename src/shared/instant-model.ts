import type { ChatModelCatalog } from './chat-models.js';

/** No guessing from labels or unpublished slugs. The browser independently requires the
 * same native family and Instant setting at Send; this does not control server-side routing. */
export function instantWorkerModel(catalog: ChatModelCatalog, requested?: string): string | null {
  if (catalog.state !== 'ready' || catalog.error || catalog.waiting || !catalog.observedAt ||
      !Number.isFinite(catalog.observedAt) || catalog.observedAt <= 0 || catalog.observedAt > Date.now()) return null;
  return catalog.models.find(model => (requested === undefined || model.id === requested) &&
    /^[A-Za-z0-9._-]{1,80}$/.test(model.id) && model.efforts.includes('none') &&
    catalog.models.filter(other => other.id === model.id || other.aliases?.includes(model.id)).length === 1)?.id ?? null;
}
