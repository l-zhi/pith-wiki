import Graph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import type { GraphLayoutInput, GraphPositions } from './graphMotion';

// Layout runs outside the renderer thread; termination cancels work on navigation/replay.
self.onmessage = (event: MessageEvent<GraphLayoutInput>) => {
  try {
    const graph = new Graph();
    for (const node of event.data.nodes) graph.addNode(node.id, { x: node.x, y: node.y });
    for (const [source, target] of event.data.edges) graph.addEdge(source, target);
    forceAtlas2.assign(graph, {
      iterations: event.data.local ? 100 : 180,
      settings: {
        ...forceAtlas2.inferSettings(graph),
        barnesHutOptimize: !event.data.local,
        scalingRatio: event.data.local ? 10 : 18,
        gravity: event.data.local ? 1 : 0.4,
        outboundAttractionDistribution: true,
      },
    });
    const positions: GraphPositions = Object.create(null);
    graph.forEachNode((id, attrs) => {
      if (!Number.isFinite(attrs.x) || !Number.isFinite(attrs.y)) throw new Error('Invalid layout');
      positions[id] = { x: attrs.x, y: attrs.y };
    });
    self.postMessage({ positions });
  } catch {
    self.postMessage({ error: true });
  }
};
