import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { maxReportBytes, readEvaluationReport } from '../src/renderer/src/views/readEvaluationReport.js';
const baseline = (name: string) => JSON.parse(fs.readFileSync(new URL(`../../evals/baselines/${name}`, import.meta.url), 'utf8'));
const contracts = () => baseline('contracts-v1-macos-arm64.json');
const offline = () => baseline('model-qa-v1-offline-macos-arm64.json');
const read = (value: unknown) => readEvaluationReport(JSON.stringify(value));
function fixture() {
  const report = offline();
  Object.assign(report, { execution: 'fixture', status: 'passed', requestedModel: 'faux-model', requests: 75 });
  report.runs = Array.from({ length: 75 }, (_, i) => ({ id: `q${String(i % 25 + 1).padStart(2, '0')}`, round: Math.floor(i / 25) + 1, requests: 1,
    grade: { passed: true, format: true, facts: true, citations: true, grounded: true }, answer: 'private answer not projected' }));
  report.rounds = [1, 2, 3].map(round => ({ round, completed: 25, passed: 25, completionRate: 1 }));
  return report;
}
describe('imported quality report boundaries', () => {
  it('counts a single-round report as 25 questions and rejects undeclared or duplicate rounds', () => {
    const r = fixture(); r.budget.rounds = 1; r.requests = 25; r.runs = r.runs.slice(0, 25); r.rounds = r.rounds.slice(0, 1);
    expect(read(r)).toMatchObject({ passed: 25, total: 25, requests: 25 });
    r.runs[0].round = 2; expect(() => read(r)).toThrow(); r.runs[0].round = 1;
    r.rounds[0].round = 2; expect(() => read(r)).toThrow(); r.rounds[0].round = 1;
    r.rounds.push(r.rounds[0]); expect(() => read(r)).toThrow();
  });
  it('reads actual committed reports without equating contract or offline results with live model quality', () => {
    expect(read(contracts())).toMatchObject({ kind: 'contracts', passed: 80, total: 80, requests: 0, model: null });
    expect(read({ ...contracts(), datasetVersion: 2 })).toMatchObject({ kind: 'contracts', passed: 80, total: 80, requests: 0, model: null });
    expect(read(offline())).toMatchObject({ kind: 'not_run', status: 'not_run', passed: 0, total: 75, requests: 0, usage: null, p95: null, recall: 1 });
  });
  it('rejects incomplete, duplicate or contradicted contract passes', () => {
    for (const modify of [
      (r: any) => r.cases.pop(), (r: any) => r.cases[1].id = r.cases[0].id,
      (r: any) => r.cases[0].status = 'failed', (r: any) => r.codeUnchanged = false,
      (r: any) => r.timedOut = true, (r: any) => r.exitCode = 1,
    ]) { const r = contracts(); modify(r); expect(() => read(r)).toThrow(); }
  });
  it('keeps valid failed and incomplete reports visible instead of hiding adverse results', () => {
    const r = contracts(); r.cases[0].status = 'missing'; r.passed = 79; r.status = 'failed';
    expect(read(r)).toMatchObject({ status: 'failed', passed: 79 });
    const m = fixture(); m.status = 'incomplete'; m.runs = []; m.requests = 0;
    m.rounds = offline().rounds;
    expect(read(m)).toMatchObject({ kind: 'fixture', status: 'incomplete', passed: 0 });
  });
  it('retains fixture and live labels but projects neither raw answers nor arbitrary report fields', () => {
    const r = fixture();
    expect(read(r)).toMatchObject({ kind: 'fixture', passed: 75 });
    r.execution = 'live';
    const result = read(r);
    expect(result.kind).toBe('live');
    expect(result).not.toHaveProperty('runs');
    expect(JSON.stringify(result)).not.toContain('private answer');
  });
  it('rejects contradictory model grades, round counts, request counts and pass claims', () => {
    for (const modify of [
      (r: any) => r.runs[0].grade.grounded = false, (r: any) => r.rounds[0].passed = 24,
      (r: any) => r.rounds[0].completionRate = 0, (r: any) => r.requests = 0,
      (r: any) => r.runs[1].id = r.runs[0].id, (r: any) => r.sourceBytesUnchanged = false,
      (r: any) => r.sourceUnchanged = false, (r: any) => r.interrupted = true,
      (r: any) => r.execution = 'not_run',
    ]) { const r = fixture(); modify(r); expect(() => read(r)).toThrow(); }
    const r = offline(); r.status = 'passed'; expect(() => read(r)).toThrow();
  });
  it('rejects oversized, malformed, unknown-version and invalid-number reports', () => {
    expect(() => readEvaluationReport(' '.repeat(maxReportBytes + 1))).toThrow();
    expect(() => readEvaluationReport('{')).toThrow();
    expect(() => read({ ...contracts(), datasetVersion: 3 })).toThrow();
    expect(() => read({ ...offline(), meanRecallAt5: 2 })).toThrow();
    expect(() => read({ ...offline(), finishedAt: '2020-01-01T00:00:00.000Z' })).toThrow();
  });
});
