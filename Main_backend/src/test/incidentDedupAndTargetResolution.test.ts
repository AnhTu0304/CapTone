import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert';
import { RuleEngineService } from '../services/ruleEngine.service';
import { TelemetryAggregatorService } from '../services/telemetryAggregator.service';
import { IncidentModel } from '../models/incident.model';
import { WorkloadModel } from '../models/workload.model';
import { LogModel, KubernetesEventModel } from '../models';
import { pool } from '../config/database';
import { closeRedis } from '../config/redis';

const baseMetrics = {
  cpu: 15,
  ram: 35,
  disk: 20,
  latency: 18,
  request_rate: 12,
  http_5xx_rate: 0,
  pod_restart_count: 269,
  replica_count: 1,
};

describe('Incident Deduplication, Rule 5 Delta Restarts & K8s Target Resolution', () => {
  after(async () => {
    mock.restoreAll();
    await closeRedis().catch(() => {});
  });

  test('Rule 5 ignores historical cumulative restarts when restart_delta is 0 and pod is healthy', () => {
    const res = RuleEngineService.evaluate({
      service_id: 'storage-provisioner',
      metrics: baseMetrics,
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });

    assert.strictEqual(res.is_anomalous, false);
    assert.strictEqual(res.requires_rca, false);
    assert.ok(!res.anomalies.includes('POD_INSTABILITY'));
  });

  test('Rule 5 triggers POD_INSTABILITY when restart_delta >= 1 even if cumulative restarts existed previously', () => {
    const res = RuleEngineService.evaluate({
      service_id: 'selfheal-test-app',
      metrics: baseMetrics,
      pod_status: 'Running',
      restart_delta: 2,
      active_pod_issue: false,
      k8s_events: [],
    });

    assert.strictEqual(res.is_anomalous, true);
    assert.strictEqual(res.requires_rca, true);
    assert.ok(res.anomalies.includes('POD_INSTABILITY'));
    assert.ok(res.triggered_rules.some((r) => r.includes('restart_delta (2 >= 1)')));
  });

  test('Rule 5 triggers POD_INSTABILITY when active_pod_issue is true (unready/backoff live container)', () => {
    const res = RuleEngineService.evaluate({
      service_id: 'ecommerce-store-app',
      metrics: { ...baseMetrics, pod_restart_count: 0 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: true,
      k8s_events: [],
    });

    assert.strictEqual(res.is_anomalous, true);
    assert.strictEqual(res.requires_rca, true);
    assert.ok(res.anomalies.includes('POD_INSTABILITY'));
  });

  test('IncidentModel.findOpenIncident isolates by strict target_name when provided and preserves 5-arg legacy SQL', async () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    const mockClient: any = {
      query: async (sql: string, params: any[]) => {
        calls.push({ sql, params });
        return { rows: [{ id: 'inc-dedup-1', occurrence_count: 3, target_name: 'kube-state-metrics' }] };
      },
    };

    const strictMatch = await IncidentModel.findOpenIncident(
      mockClient,
      'env-1',
      'kube-state-metrics',
      'UNSTABLE_POD',
      1440,
      'kube-state-metrics'
    );
    assert.strictEqual(strictMatch.id, 'inc-dedup-1');
    assert.strictEqual(strictMatch.occurrence_count, 3);
    assert.ok(calls[0].sql.includes("LOWER(COALESCE(target_name, '')) = LOWER($5::text)"));
    assert.ok(!calls[0].sql.includes('OR target_id IS NULL'));
    assert.strictEqual(calls[0].params[3], 1440);
    assert.strictEqual(calls[0].params[4], 'kube-state-metrics');

    const legacyMatch = await IncidentModel.findOpenIncident(
      mockClient,
      'env-1',
      null,
      'UNSTABLE_POD',
      15
    );
    assert.strictEqual(legacyMatch.id, 'inc-dedup-1');
    assert.ok(calls[1].sql.includes('OR target_id IS NULL'));

    const clusterScopedMatch = await IncidentModel.findOpenIncident(
      mockClient,
      'env-1',
      'wl-1',
      'CPU_SATURATION',
      1440,
      'ecommerce-store-app',
      '8ea9ecbf-c5c2-44b2-b149-0f496665c0b6'
    );
    assert.strictEqual(clusterScopedMatch.id, 'inc-dedup-1');
    assert.ok(calls[2].sql.includes('cluster_id::text = $6::text'));
    assert.ok(calls[2].sql.includes('incidents.cluster_id::text = c.id::text'));
    assert.strictEqual(calls[2].params[4], 'ecommerce-store-app');
    assert.strictEqual(calls[2].params[5], '8ea9ecbf-c5c2-44b2-b149-0f496665c0b6');
  });

  test('WorkloadModel.resolveK8sTarget resolves Helm release workload & non-default namespace from pod labels', async (t) => {
    t.mock.method(pool, 'query', async () => ({
      rows: [
        {
          workload_id: '11111111-1111-4111-8111-111111111111',
          workload_name: 'prometheus-kube-state-metrics',
          workload_type: 'Deployment',
          namespace_name: 'monitoring',
          pod_name: 'prometheus-kube-state-metrics-cb5d78584-qks4x',
        },
      ],
    }));

    const resolved = await WorkloadModel.resolveK8sTarget('kube-state-metrics', 'cluster-1');
    assert.strictEqual(resolved.workloadId, '11111111-1111-4111-8111-111111111111');
    assert.strictEqual(resolved.targetName, 'prometheus-kube-state-metrics');
    assert.strictEqual(resolved.namespace, 'monitoring');
    assert.strictEqual(resolved.workloadType, 'Deployment');
  });

  test('WorkloadModel.resolveK8sTarget infers StatefulSet from ordinal pod name when workload row is null', async (t) => {
    t.mock.method(pool, 'query', async () => ({
      rows: [
        {
          workload_id: null,
          workload_name: null,
          workload_type: null,
          namespace_name: 'test-lab',
          pod_name: 'mongodb-0',
        },
      ],
    }));

    const resolved = await WorkloadModel.resolveK8sTarget('mongodb-0', 'cluster-1');
    assert.strictEqual(resolved.workloadId, null);
    assert.strictEqual(resolved.targetName, 'mongodb');
    assert.strictEqual(resolved.namespace, 'test-lab');
    assert.strictEqual(resolved.workloadType, 'StatefulSet');
  });

  test('TelemetryAggregatorService.buildRcaContext reconciles stale available_replicas after DeploymentRecovered', async (t) => {
    const recAt = new Date('2026-11-30T11:31:32.000Z');
    const depSnapshotAt = new Date('2026-11-30T11:31:23.000Z');
    const podObservedAt = new Date('2026-11-30T11:31:40.000Z');

    t.mock.method(WorkloadModel, 'resolveK8sTarget', async () => ({
      workloadId: '11111111-1111-4111-8111-111111111111',
      targetName: 'ecommerce-store-app',
      namespace: 'test-lab',
      workloadType: 'Deployment',
    }));
    t.mock.method(LogModel, 'findPrioritizedByService', async () => []);
    t.mock.method(KubernetesEventModel, 'findLatestRecoveryTimeByService', async () => recAt);
    t.mock.method(KubernetesEventModel, 'findWarningEventsByService', async () => []);
    t.mock.method(pool, 'query', async (sql: string) => {
      if (/FROM pods p/i.test(sql)) {
        return {
          rows: [
            {
              pod_id: 'pod-1',
              pod_name: 'ecommerce-store-app-1',
              status: 'Running',
              phase: 'Running',
              restart_count: 0,
              containers: [{ name: 'app', ready: true, state: 'running', is_init: false }],
              observed_at: podObservedAt.toISOString(),
              node_name: 'minikube',
              workload_type: 'Deployment',
              workload_name: 'ecommerce-store-app',
              namespace_name: 'test-lab',
              cluster_id: 'cluster-1',
            },
            {
              pod_id: 'pod-2',
              pod_name: 'ecommerce-store-app-2',
              status: 'Running',
              phase: 'Running',
              restart_count: 0,
              containers: [{ name: 'app', ready: true, state: 'running', is_init: false }],
              observed_at: podObservedAt.toISOString(),
              node_name: 'minikube-m02',
              workload_type: 'Deployment',
              workload_name: 'ecommerce-store-app',
              namespace_name: 'test-lab',
              cluster_id: 'cluster-1',
            },
          ],
        };
      }
      if (/FROM deployments d/i.test(sql)) {
        return {
          rows: [
            {
              desired_replicas: 2,
              available_replicas: 1,
              ready_replicas: 1,
              dep_updated_at: depSnapshotAt.toISOString(),
            },
          ],
        };
      }
      return { rows: [] };
    });

    const ctx = await TelemetryAggregatorService.buildRcaContext('ecommerce-store-app', {
      clusterId: 'cluster-1',
      latestMetrics: {
        cpu: 4.5,
        ram: 40,
        disk: 12,
        latency: 10,
        request_rate: 0.4,
        http_5xx_rate: 0,
        pod_restart_count: 0,
        replica_count: 2,
      },
    });

    assert.strictEqual(ctx.desired_replicas, 2);
    assert.strictEqual(ctx.available_replicas, 2);
  });
});
