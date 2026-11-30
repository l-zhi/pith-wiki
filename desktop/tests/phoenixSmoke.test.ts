import { describe, it, expect, vi, afterEach } from 'vitest';
import { smokeDataset, prepareExperiment, publishResult, phoenixClient } from '../../scripts/evaluate-phoenix-smoke.js';
import { evaluateModel } from '../../scripts/model-evaluation.js';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, type Api, type Model } from '@earendil-works/pi-ai';

afterEach(() => vi.unstubAllGlobals());

describe('Phoenix one-case evaluation', () => {
  it('runs one real pi retrieval turn with fixture transport, preserves evidence and publishes scores', async () => {
    const data = smokeDataset();
    expect(data.cases.map(c => c.id)).toEqual(['q01']);
    const faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('wiki_query', { query: data.cases[0].question })], { stopReason: 'toolUse' }),
      fauxAssistantMessage(JSON.stringify(data.cases[0].expected)),
    ]);
    const report = await evaluateModel(data, { execution: 'fixture', rounds: 1, maxRequests: 4,
      runtime: { models, model: faux.getModel() as Model<Api>, custom: false } });
    expect(report.status).toBe('passed');
    expect(report.requests).toBe(2);
    expect(report.sourceBytesUnchanged).toBe(true);
    const api = vi.fn().mockResolvedValueOnce({ data: { dataset_id: 'ds', version_id: 'v1' } })
      .mockResolvedValueOnce({ data: { examples: [{ id: 'ex' }] } })
      .mockResolvedValueOnce({ data: { id: 'experiment' } })
      .mockResolvedValueOnce({ data: { id: 'run' } }).mockResolvedValue({});
    const experiment = await prepareExperiment(api, 'fixture-only');
    const now = new Date().toISOString();
    await publishResult(api, experiment, report, now, now);
    expect(api.mock.calls[0][0]).toBe('/v1/datasets/upload?sync=true');
    expect(api.mock.calls[0][1].outputs).toEqual([data.cases[0].expected]);
    expect(api.mock.calls[3][1]).toMatchObject({ dataset_example_id: 'ex', repetition_number: 1,
      output: { evidence: expect.arrayContaining(['haitang-2026']), requests: 2 } });
    const scores = api.mock.calls.filter(c => c[0] === '/v1/experiment_evaluations');
    expect(scores).toHaveLength(5);
    expect(scores.every(c => c[1].result.score === 1 && c[1].annotator_kind === 'CODE')).toBe(true);
  });

  it('records a wrong answer as failed instead of converting successful HTTP into a passing evaluation', async () => {
    const data = smokeDataset(), faux = fauxProvider(), models = createModels(); models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('{"facts":{"负责人":"周远"},"citations":[],"unanswerable":false}')]);
    const report = await evaluateModel(data, { execution: 'fixture', rounds: 1, maxRequests: 4,
      runtime: { models, model: faux.getModel() as Model<Api>, custom: false } });
    expect(report.status).toBe('failed');
    const api = vi.fn().mockResolvedValue({ data: { id: 'run' } });
    const now = new Date().toISOString();
    await publishResult(api, { datasetId: 'ds', experimentId: 'exp', exampleId: 'ex' }, report, now, now);
    expect(api.mock.calls.find(c => c[1].name === 'passed')?.[1].result).toMatchObject({ score: 0, label: 'FAIL' });
  });

  it('restricts credentials to local HTTP, refuses redirects and hides server error bodies', async () => {
    expect(() => phoenixClient('http://example.com', 'secret')).toThrow('local');
    expect(() => phoenixClient('http://127.0.0.1/?token=secret')).toThrow('local');
    const fetch = vi.fn().mockResolvedValue(new Response('private response', { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    await expect(phoenixClient('http://127.0.0.1:6006', 'test-key')('/v1/projects')).rejects.toThrow('Phoenix HTTP 401');
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer test-key' } });
  });
});
