import { expect, it } from 'vitest';
import { outputImageDataUrl } from '../src/wiki/outputFiles.js';

it('only identifies raster signatures and preserves complete PNG/JPEG bytes in data URLs', () => {
  for (const [prefix, mime] of [
    [[137, 80, 78, 71, 13, 10, 26, 10], 'image/png'], [[255, 216, 255, 224], 'image/jpeg'],
  ] as const) {
    const bytes = Buffer.from([...prefix, 0, 2, 128, 255]);
    const url = outputImageDataUrl(bytes)!;
    expect(url.startsWith(`data:${mime};base64,`)).toBe(true);
    expect(Buffer.from(url.split(',')[1], 'base64')).toEqual(bytes);
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from([137, 80, 78]), Buffer.from('<svg onload="run()"/>'), Buffer.from('<script>run()</script>')])
    expect(outputImageDataUrl(bytes)).toBeUndefined();
});
