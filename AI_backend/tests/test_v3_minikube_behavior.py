from pathlib import Path

from app.schemas.prediction import GRUMetricPoint
from app.services.prediction_service import PredictionService


MODEL_V3_PATH = Path(__file__).resolve().parents[1] / "saved_models" / "gru_model_7head_minikube_v3.pth"


def _make_seq(rows: list[tuple[float, float, float, float, float, float, int, int]]) -> list[GRUMetricPoint]:
    return [
        GRUMetricPoint(
            cpu=r[0],
            ram=r[1],
            disk=r[2],
            request_rate=r[3],
            latency=r[4],
            http_5xx_rate=r[5],
            pod_restart_count=r[6],
            replica_count=r[7],
        )
        for r in rows
    ]


def test_v3_detects_proactive_rising_web_load_and_slope() -> None:
    svc = PredictionService(MODEL_V3_PATH)

    # Real climbing web pattern: CPU 10 -> 23 -> 32 -> 43 -> 62 at 60-75 req/s
    img1_cpu = [10.0, 10.0, 23.0, 23.0, 23.0, 32.0, 32.0, 32.0, 43.0, 43.0, 43.0, 62.0]
    img1_rps = [75.0, 75.0, 60.0, 75.0, 75.0, 60.0, 75.0, 60.0, 60.0, 75.0, 75.0, 60.0]
    res_img1 = svc.predict(
        "computernat-web",
        _make_seq([(c, 7.0, 41.8, r, 4.0, 0.0, 0, 3) for c, r in zip(img1_cpu, img1_rps)]),
    )
    assert any(item.risk_type == "TRAFFIC_OVERLOAD" for item in res_img1.detected_risks)

    # Proactive ramp toward CPU saturation at rising RPS on 2 pods
    res_ramp = svc.predict(
        "computernat-web",
        _make_seq([(12.0 + 4.8 * i, 18.0, 40.0, 20.0 + 8.5 * i, 20.0, 0.0, 0, 2) for i in range(12)]),
    )
    detected_names = {item.risk_type for item in res_ramp.detected_risks}
    assert "TRAFFIC_OVERLOAD" in detected_names
    assert "CPU_OVERLOAD" in detected_names


def test_v3_ignores_post_burst_dropped_traffic_cpu_lag_plateau() -> None:
    svc = PredictionService(MODEL_V3_PATH)

    # Real 02:11:00 incident pattern: RPS dropped to 0.6 at T10-T12 while metrics-server holds CPU at 60.11%
    lag_seq = _make_seq([
        (65.48, 13.44, 41.76, 60.2, 12.85, 0.0, 0, 3),
        (65.48, 13.44, 41.76, 75.2, 2.86, 0.0, 0, 3),
        (53.59, 13.44, 41.76, 61.2, 6.0, 0.0, 0, 3),
        (53.59, 13.44, 41.76, 92.5, 6.23, 0.0, 0, 3),
        (53.59, 13.44, 41.76, 104.0, 2.57, 0.0, 0, 3),
        (59.05, 13.44, 41.76, 88.0, 7.26, 0.0, 0, 3),
        (59.05, 13.44, 41.76, 90.0, 3.18, 0.0, 0, 3),
        (59.05, 13.44, 41.76, 112.5, 7.4, 0.0, 0, 3),
        (60.11, 13.44, 41.76, 90.0, 11.14, 0.0, 0, 3),
        (60.11, 13.44, 41.76, 0.6, 1.83, 0.0, 0, 3),
        (60.11, 13.44, 41.76, 0.6, 8.36, 0.0, 0, 3),
        (60.11, 13.44, 41.76, 0.6, 3.21, 0.0, 0, 3),
    ])
    res_lag = svc.predict("computernat-web", lag_seq)
    assert res_lag.detected_risks == []
    assert res_lag.risk_outputs["CPU_OVERLOAD"].confidence < 0.25

    res_flat = svc.predict(
        "computernat-web",
        _make_seq([(63.0, 20.0, 41.76, 18.0, 20.0, 0.0, 0, 3)] * 12),
    )
    assert res_flat.detected_risks == []


def test_v3_scale_down_idle_vs_two_pods_floor() -> None:
    svc = PredictionService(MODEL_V3_PATH)

    sd_cpus = [55.0, 55.0, 16.0, 12.0, 6.0, 1.5, 0.6, 0.5, 0.4, 0.4, 0.4, 0.4]
    res_sd = svc.predict(
        "computernat-web",
        _make_seq([(c, 13.0, 41.7, 0.4, 3.0, 0.0, 0, 4) for c in sd_cpus]),
    )
    assert any(item.risk_type == "SCALE_DOWN_CANDIDATE" for item in res_sd.detected_risks)

    res_min_pods = svc.predict(
        "computernat-web",
        _make_seq([(2.0, 13.0, 41.7, 0.4, 3.0, 0.0, 0, 2)] * 12),
    )
    assert res_min_pods.detected_risks == []


def test_v3_detects_oscillating_cpu_surge_and_rule_sync() -> None:
    from app.rca.evidence_collector import EvidenceCollector
    from app.rca.models import EvidenceType, is_traffic_overload_signal
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import RCARequest

    svc = PredictionService(MODEL_V3_PATH)
    pts_osc = [
        (57.81, 60.0, 3.0),
        (57.81, 75.0, 4.4),
        (88.57, 75.0, 1.2),
        (88.57, 75.0, 2.2),
        (88.57, 60.0, 2.8),
        (90.14, 75.0, 1.2),
        (90.14, 60.0, 2.5),
        (90.14, 75.0, 3.25),
        (48.42, 60.0, 1.6),
        (48.42, 60.0, 41.0),
        (48.42, 75.0, 1.2),
        (60.26, 60.0, 2.35),
    ]
    res_osc = svc.predict(
        "computernat-web",
        _make_seq([(c, 7.2, 41.84, r, l, 0.0, 0, 2) for c, r, l in pts_osc]),
    )
    assert any(item.risk_type == "TRAFFIC_OVERLOAD" for item in res_osc.detected_risks)

    assert is_traffic_overload_signal(60.0, 88.57, 2.2) is True
    assert is_traffic_overload_signal(59.9, 88.57, 2.2) is False

    collector = EvidenceCollector()
    bundle = collector.collect(
        RCARequest(
            request_id="req-rule1-sync",
            service_id="computernat-web",
            metrics=MetricPoint(
                cpu=88.57,
                ram=7.7,
                disk=41.85,
                request_rate=75.9,
                latency=2.21,
                http_5xx_rate=0.0,
                pod_restart_count=0,
                replica_count=2,
            ),
        )
    )
    ev_types = {ev.evidence_type for ev in bundle}
    assert EvidenceType.HIGH_CPU_USAGE in ev_types


def test_v3_blocks_scale_down_during_recent_oom_or_high_ram() -> None:
    svc = PredictionService(MODEL_V3_PATH)

    # Pattern from 03:11:46: RAM cooled from 100% down to 64% on 3 pods -> OOM still active, must NOT emit SCALE_DOWN_CANDIDATE
    oom_cooling_seq = _make_seq(
        [(13.14, 100.0, 12.0, 0.4, 9.95, 0.0, 0, 3)] * 7
        + [(13.14, 82.0, 12.0, 0.4, 9.0, 0.0, 0, 3)] * 2
        + [(13.14, 64.0, 12.0, 0.4, 8.14, 0.0, 0, 3)] * 3
    )
    res_cooling = svc.predict("testagent4-store-app", oom_cooling_seq)
    assert all(r.risk_type != "SCALE_DOWN_CANDIDATE" for r in res_cooling.detected_risks)
    assert res_cooling.risk_outputs["SCALE_DOWN_CANDIDATE"].confidence <= 0.02

    # Elevated steady RAM (>= 75% max / >= 60% avg) with low CPU on 3 pods must also suppress SCALE_DOWN_CANDIDATE
    high_ram_seq = _make_seq([(4.0, 82.0, 12.0, 0.4, 6.0, 0.0, 0, 3)] * 12)
    res_high_ram = svc.predict("testagent4-store-app", high_ram_seq)
    assert all(r.risk_type != "SCALE_DOWN_CANDIDATE" for r in res_high_ram.detected_risks)
    assert res_high_ram.risk_outputs["SCALE_DOWN_CANDIDATE"].confidence <= 0.02
