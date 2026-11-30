import React from 'react';
import Graph from 'graphology';
import { circular } from 'graphology-layout';
import Sigma from 'sigma';
import { ChevronDown, Layers, Waypoints, X, ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ds';
import { useStore } from '../store';
import { graphEase, GraphDragMotion, type GraphLayoutInput, type GraphPositions } from '../graphMotion';
import { graphLayoutCache } from '../graphLayoutCache';
import type { GraphDTO } from '../../../shared/protocol';

/**
 * 关系图谱（grill 共识）：sigma.js(WebGL) + graphology，ForceAtlas2 固定轮次布局。
 * GraphCanvas 为全局图与 Reader 局部图共用：hover 高亮邻居（其余淡出）、拖拽、
 * 点击固定关系并列出文章，显式打开 Reader、节点大小=度数、统一淡红配色；主题切换时重建（颜色读 CSS 变量）。
 */

/** Soft pith red graph palette in both themes. Collection filters remain independent of color. */
export function collectionColor(_name: string, dark: boolean): string {
  return dark ? '#d88a91' : '#eaa0a6';
}

export function makeCollectionPalette(
  _collections: readonly string[],
  dark: boolean,
): (collection: string) => string {
  return name => collectionColor(name, dark);
}

function neighborColor(dark: boolean): string {
  return dark ? '#e46974' : '#ce4c59';
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function isDarkTheme(): boolean {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

function subscribeTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

/** Subscribe to the applied theme, after App resolves explicit/system preferences. */
function useDarkTheme(): boolean {
  return React.useSyncExternalStore(subscribeTheme, isDarkTheme);
}

/* ───────── GraphCanvas ───────── */

interface CanvasProps {
  data: GraphDTO;
  /** local 模式：以 rootId 为中心 BFS depth 跳的子图 */
  rootId?: string;
  depth?: number;
  hiddenCollections?: Set<string>;
  showOrphans?: boolean;
  /** 集合 → #hex 取色；全局图与局部图默认使用同一淡红配色。 */
  colorOf?: (collection: string) => string;
  /** 每次自增触发一次缓动显现动画（仅全局图用）。 */
  replayNonce?: number;
  onOpenEntry: (id: string) => void;
  onRenderFailure?: () => void;
  style?: React.CSSProperties;
}

export function GraphCanvas({
  data,
  rootId,
  depth = 1,
  hiddenCollections,
  showOrphans = true,
  colorOf,
  replayNonce = 0,
  onOpenEntry,
  onRenderFailure,
  style,
}: CanvasProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const { t } = useTranslation();
  const [renderError, setRenderError] = React.useState(false);
  const [layoutPending, setLayoutPending] = React.useState(false);
  const [selection, setSelection] = React.useState<{ node: string; neighbors: string[] } | null>(null);
  const clearSelection = React.useRef<() => void>(() => {});
  const dark = useDarkTheme();
  const prevNonce = React.useRef(replayNonce); // 区分“点击展开”与主题/数据变化导致的重建

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    setRenderError(false);
    setSelection(null);
    setLayoutPending(false);
    const colorFor = colorOf ?? ((c: string) => collectionColor(c, dark));
    const hiNode = dark ? '#ed4555' : '#b3101c';
    const nbNode = neighborColor(dark);
    const labelColor = cssVar('--text-secondary') || (dark ? '#aeaeb2' : '#6e6e73');
    const fadeNode = dark ? '#70464d' : '#f0cdd0';
    const edgeColor = dark ? '#653d44' : '#ecd2d5';
    const edgeHi = dark ? '#d65361' : '#c94452';

    /* —— 建图（含 local BFS / 过滤） —— */
    const adj = new Map<string, string[]>();
    for (const e of data.edges) {
      (adj.get(e.source) ?? adj.set(e.source, []).get(e.source)!).push(e.target);
      (adj.get(e.target) ?? adj.set(e.target, []).get(e.target)!).push(e.source);
    }

    let keep: Set<string> | null = null;
    if (rootId) {
      keep = new Set([rootId]);
      let frontier = [rootId];
      for (let d = 0; d < depth; d++) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const nb of adj.get(id) ?? []) {
            if (!keep.has(nb)) {
              keep.add(nb);
              next.push(nb);
            }
          }
        }
        frontier = next;
      }
    }

    const graph = new Graph();
    for (const n of data.nodes) {
      if (keep && !keep.has(n.id)) continue;
      if (hiddenCollections?.has(n.collection)) continue;
      if (!showOrphans && !rootId && n.degree === 0) continue;
      graph.addNode(n.id, {
        label: n.title,
        collection: n.collection,
        size: rootId && n.id === rootId ? 8 : Math.min(7, 2 + Math.sqrt(n.degree) * 0.65),
        color: colorFor(n.collection),
      });
    }
    for (const e of data.edges) {
      if (!graph.hasNode(e.source) || !graph.hasNode(e.target)) continue;
      try {
        graph.addEdge(e.source, e.target, { size: 0.5 });
      } catch {
        /* 平行边忽略 */
      }
    }
    if (graph.order === 0) return;

    const isReplay = replayNonce !== prevNonce.current;
    prevNonce.current = replayNonce;
    // Reveal in breadth-first order, keeping the settled layout and sizes stable.
    container.style.opacity = '0';

    const revealOrder: string[] = [];
    const visited = new Set<string>();
    const revealParent = new Map<string, string>();
    const seeds = graph.nodes().sort((a, b) => graph.degree(b) - graph.degree(a));
    if (rootId && graph.hasNode(rootId)) seeds.unshift(rootId);
    for (const seed of seeds) {
      if (visited.has(seed)) continue;
      const queue = [seed];
      visited.add(seed);
      for (let i = 0; i < queue.length; i++) {
        const node = queue[i];
        revealOrder.push(node);
        for (const neighbor of graph.neighbors(node)) {
          if (!visited.has(neighbor)) { visited.add(neighbor); revealParent.set(neighbor, node); queue.push(neighbor); }
        }
      }
    }
    const stagger = Math.min(isReplay ? 4000 : rootId ? 900 : 2400, Math.max(0, graph.order - 1) * 50);
    const revealDelay = new Map(revealOrder.map((id, index) => [id, index / Math.max(1, graph.order - 1) * stagger]));
    let elapsed = -1;
    circular.assign(graph);

    /* —— 渲染 —— */
    let hovered: string | null = null;
    let pinned: string | null = null;
    let neighbors = new Set<string>();
    let dragged: string | null = null;
    let dragMoved = false;
    let sigma: Sigma;
    try { sigma = new Sigma(graph, container, {
      labelColor: { color: labelColor },
      labelFont: 'system-ui, sans-serif',
      labelSize: 11,
      labelRenderedSizeThreshold: rootId ? 0 : 9,
      labelDensity: rootId ? 1 : 0.12,
      hideLabelsOnMove: true,
      hideEdgesOnMove: false,
      defaultEdgeColor: edgeColor,
      // 边的屏幕最小像素厚度（默认 1.7 会把细 size 顶起来）：深色调细
      minEdgeThickness: 0.7,
      allowInvalidContainer: true,
      // 自带交互的缓动手感：缩放/双击/平移惯性都给足时长。
      zoomDuration: 380,
      doubleClickZoomingDuration: 320,
      inertiaDuration: 420,
      inertiaRatio: 3,
      nodeReducer(node, attrs) {
        if (elapsed < (revealDelay.get(node) ?? 0)) return { ...attrs, hidden: true };
        if (node === dragged) return { ...attrs, color: hiNode, highlighted: true, zIndex: 3 };
        if (!hovered) return attrs;
        if (node === hovered) return { ...attrs, color: hiNode, zIndex: 2, highlighted: true };
        if (neighbors.has(node)) return { ...attrs, color: nbNode, zIndex: 1 };
        return { ...attrs, color: fadeNode, label: '', zIndex: 0 };
      },
      edgeReducer(edge, attrs) {
        const [s, t] = graph.extremities(edge);
        const delay = Math.max(revealDelay.get(s) ?? 0, revealDelay.get(t) ?? 0) + 150;
        if (elapsed < delay) return { ...attrs, hidden: true };
        if (!hovered) return attrs;
        if (s === hovered || t === hovered) return { ...attrs, color: edgeHi, size: 1.2 };
        return { ...attrs, hidden: true };
      },
    });

    } catch {
      container.replaceChildren();
      setRenderError(true);
      onRenderFailure?.();
      return;
    }

    // Nodes unfold along their parent links; the overall bounds and camera stay fixed.
    const NODE_MOTION_MS = 1600;
    const DURATION = stagger + NODE_MOTION_MS;
    let layoutScale = 1;
    let finishReveal: (() => void) | undefined;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let disposed = false;
    let worker: Worker | undefined;
    const startAnimation = (positions: GraphPositions) => {
      if (disposed) return;
      setLayoutPending(false);
      const points = Object.values(positions);
      const xs = points.map(p => p.x), ys = points.map(p => p.y);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
      sigma.setCustomBBox({ x: [minX - 1, maxX + 1], y: [minY - 1, maxY + 1] });
      layoutScale = Math.max(maxX - minX, maxY - minY, 1);
      const distance = Math.max(maxX - minX, maxY - minY) * 0.055;
      const origins: GraphPositions = Object.create(null);
      for (const id of revealOrder) {
        const target = positions[id];
        const parent = positions[revealParent.get(id) ?? ''];
        const dx = parent ? target.x - parent.x : 0;
        const dy = parent ? target.y - parent.y : -distance;
        const length = Math.hypot(dx, dy);
        const offset = parent ? Math.min(distance, length * 0.65) : distance * 0.65;
        origins[id] = length ? { x: target.x - dx / length * offset, y: target.y - dy / length * offset } : target;
      }
      // This graph belongs only to the canvas. Batch coordinate writes before one
      // Sigma refresh instead of triggering graph events plus a second full refresh.
      const assignPositions = (next: GraphPositions) => {
        for (const [id, point] of Object.entries(next)) Object.assign(graph.getNodeAttributes(id), point);
      };
      assignPositions(reducedMotion ? positions : origins);
      container.style.opacity = '1';
      finishReveal = () => {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        elapsed = DURATION;
        sigma.scheduleRefresh();
        finishReveal = undefined;
      };
      let startTs: number | undefined;
      const tick = (ts: number) => {
        if (disposed) return;
        startTs ??= ts;
        elapsed = reducedMotion ? DURATION : Math.min(DURATION, ts - startTs);
        for (const id of revealOrder) {
          const ease = graphEase((elapsed - (revealDelay.get(id) ?? 0)) / NODE_MOTION_MS);
          const from = origins[id], target = positions[id];
          const attrs = graph.getNodeAttributes(id);
          attrs.x = from.x + (target.x - from.x) * ease;
          attrs.y = from.y + (target.y - from.y) * ease;
        }
        sigma.scheduleRefresh();
        if (elapsed < DURATION) rafId = requestAnimationFrame(tick);
        else { rafId = 0; finishReveal = undefined; }
      };
      rafId = requestAnimationFrame(tick);
    };
    const payload: GraphLayoutInput = {
      nodes: graph.mapNodes((id, attrs) => ({ id, x: attrs.x as number, y: attrs.y as number })),
      edges: graph.mapEdges(edge => graph.extremities(edge)), local: Boolean(rootId),
    };
    const layoutKey = graphLayoutCache.key(payload);
    const cachedPositions = graphLayoutCache.get(layoutKey);
    if (cachedPositions) startAnimation(cachedPositions);
    else {
      setLayoutPending(true);
      try {
        worker = new Worker(new URL('../graphLayout.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = (event: MessageEvent<{ positions?: GraphPositions; error?: boolean }>) => {
          worker?.terminate();
          if (disposed) return;
          if (event.data.positions) {
            graphLayoutCache.set(layoutKey, event.data.positions);
            startAnimation(event.data.positions);
          }
          else { setLayoutPending(false); setRenderError(true); }
        };
        worker.onerror = () => { worker?.terminate(); if (!disposed) { setLayoutPending(false); setRenderError(true); } };
        worker.postMessage(payload);
      } catch { setLayoutPending(false); setRenderError(true); }
    }

    sigma.on('enterNode', ({ node }) => {
      if (pinned || dragged) return;
      hovered = node;
      neighbors = new Set(graph.neighbors(node));
      container.style.cursor = 'pointer';
      sigma.scheduleRefresh();
    });
    sigma.on('leaveNode', () => {
      if (pinned || dragged) return;
      hovered = null;
      neighbors = new Set();
      container.style.cursor = 'default';
      sigma.scheduleRefresh();
    });
    const unpin = () => {
      pinned = hovered = null;
      neighbors = new Set();
      setSelection(null);
      container.style.cursor = 'default';
      sigma.scheduleRefresh();
    };
    clearSelection.current = unpin;
    sigma.on('clickStage', () => { if (dragMoved) { dragMoved = false; return; } unpin(); });
    sigma.on('clickNode', ({ node }) => {
      if (dragMoved) { dragMoved = false; return; }
      if (pinned === node) { unpin(); return; }
      pinned = hovered = node;
      container.parentElement?.focus({ preventScroll: true });
      neighbors = new Set(graph.neighbors(node));
      setSelection({ node, neighbors: [...neighbors] });
      sigma.scheduleRefresh();
    });
    const onEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') unpin(); };
    container.parentElement?.addEventListener('keydown', onEscape);

    // 双击空白处：缓动复位到整体视图。
    sigma.on('doubleClickStage', (e) => {
      e.preventSigmaDefault();
      sigma.getCamera().animatedReset({ duration: 420 });
    });

    // Dragging deforms a bounded neighborhood. On release, nodes spring back
    // to their resting layout with continuous motion, including connected neighbors.
    const motion = new GraphDragMotion();
    let dragFrame = 0;
    let previousFrame = 0;
    let downX = 0, downY = 0;
    let dragOffset = { x: 0, y: 0 };
    let dragStarted = false;
    const runDragFrame = (ts: number) => {
      dragFrame = 0;
      if (disposed) return;
      const positions = motion.step(previousFrame ? (ts - previousFrame) / 1000 : 1 / 60, reducedMotion);
      previousFrame = ts;
      const nodes = Object.keys(positions);
      const edges = new Set<string>();
      for (const node of nodes) {
        Object.assign(graph.getNodeAttributes(node), positions[node]);
        for (const edge of graph.edges(node)) edges.add(edge);
      }
      if (nodes.length) sigma.scheduleRefresh({ partialGraph: { nodes, edges: [...edges] } });
      if (motion.active) dragFrame = requestAnimationFrame(runDragFrame);
      else previousFrame = 0;
    };
    const requestDragFrame = () => { if (!dragFrame) dragFrame = requestAnimationFrame(runDragFrame); };
    sigma.on('downNode', (e) => {
      finishReveal?.();
      dragged = e.node;
      dragMoved = dragStarted = false;
      downX = e.event.x; downY = e.event.y;
      const point = sigma.viewportToGraph(e.event);
      dragOffset = { x: graph.getNodeAttribute(e.node, 'x') - point.x,
        y: graph.getNodeAttribute(e.node, 'y') - point.y };
      container.style.cursor = 'grabbing';
      e.preventSigmaDefault();
    });
    sigma.getMouseCaptor().on('mousemovebody', (e) => {
      if (!dragged) return;
      // Suppress stage panning even below the click/drag threshold.
      e.preventSigmaDefault();
      e.original.preventDefault();
      e.original.stopPropagation();
      if (!dragMoved && Math.hypot(e.x - downX, e.y - downY) < 4) return;
      dragMoved = true;
      if (!dragStarted) {
        const positions: GraphPositions = Object.create(null);
        graph.forEachNode((id, attrs) => { positions[id] = { x: attrs.x as number, y: attrs.y as number }; });
        motion.begin(dragged, positions, node => graph.neighbors(node), layoutScale);
        dragStarted = true;
      }
      const pos = sigma.viewportToGraph(e);
      motion.move({ x: pos.x + dragOffset.x, y: pos.y + dragOffset.y });
      requestDragFrame();
    });
    const releaseDrag = () => {
      if (!dragged) return;
      dragged = null;
      if (dragStarted) { motion.release(); requestDragFrame(); }
      dragStarted = false;
      container.style.cursor = hovered ? 'pointer' : 'default';
      sigma.scheduleRefresh();
    };
    sigma.getMouseCaptor().on('mouseup', releaseDrag);
    // Release outside the canvas or on app focus loss must not leave a stuck drag.
    window.addEventListener('mouseup', releaseDrag);
    window.addEventListener('blur', releaseDrag);

    return () => {
      disposed = true;
      worker?.terminate();
      clearSelection.current = () => {};
      container.parentElement?.removeEventListener('keydown', onEscape);
      if (rafId) cancelAnimationFrame(rafId);
      if (dragFrame) cancelAnimationFrame(dragFrame);
      window.removeEventListener('mouseup', releaseDrag);
      window.removeEventListener('blur', releaseDrag);
      sigma.kill();
    };
  }, [data, rootId, depth, hiddenCollections, showOrphans, colorOf, replayNonce, onOpenEntry, onRenderFailure, dark]);

  const selectedNode = data.nodes.find(node => node.id === selection?.node);
  const relatedIds = new Set(selection?.neighbors);
  const related = selection ? data.nodes.filter(node => relatedIds.has(node.id)) : [];
  return <div className="graph-canvas" tabIndex={-1} style={{ width: '100%', height: '100%', position: 'relative', ...style }}>
    <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
    {layoutPending && <div className="graph-layout-status" role="status">{t('graph.layoutPending')}</div>}
    {rootId && !selection && !layoutPending && !renderError && <div className="graph-interaction-hint">{t('graph.pinHint')}</div>}
    {selectedNode && <aside className="graph-selection" aria-label={t('graph.relatedArticles')}>
      <header><span>{t('graph.pinned')}</span><button type="button" aria-label={t('graph.unpin')} title={t('graph.unpin')} onClick={() => clearSelection.current()}><X size={15}/></button></header>
      <div className="graph-selection-current"><strong>{selectedNode.title}</strong><small>{selectedNode.collection}</small>
        <button type="button" className="graph-read" onClick={() => onOpenEntry(selectedNode.id)}>{t('graph.openArticle')}<ArrowUpRight size={14}/></button></div>
      <h3>{t('graph.relatedCount', { count: related.length })}</h3>
      <div className="graph-related-list">{related.map(node => <button key={node.id} type="button" onClick={() => onOpenEntry(node.id)} title={node.title}>
        <span><strong>{node.title}</strong><small>{node.collection}</small></span><ArrowUpRight size={13}/>
      </button>)}{!related.length && <p>{t('graph.noRelated')}</p>}</div>
    </aside>}
    {renderError && <p role="alert" style={{ position: 'absolute', inset: 24, color: 'var(--text-secondary)' }}>{t('graph.renderFailed')}</p>}
  </div>;
}

/* ───────── 全局图谱页 ───────── */

export function GraphView() {
  const { t } = useTranslation();
  const graph = useStore((s) => s.graph);
  const loadGraph = useStore((s) => s.loadGraph);
  const loading = useStore((s) => s.graphLoading);
  const error = useStore((s) => s.graphError);
  const openEntry = useStore((s) => s.openEntry);
  const dark = useDarkTheme();

  const [listFallback, setListFallback] = React.useState(false);
  const [page, setPage] = React.useState(0);
  const [hidden, setHidden] = React.useState<Set<string>>(new Set());
  const [legendOpen, setLegendOpen] = React.useState(true); // 左下角图例收起/展开
  const handleRenderFailure = React.useCallback(() => setListFallback(true), []);

  const collections = React.useMemo(() => {
    const set = new Map<string, number>();
    for (const n of graph?.nodes ?? []) set.set(n.collection, (set.get(n.collection) ?? 0) + 1);
    return [...set.entries()].sort((a, b) => b[1] - a[1]);
  }, [graph]);

  // 节点与图例共用适配亮暗主题的淡红色。
  const colorOf = React.useMemo(
    () => makeCollectionPalette(collections.map(([name]) => name), dark),
    [collections, dark],
  );

  const handleOpen = React.useCallback(
    (id: string) => {
      const node = graph?.nodes.find(n => n.id === id);
      if (node) void openEntry(node.entryId ?? node.id, node.collection, node.wikiPath);
    },
    [graph, openEntry],
  );

  const visibleNodes = React.useMemo(() => (graph?.nodes ?? []).filter(node =>
    !hidden.has(node.collection)), [graph, hidden]);
  const pages = Math.max(1, Math.ceil(visibleNodes.length / 50));
  const currentPage = Math.min(page, pages - 1);
  React.useEffect(() => setPage(0), [hidden]);

  const toggle = (name: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <div className="pith-graph" style={{ height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--surface-window)' }}>
      <div
        className="pith-toolbar titlebar-drag"
        style={{ flex: 'none', minHeight: 'var(--titlebar-h)', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '8px 18px' }}
      >
        <Waypoints size={17} style={{ color: 'var(--accent)' }} />
        <span style={{ fontSize: 'var(--text-callout)', fontWeight: 600, color: 'var(--text-primary)' }}>{t('graph.title')}</span>
        {graph && (
          <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
            {t('graph.stats', { nodes: graph.nodes.length, edges: graph.edges.length })}
          </span>
        )}
      </div>

      {(error || loading || listFallback) && <div role={error ? 'alert' : 'status'} style={{ flex: 'none', padding: '8px 18px', display: 'flex', alignItems: 'center', gap: 12, color: 'var(--text-secondary)', fontSize: 'var(--text-subhead)' }}>
        <span>{error || t(loading ? 'graph.loading' : 'graph.listFallback')}</span>
        {error && <Button size="sm" disabled={loading} onClick={() => void loadGraph(true)}>{t('graph.retry')}</Button>}
      </div>}
      <div style={{ flex: 1, position: 'relative', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {!graph || graph.nodes.length === 0 ? (
          <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-tertiary)', fontSize: 'var(--text-subhead)', padding: 40, textAlign: 'center' }}>
            {graph ? t('graph.empty') : error ? t('graph.retryHint') : t('graph.loading')}
          </div>
        ) : listFallback ? (
          <div className="graph-list" style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '12px 18px', order: 1 }}>
            <table style={{ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: 'var(--text-subhead)' }}>
              <caption style={{ textAlign: 'left', color: 'var(--text-secondary)', padding: '8px 0' }}>{t('graph.listCount', { count: visibleNodes.length })}</caption>
              <thead><tr>{[t('graph.document'), t('nav.collections'), t('graph.links')].map((label, i) => <th key={i} scope="col" style={{ textAlign: 'left', padding: 8, width: i === 0 ? '60%' : i === 1 ? '25%' : '15%' }}>{label}</th>)}</tr></thead>
              <tbody>{visibleNodes.slice(currentPage * 50, (currentPage + 1) * 50).map(node => <tr key={node.id} style={{ borderTop: '1px solid var(--separator)' }}>
                <td style={{ padding: 8, overflowWrap: 'anywhere' }}><button className="graph-open-entry" type="button" onClick={() => handleOpen(node.id)} style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', color: 'var(--accent)', textAlign: 'left', font: 'inherit', overflowWrap: 'anywhere' }}>{node.title}</button>
                  <div style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>{node.wikiPath ?? node.entryId ?? node.id}</div></td>
                <td style={{ padding: 8, overflowWrap: 'anywhere' }}>{node.collection}</td><td style={{ padding: 8 }}>{node.degree}</td>
              </tr>)}</tbody>
            </table>
            {visibleNodes.length === 0 && <p role="status">{t('graph.filteredEmpty')}</p>}
            {pages > 1 && <nav aria-label={t('graph.pages')} style={{ display: 'flex', gap: 12, alignItems: 'center', paddingTop: 12 }}>
              <Button size="sm" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t('graph.previous')}</Button>
              <span role="status">{currentPage + 1} / {pages}</span>
              <Button size="sm" disabled={currentPage === pages - 1} onClick={() => setPage(currentPage + 1)}>{t('graph.next')}</Button>
            </nav>}
          </div>
        ) : (
          <GraphCanvas data={graph} hiddenCollections={hidden} colorOf={colorOf} onOpenEntry={handleOpen} onRenderFailure={handleRenderFailure} />
        )}

        {/* 图例：集合色点，点击切显隐；左下角可收起/展开 */}
        {collections.length > 0 &&
          (legendOpen ? (
            <div
              style={{
                position: listFallback ? 'relative' : 'absolute',
                left: listFallback ? undefined : 14,
                bottom: listFallback ? undefined : 14,
                maxWidth: listFallback ? undefined : 260,
                maxHeight: listFallback ? 140 : '45%',
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                padding: 8,
                borderRadius: 'var(--radius-md)',
                background: 'var(--material-glass)',
                WebkitBackdropFilter: 'var(--blur-thin)',
                backdropFilter: 'var(--blur-thin)',
                boxShadow: 'var(--ring-card), var(--shadow-card)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 4px 6px' }}>
                <span style={{ flex: 1, fontSize: 'var(--text-caption)', fontWeight: 600, color: 'var(--text-secondary)' }}>{t('nav.collections')}</span>
                <button
                  type="button"
                  onClick={() => setLegendOpen(false)}
                  title={t('graph.collapse')}
                  aria-label={t('graph.collapse')}
                  aria-expanded={true}
                  style={{ display: 'inline-flex', border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-tertiary)', padding: 2, borderRadius: 'var(--radius-xs)' }}
                >
                  <ChevronDown size={14} />
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: listFallback ? 'row' : 'column', flexWrap: listFallback ? 'wrap' : undefined, gap: 2, overflowY: 'auto', minHeight: 0 }}>
                {collections.map(([name, count]) => {
                  const off = hidden.has(name);
                  return (
                    <button
                      key={name}
                      className="graph-legend-item"
                      type="button"
                      onClick={() => toggle(name)}
                      aria-pressed={!off}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '3px 8px',
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        borderRadius: 'var(--radius-xs)',
                        opacity: off ? 0.35 : 1,
                        textAlign: 'left',
                      }}
                    >
                      <span className="graph-legend-dot" style={{ width: 9, height: 9, borderRadius: '50%', flex: 'none', background: off ? 'transparent' : colorOf(name), border: off ? `1.5px solid ${colorOf(name)}` : 'none', boxSizing: 'border-box' }} />
                      <span style={{ flex: 1, minWidth: 0, fontSize: 'var(--text-caption)', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: off ? 'line-through' : 'none' }}>
                        {name}
                      </span>
                      <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-quaternary)', fontVariantNumeric: 'tabular-nums' }}>{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setLegendOpen(true)}
              title={t('nav.collections')}
              aria-expanded={false}
              style={{
                position: listFallback ? 'relative' : 'absolute',
                alignSelf: 'flex-start',
                left: listFallback ? undefined : 14,
                bottom: listFallback ? undefined : 14,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 10px',
                border: 'none',
                cursor: 'pointer',
                borderRadius: 'var(--radius-md)',
                background: 'var(--material-glass)',
                WebkitBackdropFilter: 'var(--blur-thin)',
                backdropFilter: 'var(--blur-thin)',
                boxShadow: 'var(--ring-card), var(--shadow-card)',
                color: 'var(--text-secondary)',
                fontSize: 'var(--text-caption)',
              }}
            >
              <Layers size={14} />
              <span>{t('nav.collections')}</span>
            </button>
          ))}
      </div>
    </div>
  );
}
