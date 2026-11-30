import { mergePolledPredictions, resolveScaleActionLabel } from './index';

describe('mergePolledPredictions', () => {
  test('preserves newer WebSocket HEALTHY live-norm predictions against stale DB RISK_DETECTED rows', () => {
    const prevList = [
      {
        id: 'live-norm-1795853000000-ecommerce-store-app',
        workload_name: 'ecommerce-store-app',
        service_id: 'ecommerce-store-app',
        status: 'HEALTHY',
        prediction_type: 'NORMAL',
        risk_score: 0,
        predicted_at: '2026-11-28T08:00:00.000Z',
      },
      {
        id: 'db-old-1',
        workload_name: 'ecommerce-store-app',
        status: 'RISK_DETECTED',
        prediction_type: 'HIGH_LATENCY',
        risk_score: 0.6677,
        predicted_at: '2026-11-28T07:58:00.000Z',
      },
    ];

    const dbList = [
      {
        id: 'db-old-1',
        workload_name: 'ecommerce-store-app',
        status: 'RISK_DETECTED',
        prediction_type: 'HIGH_LATENCY',
        risk_score: 0.6677,
        predicted_at: '2026-11-28T07:58:00.000Z',
      },
    ];

    const merged = mergePolledPredictions(prevList, dbList);
    expect(merged[0].id).toBe('live-norm-1795853000000-ecommerce-store-app');
    expect(merged[0].status).toBe('HEALTHY');
  });

  test('lets newer DB RISK_DETECTED replace older WebSocket HEALTHY prediction', () => {
    const prevList = [
      {
        id: 'live-norm-1795852000000-ecommerce-store-app',
        workload_name: 'ecommerce-store-app',
        status: 'HEALTHY',
        prediction_type: 'NORMAL',
        risk_score: 0,
        predicted_at: '2026-11-28T07:50:00.000Z',
      },
    ];

    const dbList = [
      {
        id: 'db-new-1',
        workload_name: 'ecommerce-store-app',
        status: 'RISK_DETECTED',
        prediction_type: 'HIGH_LATENCY',
        risk_score: 0.72,
        predicted_at: '2026-11-28T07:58:00.000Z',
      },
    ];

    const merged = mergePolledPredictions(prevList, dbList);
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('db-new-1');
    expect(merged[0].status).toBe('RISK_DETECTED');
  });

  test('returns previous reference unchanged when polled rows are identical', () => {
    const prevList = [
      {
        id: 'db-1',
        workload_name: 'mongodb',
        status: 'RISK_DETECTED',
        prediction_type: 'OOM',
        risk_score: 0.8951,
        predicted_at: '2026-11-28T07:14:14.462Z',
      },
    ];

    const dbList = [
      {
        id: 'db-1',
        workload_name: 'mongodb',
        status: 'RISK_DETECTED',
        prediction_type: 'OOM',
        risk_score: 0.8951,
        predicted_at: '2026-11-28T07:14:14.462Z',
      },
    ];

    const merged = mergePolledPredictions(prevList, dbList);
    expect(merged).toBe(prevList);
  });
});

describe('resolveScaleActionLabel', () => {
  const mockT = (key) =>
    ({
      'overview.actions.SCALE_UP': 'Tăng bản sao Pod',
      'overview.actions.SCALE_DOWN': 'Thu nhỏ bản sao Pod',
      'overview.actions.SCALE_KEEP': 'Giữ nguyên bản sao Pod',
      'overview.actions.SCALE_REPLICAS': 'Điều chỉnh bản sao Pod',
    }[key] || key);

  test('never labels a 2 -> 2 no-op as Tăng bản sao Pod solely because policy_name is POL-SCALE-OUT-TRAFFIC', () => {
    const step11 = resolveScaleActionLabel(
      {
        policy_name: 'POL-SCALE-OUT-TRAFFIC',
        result: { details: { replicas: 3, current_replicas: 2 } },
      },
      'SCALE_REPLICAS',
      null,
      mockT
    );
    expect(step11.label).toBe('Tăng bản sao Pod (→ 3)');

    const step12 = resolveScaleActionLabel(
      {
        policy_name: 'POL-SCALE-OUT-TRAFFIC',
        reasoning: 'Chỉ số tải ở mức thấp kéo dài; thu hẹp số lượng replica (về 2 replica)',
        result: { details: { replicas: 2, current_replicas: 3 } },
      },
      'SCALE_REPLICAS',
      step11.nextRep,
      mockT
    );
    expect(step12.label).toBe('Thu nhỏ bản sao Pod (→ 2)');

    const step13 = resolveScaleActionLabel(
      {
        policy_name: 'POL-SCALE-OUT-TRAFFIC',
        reasoning: 'Số lượng Pod sẵn sàng (1/2) thấp hơn mong muốn; đề xuất SCALE_REPLICAS lên 2 bản sao',
        result: { details: { replicas: 2, current_replicas: 2 } },
      },
      'SCALE_REPLICAS',
      step12.nextRep,
      mockT
    );
    expect(step13.label).toBe('Giữ nguyên bản sao Pod (→ 2)');
  });
});
