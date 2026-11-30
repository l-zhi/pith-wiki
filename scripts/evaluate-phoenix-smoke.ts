import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { evaluationProvider } from './evaluate-model.js';
import { evaluateModel, loadModelDataset } from './model-evaluation.js';
import { resolvePiModels } from '../src/llm/piAiTransport.js';

// Select from the frozen oracle without editing it or relaxing its scoring.
export function smokeDataset() {
  const data = loadModelDataset(fs.readFileSync(new URL('../evals/model-qa-v1.json', import.meta.url), 'utf8'));
  return { ...data, cases: data.cases.filter(item => item.id === 'q01') };
}

export function phoenixClient(base: string, key?: string) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('This smoke test requires a local Phoenix HTTP origin');
  return async (route: string, body?: unknown): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetch(new URL(route, url), {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch { throw new Error('Phoenix connection failed; check the local server'); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Phoenix HTTP ${response.status}; check API key and permissions`);
    }
    return response.json();
  };
}

type Client = ReturnType<typeof phoenixClient>;
const idResponse = z.object({ data: z.object({ id: z.string().min(1) }) });
export async function prepareExperiment(api: Client, name: string) {
  const data = smokeDataset(), item = data.cases[0];
  const uploaded = z.object({ data: z.object({ dataset_id: z.string(), version_id: z.string() }) }).parse(
    await api('/v1/datasets/upload?sync=true', { action: 'create', name,
      description: 'One synthetic pith QA case; not a full regression or production-library evaluation.',
      inputs: [{ question: item.question, fields: item.fields }], outputs: [item.expected],
      metadata: [{ case_id: item.id, synthetic: true, documents: data.documents }],
    })).data;
  const datasetId = encodeURIComponent(uploaded.dataset_id);
  const examples = z.object({ data: z.object({ examples: z.array(z.object({ id: z.string() })).length(1) }) })
    .parse(await api(`/v1/datasets/${datasetId}/examples`)).data.examples;
  const experimentId = idResponse.parse(await api(`/v1/datasets/${datasetId}/experiments`, {
    name: 'pith-one-question', version_id: uploaded.version_id, repetitions: 1,
    metadata: { execution: 'live', case_id: item.id, max_requests: 4, rule: data.rubric },
  })).data.id;
  return { datasetId: uploaded.dataset_id, experimentId, exampleId: examples[0].id };
}

type Report = Awaited<ReturnType<typeof evaluateModel>>;
export async function publishResult(api: Client, experiment: Awaited<ReturnType<typeof prepareExperiment>>,
  report: Report, start: string, end: string) {
  const run = report.runs[0];
  if (!run) throw new Error('No completed evaluation turn; see local report');
  const runId = idResponse.parse(await api(`/v1/experiments/${encodeURIComponent(experiment.experimentId)}/runs`, {
    dataset_example_id: experiment.exampleId, repetition_number: 1, start_time: start, end_time: end,
    output: { answer: run.answer ?? null, evidence: run.evidence, requests: report.requests, usage: report.usage },
    ...(run.error ? { error: run.error } : {}),
  })).data.id;
  for (const [name, passed] of Object.entries(run.grade)) {
    await api('/v1/experiment_evaluations', { experiment_run_id: runId, name, annotator_kind: 'CODE',
      start_time: end, end_time: end,
      result: { score: passed ? 1 : 0, label: passed ? 'PASS' : 'FAIL',
        explanation: 'Fixed exact-facts, JSON-format and evidenced-citation rubric; no LLM judge.' },
    });
  }
}

export async function main(args: string[]) {
  const { values } = parseArgs({ args, options: {
    run: { type: 'boolean', default: false }, config: { type: 'string' }, provider: { type: 'string', default: 'deepseek' },
    phoenix: { type: 'string', default: 'http://127.0.0.1:6006' }, output: { type: 'string' },
  } });
  const profilePath = values.config ?? path.join(os.homedir(), '.pith-wiki-dev', 'config.json');
  const raw = fs.readFileSync(profilePath, 'utf8'), profile = JSON.parse(raw);
  const keyName = profile.telemetry?.apiKeyEnv ?? 'PITH_TELEMETRY_API_KEY';
  const key = process.env.PHOENIX_API_KEY || process.env[keyName] || profile.secrets?.[keyName];
  const api = phoenixClient(values.phoenix, key);
  await api('/v1/projects'); // Authenticate before creating records or making paid model calls.
  const config = evaluationProvider(raw, values.provider);
  console.log(`Phoenix connected. Case: ${smokeDataset().cases[0].question}`);
  if (!values.run) {
    console.log('Preflight passed. No records created and no model calls. Add --run to evaluate one case (max 4 requests).');
    return 0;
  }
  const name = `pith-smoke-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const output = path.resolve(values.output ?? path.join(os.tmpdir(), `${name}.json`));
  const fd = fs.openSync(output, 'wx', 0o600);
  const abort = new AbortController(), cancel = () => abort.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try {
    const runtime = { ...await resolvePiModels(config), apiKey: config.apiKey };
    const experiment = await prepareExperiment(api, name);
    const startedAt = new Date().toISOString();
    const report = await evaluateModel(smokeDataset(), { execution: 'live', runtime,
      rounds: 1, maxRequests: 4, signal: abort.signal });
    const finishedAt = new Date().toISOString();
    // Save first: a Phoenix upload failure must not lose a paid evaluation result.
    fs.writeFileSync(fd, JSON.stringify({ kind: 'pith-phoenix-smoke', name, startedAt, finishedAt,
      experiment, report }, null, 2));
    fs.fsyncSync(fd);
    console.log(`Local report: ${output}`);
    await publishResult(api, experiment, report, startedAt, finishedAt);
    console.log(`Phoenix → Datasets → ${name} → Experiments → pith-one-question`);
    console.log(`Result: ${report.status}; requests=${report.requests}; score=${report.runs[0]?.grade.passed ? 1 : 0}`);
    return report.status === 'passed' ? 0 : 1;
  } finally {
    fs.closeSync(fd);
    process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
    if (fs.statSync(output).size === 0) fs.unlinkSync(output);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    // Do not print SDK/config errors, which may contain credentials or private endpoints.
    console.error(error instanceof Error && /^Phoenix (HTTP|connection)/.test(error.message)
      ? error.message : 'Smoke evaluation failed; check config, provider, output path and any saved local report.');
    process.exitCode = 2;
  });
}
