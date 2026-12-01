from __future__ import annotations

import pytest
from app.agents.kubernetes_agent import KubernetesEventAgent
from app.agents.log_agent import LogAnalysisAgent
from app.agents.metrics_agent import MetricsAnalysisAgent
from app.agents.rca_agent import RootCauseAnalysisAgent
from app.agents.recommendation_agent import RecommendationAgent
from app.schemas.kubernetes import (
    DeploymentInfo,
    KubernetesData,
    NodeConditions,
    NodeInfo,
    PodInfo,
    ProbeConfigInfo,
    ProbeSpecInfo,
    StoragePVCInfo,
    TerminationDetails,
)
from app.schemas.metrics import MetricPoint
from app.schemas.prediction import HeadPrediction, PredictionResponse, RiskScore
from app.schemas.rca import HealthCheckContext, RCARequest


def _run_deterministic(payload: RCARequest, prediction: PredictionResponse | None = None):
    metrics_res = MetricsAnalysisAgent().analyze(payload.metrics, payload.metric_sequence)
    logs_res = LogAnalysisAgent().analyze(payload.logs or [])
    kube_res = KubernetesEventAgent().analyze(payload.kubernetes)
    conclusion = RootCauseAnalysisAgent().analyze(
        prediction=prediction,
        metrics=metrics_res,
        logs=logs_res,
        kubernetes=kube_res,
        kubernetes_raw=payload.kubernetes,
        payload=payload,
    )
    recommendation = RecommendationAgent().recommend(
        conclusion=conclusion,
        kubernetes=payload.kubernetes,
        kubernetes_analysis=kube_res,
        security=payload.security,
        security_policy=payload.security_policy,
        metrics=payload.metrics,
    )
    return conclusion, recommendation


def test_deterministic_insufficient_replicas_scales_when_nodes_healthy():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=18.0, ram=42.0, disk=15.0, latency=45.0, request_rate=25.0, http_5xx_rate=0.0, replica_count=1),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            desired_replicas=3,
            available_replicas=1,
            deployment=DeploymentInfo(desired_replicas=3, available_replicas=1, version="v1.0.0-stable"),
            nodes=[
                NodeInfo(
                    node_name="minikube",
                    status="Ready",
                    cpu_usage_pct=20.0,
                    ram_usage_pct=35.0,
                    free_memory_bytes=4 * 1024**3,
                    allocatable_cpu_millicores=4000.0,
                    requested_cpu_millicores=500.0,
                    conditions=NodeConditions(Ready=True),
                )
            ],
        ),
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "insufficient_replicas"
    assert conclusion.result.cause == "Insufficient available replicas"
    assert conclusion.severity if hasattr(conclusion, "severity") else conclusion.result.severity == "HIGH"
    assert rec.action == "SCALE_REPLICAS"
    assert rec.action_parameters is not None
    assert rec.action_parameters.target_replicas == 3


def test_deterministic_insufficient_replicas_blocks_scale_when_nodes_exhausted():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=15.0, ram=40.0, disk=15.0, latency=30.0, request_rate=10.0, http_5xx_rate=0.0, replica_count=1),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            desired_replicas=3,
            available_replicas=1,
            nodes=[
                NodeInfo(
                    node_name="minikube",
                    status="Ready",
                    cpu_usage_pct=96.0,
                    ram_usage_pct=95.0,
                    free_memory_bytes=16 * 1024**2,
                    allocatable_cpu_millicores=2000.0,
                    requested_cpu_millicores=1980.0,
                    conditions=NodeConditions(Ready=True, MemoryPressure=True),
                )
            ],
        ),
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "insufficient_replicas"
    assert rec.action == "NO_ACTION"


def test_deterministic_probe_configuration_error_with_tight_spec_returns_no_action():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        pod_id="pod-probe-cfg-uid",
        suspected_pod_name="ecommerce-store-app-cfg-1",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=12.0, ram=38.0, disk=12.0, latency=180.0, request_rate=15.0, http_5xx_rate=0.0, pod_restart_count=1, replica_count=2),
        health_check=HealthCheckContext(status="UP", checks=["/health -> 200 OK"]),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            pod_status="Running",
            restart_count=1,
            liveness_probe="Failed",
            events=["Liveness probe failed: Get http://10.244.0.15:8080/health: context deadline exceeded"],
            all_pods=[
                PodInfo(
                    pod_id="pod-probe-cfg-uid",
                    pod_name="ecommerce-store-app-cfg-1",
                    status="Running",
                    ready=False,
                    restart_count=1,
                    probe_config=ProbeConfigInfo(
                        liveness=ProbeSpecInfo(timeout_seconds=1, period_seconds=5, initial_delay_seconds=2, failure_threshold=1, path="/health", port=8080)
                    ),
                )
            ],
        ),
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "probe_configuration_error"
    assert conclusion.result.cause == "Probe configuration error"
    assert rec.action == "NO_ACTION"
    assert rec.action_parameters is not None
    assert len(rec.action_parameters.manual_playbook) == 3


def test_deterministic_isolated_probe_timeout_without_config_remains_unknown():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        pod_id="pod-isolated-probe-uid",
        metrics=MetricPoint(cpu=20.0, ram=45.0, disk=15.0, latency=120.0, request_rate=20.0, http_5xx_rate=0.0),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            pod_status="Running",
            restart_count=0,
            liveness_probe="Failed",
            events=["Liveness probe failed: context deadline exceeded"],
            desired_replicas=2,
            available_replicas=2,
        ),
    )
    conclusion, _ = _run_deterministic(payload)
    assert conclusion.cause_code == "unknown"


def test_deterministic_network_degradation_node_unavailable_ignores_pod_uid_mismatch():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        pod_id="pod-target-uuid-111",
        suspected_pod_name="ecommerce-store-app-net-1",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=12.0, ram=40.0, disk=12.0, latency=850.0, request_rate=20.0, http_5xx_rate=0.0, replica_count=2),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            pod_status="Running",
            all_pods=[
                PodInfo(
                    pod_id="pod-target-uuid-111",
                    pod_name="ecommerce-store-app-net-1",
                    node_name="minikube-m02",
                    status="Running",
                    ready=True,
                    restart_count=0,
                )
            ],
            nodes=[
                NodeInfo(
                    node_id="node-uuid-m02",
                    node_name="minikube-m02",
                    status="NotReady",
                    conditions=NodeConditions(Ready=False, NetworkUnavailable=True),
                ),
                NodeInfo(
                    node_id="node-uuid-m01",
                    node_name="minikube",
                    status="Ready",
                    ram_usage_pct=30.0,
                    disk_usage_pct=20.0,
                    conditions=NodeConditions(Ready=True, NetworkUnavailable=False),
                ),
            ],
        ),
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "network_degradation"
    assert conclusion.result.cause == "Network degradation"
    assert conclusion.result.severity == "HIGH"
    assert rec.action == "DRAIN_NODE"


def test_deterministic_dependency_econnrefused_does_not_misclassify_as_network_degradation():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        metrics=MetricPoint(cpu=10.0, ram=40.0, disk=15.0, latency=500.0, request_rate=30.0, http_5xx_rate=25.0),
        logs=["ERROR connect ECONNREFUSED mongodb-0.mongodb-service:27017"],
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "dependency_failure"
    assert rec.action == "NO_ACTION"


def test_all_16_causes_listed_in_rca_agent_and_cause_evaluator_match():
    from app.rca.cause_evaluator import CauseEvaluator
    expected_16 = {
        "memory_exhaustion",
        "storage_exhaustion",
        "cpu_saturation",
        "traffic_overload",
        "database_cache_utilization",
        "unstable_pod",
        "insufficient_replicas",
        "scheduling_failure",
        "deployment_failure",
        "probe_configuration_error",
        "application_failure",
        "service_degradation",
        "dependency_failure",
        "network_degradation",
        "underutilized",
        "unknown",
    }
    assert set(CauseEvaluator.CAUSE_LABELS.keys()) == expected_16
    assert set(CauseEvaluator.CAUSE_LABELS_VI.keys()) == expected_16
    assert set(RootCauseAnalysisAgent.CAUSE_LABELS.keys()) == expected_16
    assert set(RootCauseAnalysisAgent.CAUSE_LABELS_VI.keys()) == expected_16


def test_storage_exhaustion_canonicalizes_cleanup_temp_files_and_escalates_or_trips_cb():
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.recommendation_agent import RecommendationAgent
    from app.agents.rca_agent import RCAConclusion, RootCauseResult
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    conclusion = RCAConclusion(
        cause_code="storage_exhaustion",
        result=RootCauseResult(
            cause="Storage capacity exhausted",
            confidence=0.95,
            severity="HIGH",
        ),
        evidence=["Disk usage saturated at 95%", "No space left on device in /tmp"],
        explanation="Container /tmp disk saturated",
    )
    k8s = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        pod_status="Running",
    )

    # Case A: Post-verification failed after CLEANUP_TEMP_FILES on stateless /tmp -> escalates once to REPLACE_POD
    hist_post_verify = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=["CLEANUP_TEMP_FILES"],
        history=[ActionHistoryItem(action="CLEANUP_TEMP_FILES", result="FAILED", failure_reason="Disk remained at 95%")],
    )
    rec_escalated = agent.recommend(
        conclusion=conclusion,
        kubernetes=k8s,
        historical=HistoricalContext(),
        previous_action="CLEANUP_TEMP_FILES",
        previous_action_result="FAILED",
        action_history=hist_post_verify,
    )
    assert rec_escalated.action == "REPLACE_POD"

    # Case B: Direct Agent rejection (unsupported) -> does not repeat CLEANUP_STORAGE, trips Circuit Breaker NO_ACTION
    hist_direct_err = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=["CLEANUP_TEMP_FILES"],
        history=[
            ActionHistoryItem(
                action="CLEANUP_TEMP_FILES",
                result="FAILED",
                failure_reason="Unsupported or disallowed healing action_type 'CLEANUP_TEMP_FILES'",
            )
        ],
    )
    rec_cb = agent.recommend(
        conclusion=conclusion,
        kubernetes=k8s,
        historical=HistoricalContext(),
        previous_action="CLEANUP_TEMP_FILES",
        previous_action_result="FAILED",
        action_history=hist_direct_err,
    )
    assert rec_cb.action == "NO_ACTION"
    assert rec_cb.action_parameters.circuit_breaker_tripped is True


def test_insufficient_replicas_when_scale_blocked_avoids_blind_restart_pod():
    from app.agents.historical_incident_agent import HistoricalContext
    from app.agents.recommendation_agent import RecommendationAgent
    from app.agents.rca_agent import RCAConclusion, RootCauseResult
    from app.schemas.rca import ActionHistoryContext, ActionHistoryItem

    agent = RecommendationAgent()
    conclusion = RCAConclusion(
        cause_code="insufficient_replicas",
        result=RootCauseResult(
            cause="Insufficient available replicas",
            confidence=0.90,
            severity="HIGH",
        ),
        evidence=["Deployment available_replicas (1) < desired_replicas (3)"],
        explanation="Insufficient available replicas",
    )
    hist_scale_blocked = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=["SCALE_REPLICAS"],
        history=[ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="ResourceQuota exceeded")],
    )

    # Case A: All existing pods are healthy -> NO_ACTION Circuit Breaker instead of RESTART_POD
    k8s_healthy_pod = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=3,
        available_replicas=1,
        all_pods=[PodInfo(pod_name="ecommerce-1", status="Running", ready=True, restart_count=0)],
    )
    rec_cb = agent.recommend(
        conclusion=conclusion,
        kubernetes=k8s_healthy_pod,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_scale_blocked,
    )
    assert rec_cb.action == "NO_ACTION"
    assert rec_cb.action_parameters.circuit_breaker_tripped is True

    # Case B: Stuck/unready pod exists -> REPLACE_POD
    k8s_unready_pod = KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        desired_replicas=3,
        available_replicas=1,
        all_pods=[PodInfo(pod_name="ecommerce-1", status="Running", ready=False, restart_count=1)],
    )
    rec_rep = agent.recommend(
        conclusion=conclusion,
        kubernetes=k8s_unready_pod,
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=hist_scale_blocked,
    )
    assert rec_rep.action == "REPLACE_POD"


def test_insufficient_replicas_not_swallowed_by_latency_and_avoids_noop_scale():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=25.0, ram=42.0, disk=15.0, latency=420.0, request_rate=25.0, http_5xx_rate=0.0, replica_count=3),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            desired_replicas=3,
            available_replicas=1,
            deployment=DeploymentInfo(desired_replicas=3, available_replicas=1, version="v1.0.0-stable"),
            all_pods=[
                PodInfo(pod_name="ecommerce-1", node_name="minikube", status="Running", ready=True, restart_count=0),
                PodInfo(pod_name="ecommerce-2", node_name="minikube", status="Running", ready=False, restart_count=1),
                PodInfo(pod_name="ecommerce-3", node_name="minikube-m02", status="Running", ready=False, restart_count=0),
            ],
            nodes=[
                NodeInfo(
                    node_name="minikube",
                    status="Ready",
                    cpu_usage_pct=20.0,
                    ram_usage_pct=35.0,
                    free_memory_bytes=4 * 1024**3,
                    allocatable_cpu_millicores=4000.0,
                    requested_cpu_millicores=500.0,
                    conditions=NodeConditions(Ready=True),
                )
            ],
        ),
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "insufficient_replicas"
    assert rec.action == "REPLACE_POD"
    assert rec.action_parameters.faulty_pod_name == "ecommerce-2"


def test_probe_config_extracted_from_pod_containers_list():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        pod_id="pod-container-probe-uid",
        suspected_pod_name="ecommerce-store-app-cprobe-1",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=14.0, ram=35.0, disk=12.0, latency=160.0, request_rate=10.0, http_5xx_rate=0.0, replica_count=2),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            pod_status="Running",
            restart_count=0,
            liveness_probe="Failed",
            events=["Liveness probe failed: Get http://10.244.0.15:8080/health: context deadline exceeded"],
            all_pods=[
                PodInfo(
                    pod_id="pod-container-probe-uid",
                    pod_name="ecommerce-store-app-cprobe-1",
                    status="Running",
                    ready=False,
                    restart_count=0,
                    containers=[{"name": "store", "is_init": False, "probe_config": {"liveness": {"timeout_seconds": 1, "failure_threshold": 1}}}],
                )
            ],
        ),
    )
    conclusion, rec = _run_deterministic(payload)
    assert conclusion.cause_code == "probe_configuration_error"
    assert rec.action == "NO_ACTION"


def test_network_unavailable_on_unrelated_node_does_not_blame_healthy_node_pod():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        pod_id="pod-healthy-node-uid",
        suspected_pod_name="ecommerce-store-app-healthy-1",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(cpu=12.0, ram=40.0, disk=12.0, latency=80.0, request_rate=20.0, http_5xx_rate=0.0, replica_count=1),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            pod_status="Running",
            all_pods=[
                PodInfo(
                    pod_id="pod-healthy-node-uid",
                    pod_name="ecommerce-store-app-healthy-1",
                    node_name="minikube",
                    status="Running",
                    ready=True,
                    restart_count=0,
                )
            ],
            nodes=[
                NodeInfo(
                    node_id="node-uuid-m01",
                    node_name="minikube",
                    status="Ready",
                    conditions=NodeConditions(Ready=True, NetworkUnavailable=False),
                ),
                NodeInfo(
                    node_id="node-uuid-m02",
                    node_name="minikube-m02",
                    status="NotReady",
                    conditions=NodeConditions(Ready=False, NetworkUnavailable=True),
                ),
            ],
        ),
    )
    conclusion, _ = _run_deterministic(payload)
    assert conclusion.cause_code != "network_degradation"


def test_statefulset_never_emits_auto_scale_replicas_avoiding_403():
    payload = RCARequest(
        service_id="mongodb",
        namespace="test-lab",
        workload_type="StatefulSet",
        metrics=MetricPoint(cpu=94.0, ram=72.0, disk=30.0, latency=420.0, request_rate=120.0, http_5xx_rate=0.0, replica_count=2),
        kubernetes=KubernetesData(
            workload_name="mongodb",
            workload_type="StatefulSet",
            desired_replicas=3,
            available_replicas=2,
            all_pods=[
                PodInfo(pod_name="mongodb-0", node_name="minikube", status="Running", ready=True, cpu_usage_pct=94.0, latency_ms=420.0),
                PodInfo(pod_name="mongodb-1", node_name="minikube-m02", status="Running", ready=True, cpu_usage_pct=92.0, latency_ms=410.0),
            ],
            nodes=[
                NodeInfo(
                    node_name="minikube",
                    status="Ready",
                    cpu_usage_pct=40.0,
                    ram_usage_pct=45.0,
                    free_memory_bytes=4 * 1024**3,
                    allocatable_cpu_millicores=4000.0,
                    requested_cpu_millicores=500.0,
                    conditions=NodeConditions(Ready=True),
                )
            ],
        ),
    )
    _, rec = _run_deterministic(payload)
    assert rec.action == "NO_ACTION"
    assert rec.action_parameters.target_replicas is None
