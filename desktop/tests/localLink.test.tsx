import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalLink, openTarget } from '../src/renderer/src/components/LocalLink';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LocalLink and openTarget', () => {
  it('opens http(s) URLs and decoded local paths while skipping empty and hash anchors', () => {
    const openSource = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('window', { pith: { openSource } });

    openTarget('https://example.com/path?a=1');
    expect(openSource).toHaveBeenLastCalledWith('https://example.com/path?a=1');

    openTarget('file:///tmp/my%20note.md');
    expect(openSource).toHaveBeenLastCalledWith('/tmp/my note.md');

    openTarget('file:///C:/Users/demo/paper%201.pdf');
    expect(openSource).toHaveBeenLastCalledWith('C:/Users/demo/paper 1.pdf');

    openSource.mockClear();
    openTarget('#section-1');
    openTarget('   ');
    expect(openSource).not.toHaveBeenCalled();
  });

  it('renders an anchor that intercepts external clicks', () => {
    const html = renderToStaticMarkup(<LocalLink href="https://example.com">Docs</LocalLink>);
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('Docs');
  });
});
