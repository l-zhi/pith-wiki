import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ConfigSchema, ProviderSchema, resolveProviderEntry } from '../src/config.js';
import { resolvePiModels } from '../src/llm/piAiTransport.js';
import { evaluateModel, evaluationConfig, loadModelDataset, modelBudget } from './model-evaluation.js';
// @ts-expect-error Shared standalone JavaScript report utility has no declaration file.
import { codeFingerprint } from './evaluate-contracts.mjs';

export function modelEvaluationArgs(args: string[]) {
  const { values } = parseArgs({ args, options: {
    run: { type: 'boolean', default: false }, output: { type: 'string' },
    config: { type: 'string' }, provider: { type: 'string' }, 'max-requests': { type: 'string' }, rounds: { type: 'string' },
  } });
  if (!values.output) throw new Error('Specify --output with a new report path');
  if (values.run && (!values.config || !values.provider || !values['max-requests']))
    throw new Error('Live evaluation requires --config, --provider and --max-requests');
  if (!values.run && (values.config || values.provider || values['max-requests']))
    throw new Error('Model configuration requires explicit --run');
  const maxRequests = Number(values['max-requests'] ?? modelBudget.maxRequests);
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > modelBudget.maxRequests)
    throw new Error('Request budget must be an integer from 1 to 300');
  const rounds = Number(values.rounds ?? modelBudget.rounds);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > modelBudget.rounds)
    throw new Error('Round count must be an integer from 1 to 3');
  return { ...values, output: path.resolve(values.output), maxRequests, rounds };
}

/** Select only the requested provider; never load the user's library or mutate process.env. */
export function evaluationProvider(raw: string, name: string, env: NodeJS.ProcessEnv = process.env) {
  const profile = JSON.parse(raw);
  const entry = ProviderSchema.parse(profile?.providers?.[name]);
  if (entry.kind !== 'openai') throw new Error('Evaluation requires an API provider');
  const key = entry.apiKey || (entry.apiKeyEnv ? env[entry.apiKeyEnv] ?? profile?.secrets?.[entry.apiKeyEnv] : undefined);
  if (typeof key !== 'string' || !key.trim()) throw new Error('Explicit API credentials are required for evaluation');
  return ConfigSchema.parse({ ...evaluationConfig(os.tmpdir()), ...resolveProviderEntry({ ...entry, apiKey: key }) });
}

export async function main(args: string[]) {
  const options = modelEvaluationArgs(args);
  const data = loadModelDataset(fs.readFileSync(new URL('../evals/model-qa-v1.json', import.meta.url), 'utf8'));
  // Reserve the report before any possible network call; never overwrite another run.
  const fd = fs.openSync(options.output, 'wx', 0o600);
  const abort = new AbortController(); const cancel = () => abort.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  let written = false;
  try {
    const startedAt = new Date().toISOString();
    const sourceSha256: string = codeFingerprint();
    const config = options.run ? evaluationProvider(fs.readFileSync(options.config!, 'utf8'), options.provider!) : undefined;
    const runtime = config ? { ...await resolvePiModels(config), apiKey: config.apiKey } : undefined;
    const report = await evaluateModel(data, { execution: runtime ? 'live' : 'not_run', runtime,
      maxRequests: options.maxRequests, rounds: options.rounds, signal: abort.signal,
      onProgress: completed => { if (completed % 5 === 0) process.stderr.write(`Evaluation turns: ${completed}/${data.cases.length * options.rounds}\n`); },
    });
    const sourceUnchanged = sourceSha256 === codeFingerprint();
    if (!sourceUnchanged) report.status = 'failed';
    fs.writeFileSync(fd, JSON.stringify({ ...report, startedAt, finishedAt: new Date().toISOString(),
      sourceSha256, sourceUnchanged,
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      modelApi: runtime?.model.api ?? null,
    }, null, 2) + '\n');
    fs.fsyncSync(fd); written = true;
    process.stdout.write(`Evaluation: ${report.execution}/${report.status}; requests=${report.requests}\n`);
    return abort.signal.aborted || report.status === 'failed' || report.status === 'incomplete' ? 1 : 0;
  } finally {
    fs.closeSync(fd);
    if (!written) fs.unlinkSync(options.output);
    process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => {
    // SDK/config exceptions can contain credentials or private endpoints. Do not echo them.
    process.stderr.write('Evaluation failed. Check explicit flags, selected API provider, budget and a new writable output path.\n');
    process.exitCode = 2;
  });
}
