import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { validateCatalog, summarize } from '../scripts/evaluate-contracts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'evals/contracts-v2.json'), 'utf8'));
const result = () => ({ success: true, testResults: catalog.cases.map((item: { file: string; test: string }) => ({
  name: path.join(root, item.file), assertionResults: [{ fullName: item.test, status: 'passed', duration: 1 }],
})) });

it('freezes exactly 80 unique contract cases against the checked-in synthetic oracles', () => {
  expect(() => validateCatalog(catalog)).not.toThrow();
  expect(summarize(catalog, result(), root)).toMatchObject({ status: 'passed', passed: 80, total: 80,
    realModelEvaluation: { status: 'not_run', tokenUsage: null, cost: null } });
});

it.each(['pending', 'skipped', 'failed', 'todo', 'disabled'])('never treats a %s selected case as baseline success', status => {
  const report = result(); report.testResults[0].assertionResults[0].status = status;
  expect(summarize(catalog, report, root)).toMatchObject({ status: 'failed', passed: 79 });
});

it('rejects missing, duplicate and globally failed results even if available cases passed', () => {
  const missing = result(); missing.testResults.shift();
  expect(summarize(catalog, missing, root)).toMatchObject({ status: 'failed', passed: 79 });
  const duplicate = result(); duplicate.testResults.push(duplicate.testResults[0]);
  expect(summarize(catalog, duplicate, root)).toMatchObject({ status: 'failed', passed: 79 });
  expect(summarize(catalog, { ...result(), success: false }, root)).toMatchObject({ status: 'failed', passed: 80 });
  expect(summarize(catalog, {}, root)).toMatchObject({ status: 'failed', passed: 0 });
});

it('refuses modified expectations, duplicate selectors and paths outside test fixtures', () => {
  expect(() => validateCatalog({ ...catalog, version: 1 })).toThrow('versioned 80-case');
  expect(() => validateCatalog({ ...catalog, version: 3 })).toThrow('versioned 80-case');
  expect(() => validateCatalog(catalog, () => Buffer.from('changed'))).toThrow('Frozen oracle changed');
  const duplicate = structuredClone(catalog); duplicate.cases[1] = { ...duplicate.cases[0], id: 'different-id' };
  expect(() => validateCatalog(duplicate)).toThrow('Duplicate contract selector');
  const traversal = structuredClone(catalog); traversal.cases[0].file = 'tests/../../private';
  expect(() => validateCatalog(traversal)).toThrow('Invalid');
  const incomplete = structuredClone(catalog); delete incomplete.oracleFiles[incomplete.cases[0].file];
  expect(() => validateCatalog(incomplete)).toThrow('Missing oracle fingerprint');
});
