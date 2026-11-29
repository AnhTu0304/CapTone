from app.agents.historical_incident_agent import HistoricalContext
from app.agents.rca_agent import RCAConclusion, RootCauseResult
from app.agents.recommendation_agent import RecommendationAgent
from app.schemas.kubernetes import DeploymentInfo, KubernetesData
from app.schemas.metrics import MetricPoint
from app.schemas.rca import (
    ActionHistoryContext,
    ActionHistoryItem,
    LLMRCAResult,
    RCARequest,
    RecommendationResult,
)
from app.services.openai_rca_service import OpenAIRCAService


def _make_5xx_conclusion() -> RCAConclusion:
    return RCAConclusion(
        cause_code="deployment_failure",
        result=RootCauseResult(
            cause="Deployment failure",
            confidence=0.95,
            severity="CRITICAL",
        ),
        evidence=["Phát hiện lỗi hồi quy HTTP 5xx (100.0%) ngay trên bản triển khai mới 'v1.2.1-faulty'"],
        explanation="HTTP 5xx regression after deployment",
    )


def _make_k8s_with_versions() -> KubernetesData:
    return KubernetesData(
        namespace="test-lab",
        workload_name="ecommerce-store-app",
        workload_type="Deployment",
        pod_status="Running",
        restart_count=0,
        deployment=DeploymentInfo(
            desired_replicas=4,
            available_replicas=3,
            version="v1.2.1-faulty",
            previous_version="v1.2.0-stable",
        ),
    )


def test_untried_rollback_not_suppressed_by_unrelated_circuit_breaker():
    agent = RecommendationAgent()
    history = ActionHistoryContext(
        consecutive_failures=6,
        circuit_breaker_tripped=True,
        blocked_actions=["SCALE_REPLICAS", "RESTART_POD"],
        history=[
            ActionHistoryItem(action="RESTART_POD", result="FAILED", failure_reason="Hậu kiểm thất bại"),
            ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Hậu kiểm thất bại"),
        ],
    )

    rec = agent.recommend(
        conclusion=_make_5xx_conclusion(),
        kubernetes=_make_k8s_with_versions(),
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=history,
    )

    assert rec.action == "ROLLBACK_DEPLOYMENT"
    assert rec.action_parameters.circuit_breaker_tripped is False
    assert rec.target_type == "DEPLOYMENT"
    assert rec.target_name == "ecommerce-store-app"


def test_untried_rollback_not_hijacked_by_single_tier1_failure():
    agent = RecommendationAgent()
    history = ActionHistoryContext(
        consecutive_failures=1,
        circuit_breaker_tripped=False,
        blocked_actions=["SCALE_REPLICAS"],
        history=[ActionHistoryItem(action="SCALE_REPLICAS", result="FAILED", failure_reason="Latency high")],
    )

    rec = agent.recommend(
        conclusion=_make_5xx_conclusion(),
        kubernetes=_make_k8s_with_versions(),
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=history,
    )

    assert rec.action == "ROLLBACK_DEPLOYMENT"
    assert rec.action_parameters.circuit_breaker_tripped is False


def test_blocked_rollback_still_trips_circuit_breaker_to_prevent_loop():
    agent = RecommendationAgent()
    history = ActionHistoryContext(
        consecutive_failures=3,
        circuit_breaker_tripped=True,
        blocked_actions=["ROLLBACK_DEPLOYMENT", "SCALE_REPLICAS"],
        history=[
            ActionHistoryItem(action="ROLLBACK_DEPLOYMENT", result="FAILED", failure_reason="5xx persists"),
        ],
    )

    rec = agent.recommend(
        conclusion=_make_5xx_conclusion(),
        kubernetes=_make_k8s_with_versions(),
        historical=HistoricalContext(),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        action_history=history,
    )

    assert rec.action == "NO_ACTION"
    assert rec.action_parameters.circuit_breaker_tripped is True


def test_openai_guard_accepts_kubernetes_deployment_fallback_and_keeps_untried_rollback():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(
            cpu=4.0,
            ram=29.0,
            disk=12.0,
            latency=1100.0,
            request_rate=15.0,
            http_5xx_rate=100.0,
            pod_restart_count=0,
            replica_count=4,
        ),
        kubernetes=_make_k8s_with_versions(),
        deployment=None,
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        previous_action_result_source="POST_ACTION_VERIFICATION",
        action_history=ActionHistoryContext(
            consecutive_failures=3,
            circuit_breaker_tripped=True,
            blocked_actions=["SCALE_REPLICAS", "RESTART_POD"],
        ),
    )

    llm_raw = LLMRCAResult(
        root_cause=RootCauseResult(cause="Deployment failure", confidence=0.95, severity="CRITICAL"),
        evidence=["HTTP 5xx 100% on v1.2.1-faulty"],
        recommendation=RecommendationResult(
            action="ROLLBACK_DEPLOYMENT",
            reason="Rollback v1.2.1-faulty -> v1.2.0-stable",
            priority="HIGH",
        ),
        explanation="Regression after rollout",
        historical_context_used=False,
        similar_incident_ids=[],
    )
    fallback_rec = RecommendationResult(
        action="ROLLBACK_DEPLOYMENT",
        reason="Rollback to v1.2.0-stable",
        priority="CRITICAL",
    )

    enforced = OpenAIRCAService._enforce_action_evidence(llm_raw, payload, fallback_rec)
    assert enforced.recommendation.action == "ROLLBACK_DEPLOYMENT"

    no_deploy_payload = payload.model_copy(
        update={
            "kubernetes": KubernetesData(workload_name="ecommerce-store-app", pod_status="Running"),
            "deployment": None,
        }
    )
    enforced_missing = OpenAIRCAService._enforce_action_evidence(
        llm_raw.model_copy(deep=True),
        no_deploy_payload,
        RecommendationResult(action="NO_ACTION", reason="No deployment evidence", priority="LOW"),
    )
    assert enforced_missing.recommendation.action == "NO_ACTION"


def test_openai_guard_preserves_staircase_scale_out_and_blocks_blind_healthy_restart():
    payload = RCARequest(
        service_id="ecommerce-store-app",
        namespace="test-lab",
        workload_type="Deployment",
        metrics=MetricPoint(
            cpu=61.0,
            ram=35.0,
            disk=12.0,
            latency=387.0,
            request_rate=150.0,
            http_5xx_rate=0.0,
            pod_restart_count=0,
            replica_count=4,
        ),
        kubernetes=KubernetesData(
            workload_name="ecommerce-store-app",
            workload_type="Deployment",
            pod_status="Running",
            desired_replicas=4,
            available_replicas=4,
            restart_count=0,
        ),
        previous_action="SCALE_REPLICAS",
        previous_action_result="FAILED",
        previous_action_result_source="POST_ACTION_VERIFICATION",
        action_history=ActionHistoryContext(
            consecutive_failures=1,
            circuit_breaker_tripped=False,
            blocked_actions=[],
        ),
    )

    llm_premature_restart = LLMRCAResult(
        root_cause=RootCauseResult(cause="CPU saturation", confidence=0.85, severity="HIGH"),
        evidence=["CPU 61%", "Latency 387ms across 4 pods"],
        recommendation=RecommendationResult(
            action="RESTART_POD",
            reason="SCALE_REPLICAS failed so try RESTART_POD",
            priority="HIGH",
        ),
        explanation="Traffic load stays high",
        historical_context_used=False,
        similar_incident_ids=[],
    )
    fallback_scale_5 = RecommendationResult(
        action="SCALE_REPLICAS",
        reason="Tiếp tục mở rộng bậc thang lên 5 replicas",
        priority="HIGH",
        action_parameters={"target_replicas": 5},
    )

    enforced_scale = OpenAIRCAService._enforce_action_evidence(
        llm_premature_restart,
        payload,
        fallback_scale_5,
    )
    assert enforced_scale.recommendation.action == "SCALE_REPLICAS"
    assert enforced_scale.recommendation.action_parameters.target_replicas == 5

    # And when fallback says NO_ACTION with all pods healthy, OpenAI must not force REPLACE_POD/RESTART_POD
    llm_blind_replace = llm_premature_restart.model_copy(
        update={
            "recommendation": RecommendationResult(
                action="REPLACE_POD",
                reason="Try replacing pod",
                priority="HIGH",
            )
        }
    )
    enforced_safe = OpenAIRCAService._enforce_action_evidence(
        llm_blind_replace,
        payload.model_copy(update={"previous_action": "RESTART_POD"}),
        RecommendationResult(action="NO_ACTION", reason="Tất cả Pod đều khỏe", priority="HIGH"),
    )
    assert enforced_safe.recommendation.action == "NO_ACTION"
