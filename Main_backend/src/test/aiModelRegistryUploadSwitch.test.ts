import test, { describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { mock } from 'node:test';
import { AiModelRegistryService } from '../services/aiModelRegistry.service';
import { AiModelRegistryModel } from '../models/aiModelRegistry.model';

describe('AiModelRegistryService upload & immediate hot-reload activation', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    mock.restoreAll();
  });

  test('uploadAndEvaluate with activate_now=true hot-reloads using AI backend stored filename (with UUID prefix)', async () => {
    const switchBodies: any[] = [];
    let activatedId: string | null = null;

    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/api/v1/model/upload')) {
        return new Response(
          JSON.stringify({
            success: true,
            filename: 'b51d43e9725a_gru_risk_model_7head_minikube_v2.pth',
            file_path: 'b51d43e9725a_gru_risk_model_7head_minikube_v2.pth',
            metrics: { dataset_name: 'Holdout Test Split' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.endsWith('/api/v1/model/switch')) {
        switchBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    }) as typeof fetch;

    mock.method(AiModelRegistryModel, 'create', async (data: any) => ({
      id: 'model-uuid-1',
      ...data,
    }));
    mock.method(AiModelRegistryModel, 'activate', async (id: string) => {
      activatedId = id;
      return { id, status: 'ACTIVE' } as any;
    });

    const res = await AiModelRegistryService.uploadAndEvaluate(
      Buffer.from('dummy-pth'),
      'gru_risk_model_7head_minikube_v2.pth',
      { name: 'Minikube v2', activate_now: true }
    );

    assert.strictEqual(switchBodies.length, 1);
    assert.strictEqual(switchBodies[0].filename, 'b51d43e9725a_gru_risk_model_7head_minikube_v2.pth');
    assert.strictEqual(activatedId, 'model-uuid-1');
    assert.strictEqual(res.status, 'ACTIVE');
  });

  test('uploadAndEvaluate fails closed if AI backend /model/switch rejects so DB does not falsely mark ACTIVE', async () => {
    let activateCalled = false;

    global.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/api/v1/model/upload')) {
        return new Response(
          JSON.stringify({
            success: true,
            file_path: 'abc123_bad.pth',
            metrics: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.endsWith('/api/v1/model/switch')) {
        return new Response('Model file not found', { status: 404 });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    }) as typeof fetch;

    mock.method(AiModelRegistryModel, 'create', async (data: any) => ({
      id: 'model-uuid-2',
      ...data,
    }));
    mock.method(AiModelRegistryModel, 'activate', async () => {
      activateCalled = true;
      return {} as any;
    });

    await assert.rejects(
      () =>
        AiModelRegistryService.uploadAndEvaluate(Buffer.from('dummy-pth'), 'bad.pth', {
          activate_now: true,
        }),
      /STAGING/
    );
    assert.strictEqual(activateCalled, false);
  });
});
