import type { GraphLayoutInput, GraphPositions } from './graphMotion';

/** Disposable renderer-only LRU. Includes actual topology, never just node counts.
 * Title, theme and replay changes do not affect force layout. */
export class GraphLayoutCache {
  private entries = new Map<string, GraphPositions>();
  key(input: GraphLayoutInput): string {
    return JSON.stringify([input.local, input.nodes.map(n => n.id), input.edges]);
  }
  get(key: string): GraphPositions | undefined {
    const value = this.entries.get(key);
    if (value) { this.entries.delete(key); this.entries.set(key, value); }
    return value;
  }
  set(key: string, positions: GraphPositions): void {
    this.entries.delete(key);
    this.entries.set(key, positions);
    if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!);
  }
  clear(): void { this.entries.clear(); }
}

export const graphLayoutCache = new GraphLayoutCache();
