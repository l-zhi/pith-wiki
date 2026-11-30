export interface GraphPosition { x: number; y: number }
export interface GraphLayoutInput {
  nodes: Array<{ id: string; x: number; y: number }>;
  edges: Array<[string, string]>;
  local: boolean;
}
export type GraphPositions = Record<string, GraphPosition>;

/** Unfold promptly, then coast to rest with zero ending velocity/acceleration. */
export function graphEase(progress: number): number {
  const p = Math.max(0, Math.min(1, progress));
  return 1 - (1 - p) ** 4;
}

interface SpringPoint extends GraphPosition {
  vx: number; vy: number;
  home: GraphPosition;
}
interface SpringLink { a: string; b: string; x: number; y: number; strength: number }

/** A bounded elastic network, independent of stored links and the layout worker.
 * Edge displacement is coupled, so a pull travels through the neighborhood rather
 * than assigning the same translation to every node at a given graph distance. */
export class GraphDragMotion {
  private points = new Map<string, SpringPoint>();
  private links: SpringLink[] = [];
  private held: string | null = null;
  private pointer: GraphPosition = { x: 0, y: 0 };
  private epsilon = 0.0001;
  private running = false;

  begin(id: string, positions: GraphPositions, neighbors: (id: string) => string[], scale: number) {
    this.held = id;
    this.running = true;
    this.pointer = { ...positions[id] };
    this.epsilon = Math.max(0.000001, scale * 0.00001);
    const included = new Set([id]);
    let frontier = [id];
    for (let hop = 0; hop < 3; hop++) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const neighbor of neighbors(node)) {
          if (included.size >= 240) break;
          if (included.has(neighbor) || !positions[neighbor]) continue;
          included.add(neighbor); next.push(neighbor);
        }
      }
      frontier = next;
    }
    // Keep the original resting layout and momentum when regrabbing mid-return.
    for (const node of included) {
      const previous = this.points.get(node);
      this.points.set(node, { ...positions[node], home: previous?.home ?? { ...positions[node] },
        vx: previous?.vx ?? 0, vy: previous?.vy ?? 0 });
    }
    // Include earlier returning neighborhoods, but never duplicate a spring.
    const adjacency = new Map([...this.points.keys()].map(node =>
      [node, neighbors(node).filter(other => this.points.has(other))]));
    this.links = [];
    for (const [a, others] of adjacency) for (const b of others) {
      if (a >= b) continue;
      const from = this.points.get(a)!.home, to = this.points.get(b)!.home;
      const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
      this.links.push({ a, b, x: (to.x - from.x) / length, y: (to.y - from.y) / length,
        strength: 65 / Math.sqrt(Math.max(others.length, adjacency.get(b)!.length)) });
    }
  }

  move(position: GraphPosition) {
    if (!this.held) return;
    this.running = true;
    this.pointer = { ...position };
  }

  release() {
    if (!this.held) return;
    const point = this.points.get(this.held)!;
    // The pointer is a constraint, not a flick impulse. Release from its final
    // position; connected nodes retain the momentum accumulated during the pull.
    point.x = this.pointer.x; point.y = this.pointer.y;
    point.vx = point.vy = 0;
    this.held = null;
    this.running = true;
  }

  get active() { return this.running; }

  step(seconds: number, reducedMotion = false): GraphPositions {
    const changed: GraphPositions = Object.create(null);
    const duration = Math.min(0.05, Math.max(0, seconds));
    const steps = Math.max(1, Math.ceil(duration / (1 / 120)));
    const dt = duration / steps;
    let maxMovement = 0;
    const before = new Map([...this.points].map(([id, p]) => [id, { x: p.x, y: p.y }]));
    const held = this.held && this.points.get(this.held);
    if (held) { held.x = this.pointer.x; held.y = this.pointer.y; held.vx = held.vy = 0; }
    for (let step = 0; step < steps && !reducedMotion; step++) {
      const forces = new Map([...this.points].map(([id, p]) => [id,
        { x: (p.home.x - p.x) * 32, y: (p.home.y - p.y) * 32 }]));
      for (const link of this.links) {
        const a = this.points.get(link.a)!, b = this.points.get(link.b)!;
        const dx = (b.x - b.home.x) - (a.x - a.home.x);
        const dy = (b.y - b.home.y) - (a.y - a.home.y);
        const axial = dx * link.x + dy * link.y;
        // Stronger along the link, softer sideways: branches bend independently.
        const fx = (dx * 0.2 + axial * link.x * 0.8) * link.strength;
        const fy = (dy * 0.2 + axial * link.y * 0.8) * link.strength;
        const fa = forces.get(link.a)!, fb = forces.get(link.b)!;
        fa.x += fx; fa.y += fy; fb.x -= fx; fb.y -= fy;
      }
      const friction = Math.exp(-11 * dt);
      for (const [id, p] of this.points) {
        if (id === this.held) continue;
        const force = forces.get(id)!;
        p.vx = (p.vx + force.x * dt) * friction;
        p.vy = (p.vy + force.y * dt) * friction;
        p.x += p.vx * dt; p.y += p.vy * dt;
      }
    }
    let maxSpeed = 0, maxHomeDistance = 0;
    for (const [id, p] of this.points) {
      if (reducedMotion && id !== this.held) { Object.assign(p, p.home); p.vx = p.vy = 0; }
      const old = before.get(id)!;
      maxMovement = Math.max(maxMovement, Math.hypot(p.x - old.x, p.y - old.y));
      maxSpeed = Math.max(maxSpeed, Math.hypot(p.vx, p.vy));
      maxHomeDistance = Math.max(maxHomeDistance, Math.hypot(p.x - p.home.x, p.y - p.home.y));
      changed[id] = { x: p.x, y: p.y };
    }
    this.running = !reducedMotion && (maxMovement > this.epsilon || maxSpeed > this.epsilon * 6 ||
      (!this.held && maxHomeDistance > this.epsilon));
    if (!this.running && !this.held) {
      for (const [id, p] of this.points) changed[id] = { ...p.home };
      this.points.clear(); this.links = [];
    }
    return changed;
  }
}
