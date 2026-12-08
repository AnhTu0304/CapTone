import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert';
import { RuleEngineService } from '../services/ruleEngine.service';
import { IncidentModel } from '../models/incident.model';
import { HealingActionModel } from '../models/healingAction.model';
import { WorkloadModel } from '../models/workload.model';
import { TelemetryAggregatorService } from '../services/telemetryAggregator.service';
import { buildSpecificIncidentTitle } from '../services/ai.service';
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
    await closeRedis();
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

  test('Rule 7 and Rule 8 trigger INSUFFICIENT_REPLICAS and NETWORK_DEGRADATION even on low metrics', () => {
    const resRep = RuleEngineService.evaluate({
      service_id: 'ecommerce-store-app',
      metrics: { ...baseMetrics, cpu: 15, latency: 80, pod_restart_count: 0 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
      desired_replicas: 3,
      available_replicas: 1,
    });
    assert.strictEqual(resRep.requires_rca, true);
    assert.ok(resRep.anomalies.includes('INSUFFICIENT_REPLICAS'));
    assert.strictEqual(resRep.severity, 'HIGH');

    const resNet = RuleEngineService.evaluate({
      service_id: 'ecommerce-store-app',
      metrics: { ...baseMetrics, cpu: 15, latency: 80, pod_restart_count: 0 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
      network_unavailable: true,
    });
    assert.strictEqual(resNet.requires_rca, true);
    assert.ok(resNet.anomalies.includes('NETWORK_DEGRADATION'));
    assert.strictEqual(resNet.severity, 'HIGH');
  });

  test('Rule 1 & Rule 2 ignore light load (45% CPU / 45 rps / 443ms / 0% 5xx) and trigger only on severe emergency strain', () => {
    const lightLag = RuleEngineService.evaluate({
      service_id: 'ecommerce-store-app',
      metrics: { ...baseMetrics, cpu: 45.46, latency: 443.0, request_rate: 45.4, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });
    assert.strictEqual(lightLag.is_anomalous, false);

    const healthy155 = RuleEngineService.evaluate({
      service_id: 'testagent4-store-app',
      metrics: { ...baseMetrics, cpu: 23.89, latency: 58.32, request_rate: 154.88, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });
    assert.strictEqual(healthy155.is_anomalous, false);
    assert.ok(!healthy155.anomalies.includes('TRAFFIC_SURGE'));

    const strainedLatency = RuleEngineService.evaluate({
      service_id: 'testagent4-store-app',
      metrics: { ...baseMetrics, cpu: 15, latency: 650, request_rate: 67, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 3 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });
    assert.strictEqual(strainedLatency.is_anomalous, true);
    assert.ok(strainedLatency.anomalies.includes('TRAFFIC_SURGE'));

    const strainedCpu = RuleEngineService.evaluate({
      service_id: 'testagent4-store-app',
      metrics: { ...baseMetrics, cpu: 78, latency: 58, request_rate: 155, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });
    assert.strictEqual(strainedCpu.is_anomalous, true);
    assert.ok(strainedCpu.anomalies.includes('TRAFFIC_SURGE'));

    const strained5xx = RuleEngineService.evaluate({
      service_id: 'testagent4-store-app',
      metrics: { ...baseMetrics, cpu: 24, latency: 58, request_rate: 65, http_5xx_rate: 2.5, pod_restart_count: 0, replica_count: 2 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });
    assert.strictEqual(strained5xx.is_anomalous, true);
    assert.ok(strained5xx.anomalies.includes('TRAFFIC_SURGE'));

    const r1Severe = RuleEngineService.evaluate({
      service_id: 'ecommerce-store-app',
      metrics: { ...baseMetrics, cpu: 68, latency: 520, request_rate: 15, http_5xx_rate: 0, pod_restart_count: 0, replica_count: 2 },
      pod_status: 'Running',
      restart_delta: 0,
      active_pod_issue: false,
      k8s_events: [],
    });
    assert.strictEqual(r1Severe.is_anomalous, true);
    assert.ok(r1Severe.anomalies.includes('CPU_LATENCY_SATURATION'));
  });

  test('IncidentModel.findOpenIncident isolates SCALE_DOWN_CANDIDATE from error incidents', async () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    const mockClient: any = {
      query: async (sql: string, params: any[]) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    };

    await IncidentModel.findOpenIncident(
      mockClient,
      'env-1',
      'wl-1',
      'SCALE_DOWN_CANDIDATE',
      1440,
      'testagent4-store-app',
      'cluster-1'
    );

    assert.strictEqual(calls.length, 1);
    assert.ok(calls[0].sql.includes("<> 'SCALE_DOWN_CANDIDATE'"));
    assert.ok(!calls[0].sql.includes('$3::text = $3::text'));
    assert.strictEqual(calls[0].params[4], 'testagent4-store-app');
    assert.strictEqual(calls[0].params[5], 'cluster-1');
  });

  test('HealingActionModel.findApprovals filters out cancelled/resolved actions when status=PENDING', async (t) => {
    const queries: Array<{ sql: string; params: any[] }> = [];
    t.mock.method(pool, 'query', async (sql: string, params: any[]) => {
      queries.push({ sql, params });
      if (sql.toLowerCase().includes('select count')) {
        return { rows: [{ count: '0' }] };
      }
      return { rows: [] };
    });

    await HealingActionModel.findApprovals({
      status: 'PENDING',
      organization_id: 'org-1',
      limit: 5,
      offset: 0,
    });

    assert.strictEqual(queries.length, 2);
    for (const q of queries) {
      assert.ok(q.sql.includes("h.execution_status = 'PENDING'"));
      assert.ok(q.sql.includes("h.approval_status = 'PENDING'"));
      assert.ok(q.sql.includes("NOT IN ('RESOLVED', 'CLOSED')"));
    }

    await HealingActionModel.findApprovals({
      status: 'ALL',
      organization_id: 'org-1',
      limit: 5,
      offset: 0,
    });
    assert.strictEqual(queries.length, 4);
    assert.ok(!queries[2].sql.includes("h.execution_status = 'PENDING'"));
  });

  test('TelemetryAggregatorService.extractRecentSecurityAnomaly ignores stale brute-force logs (>2m) while catching active ones', () => {
    const nowMs = Date.parse('2026-12-08T05:50:00.000Z');
    const staleIso = new Date(nowMs - 8 * 60_000).toISOString();
    const recentIso = new Date(nowMs - 30_000).toISOString();

    const staleLogs = Array.from({ length: 12 }, () =>
      `[${staleIso}] [ERROR] [SECURITY_ANOMALY] Failed auth attempt from 203.0.113.50 on /api/auth/login (HTTP 401)`
    );
    const staleRes = TelemetryAggregatorService.extractRecentSecurityAnomaly(staleLogs, 120_000, nowMs);
    assert.strictEqual(staleRes.hasSecurityAnomaly, false);
    assert.strictEqual(staleRes.topFailedAuthCount, 0);

    const activeLogs = Array.from({ length: 6 }, () =>
      `[${recentIso}] [ERROR] [SECURITY_ANOMALY] Failed auth attempt from 203.0.113.50 on /api/auth/login (HTTP 401)`
    );
    const activeRes = TelemetryAggregatorService.extractRecentSecurityAnomaly([...staleLogs, ...activeLogs], 120_000, nowMs);
    assert.strictEqual(activeRes.hasSecurityAnomaly, true);
    assert.strictEqual(activeRes.topAttackerIp, '203.0.113.50');
    assert.strictEqual(activeRes.topFailedAuthCount, 6);
  });

  test('buildSpecificIncidentTitle formats brute-force attacks with IP and never shows 0 req/s', () => {
    const idleAttackTitle = buildSpecificIncidentTitle(
      'Network degradation',
      'testagent4-store-app',
      'TRAFFIC_OVERLOAD',
      { request_rate: 0 },
      ['Phát hiện lưu lượng tấn công / brute-force từ IP 203.0.113.50 (failed_auth=30, rate=6.0 req/s).'],
      { source_ip: '203.0.113.50' }
    );
    assert.strictEqual(
      idleAttackTitle,
      'Tấn công Brute-Force / IP Flood (203.0.113.50) on testagent4-store-app'
    );

    const activeAttackTitle = buildSpecificIncidentTitle(
      'Network degradation',
      'testagent4-store-app',
      'NETWORK_DEGRADATION',
      { request_rate: 137 },
      ['Phát hiện tấn công brute-force'],
      { source_ip: '203.0.113.50' }
    );
    assert.strictEqual(
      activeAttackTitle,
      'Tấn công Brute-Force / IP Flood (203.0.113.50, 137 req/s) on testagent4-store-app'
    );

    const overloadZeroTitle = buildSpecificIncidentTitle(
      'Traffic overload',
      'testagent4-store-app',
      'TRAFFIC_OVERLOAD',
      { request_rate: 0 },
      []
    );
    assert.strictEqual(
      overloadZeroTitle,
      'Quá tải lưu lượng truy cập (Traffic Overload) on testagent4-store-app'
    );
  });
});
