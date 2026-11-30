import { expect, it } from 'vitest';
import { graphEase, GraphDragMotion } from '../src/renderer/src/graphMotion';

it('transmits a pull along connections instead of translating every neighbor by the same amount', () => {
  const motion = new GraphDragMotion();
  motion.begin('a', { a: { x: 0, y: 0 }, b: { x: 10, y: 0 }, c: { x: 0, y: 10 }, d: { x: 20, y: 0 } },
    id => ({ a: ['b', 'c'], b: ['a', 'd'], c: ['a'], d: ['b'] }[id] ?? []), 100);
  motion.move({ x: -5, y: 0 });
  const first = motion.step(1 / 60);
  expect(Math.abs(first.b.x - 10)).toBeGreaterThan(Math.abs(first.c.x) * 1.5);
  expect(Math.abs(first.d.x - 20)).toBeLessThan(Math.abs(first.b.x - 10) * 0.1);
});

it('lands exactly at its target with negligible movement in the last frame rather than a hard stop', () => {
  expect(graphEase(0)).toBe(0);
  expect(graphEase(1)).toBe(1);
  const middleStep = graphEase(0.5) - graphEase(0.5 - 1 / 60);
  const finalStep = graphEase(1) - graphEase(1 - 1 / 60);
  expect(finalStep).toBeGreaterThan(0);
  expect(finalStep).toBeLessThan(middleStep / 100);
  expect(graphEase(-1)).toBe(0);
  expect(graphEase(2)).toBe(1);
  const frames = Array.from({ length: 121 }, (_, i) => graphEase(i / 120));
  expect(frames.every((value, i) => i === 0 || value >= frames[i - 1])).toBe(true);
});

it('regrabbing a returning node preserves its original resting position', () => {
  const motion = new GraphDragMotion();
  motion.begin('a', { a: { x: 0, y: 0 } }, () => [], 100);
  motion.move({ x: 100, y: 50 });
  motion.step(1 / 60);
  motion.release();
  const returning = motion.step(1 / 60);
  motion.begin('a', returning, () => [], 100);
  motion.move({ x: 150, y: 80 });
  motion.release();
  let final = motion.step(1 / 60);
  for (let i = 0; i < 200 && motion.active; i++) final = motion.step(1 / 60);
  expect(final.a).toEqual({ x: 0, y: 0 });
  expect(motion.active).toBe(false);
});

it('keeps the same coupled motion at 60 and 120 Hz', () => {
  function sample(hz: number) {
    const motion = new GraphDragMotion();
    motion.begin('a', { a: { x: 0, y: 0 }, b: { x: 10, y: 0 } }, id => id === 'a' ? ['b'] : ['a'], 100);
    motion.move({ x: -30, y: 15 });
    let points = motion.step(1 / hz);
    for (let i = 1; i < hz / 2; i++) points = motion.step(1 / hz);
    motion.release();
    for (let i = 0; i < hz / 2; i++) points = motion.step(1 / hz);
    return points;
  }
  const a = sample(60), b = sample(120);
  for (const id of ['a', 'b']) {
    expect(a[id].x).toBeCloseTo(b[id].x, 6);
    expect(a[id].y).toBeCloseTo(b[id].y, 6);
  }
});

it('respects reduced motion and settles immediately on release', () => {
  const motion = new GraphDragMotion();
  motion.begin('a', { a: { x: 0, y: 0 }, b: { x: 10, y: 0 } }, id => id === 'a' ? ['b'] : ['a'], 100);
  motion.move({ x: 100, y: 50 });
  expect(motion.step(1 / 60, true)).toEqual({ a: { x: 100, y: 50 }, b: { x: 10, y: 0 } });
  motion.release();
  expect(motion.step(1 / 60, true)).toEqual({ a: { x: 0, y: 0 }, b: { x: 10, y: 0 } });
  expect(motion.active).toBe(false);
});
