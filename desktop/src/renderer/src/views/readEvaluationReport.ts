import { z } from 'zod';

export const maxReportBytes = 4 * 1024 * 1024;
const number = z.number().finite().nonnegative();
const count = number.int();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const common = z.object({
  datasetSha256: hash, startedAt: z.string().datetime(), finishedAt: z.string().datetime(),
  interrupted: z.boolean(),
});
const contracts = common.extend({
  dataset: z.literal('desktop-v1-contracts'), datasetVersion: z.union([z.literal(1), z.literal(2)]),
  status: z.enum(['passed', 'failed']), total: z.literal(80), passed: count.max(80),
  codeSha256: hash, codeUnchanged: z.boolean(), timedOut: z.boolean(), exitCode: z.number().int().nullable(),
  cases: z.array(z.object({ id: z.string().min(1).max(100), status: z.enum(['passed', 'failed', 'missing', 'ambiguous', 'pending', 'skipped', 'todo', 'disabled']) })).length(80),
  realModelEvaluation: z.object({ status: z.literal('not_run') }),
});
const grade = z.object({ passed: z.boolean(), format: z.boolean(), facts: z.boolean(), citations: z.boolean(), grounded: z.boolean() });
const model = common.extend({
  dataset: z.literal('desktop-v1-model-qa'), rubric: z.literal('exact-facts-and-evidenced-citations-v1'),
  execution: z.enum(['not_run', 'fixture', 'live']), status: z.enum(['not_run', 'passed', 'failed', 'incomplete']),
  sourceSha256: hash, sourceUnchanged: z.boolean(), sourceBytesUnchanged: z.boolean(), promptSha256: hash,
  requestedModel: z.string().min(1).max(200).nullable(), requests: count.max(300),
  usage: z.object({ input: count, output: count, cacheRead: count, cacheWrite: count }).nullable(),
  cost: z.null(), meanRecallAt5: number.max(1).nullable(), p50Ms: number.nullable(), p95Ms: number.nullable(),
  budget: z.object({ rounds: count.min(1).max(3), maxRequests: count.min(1).max(300) }),
  rounds: z.array(z.object({ round: count.min(1).max(3), completed: count.max(25), passed: count.max(25), completionRate: number.max(1).nullable() })).min(1).max(3),
  runs: z.array(z.object({ id: z.string().regex(/^q(?:0[1-9]|1[0-9]|2[0-5])$/), round: count.min(1).max(3), requests: count, grade })).max(75),
});
function requireConsistent(value: boolean) {
  if (!value) throw new Error('Inconsistent evaluation report');
}
/** Project existing report files for display. This validates consistency, not authenticity or the current build. */
export function readEvaluationReport(text: string) {
  if (new TextEncoder().encode(text).length > maxReportBytes) throw new Error('Report is too large');
  const raw: unknown = JSON.parse(text);
  const report = z.discriminatedUnion('dataset', [contracts, model]).parse(raw);
  requireConsistent(Date.parse(report.finishedAt) >= Date.parse(report.startedAt));
  const base = { status: report.status, finishedAt: report.finishedAt, datasetSha256: report.datasetSha256 };
  if (report.dataset === 'desktop-v1-contracts') {
    requireConsistent(new Set(report.cases.map(item => item.id)).size === 80);
    requireConsistent(report.passed === report.cases.filter(item => item.status === 'passed').length);
    requireConsistent(report.status !== 'passed' || (report.passed === 80 && report.codeUnchanged && !report.timedOut && !report.interrupted && report.exitCode === 0));
    return { ...base, kind: 'contracts' as const, codeSha256: report.codeSha256, passed: report.passed, total: 80,
      requests: 0, model: null, recall: null, p95: null, usage: null };
  }
  const total = report.budget.rounds * 25;
  requireConsistent(report.rounds.length === report.budget.rounds && new Set(report.rounds.map(item => item.round)).size === report.budget.rounds);
  requireConsistent(report.rounds.every(item => item.round <= report.budget.rounds) && report.runs.every(item => item.round <= report.budget.rounds));
  requireConsistent(new Set(report.runs.map(item => `${item.round}:${item.id}`)).size === report.runs.length);
  requireConsistent(report.requests <= report.budget.maxRequests && report.requests === report.runs.reduce((sum, run) => sum + run.requests, 0));
  for (const run of report.runs) requireConsistent(run.grade.passed === (run.grade.format && run.grade.facts && run.grade.citations && run.grade.grounded));
  for (const round of report.rounds) {
    const runs = report.runs.filter(run => run.round === round.round);
    requireConsistent(round.completed === runs.length && round.passed === runs.filter(run => run.grade.passed).length);
    requireConsistent(round.completionRate === (round.completed === 25 ? round.passed / 25 : null));
  }
  if (report.execution === 'not_run') {
    requireConsistent(report.requests === 0 && report.runs.length === 0 && report.requestedModel === null && report.usage === null);
    requireConsistent(report.status === 'not_run' || report.status === 'failed');
  } else {
    requireConsistent(report.status !== 'not_run' && report.requestedModel !== null);
    requireConsistent(report.status !== 'passed' || (report.runs.length === total && report.requests > 0 && report.runs.every(run => run.grade.passed)
      && report.sourceUnchanged && report.sourceBytesUnchanged && !report.interrupted));
  }
  return { ...base, kind: report.execution, codeSha256: report.sourceSha256,
    passed: report.runs.filter(run => run.grade.passed).length, total, requests: report.requests,
    model: report.requestedModel, recall: report.meanRecallAt5, p95: report.p95Ms, usage: report.usage };
}
