import test, { describe, afterEach, after, mock } from 'node:test';
import assert from 'node:assert';
import { WebSocket } from 'ws';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { pool } from '../config/database';
import { closeRedis } from '../config/redis';
import { initTelemetryWebSocket, broadcastTelemetryToUi } from '../websocket/telemetryWebSocket';
import { HealingActionModel } from '../models/healingAction.model';
import { TelemetryController } from '../controllers/telemetry.controller';
import { UserModel } from '../models/user.model';
import { SessionRevocationService } from '../services/sessionRevocation.service';
import { TelemetryAggregatorService } from '../services/telemetryAggregator.service';
import { MetricModel } from '../models/metric.model';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CLUSTER_A = 'cluster-aaaa-1111';
const CLUSTER_B = 'cluster-bbbb-2222';
const USER_ID = '22222222-2222-4222-8222-222222222222';

describe('Cluster telemetry WS isolation & genuine node_metrics SQL filtering', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  after(async () => {
    await closeRedis().catch(() => {});
  });

  test('broadcastTelemetryToUi isolates cluster-bound UI sockets from node_metrics of other clusters', async () => {
    mock.method(SessionRevocationService, 'isTokenRevoked', async () => false);
    mock.method(UserModel, 'findAuthStatus', async () => ({
      id: USER_ID,
      status: 'ACTIVE',
      deleted_at: null,
      roles: ['ADMIN'],
    }) as any);
    mock.method(HealingActionModel, 'validateClusterBelongsToOrg', async (cid: string) => {
      if (cid === CLUSTER_A || cid === CLUSTER_B) {
        return { organization_id: ORG_ID, cluster_id: cid } as any;
      }
      return null;
    });
    mock.method(TelemetryController, 'getLiveSummaryData', async () => ({
      service_id: 'ecommerce-store-app',
      sequence: [],
      incidents: [],
      recommendations: [],
      predictions: [],
    }));
    mock.method(pool, 'connect', async () => ({
      query: async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('organization_members')) {
          return { rows: [{ organization_id: ORG_ID, role_code: 'ADMIN' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    }));
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('organization_members')) {
        return { rows: [{ organization_id: ORG_ID, role_code: 'ADMIN' }], rowCount: 1 } as any;
      }
      return { rows: [], rowCount: 0 } as any;
    });

    const server = http.createServer();
    const wss = initTelemetryWebSocket(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;

    const token = jwt.sign(
      { id: USER_ID, email: 'admin@test.com', role: 'ADMIN' },
      config.jwt.secret,
      { expiresIn: '1h', algorithm: 'HS256' }
    );

    const wsA = new WebSocket(
      `ws://127.0.0.1:${port}/api/v1/telemetry/ws?token=${encodeURIComponent(token)}&organization_id=${ORG_ID}&cluster_id=${CLUSTER_A}&service_id=sme-order-service`
    );
    const messagesA: any[] = [];
    wsA.on('message', (buf) => messagesA.push(JSON.parse(buf.toString())));

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS timeout')), 4000);
      wsA.on('open', () => {
        clearTimeout(t);
        setTimeout(resolve, 100);
      });
    });

    const baselineCount = messagesA.length;

    // Broadcast node_metrics for CLUSTER_B -> MUST NOT reach wsA
    await broadcastTelemetryToUi({
      type: 'node_metrics',
      data: {
        organization_id: ORG_ID,
        cluster_id: CLUSTER_B,
        node_name: 'other-cluster-node',
        cpu_usage_percent: 88,
        ram_usage_percent: 91,
      },
    });
    // Broadcast node_metrics for CLUSTER_A -> MUST reach wsA
    await broadcastTelemetryToUi({
      type: 'node_metrics',
      data: {
        organization_id: ORG_ID,
        cluster_id: CLUSTER_A,
        node_name: 'minikube',
        cpu_usage_percent: 12.5,
        ram_usage_percent: 42.1,
      },
    });

    await new Promise((r) => setTimeout(r, 80));

    const newNodeMsgs = messagesA.slice(baselineCount).filter((m) => m.type === 'node_metrics');
    assert.strictEqual(newNodeMsgs.length, 1);
    assert.strictEqual(newNodeMsgs[0].data.cluster_id, CLUSTER_A);
    assert.strictEqual(newNodeMsgs[0].data.node_name, 'minikube');

    wsA.close();
    wss.close();
    server.close();
  });

  test('getLiveSummaryData latest_node_metric query excludes pod-bridged synthetic rows when genuine rows exist', async () => {
    const queries: string[] = [];
    mock.method(MetricModel, 'aggregateByService', async () => []);
    mock.method(pool, 'connect', async () => ({
      query: async (sql: string) => {
        if (typeof sql === 'string') queries.push(sql);
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    }));
    mock.method(pool, 'query', async (sql: string) => {
      if (typeof sql === 'string') queries.push(sql);
      return { rows: [], rowCount: 0 } as any;
    });

    await TelemetryAggregatorService.getLiveSummaryData('ecommerce-store-app', CLUSTER_A, ORG_ID, {
      lite: true,
    });

    const nmQuery = queries.find((q) => q.includes('WITH latest_per_node'));
    assert.ok(nmQuery, 'Expected latest_per_node query to run');
    assert.match(nmQuery!, /metadata->>'service_id'\s+IS NULL/i);
  });
});
