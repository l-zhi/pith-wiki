import fs from 'node:fs';
import { describe, it, expect } from 'vitest';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, type Api, type Model } from '@earendil-works/pi-ai';
import { evaluateModel, gradeAnswer, loadModelDataset } from '../../scripts/model-evaluation.js';
import { evaluationProvider, modelEvaluationArgs, main } from '../../scripts/evaluate-model.js';
import os from 'node:os';
import path from 'node:path';

const raw = fs.readFileSync(new URL('../../evals/model-qa-v1.json', import.meta.url), 'utf8');
const dataset = () => loadModelDataset(raw);
function fixture() {
  const faux = fauxProvider(); const models = createModels(); models.setProvider(faux.provider);
  return { faux, runtime: { models, model: faux.getModel() as Model<Api>, custom: false } };
}

describe('model evaluation evidence and execution', () => {
  it('requires explicit live flags and an integer bounded request budget', () => {
    expect(modelEvaluationArgs(['--output', '/tmp/report.json']).run).toBe(false);
    expect(() => modelEvaluationArgs(['--output', '/tmp/report.json', '--config', '/tmp/config.json'])).toThrow('explicit --run');
    expect(() => modelEvaluationArgs(['--run', '--output', '/tmp/report.json'])).toThrow('requires');
    expect(() => modelEvaluationArgs(['--run', '--output', '/tmp/report.json', '--config', '/tmp/config.json', '--provider', 'test', '--max-requests', '301'])).toThrow('budget');
    expect(modelEvaluationArgs(['--output', '/tmp/report.json', '--rounds', '1']).rounds).toBe(1);
    for (const rounds of ['0', '4', '1.5', 'NaN']) expect(() => modelEvaluationArgs(['--output', '/tmp/report.json', '--rounds', rounds])).toThrow('Round count');
  });

  it('stops after the explicitly selected single round without changing the oracle or making another request', async () => {
    const data = dataset(), { faux, runtime } = fixture();
    const responses = data.cases.flatMap(item => [
      fauxAssistantMessage([fauxToolCall('wiki_query', { query: item.question })], { stopReason: 'toolUse' }),
      fauxAssistantMessage(JSON.stringify(item.expected)),
    ]);
    faux.setResponses([...responses, fauxAssistantMessage('must remain unused')]);
    const report = await evaluateModel(data, { execution: 'fixture', runtime, rounds: 1, maxRequests: 100 });
    expect(report.runs).toHaveLength(25);
    expect(report.rounds).toHaveLength(1);
    expect(report.budget).toMatchObject({ rounds: 1, maxRequests: 100 });
    expect(report.requests).toBe(50);
    expect(report.sourceBytesUnchanged).toBe(true);
    expect(faux.getPendingResponseCount()).toBe(1);
    expect(JSON.stringify(data)).toBe(JSON.stringify(dataset()));
    await expect(evaluateModel(data, { execution: 'not_run', rounds: 0 })).rejects.toThrow('round count');
  });

  it('selects only the named API credentials without importing library paths or mutating env', () => {
    const env = { EVAL_KEY: 'environment-secret' };
    const raw = JSON.stringify({ wikiRoot: '/do-not-read', secrets: { EVAL_KEY: 'file-secret' },
      providers: { selected: { model: 'test', baseURL: 'https://example.invalid/v1', apiKeyEnv: 'EVAL_KEY' }, ignored: { malformed: true } } });
    expect(evaluationProvider(raw, 'selected', env).apiKey).toBe('environment-secret');
    expect(evaluationProvider(raw, 'selected', {}).apiKey).toBe('file-secret');
    expect(evaluationProvider(raw, 'selected', {}).wikiRoot).not.toBe('/do-not-read');
    expect(env).toEqual({ EVAL_KEY: 'environment-secret' });
    expect(() => evaluationProvider(raw, 'missing', {})).toThrow();
  });

  it('writes an offline report and refuses overwriting it before reading live config', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pith-eval-cli-'));
    const output = path.join(temp, 'report.json');
    try {
      expect(await main(['--output', output])).toBe(0);
      const original = fs.readFileSync(output, 'utf8');
      expect(JSON.parse(original).execution).toBe('not_run');
      await expect(main(['--run', '--output', output, '--config', '/nonexistent', '--provider', 'x', '--max-requests', '1'])).rejects.toThrow();
      expect(fs.readFileSync(output, 'utf8')).toBe(original);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });

  it('runs offline without a model and never reports model success or zero cost', async () => {
    const report = await evaluateModel(dataset(), { execution: 'not_run' });
    expect(report).toMatchObject({ execution: 'not_run', status: 'not_run', requests: 0, usage: null, cost: null, sourceBytesUnchanged: true });
    expect(report.retrieval).toHaveLength(25);
    expect(report.rounds.every(round => round.completionRate === null)).toBe(true);
    expect(report.runs).toEqual([]);
  });

  it('rejects malformed, invented, duplicate and unread citations even with correct facts', () => {
    const answer = dataset().cases[0].expected;
    expect(gradeAnswer(JSON.stringify(answer), answer, answer.citations).passed).toBe(true);
    expect(gradeAnswer(JSON.stringify(answer), answer, []).passed).toBe(false);
    expect(gradeAnswer(JSON.stringify({ ...answer, facts: { 负责人: '周远' } }), answer, answer.citations).passed).toBe(false);
    expect(gradeAnswer(JSON.stringify({ ...answer, citations: [...answer.citations, ...answer.citations] }), answer, answer.citations).passed).toBe(false);
    expect(gradeAnswer('not json', answer, answer.citations).format).toBe(false);
    const unknown = dataset().cases.find(item => item.expected.unanswerable)!.expected;
    expect(gradeAnswer(JSON.stringify(unknown), unknown, []).passed).toBe(false);
    expect(gradeAnswer(JSON.stringify(unknown), unknown, [], true).passed).toBe(true);
  });

  it('validates oracle identities and expected field names before running', () => {
    const data = dataset(); data.documents.push(data.documents[0]);
    expect(() => loadModelDataset(JSON.stringify(data))).toThrow('Duplicate');
    const other = dataset(); other.cases[0].expected.facts = { invented: 'value' };
    expect(() => loadModelDataset(JSON.stringify(other))).toThrow('Invalid answer oracle');
  });

  it('executes three rounds through real read tools, keeping fixture results distinct from live quality', async () => {
    const data = dataset(), { faux, runtime } = fixture();
    const responses = [];
    for (let round = 0; round < 3; round++) for (const item of data.cases) {
      const calls = item.expected.citations.map((id, index) => fauxToolCall(id === 'source-log' ? 'wiki_read_source' : 'wiki_get', { id }, { id: `read-${index}` }));
      if (!calls.length) calls.push(fauxToolCall('wiki_query', { query: item.question }));
      responses.push(fauxAssistantMessage(calls, { stopReason: 'toolUse' }));
      responses.push(fauxAssistantMessage(JSON.stringify(item.expected)));
    }
    faux.setResponses(responses);
    const original = runtime.models.streamSimple;
    const report = await evaluateModel(data, { execution: 'fixture', runtime });
    expect(report).toMatchObject({ execution: 'fixture', status: 'passed', sourceBytesUnchanged: true, cost: null });
    expect(report.runs).toHaveLength(75);
    expect(report.rounds.map(round => round.passed)).toEqual([25, 25, 25]);
    expect(runtime.models.streamSimple).toBe(original);
    expect(faux.getPendingResponseCount()).toBe(0);
    // Cancellation at the last progress callback still invalidates a passing run.
    faux.setResponses(responses);
    const abort = new AbortController();
    const cancelled = await evaluateModel(data, { execution: 'fixture', runtime, signal: abort.signal,
      onProgress: count => { if (count === 75) abort.abort(); } });
    expect(cancelled).toMatchObject({ status: 'incomplete', interrupted: true });
    expect(runtime.models.streamSimple).toBe(original);
  });

  it('enforces the request cap before dispatch and restores the caller transport', async () => {
    const { faux, runtime } = fixture(); const original = runtime.models.streamSimple;
    faux.setResponses([fauxAssistantMessage([fauxToolCall('wiki_get', { id: 'haitang-2026' })], { stopReason: 'toolUse' }), fauxAssistantMessage('must not dispatch')]);
    const report = await evaluateModel(dataset(), { execution: 'fixture', runtime, maxRequests: 1 });
    expect(report).toMatchObject({ status: 'incomplete', requests: 1, sourceBytesUnchanged: true });
    expect(report.runs[0]).toMatchObject({ error: 'request_budget', grade: { passed: false } });
    expect(faux.getPendingResponseCount()).toBe(1);
    expect(runtime.models.streamSimple).toBe(original);
  });

  it('does not dispatch after cancellation or invent successful rounds', async () => {
    const { runtime } = fixture(); const abort = new AbortController(); abort.abort();
    const report = await evaluateModel(dataset(), { execution: 'fixture', runtime, signal: abort.signal });
    expect(report).toMatchObject({ status: 'incomplete', requests: 0, usage: null, runs: [] });
  });

  it('does not credit denied scope access as citation evidence', async () => {
    const data = dataset(); data.cases[0].collections = ['tech'];
    const { faux, runtime } = fixture();
    faux.setResponses([fauxAssistantMessage([fauxToolCall('wiki_get', { id: 'haitang-2026' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage(JSON.stringify(data.cases[0].expected))]);
    const report = await evaluateModel(data, { execution: 'fixture', runtime, maxRequests: 2 });
    expect(report.runs[0].grade).toMatchObject({ facts: true, grounded: false, passed: false });
    expect(report.runs[0].evidence).not.toContain('haitang-2026');
    expect(report.status).toBe('incomplete');
  });
});
