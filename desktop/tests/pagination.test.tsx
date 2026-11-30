import { expect, it } from 'vitest';
import { paginationItems } from '../src/renderer/src/components/ListPagination';

it('shows short lists without ellipses and keeps the first and last pages reachable', () => {
  expect(paginationItems(1, 1)).toEqual([1]);
  expect(paginationItems(3, 6)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(paginationItems(1, 56)).toEqual([1, 2, 3, 4, 5, 'gap-56', 56]);
  expect(paginationItems(28, 56)).toEqual([1, 'gap-27', 27, 28, 29, 'gap-56', 56]);
  expect(paginationItems(56, 56)).toEqual([1, 'gap-52', 52, 53, 54, 55, 56]);
});

it('keeps page controls bounded for large lists without duplicates or hiding a single page', () => {
  for (let page = 1; page <= 100; page++) {
    const items = paginationItems(page, 100);
    const numbers = items.filter((n): n is number => typeof n === 'number');
    expect(numbers).toContain(page);
    expect(numbers[0]).toBe(1);
    expect(numbers.at(-1)).toBe(100);
    expect(new Set(items).size).toBe(items.length);
    expect(items.length).toBeLessThanOrEqual(8);
  }
});
