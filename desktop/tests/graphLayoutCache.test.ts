import { expect, it } from 'vitest';
import { GraphLayoutCache } from '../src/renderer/src/graphLayoutCache';

it('invalidates on topology and scope changes even with identical counts', () => {
  const cache = new GraphLayoutCache();
  const input = { nodes: ['a', 'b', 'c'].map(id => ({ id, x: 0, y: 0 })), edges: [['a', 'b']] as Array<[string, string]>, local: false };
  const key = cache.key(input);
  cache.set(key, { a: { x: 1, y: 2 } });
  expect(cache.get(cache.key({ ...input, edges: [['a', 'c']] }))).toBeUndefined();
  expect(cache.get(cache.key({ ...input, local: true }))).toBeUndefined();
  expect(cache.get(cache.key(input))).toEqual({ a: { x: 1, y: 2 } });
});

it('keeps only four recently used layouts', () => {
  const cache = new GraphLayoutCache();
  for (const key of ['a', 'b', 'c', 'd']) cache.set(key, {});
  cache.get('a');
  cache.set('e', {});
  expect(cache.get('b')).toBeUndefined();
  expect(cache.get('a')).toEqual({});
});
