/** Shared package version; the MCP server reports it during initialize. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readPackageVersion } from '../src/version.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};

describe('readPackageVersion', () => {
  it('matches package.json version (catches hardcoded literals in bin entry)', () => {
    expect(readPackageVersion()).toBe(pkg.version);
  });

  it('package.json version is semver-shaped (not the literal "unknown")', () => {
    // 保险：万一未来 readPackageVersion 走 fallback 返回 'unknown' 但 package.json
    // 也意外写成 'unknown'，上面的 toBe 会假阳性通过。这条单独把 pkg.version 钉死成
    // x.y.z[-prerelease] 形状。
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-[\w.]+)?$/);
  });

});
