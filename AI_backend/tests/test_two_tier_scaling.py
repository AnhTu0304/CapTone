import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest
from app.agents.recommendation_agent import RecommendationAgent
from app.rca.capacity_evaluator import (
    NodeCapacityValidator,
    PodCapacityAnalyzer,
    TwoTierScalingEngine,
)
from app.schemas.kubernetes import KubernetesData, NodeConditions, NodeInfo, PodInfo
from app.schemas.rca import RootCauseResult
from app.agents.rca_agent import RCAConclusion


def test_pod_capacity_analyzer_headroom_detected():
    """Scenario 1: Pod 1 is at 90%, but Pod 2 is at 25% and Pod 3 is at 20%.

    Expected: Headroom is detected (has_headroom=True).
    """
    analyzer = PodCapacityAnalyzer()
    pods = [
        PodInfo(pod_name="order-svc-1", status="Running", ready=True, cpu_usage_pct=90.0, ram_usage_pct=60.0),
        PodInfo(pod_name="order-svc-2", status="Running", ready=True, cpu_usage_pct=25.0, ram_usage_pct=40.0),
        PodInfo(pod_name="order-svc-3", status="Running", ready=True, cpu_usage_pct=20.0, ram_usage_pct=35.0),
    ]
    assessment = analyzer.analyze(pods)
    assert assessment.has_headroom is True
    assert assessment.data_sufficient is True
    assert assessment.ready_count == 3
    assert assessment.idle_count == 2
    assert assessment.overloaded_count == 1
    assert assessment.imbalance_detected is True
    assert "tải tăng cục bộ" in assessment.reason


def test_pod_capacity_analyzer_multi_signal_healthy_latency_avoids_overload():
    """Scenario 2: Pod has 88% CPU, but latency is 65ms (<120ms) and request rate is 5 rps.

    Expected: Not flagged as bottleneck overload because service is performing normally.
    """
    analyzer = PodCapacityAnalyzer()
    pods = [
        PodInfo(pod_name="order-svc-1", status="Running", ready=True, cpu_usage_pct=88.0, latency_ms=65.0, request_rate=5.0),
        PodInfo(pod_name="order-svc-2", status="Running", ready=True, cpu_usage_pct=30.0, latency_ms=50.0),
    ]
    assessment = analyzer.analyze(pods)
    assert assessment.has_headroom is True
    assert assessment.overloaded_count == 0  # Not overloaded due to healthy latency


def test_pod_capacity_analyzer_all_overloaded_with_high_latency():
    """Scenario 3: All pods are overloaded (> 80% CPU with high latency).

    Expected: No headroom (has_headroom=False).
    """
    analyzer = PodCapacityAnalyzer()
    pods = [
        PodInfo(pod_name="order-svc-1", status="Running", ready=True, cpu_usage_pct=92.0, latency_ms=450.0),
        PodInfo(pod_name="order-svc-2", status="Running", ready=True, cpu_usage_pct=88.0, latency_ms=380.0),
        PodInfo(pod_name="order-svc-3", status="Running", ready=True, cpu_usage_pct=85.0, latency_ms=410.0),
    ]
    assessment = analyzer.analyze(pods)
    assert assessment.has_headroom is False
    assert assessment.ready_count == 3
    assert assessment.idle_count == 0
    assert assessment.overloaded_count == 3
    assert "Dư địa xử lý cạn kiệt" in assessment.reason


def test_node_capacity_validator_scheduling_formula_allocatable_minus_requested():
    """Scenario 4: Node has Allocatable 8GB, Requested 6GB -> Available = 2GB.

    If new pod needs 1GB: Fits.
    If new pod needs 3GB: Does not fit.
    """
    validator = NodeCapacityValidator()
    nodes = [
        NodeInfo(
            node_name="node-1",
            status="Ready",
            conditions=NodeConditions(Ready=True),
            allocatable_memory_bytes=8 * 1024 * 1024 * 1024,
            requested_memory_bytes=6 * 1024 * 1024 * 1024,
            ram_usage_pct=60.0,
        ),
    ]
    # Requesting 1GB -> Fits (Available is 2GB)
    res_fit = validator.validate(nodes, requested_memory_bytes=1024 * 1024 * 1024)
    assert res_fit.can_fit_new_pod is True
    assert "Đánh giá sơ bộ có khả năng lập lịch thành công" in res_fit.reason

    # Requesting 3GB -> Does not fit
    res_no_fit = validator.validate(nodes, requested_memory_bytes=3 * 1024 * 1024 * 1024)
    assert res_no_fit.can_fit_new_pod is False
    assert res_no_fit.cluster_resource_exhausted is True


def test_node_capacity_validator_empty_nodes_failsafe():
    """Scenario 5: When node list is empty, validator does NOT assume cluster capacity.

    Expected: can_fit_new_pod=False, data_sufficient=False.
    """
    validator = NodeCapacityValidator()
    res = validator.validate([])
    assert res.can_fit_new_pod is False
    assert res.data_sufficient is False
    assert "Thiếu thông tin danh sách Node" in res.reason


def test_two_tier_scaling_decision_single_replica_and_insufficient_data():
    """Scenario 6: Single-replica (1/1) overloaded pod scales 1->2 when node has space;
    multi-replica deployment missing sibling telemetry still enters Fail-Safe NO_ACTION."""
    engine = TwoTierScalingEngine()
    pods = [
        PodInfo(pod_name="cart-1", status="Running", ready=True, cpu_usage_pct=95.0),
    ]
    nodes = [
        NodeInfo(node_name="worker-1", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=4 * 1024 * 1024 * 1024),
    ]
    res_single = engine.evaluate_scaling(pods=pods, nodes=nodes, current_replicas=1)
    assert res_single.decision == "SCALE_UP_APPROVED"
    assert res_single.recommended_action == "SCALE_REPLICAS"
    assert res_single.target_replicas == 3  # >=92% severe surge steps +2 when 2 pods fit

    pods_moderate = [
        PodInfo(pod_name="cart-1", status="Running", ready=True, cpu_usage_pct=85.0, latency_ms=400.0),
    ]
    res_mod = engine.evaluate_scaling(pods=pods_moderate, nodes=nodes, current_replicas=1)
    assert res_mod.decision == "SCALE_UP_APPROVED"
    assert res_mod.target_replicas == 2

    res_missing_sibling = engine.evaluate_scaling(pods=pods, nodes=nodes, current_replicas=2)
    assert res_missing_sibling.decision == "INSUFFICIENT_CAPACITY_DATA"
    assert res_missing_sibling.recommended_action == "NO_ACTION"
    assert "Kích hoạt cơ chế an toàn" in res_missing_sibling.reason


def test_two_tier_scaling_decision_scale_up_approved():
    """Scenario 7: When all pods are exhausted and node has space, Scale Up is approved."""
    engine = TwoTierScalingEngine()
    pods = [
        PodInfo(pod_name="cart-1", status="Running", ready=True, cpu_usage_pct=92.0),
        PodInfo(pod_name="cart-2", status="Running", ready=True, cpu_usage_pct=88.0),
        PodInfo(pod_name="cart-3", status="Running", ready=True, cpu_usage_pct=85.0),
    ]
    nodes = [
        NodeInfo(
            node_name="worker-1",
            status="Ready",
            conditions=NodeConditions(Ready=True),
            free_memory_bytes=4 * 1024 * 1024 * 1024,
        ),
    ]
    res = engine.evaluate_scaling(pods=pods, nodes=nodes, current_replicas=3)
    assert res.decision == "SCALE_UP_APPROVED"
    assert res.recommended_action == "SCALE_REPLICAS"
    assert res.target_replicas == 4
    assert res.destination_node == "worker-1"
    assert "Scale Up" in res.reason


def test_recommendation_agent_single_replica_scales_while_missing_sibling_blocks():
    """Scenario 8: 1/1 overloaded pod scales out safely; multi-replica missing sibling telemetry stays NO_ACTION."""
    agent = RecommendationAgent()
    root_result = RootCauseResult(
        cause="CPU saturation",
        confidence=0.85,
        severity="MEDIUM",
        evidence_status="CONFIRMED",
    )
    rca = RCAConclusion(
        result=root_result,
        evidence=["CPU saturation detected"],
        cause_code="cpu_saturation",
        explanation="CPU saturation detected",
    )
    node_list = [
        NodeInfo(node_name="node-1", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
    ]
    k8s_single = KubernetesData(
        desired_replicas=1,
        available_replicas=1,
        all_pods=[PodInfo(pod_name="api-1", status="Running", ready=True, cpu_usage_pct=95.0)],
        nodes=node_list,
    )
    rec_single = agent.recommend(conclusion=rca, kubernetes=k8s_single)
    assert rec_single.action == "SCALE_REPLICAS"
    assert rec_single.action_parameters is not None
    assert rec_single.action_parameters.target_replicas >= 2

    k8s_missing = KubernetesData(
        desired_replicas=3,
        available_replicas=3,
        all_pods=[PodInfo(pod_name="api-1", status="Running", ready=True, cpu_usage_pct=95.0)],
        nodes=node_list,
    )
    rec_missing = agent.recommend(conclusion=rca, kubernetes=k8s_missing)
    assert rec_missing.action == "NO_ACTION"
    assert "Kích hoạt cơ chế an toàn" in rec_missing.reason


def test_recommendation_agent_two_tier_headroom_integration():
    """Scenario 9: Sibling headroom leads to NO_ACTION even under traffic overload alert."""
    agent = RecommendationAgent()
    root_result = RootCauseResult(
        cause="Traffic overload",
        confidence=0.92,
        severity="HIGH",
        evidence_status="CONFIRMED",
    )
    rca = RCAConclusion(
        result=root_result,
        evidence=["Traffic surge detected"],
        cause_code="traffic_overload",
        explanation="Traffic surge detected",
    )
    # 3 pods where 2 are idle
    k8s = KubernetesData(
        desired_replicas=3,
        available_replicas=3,
        all_pods=[
            PodInfo(pod_name="api-1", status="Running", ready=True, cpu_usage_pct=95.0),
            PodInfo(pod_name="api-2", status="Running", ready=True, cpu_usage_pct=30.0),
            PodInfo(pod_name="api-3", status="Running", ready=True, cpu_usage_pct=25.0),
        ],
        nodes=[
            NodeInfo(node_name="node-1", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    rec = agent.recommend(conclusion=rca, kubernetes=k8s)
    assert rec.action == "NO_ACTION"
    assert "tải tăng cục bộ" in rec.reason


def test_recommendation_agent_staircase_scale_out_vs_escalation():
    """Scenario 10: Re-RCA distinguishes climbing staircase load (scale 3->4) from latency/403/5xx (escalate RESTART_POD)."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    k8s_3pods = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=3,
        available_replicas=3,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=85.0, request_rate=48.0),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=84.0, request_rate=46.0),
            PodInfo(pod_name="eco-3", status="Running", ready=True, cpu_usage_pct=82.0, request_rate=45.0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    hist_one_scale = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại: CPU/RPS vẫn cao")],
    )

    # 10a. Staircase traffic flood (140 RPS, 0% 5xx, 1 prior scale) -> continues scaling 3 -> 4
    rca_traffic = RCAConclusion(
        result=RootCauseResult(cause="Traffic overload", confidence=0.88, severity="HIGH", evidence_status="CONFIRMED"),
        evidence=["RPS reached 140/s", "All 3 pods at 84% CPU"],
        cause_code="traffic_overload",
        explanation="Staircase traffic continues climbing",
    )
    rec_scale_next = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_3pods,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_one_scale,
        metrics=MetricPoint(cpu=84.0, ram=45.0, disk=10.0, latency=350.0, request_rate=140.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=3),
    )
    assert rec_scale_next.action == "SCALE_REPLICAS"
    assert rec_scale_next.action_parameters.target_replicas == 4

    # 10b. Low-load pure latency bug (19 RPS, CPU 5%) -> escalates to RESTART_POD instead of scaling further
    rca_latency = RCAConclusion(
        result=RootCauseResult(cause="Service performance degradation", confidence=0.82, severity="HIGH", evidence_status="CONFIRMED"),
        evidence=["Latency 3000ms", "Low CPU"],
        cause_code="service_degradation",
        explanation="Fixed latency bug",
    )
    k8s_low_load = k8s_3pods.model_copy(
        update={
            "all_pods": [
                PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=5.0, latency_ms=3000.0, request_rate=10.0),
                PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=4.0, latency_ms=3000.0, request_rate=9.0),
            ]
        }
    )
    rec_escalate = agent.recommend(
        conclusion=rca_latency,
        kubernetes=k8s_low_load,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_one_scale,
        metrics=MetricPoint(cpu=5.0, ram=45.0, disk=10.0, latency=3000.0, request_rate=19.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=3),
    )
    assert rec_escalate.action == "RESTART_POD"

    # 10c. After 2 failed scale-outs -> stops scaling and escalates to RESTART_POD
    hist_two_scales = ActionHistoryContext(
        consecutive_failures=2,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[
            ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại"),
            ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại"),
        ],
    )
    rec_after_two = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_3pods,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_two_scales,
        metrics=MetricPoint(cpu=84.0, ram=45.0, disk=10.0, latency=350.0, request_rate=200.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=4),
    )
    assert rec_after_two.action == "RESTART_POD"


def test_recommendation_agent_resets_scale_fail_count_after_success():
    """Verify #20 FAILED -> #21 SUCCESS -> #22 FAILED only counts 1 failure since latest SUCCESS."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    k8s_3pods = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=3,
        available_replicas=3,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=86.0, request_rate=50.0),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=85.0, request_rate=50.0),
            PodInfo(pod_name="eco-3", status="Running", ready=True, cpu_usage_pct=84.0, request_rate=50.0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    rca_traffic = RCAConclusion(
        result=RootCauseResult(cause="CPU resource saturation", confidence=0.88, severity="HIGH", evidence_status="CONFIRMED"),
        evidence=["RPS reached 150/s", "Latency 1004ms across 3 pods"],
        cause_code="cpu_saturation",
        explanation="Climbing legitimate load requires more replicas",
    )

    # Case A: Chronological history with executed_at timestamps (oldest -> newest)
    hist_with_timestamps = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[
            ActionHistoryItem(
                action="SCALE_REPLICAS",
                result="FAILED",
                executed_at="2026-11-29T21:39:02Z",
                failure_reason="Hậu kiểm thất bại",
            ),
            ActionHistoryItem(
                action="SCALE_REPLICAS",
                result="SUCCESS",
                executed_at="2026-11-29T21:42:02Z",
            ),
            ActionHistoryItem(
                action="SCALE_REPLICAS",
                result="FAILED",
                executed_at="2026-11-29T21:43:04Z",
                failure_reason="Hậu kiểm thất bại",
            ),
        ],
    )
    rec_chrono = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_3pods,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_with_timestamps,
        metrics=MetricPoint(cpu=86.0, ram=38.0, disk=12.0, latency=1004.0, request_rate=150.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=3),
    )
    assert rec_chrono.action == "SCALE_REPLICAS"
    assert rec_chrono.action_parameters.target_replicas >= 4

    # Case B: Newest-first history without executed_at timestamps
    hist_newest_first = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[
            ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại"),
            ActionHistoryItem(action="SCALE_REPLICAS", result="SUCCESS"),
            ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại"),
        ],
    )
    rec_newest = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_3pods,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_newest_first,
        metrics=MetricPoint(cpu=86.0, ram=38.0, disk=12.0, latency=1004.0, request_rate=150.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=3),
    )
    assert rec_newest.action == "SCALE_REPLICAS"
    assert rec_newest.action_parameters.target_replicas >= 4


def test_recommendation_agent_burst_scales_plus_two_under_severe_surge():
    """Verify severe traffic+latency surge burst-scales +2 (2 -> 4) while moderate surge keeps +1 (2 -> 3)."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint

    agent = RecommendationAgent()
    k8s_2pods = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=70.0, latency_ms=1200.0, request_rate=75.0),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=68.0, latency_ms=1180.0, request_rate=75.0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    rca_traffic = RCAConclusion(
        result=RootCauseResult(cause="Traffic overload", confidence=0.90, severity="HIGH", evidence_status="CONFIRMED"),
        evidence=["RPS reached 150/s", "Latency 1200ms on 2 pods"],
        cause_code="traffic_overload",
        explanation="Sudden traffic surge needs rapid burst scaling",
    )

    rec_burst = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_2pods,
        historical=HistoricalContext(),
        metrics=MetricPoint(cpu=70.0, ram=38.0, disk=12.0, latency=1200.0, request_rate=150.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2),
    )
    assert rec_burst.action == "SCALE_REPLICAS"
    assert rec_burst.action_parameters.target_replicas == 4
    assert "tăng nhanh +2 bản sao" in rec_burst.reason

    # Tight node memory (fits 1 new pod, not 2) falls back safely to +1 (2 -> 3) even under severe surge
    k8s_2pods_tight = k8s_2pods.model_copy(
        update={
            "nodes": [
                NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=350 * 1024 * 1024),
            ]
        }
    )
    rec_tight = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_2pods_tight,
        historical=HistoricalContext(),
        metrics=MetricPoint(cpu=70.0, ram=38.0, disk=12.0, latency=1200.0, request_rate=150.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2),
    )
    assert rec_tight.action == "SCALE_REPLICAS"
    assert rec_tight.action_parameters.target_replicas == 3

    # Moderate latency (350ms < 600ms) keeps conservative +1 scale step (2 -> 3)
    k8s_2pods_mod = k8s_2pods.model_copy(
        update={
            "all_pods": [
                PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=84.0, latency_ms=350.0, request_rate=70.0),
                PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=83.0, latency_ms=340.0, request_rate=70.0),
            ]
        }
    )
    rec_moderate = agent.recommend(
        conclusion=rca_traffic,
        kubernetes=k8s_2pods_mod,
        historical=HistoricalContext(),
        metrics=MetricPoint(cpu=84.0, ram=38.0, disk=12.0, latency=350.0, request_rate=140.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2),
    )
    assert rec_moderate.action == "SCALE_REPLICAS"
    assert rec_moderate.action_parameters.target_replicas == 3


def test_recommendation_agent_scales_to_5_with_missing_pod_latency_and_blocks_healthy_replace_pod():
    """Verify 4->5 scaling keeps going despite 1 pod missing latency_ms, and RESTART_POD failure under pure load does not blindly REPLACE_POD healthy pods."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    k8s_4pods = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=4,
        available_replicas=4,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=70.0, latency_ms=387.0, request_rate=40.0),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=65.0, latency_ms=387.0, request_rate=40.0),
            PodInfo(pod_name="eco-3", status="Running", ready=True, cpu_usage_pct=62.0, latency_ms=387.0, request_rate=40.0),
            PodInfo(pod_name="eco-4", status="Running", ready=True, cpu_usage_pct=46.0, latency_ms=None, request_rate=30.0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    rca_cpu = RCAConclusion(
        result=RootCauseResult(cause="CPU saturation", confidence=0.85, severity="HIGH", evidence_status="PROBABLE"),
        evidence=["CPU 61%", "Latency 387ms across 4 pods"],
        cause_code="cpu_saturation",
        explanation="Load remains elevated at 4 pods",
    )

    # 1. After 1 failed SCALE_REPLICAS -> continues scaling 4 -> 5 instead of jumping to RESTART_POD
    hist_one_scale = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", executed_at="2026-11-30T01:14:40Z")],
    )
    rec_scale_5 = agent.recommend(
        conclusion=rca_cpu,
        kubernetes=k8s_4pods,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_one_scale,
        metrics=MetricPoint(cpu=61.0, ram=35.0, disk=12.0, latency=387.0, request_rate=150.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=4),
    )
    assert rec_scale_5.action == "SCALE_REPLICAS"
    assert rec_scale_5.action_parameters.target_replicas == 5

    # 2. If RESTART_POD failed earlier under pure load while ALL 4 pods are Running/Ready/0 restarts -> NO_ACTION instead of blind REPLACE_POD
    hist_restart_failed = ActionHistoryContext(
        consecutive_failures=2,
        circuit_breaker_tripped=False,
        blocked_actions=["SCALE_REPLICAS", "RESTART_POD"],
        history=[ActionHistoryItem(action="RESTART_POD", result="FAILED")],
    )
    rec_no_replace = agent.recommend(
        conclusion=rca_cpu,
        kubernetes=k8s_4pods,
        historical=HistoricalContext(),
        previous_action="RESTART_POD",
        previous_action_result="FAILED",
        action_history=hist_restart_failed,
        metrics=MetricPoint(cpu=61.0, ram=35.0, disk=12.0, latency=387.0, request_rate=150.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=4),
    )
    assert rec_no_replace.action == "NO_ACTION"
    assert "Running/Ready" in rec_no_replace.reason


def test_recommendation_agent_burst_scales_plus_two_on_strong_cpu_rps_without_high_latency():
    """Verify strong CPU + RPS surge (or extreme solo CPU/RPS) burst-scales +2 even when latency < 450ms."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint

    agent = RecommendationAgent()
    k8s_2pods = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=88.0, latency_ms=120.0, request_rate=55.0),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=86.0, latency_ms=115.0, request_rate=55.0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    rca_overload = RCAConclusion(
        result=RootCauseResult(cause="CPU saturation with high RPS", confidence=0.90, severity="HIGH", evidence_status="CONFIRMED"),
        evidence=["CPU 87%, RPS 110/s, latency 120ms"],
        cause_code="cpu_saturation",
        explanation="Heavy compute and request surge without extreme latency",
    )

    rec_cpu_rps = agent.recommend(
        conclusion=rca_overload,
        kubernetes=k8s_2pods,
        historical=HistoricalContext(),
        metrics=MetricPoint(cpu=87.0, ram=40.0, disk=12.0, latency=120.0, request_rate=110.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2),
    )
    assert rec_cpu_rps.action == "SCALE_REPLICAS"
    assert rec_cpu_rps.action_parameters.target_replicas == 4
    assert "tăng nhanh +2 bản sao" in rec_cpu_rps.reason

    # Extreme RPS (>= 160) even with moderate CPU & low latency also triggers +2
    k8s_2pods_rps = k8s_2pods.model_copy(
        update={
            "all_pods": [
                PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=62.0, latency_ms=95.0, request_rate=85.0),
                PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=60.0, latency_ms=90.0, request_rate=85.0),
            ]
        }
    )
    rec_extreme_rps = agent.recommend(
        conclusion=RCAConclusion(
            result=RootCauseResult(cause="Traffic overload", confidence=0.90, severity="HIGH", evidence_status="CONFIRMED"),
            evidence=["RPS 170/s, latency 95ms"],
            cause_code="traffic_overload",
            explanation="Extreme request flood even at low latency",
        ),
        kubernetes=k8s_2pods_rps,
        historical=HistoricalContext(),
        metrics=MetricPoint(cpu=61.0, ram=40.0, disk=12.0, latency=95.0, request_rate=170.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2),
    )
    assert rec_extreme_rps.action == "SCALE_REPLICAS"
    assert rec_extreme_rps.action_parameters.target_replicas == 4
    assert "tăng nhanh +2 bản sao" in rec_extreme_rps.reason


def test_overload_probe_restart_prioritizes_scale_up_while_low_load_crash_restarts(monkeypatch):
    """Overload-induced probe timeout / single exitCode=1 scales up first; true crash under low load restarts pod."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.kubernetes_agent import KubernetesEventAgent
    from app.agents.log_agent import LogAnalysisAgent
    from app.agents.metrics_agent import MetricsAnalysisAgent
    from app.agents.rca_agent import RootCauseAnalysisAgent
    from app.schemas.kubernetes import TerminationDetails
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import RCARequest

    monkeypatch.setenv("TRAFFIC_OVERLOAD_REQ_RATE", "40.0")
    metrics_agent = MetricsAnalysisAgent()
    log_agent = LogAnalysisAgent()
    kube_agent = KubernetesEventAgent()
    rca_agent = RootCauseAnalysisAgent()
    rec_agent = RecommendationAgent()

    # 1) High traffic + latency overload causing 1 kubelet Liveness probe timeout / exitCode 1 on 2 pods -> SCALE_REPLICAS
    overload_k8s = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=1,
        events=[
            "Liveness probe failed: Get http://10.244.0.110:8080/health: context deadline exceeded",
            "Readiness probe failed: Get http://10.244.0.110:8080/readiness: context deadline exceeded",
        ],
        all_pods=[
            PodInfo(
                pod_name="eco-1",
                status="Running",
                ready=True,
                cpu_usage_pct=52.0,
                latency_ms=2500.0,
                request_rate=31.0,
                restart_count=1,
                termination=TerminationDetails(last_exit_code=1, reason="Error"),
            ),
            PodInfo(
                pod_name="eco-2",
                status="Running",
                ready=True,
                cpu_usage_pct=46.0,
                latency_ms=2400.0,
                request_rate=31.0,
                restart_count=0,
            ),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    overload_metrics = MetricPoint(
        cpu=49.0, ram=64.0, disk=12.0, latency=2500.0, request_rate=62.0, http_5xx_rate=0.0, pod_restart_count=1, replica_count=2
    )
    overload_payload = RCARequest(
        service_id="ecommerce-store-app",
        metrics=overload_metrics,
        kubernetes=overload_k8s,
        logs=[],
    )
    m_res = metrics_agent.analyze(overload_metrics)
    l_res = log_agent.analyze([])
    k_res = kube_agent.analyze(overload_k8s)
    conclusion = rca_agent.analyze(
        metrics=m_res,
        logs=l_res,
        kubernetes=k_res,
        prediction=None,
        historical=HistoricalContext(),
        kubernetes_raw=overload_k8s,
        payload=overload_payload,
    )
    assert conclusion.cause_code in {"cpu_saturation", "traffic_overload", "service_degradation"}
    rec_scale = rec_agent.recommend(
        conclusion=conclusion,
        kubernetes=overload_k8s,
        historical=HistoricalContext(),
        metrics=overload_metrics,
    )
    assert rec_scale.action == "SCALE_REPLICAS"
    assert rec_scale.action_parameters.target_replicas >= 3

    # 2) True pod instability (exitCode=1 + probe failure at normal/low load) -> still RESTART_POD
    crash_metrics = MetricPoint(
        cpu=12.0, ram=42.0, disk=12.0, latency=35.0, request_rate=8.0, http_5xx_rate=0.0, pod_restart_count=1, replica_count=2
    )
    crash_k8s = overload_k8s.model_copy(
        update={
            "all_pods": [
                PodInfo(
                    pod_name="eco-1",
                    status="Running",
                    ready=True,
                    cpu_usage_pct=12.0,
                    latency_ms=35.0,
                    request_rate=4.0,
                    restart_count=1,
                    termination=TerminationDetails(last_exit_code=1, reason="Error"),
                ),
                PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=12.0, latency_ms=30.0, request_rate=4.0),
            ]
        }
    )
    crash_payload = RCARequest(service_id="ecommerce-store-app", metrics=crash_metrics, kubernetes=crash_k8s, logs=[])
    crash_conclusion = rca_agent.analyze(
        metrics=metrics_agent.analyze(crash_metrics),
        logs=log_agent.analyze([]),
        kubernetes=kube_agent.analyze(crash_k8s),
        prediction=None,
        historical=HistoricalContext(),
        kubernetes_raw=crash_k8s,
        payload=crash_payload,
    )
    assert crash_conclusion.cause_code == "unstable_pod"
    rec_restart = rec_agent.recommend(
        conclusion=crash_conclusion,
        kubernetes=crash_k8s,
        historical=HistoricalContext(),
        metrics=crash_metrics,
    )
    assert rec_restart.action == "RESTART_POD"


def test_staircase_scale_out_burst_plus_two_allows_cumulative_probe_restart():
    """Re-RCA after 1 failed SCALE_REPLICAS (->3) continues staircase scale 3->5 (+2) even if pod has cumulative restart_count=1."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    k8s_3pods_restart1 = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=3,
        available_replicas=3,
        pod_status="Running",
        restart_count=1,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=58.9, latency_ms=1211.4, request_rate=19.8, restart_count=1),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=82.5, latency_ms=209.0, request_rate=31.4, restart_count=0),
            PodInfo(pod_name="eco-3", status="Running", ready=True, cpu_usage_pct=42.5, latency_ms=424.0, request_rate=10.6, restart_count=0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    hist_one_scale = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại: Độ trễ quá cao (2799ms)")],
    )
    rca_cpu = RCAConclusion(
        result=RootCauseResult(cause="CPU resource saturation", confidence=0.85, severity="HIGH", evidence_status="PROBABLE"),
        evidence=["Mức sử dụng CPU bão hòa (82.5%)", "Độ trễ xử lý dịch vụ tăng vọt (1211.4ms > 250ms)"],
        cause_code="cpu_saturation",
        explanation="CPU & latency still high after 2->3 scale",
    )
    rec = agent.recommend(
        conclusion=rca_cpu,
        kubernetes=k8s_3pods_restart1,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_one_scale,
        metrics=MetricPoint(cpu=82.5, ram=42.5, disk=12.0, latency=1211.4, request_rate=61.8, http_5xx_rate=0.0, pod_restart_count=0, replica_count=3),
    )
    assert rec.action == "SCALE_REPLICAS"
    assert rec.action_parameters.target_replicas == 5

    # Real CrashLoopBackOff still escalates to RESTART_POD rather than continuing staircase scale
    k8s_crashloop = k8s_3pods_restart1.model_copy(update={"pod_status": "CrashLoopBackOff"})
    rec_crash = agent.recommend(
        conclusion=rca_cpu,
        kubernetes=k8s_crashloop,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_one_scale,
        metrics=MetricPoint(cpu=82.5, ram=42.5, disk=12.0, latency=1211.4, request_rate=61.8, http_5xx_rate=0.0, pod_restart_count=1, replica_count=3),
    )
    assert rec_crash.action == "RESTART_POD"


def test_http_5xx_application_failure_with_healthy_pods_stops_with_no_action():
    """HTTP 5xx alone while all K8s pods are Running/Ready/0 restarts must not emit REPLACE_POD."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.rca_agent import RCAConclusion, RootCauseResult
    from app.agents.recommendation_agent import RecommendationAgent
    from app.schemas.kubernetes import PodInfo
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import (
        ActionHistoryContext,
        ActionHistoryItem,
        LLMRCAResult,
        RCARequest,
        RecommendationResult,
    )
    from app.services.openai_rca_service import OpenAIRCAService

    agent = RecommendationAgent()
    k8s_healthy_2pods = KubernetesData(
        namespace="test-lab",
        workload_name="testagent4-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="app-1", status="Running", ready=True, restart_count=0),
            PodInfo(pod_name="app-2", status="Running", ready=True, restart_count=0),
        ],
    )
    rca_5xx = RCAConclusion(
        result=RootCauseResult(cause="Application errors", confidence=0.75, severity="HIGH"),
        evidence=["Tỷ lệ lỗi HTTP 5xx cao (66.67%)"],
        cause_code="application_failure",
        explanation="HTTP 502/503 spike on healthy pods",
    )
    hist_restart_dep = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=["RESTART_DEPLOYMENT"],
        history=[ActionHistoryItem(action="RESTART_DEPLOYMENT", result="FAILED")],
    )
    metrics_5xx = MetricPoint(
        cpu=18.0, ram=40.0, disk=10.0, latency=250.0, request_rate=50.0, http_5xx_rate=66.67, pod_restart_count=0
    )

    rec_healthy = agent.recommend(
        conclusion=rca_5xx,
        kubernetes=k8s_healthy_2pods,
        historical=HistoricalContext(),
        previous_action="RESTART_DEPLOYMENT",
        previous_action_result="FAILED",
        action_history=hist_restart_dep,
        metrics=metrics_5xx,
    )
    assert rec_healthy.action == "NO_ACTION"
    assert rec_healthy.action_parameters.circuit_breaker_tripped is True
    assert "Running/Ready" in rec_healthy.reason

    # OpenAI enforcement guard must also preserve NO_ACTION instead of overriding back to REPLACE_POD
    payload = RCARequest(
        service_id="testagent4-store-app",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=metrics_5xx,
        kubernetes=k8s_healthy_2pods,
        previous_action="RESTART_DEPLOYMENT",
        previous_action_result="FAILED",
        previous_action_result_source="POST_ACTION_VERIFICATION",
        action_history=hist_restart_dep,
    )
    llm_blind_replace = LLMRCAResult(
        root_cause=RootCauseResult(cause="Application errors", confidence=0.75, severity="HIGH"),
        evidence=["Tỷ lệ lỗi HTTP 5xx cao (66.67%)"],
        recommendation=RecommendationResult(
            action="REPLACE_POD",
            reason="Try replacing pod on 5xx",
            priority="HIGH",
        ),
        explanation="Application errors detected",
        historical_context_used=False,
        similar_incident_ids=[],
    )
    enforced = OpenAIRCAService._enforce_action_evidence(llm_blind_replace, payload, rec_healthy)
    assert enforced.recommendation.action == "NO_ACTION"

    # Control: when a pod is actually failing/restarting in K8s, Tier-2 still escalates to REPLACE_POD
    k8s_unhealthy = k8s_healthy_2pods.model_copy(
        update={
            "restart_count": 2,
            "all_pods": [
                PodInfo(pod_name="app-1", status="Running", ready=False, restart_count=2),
                PodInfo(pod_name="app-2", status="Running", ready=True, restart_count=0),
            ],
        }
    )
    rec_fault = agent.recommend(
        conclusion=rca_5xx,
        kubernetes=k8s_unhealthy,
        historical=HistoricalContext(),
        previous_action="RESTART_DEPLOYMENT",
        previous_action_result="FAILED",
        action_history=hist_restart_dep,
        metrics=metrics_5xx,
    )
    assert rec_fault.action == "REPLACE_POD"


def test_storage_exhaustion_still_runs_cleanup_after_unrelated_restart_deployment_failure():
    """An earlier failed RESTART_DEPLOYMENT must not override a new DISK_FULL incident's CLEANUP_STORAGE."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.rca_agent import RCAConclusion, RootCauseResult
    from app.agents.recommendation_agent import RecommendationAgent
    from app.schemas.kubernetes import PodInfo
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    k8s = KubernetesData(
        namespace="test-lab",
        workload_name="testagent4-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="app-1", status="Running", ready=True, restart_count=0),
            PodInfo(pod_name="app-2", status="Running", ready=True, restart_count=0),
        ],
    )
    rca_disk = RCAConclusion(
        result=RootCauseResult(cause="Storage capacity exhausted", confidence=0.88, severity="HIGH"),
        evidence=["Disk usage reached 93%"],
        cause_code="storage_exhaustion",
        explanation="/tmp disk usage saturated",
    )
    hist_prev_restart = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=["RESTART_DEPLOYMENT"],
        history=[ActionHistoryItem(action="RESTART_DEPLOYMENT", result="FAILED")],
    )
    rec = agent.recommend(
        conclusion=rca_disk,
        kubernetes=k8s,
        historical=HistoricalContext(),
        previous_action="RESTART_DEPLOYMENT",
        previous_action_result="FAILED",
        action_history=hist_prev_restart,
        metrics=MetricPoint(cpu=5.0, ram=40.0, disk=93.0, latency=20.0, request_rate=6.0, http_5xx_rate=0.0),
    )
    assert rec.action == "CLEANUP_STORAGE"


def test_healthy_high_rps_without_cpu_or_latency_strain_keeps_headroom_and_no_action():
    """High RPS (82-155 RPS) and light lag (45 RPS, 45% CPU, 443ms) must NOT trigger overload."""
    from app.rca.models import is_traffic_overload_signal

    assert is_traffic_overload_signal(45.0, 45.0, 443.0, req_threshold=150.0) is False
    assert is_traffic_overload_signal(155.0, 24.0, 58.0, req_threshold=150.0) is False
    assert is_traffic_overload_signal(67.0, 10.0, 620.0, req_threshold=150.0) is True
    assert is_traffic_overload_signal(155.0, 78.0, 58.0, req_threshold=150.0) is True
    assert is_traffic_overload_signal(65.0, 24.0, 58.0, http_5xx_rate=2.5) is True

    analyzer = PodCapacityAnalyzer()
    pods = [
        PodInfo(pod_name="app-1", status="Running", ready=True, cpu_usage_pct=24.0, latency_ms=58.0, request_rate=78.0),
        PodInfo(pod_name="app-2", status="Running", ready=True, cpu_usage_pct=23.5, latency_ms=56.0, request_rate=77.0),
    ]
    assessment = analyzer.analyze(pods)
    assert assessment.overloaded_count == 0
    assert assessment.idle_count == 2
    assert assessment.has_headroom is True


def test_ai_traffic_overload_prediction_at_moderate_cpu_triggers_scale_up():
    """When GRU minikube_v2 detects TRAFFIC_OVERLOAD (>=0.78) at 226 RPS & 64.6% CPU on 2 pods, RCA must recommend SCALE_REPLICAS instead of UNKNOWN/NO_ACTION."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.kubernetes_agent import KubernetesEventAgent
    from app.agents.log_agent import LogAnalysisAgent
    from app.agents.metrics_agent import MetricsAnalysisAgent
    from app.agents.rca_agent import RootCauseAnalysisAgent
    from app.agents.recommendation_agent import RecommendationAgent
    from app.schemas.metrics import MetricPoint
    from app.schemas.prediction import HeadPrediction, PredictionResponse, RiskScore
    from app.schemas.rca import RCARequest

    k8s = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=65.0, latency_ms=90.0, request_rate=114.0),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=64.0, latency_ms=88.0, request_rate=112.4),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    metrics = MetricPoint(cpu=64.63, ram=48.48, disk=12.0, latency=89.0, request_rate=226.4, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2)
    prediction = PredictionResponse(
        service_id="ecommerce-store-app",
        threshold=0.78,
        detected_risks=[RiskScore(risk_type="TRAFFIC_OVERLOAD", confidence=0.92)],
        risk_outputs={
            "CPU_OVERLOAD": HeadPrediction(confidence=0.76),
            "OOM": HeadPrediction(confidence=0.20),
            "DISK_FULL": HeadPrediction(confidence=0.05),
            "HIGH_LATENCY": HeadPrediction(confidence=0.14),
            "HTTP_5XX_SPIKE": HeadPrediction(confidence=0.08),
            "TRAFFIC_OVERLOAD": HeadPrediction(confidence=0.92),
        },
    )
    payload = RCARequest(service_id="ecommerce-store-app", metrics=metrics, kubernetes=k8s, prediction=prediction, logs=[])
    conclusion = RootCauseAnalysisAgent().analyze(
        metrics=MetricsAnalysisAgent().analyze(metrics),
        logs=LogAnalysisAgent().analyze([]),
        kubernetes=KubernetesEventAgent().analyze(k8s),
        prediction=prediction,
        historical=HistoricalContext(),
        kubernetes_raw=k8s,
        payload=payload,
    )
    assert conclusion.cause_code == "traffic_overload"
    rec = RecommendationAgent().recommend(conclusion=conclusion, kubernetes=k8s, historical=HistoricalContext(), metrics=metrics)
    assert rec.action == "SCALE_REPLICAS"
    assert rec.action_parameters.target_replicas >= 3


@pytest.mark.parametrize(
    "risk_type,conf,cpu,lat,rps,pods,expected_cause",
    [
        # Screenshot case: TRAFFIC_OVERLOAD=92%, CPU=28.9%, Latency=75ms, RPS=108.4 on 2 pods -> traffic_overload & scale 2->3
        ("TRAFFIC_OVERLOAD", 0.92, 28.9, 75.0, 108.4, 2, "traffic_overload"),
        # Rising CPU >= 30% + TRAFFIC_OVERLOAD >= 78% even with modest RPS & latency -> traffic_overload & scale 2->3
        ("TRAFFIC_OVERLOAD", 0.78, 34.0, 60.0, 40.0, 2, "traffic_overload"),
        # Rising Latency >= 80ms + CPU_OVERLOAD >= 82% even at CPU=26% -> cpu_saturation & scale 2->3
        ("CPU_OVERLOAD", 0.82, 26.0, 95.0, 30.0, 2, "cpu_saturation"),
        ("CPU_OVERLOAD", 0.91, 26.0, 95.0, 30.0, 2, "cpu_saturation"),
    ],
)
def test_proactive_muc1_ai_overload_with_rising_load_scales_up(
    risk_type: str,
    conf: float,
    cpu: float,
    lat: float,
    rps: float,
    pods: int,
    expected_cause: str,
):
    """Mức 1: AI forecast >= threshold (TRAFFIC 0.78 / CPU 0.82) + rising load (CPU>=30 | Lat>=80 | RPS>=80&Pods<=3) concludes overload & scales +1."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.kubernetes_agent import KubernetesEventAgent
    from app.agents.log_agent import LogAnalysisAgent
    from app.agents.metrics_agent import MetricsAnalysisAgent
    from app.agents.rca_agent import RootCauseAnalysisAgent
    from app.agents.recommendation_agent import RecommendationAgent
    from app.schemas.metrics import MetricPoint
    from app.schemas.prediction import HeadPrediction, PredictionResponse, RiskScore
    from app.schemas.rca import RCARequest

    per_pod_rps = round(rps / pods, 2)
    k8s = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=pods,
        available_replicas=pods,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(
                pod_name=f"eco-{i+1}",
                status="Running",
                ready=True,
                cpu_usage_pct=cpu,
                latency_ms=lat,
                request_rate=per_pod_rps,
            )
            for i in range(pods)
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    metrics = MetricPoint(cpu=cpu, ram=42.0, disk=12.0, latency=lat, request_rate=rps, http_5xx_rate=0.0, pod_restart_count=0, replica_count=pods)
    prediction = PredictionResponse(
        service_id="ecommerce-store-app",
        threshold=0.78,
        detected_risks=[RiskScore(risk_type=risk_type, confidence=conf)],
        risk_outputs={
            "CPU_OVERLOAD": HeadPrediction(confidence=conf if risk_type == "CPU_OVERLOAD" else 0.15),
            "OOM": HeadPrediction(confidence=0.10),
            "DISK_FULL": HeadPrediction(confidence=0.05),
            "HIGH_LATENCY": HeadPrediction(confidence=0.12),
            "HTTP_5XX_SPIKE": HeadPrediction(confidence=0.05),
            "TRAFFIC_OVERLOAD": HeadPrediction(confidence=conf if risk_type == "TRAFFIC_OVERLOAD" else 0.15),
        },
    )
    payload = RCARequest(service_id="ecommerce-store-app", metrics=metrics, kubernetes=k8s, prediction=prediction, logs=[])
    conclusion = RootCauseAnalysisAgent().analyze(
        metrics=MetricsAnalysisAgent().analyze(metrics),
        logs=LogAnalysisAgent().analyze([]),
        kubernetes=KubernetesEventAgent().analyze(k8s),
        prediction=prediction,
        historical=HistoricalContext(),
        kubernetes_raw=k8s,
        payload=payload,
    )
    assert conclusion.cause_code == expected_cause
    assert conclusion.proactive_ai_overload is True
    assert conclusion.result.confidence >= 0.85

    rec = RecommendationAgent().recommend(conclusion=conclusion, kubernetes=k8s, historical=HistoricalContext(), metrics=metrics)
    assert rec.action == "SCALE_REPLICAS"
    assert rec.action_parameters.target_replicas == pods + 1


def test_proactive_muc1_does_not_trigger_when_metrics_completely_idle():
    """Hard negative: even if AI misfires, idle metrics (CPU < 30, Latency < 80, RPS < 80) must NOT scale up."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.kubernetes_agent import KubernetesEventAgent
    from app.agents.log_agent import LogAnalysisAgent
    from app.agents.metrics_agent import MetricsAnalysisAgent
    from app.agents.rca_agent import RootCauseAnalysisAgent
    from app.agents.recommendation_agent import RecommendationAgent
    from app.schemas.metrics import MetricPoint
    from app.schemas.prediction import HeadPrediction, PredictionResponse, RiskScore
    from app.schemas.rca import RCARequest

    k8s = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=2,
        available_replicas=2,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="eco-1", status="Running", ready=True, cpu_usage_pct=12.0, latency_ms=35.0, request_rate=7.5),
            PodInfo(pod_name="eco-2", status="Running", ready=True, cpu_usage_pct=11.0, latency_ms=32.0, request_rate=7.5),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    metrics = MetricPoint(cpu=11.5, ram=38.0, disk=12.0, latency=35.0, request_rate=15.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2)
    prediction = PredictionResponse(
        service_id="ecommerce-store-app",
        threshold=0.78,
        detected_risks=[
            RiskScore(risk_type="TRAFFIC_OVERLOAD", confidence=0.92),
            RiskScore(risk_type="CPU_OVERLOAD", confidence=0.92),
        ],
        risk_outputs={
            "CPU_OVERLOAD": HeadPrediction(confidence=0.92),
            "OOM": HeadPrediction(confidence=0.05),
            "DISK_FULL": HeadPrediction(confidence=0.05),
            "HIGH_LATENCY": HeadPrediction(confidence=0.05),
            "HTTP_5XX_SPIKE": HeadPrediction(confidence=0.02),
            "TRAFFIC_OVERLOAD": HeadPrediction(confidence=0.92),
        },
    )
    payload = RCARequest(service_id="ecommerce-store-app", metrics=metrics, kubernetes=k8s, prediction=prediction, logs=[])
    conclusion = RootCauseAnalysisAgent().analyze(
        metrics=MetricsAnalysisAgent().analyze(metrics),
        logs=LogAnalysisAgent().analyze([]),
        kubernetes=KubernetesEventAgent().analyze(k8s),
        prediction=prediction,
        historical=HistoricalContext(),
        kubernetes_raw=k8s,
        payload=payload,
    )
    assert conclusion.cause_code == "unknown"
    assert conclusion.proactive_ai_overload is False
    rec = RecommendationAgent().recommend(conclusion=conclusion, kubernetes=k8s, historical=HistoricalContext(), metrics=metrics)
    assert rec.action == "NO_ACTION"


def test_underutilized_never_scales_down_at_or_below_two_replicas():
    """Ensure 1-pod or 2-pod workloads never receive a bogus 'scale down to 2' recommendation."""
    agent = RecommendationAgent()
    rca = RCAConclusion(
        result=RootCauseResult(cause="Workload underutilized (scale down opportunity)", confidence=0.88, severity="LOW", evidence_status="CONFIRMED"),
        evidence=["Low CPU"],
        cause_code="underutilized",
        explanation="Low CPU",
    )
    for rep in (1, 2):
        k8s = KubernetesData(
            desired_replicas=rep,
            available_replicas=rep,
            all_pods=[PodInfo(pod_name=f"api-{i}", status="Running", ready=True, cpu_usage_pct=2.0) for i in range(rep)],
        )
        rec = agent.recommend(conclusion=rca, kubernetes=k8s)
        assert rec.action == "NO_ACTION"

    k8s_none = KubernetesData(
        desired_replicas=None,
        available_replicas=None,
        all_pods=[PodInfo(pod_name="api-0", status="Running", ready=True, cpu_usage_pct=2.0)],
    )
    assert agent.recommend(conclusion=rca, kubernetes=k8s_none).action == "NO_ACTION"

    k8s_four = KubernetesData(
        desired_replicas=4,
        available_replicas=4,
        all_pods=[PodInfo(pod_name=f"api-{i}", status="Running", ready=True, cpu_usage_pct=2.0) for i in range(4)],
    )
    rec_four = agent.recommend(conclusion=rca, kubernetes=k8s_four)
    assert rec_four.action == "SCALE_REPLICAS"
    assert rec_four.action_parameters.target_replicas == 3


def test_prediction_service_suppresses_flat_steady_cpu_false_positive_and_preserves_rising_ramp():
    """Ensure flat ~49% steady CPU does not false-fire CPU_OVERLOAD=0.99 while rising CPU spikes still trigger >=0.82."""
    import tempfile
    from pathlib import Path
    import torch
    from app.models.gru import ModelConfig, MultiHeadGRU
    from app.schemas.prediction import GRUMetricPoint
    from app.services.evaluation_service import FEATURES
    from app.services.prediction_service import PredictionService

    cfg = ModelConfig(hidden_size=8, num_layers=1, dropout=0.0, shared_size=8, num_risks=7)
    model = MultiHeadGRU(cfg)
    risks = [
        "cpu_overload",
        "oom",
        "disk_full",
        "high_latency",
        "http_5xx_spike",
        "traffic_overload",
        "scale_down_candidate",
    ]
    with torch.no_grad():
        for p in model.parameters():
            p.zero_()
        # Simulate model bias pushing CPU_OVERLOAD raw probability to ~0.95 (logit=3.0)
        model.risk_heads[0].bias.fill_(3.0)

    with tempfile.TemporaryDirectory() as tmp_dir:
        ckpt_path = Path(tmp_dir) / "dummy_cpu_guard.pth"
        torch.save(
            {
                "model_state_dict": model.state_dict(),
                "model_config": {
                    "input_size": cfg.input_size,
                    "hidden_size": cfg.hidden_size,
                    "num_layers": cfg.num_layers,
                    "dropout": cfg.dropout,
                    "shared_size": cfg.shared_size,
                    "num_risks": cfg.num_risks,
                },
                "feature_names": FEATURES,
                "risk_names": risks,
                "scaler_mean": [0.0] * 8,
                "scaler_std": [1.0] * 8,
                "sequence_length": 12,
                "risk_threshold": 0.70,
                "per_risk_thresholds": {
                    "cpu_overload": 0.91,
                    "oom": 0.96,
                    "disk_full": 0.66,
                    "high_latency": 0.58,
                    "http_5xx_spike": 0.85,
                    "traffic_overload": 0.78,
                    "scale_down_candidate": 0.90,
                },
            },
            ckpt_path,
        )

        svc = PredictionService(ckpt_path)
        assert svc.public_thresholds["CPU_OVERLOAD"] == 0.82

        flat_seq = [
            GRUMetricPoint(cpu=49.0 + (i % 2), ram=12.0, disk=40.0, request_rate=60.0, latency=30.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=3)
            for i in range(12)
        ]
        flat_res = svc.predict("computernat-web", flat_seq)
        assert all(r.risk_type != "CPU_OVERLOAD" for r in flat_res.detected_risks)
        assert flat_res.risk_outputs["CPU_OVERLOAD"].confidence <= 0.25

        ramp_seq = [
            GRUMetricPoint(cpu=5.0 if i < 6 else 48.0, ram=12.0, disk=40.0, request_rate=60.0, latency=30.0, http_5xx_rate=0.0, pod_restart_count=0, replica_count=2)
            for i in range(12)
        ]
        ramp_res = svc.predict("computernat-web", ramp_seq)
        assert any(r.risk_type == "CPU_OVERLOAD" for r in ramp_res.detected_risks)
        assert ramp_res.risk_outputs["CPU_OVERLOAD"].confidence >= 0.82


def test_l21_low_rps_external_io_wait_protects_app_pod_from_restart():
    """Low RPS (<12), low CPU (<25%), 0 restarts, high latency (>=1000ms) must trip Circuit Breaker NO_ACTION instead of RESTART_POD."""
    from app.agents.historical_incident_agent import HistoricalContext
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    k8s_3pods = KubernetesData(
        namespace="test-lab",
        workload_name="testagent4-store-app",
        workload_type="Deployment",
        desired_replicas=3,
        available_replicas=3,
        pod_status="Running",
        restart_count=0,
        all_pods=[
            PodInfo(pod_name="store-1", status="Running", ready=True, cpu_usage_pct=11.0, latency_ms=1900.0, request_rate=2.0),
            PodInfo(pod_name="store-2", status="Running", ready=True, cpu_usage_pct=12.0, latency_ms=1950.0, request_rate=2.0),
            PodInfo(pod_name="store-3", status="Running", ready=True, cpu_usage_pct=10.0, latency_ms=1880.0, request_rate=2.0),
        ],
        nodes=[
            NodeInfo(node_name="minikube-m02", status="Ready", conditions=NodeConditions(Ready=True), free_memory_bytes=6 * 1024 * 1024 * 1024),
        ],
    )
    rca_latency = RCAConclusion(
        result=RootCauseResult(cause="Service performance degradation", confidence=0.82, severity="HIGH", evidence_status="PROBABLE"),
        evidence=["Latency 1950ms", "Low CPU 11%"],
        cause_code="service_degradation",
        explanation="Downstream DB slow query wait",
    )
    hist_one_scale = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=[],
        history=[ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại: Độ trễ 1950ms")],
    )
    rec = agent.recommend(
        conclusion=rca_latency,
        kubernetes=k8s_3pods,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_one_scale,
        metrics=MetricPoint(cpu=11.5, ram=49.0, disk=12.0, latency=1950.0, request_rate=5.8, http_5xx_rate=0.5, pod_restart_count=0, replica_count=3),
    )
    assert rec.action == "NO_ACTION"
    assert "Circuit Breaker" in rec.reason


def test_l19_cpu_starvation_timeout_5xx_prioritizes_cpu_saturation():
    """CPU >= 90% without crash logs and 0 restarts must diagnose cpu_saturation rather than application_failure."""
    from app.rca.cause_evaluator import CauseEvaluator
    from app.rca.models import EvidenceItem, EvidenceSource, EvidenceType, ValidationResult
    from app.schemas.metrics import MetricPoint
    from app.schemas.rca import RCARequest

    evaluator = CauseEvaluator()
    payload = RCARequest(
        service_id="testagent4-store-app",
        metrics=MetricPoint(cpu=99.0, ram=34.0, disk=12.0, latency=567.0, request_rate=18.0, http_5xx_rate=49.3, pod_restart_count=0, replica_count=2),
    )
    k8s = KubernetesData(namespace="test-lab", workload_name="testagent4-store-app", pod_status="Running", restart_count=0)
    validation = ValidationResult(
        is_valid=True,
        valid_evidences=[
            EvidenceItem(source=EvidenceSource.METRICS, evidence_type=EvidenceType.HIGH_HTTP_5XX_RATE, target_resource="deployment/testagent4-store-app", target_uid="uid-store", timestamp=None, value=49.3, description="HTTP 5xx 49.3%"),
            EvidenceItem(source=EvidenceSource.METRICS, evidence_type=EvidenceType.HIGH_CPU_USAGE, target_resource="deployment/testagent4-store-app", target_uid="uid-store", timestamp=None, value=99.0, description="CPU 99.0%"),
        ],
    )
    res = evaluator.evaluate(
        validation_result=validation,
        kubernetes_raw=k8s,
        payload=payload,
    )
    assert res.cause_code == "cpu_saturation"
