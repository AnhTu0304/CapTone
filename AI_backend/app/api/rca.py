import logging
import time
from typing import Any

from fastapi import APIRouter, Depends
from starlette.concurrency import run_in_threadpool

from app.agents.historical_incident_agent import HistoricalContext, HistoricalIncidentAgent, normalize_cause
from app.agents.kubernetes_agent import KubernetesEventAgent
from app.agents.log_agent import LogAnalysisAgent
from app.agents.metrics_agent import MetricsAnalysisAgent
from app.agents.rca_agent import RootCauseAnalysisAgent
from app.agents.recommendation_agent import RecommendationAgent
from app.api.dependencies import get_openai_rca_service, get_prediction_service
from app.core.internal_auth import require_internal_auth
from app.core.otel import record_ai_prediction, record_ai_rca
from app.schemas.kubernetes import KubernetesAnalysisResult, KubernetesData
from app.schemas.logs import LogAnalysisResult
from app.schemas.metrics import MetricsAnalysisResult
from app.schemas.rca import RCARequest, RCAResponse, RecommendationResult, RootCauseResult
from app.schemas.prediction import HeadPrediction, PredictionResponse, RiskScore
from app.services.prediction_service import PredictionService
from app.services.openai_rca_service import OpenAIRCAService


router = APIRouter(
    prefix="/api/v1",
    tags=["root-cause-analysis"],
    dependencies=[Depends(require_internal_auth)],
)
logger = logging.getLogger(__name__)


def _build_agent_outputs(
    payload: RCARequest,
    metrics: MetricsAnalysisResult,
    logs: LogAnalysisResult,
    kubernetes: KubernetesAnalysisResult,
    kubernetes_raw: KubernetesData,
    historical: HistoricalContext,
    root_cause: RootCauseResult,
    recommendation: RecommendationResult,
    explanation: str,
    engine: str,
    similar_ids: list[str],
) -> dict[str, Any]:
    """Assemble structured per-agent summaries for interactive pipeline inspection."""
    cause_code = normalize_cause(root_cause.cause) or root_cause.cause
    cause_label_vi = RootCauseAnalysisAgent.CAUSE_LABELS_VI.get(cause_code, root_cause.cause)
    ap = recommendation.action_parameters
    dep_info = getattr(kubernetes_raw, "deployment", None)
    return {
        "metrics_agent": {
            "status": metrics.status,
            "steps_count": len(payload.metric_sequence or []) or 1,
            "current": payload.metrics.model_dump(),
            "trend_slopes": metrics.trend_slopes,
            "findings": metrics.findings,
            "suspected_causes": metrics.suspected_causes,
        },
        "log_agent": {
            "total_scanned": logs.total_logs_scanned or len(payload.logs or []),
            "important_count": len(logs.important_logs),
            "detected_errors": logs.detected_errors,
            "suspected_causes": logs.suspected_causes,
            "sample_logs": logs.important_logs[:6],
        },
        "k8s_event_agent": {
            "workload_name": kubernetes_raw.workload_name or payload.service_id,
            "workload_type": kubernetes_raw.workload_type or payload.workload_type,
            "namespace": kubernetes_raw.namespace or payload.namespace,
            "pod_status": kubernetes_raw.pod_status,
            "restart_count": kubernetes_raw.restart_count,
            "desired_replicas": dep_info.desired_replicas if dep_info and dep_info.desired_replicas is not None else kubernetes_raw.desired_replicas,
            "available_replicas": dep_info.available_replicas if dep_info and dep_info.available_replicas is not None else kubernetes_raw.available_replicas,
            "deployment_version": (payload.deployment.current_version if payload.deployment else None) or (dep_info.version if dep_info else None),
            "previous_version": (payload.deployment.previous_version if payload.deployment else None) or (dep_info.previous_version if dep_info else None),
            "faulty_pod": kubernetes.target_pod_name,
            "target_node": kubernetes.target_node_name,
            "recommended_destination_node": kubernetes.recommended_destination_node,
            "exit_code_137_detected": kubernetes.exit_code_137_detected,
            "target_node_pressure": kubernetes.target_node_pressure,
            "events_count": len(kubernetes_raw.events or []),
            "sample_events": (kubernetes_raw.events or [])[:5],
            "findings": kubernetes.findings,
            "suspected_causes": kubernetes.suspected_causes,
        },
        "history_agent": {
            "candidate_count": len(payload.historical_incidents or []),
            "matched_count": len(historical.incidents),
            "similar_incident_ids": list(similar_ids),
            "matched_cases": [
                {
                    "incident_id": item.incident_id,
                    "service_id": item.service_id,
                    "root_cause": item.confirmed_root_cause or item.root_cause or item.predicted_root_cause,
                    "executed_action": item.executed_action or item.recommended_action,
                    "action_result": item.action_result,
                    "shared_signals": historical.shared_signals.get(item.incident_id, []),
                }
                for item in historical.incidents
            ],
        },
        "rca_agent": {
            "engine": engine,
            "supported_causes_count": len(RootCauseAnalysisAgent.CAUSE_LABELS),
            "cause": root_cause.cause,
            "cause_code": cause_code,
            "cause_label_vi": cause_label_vi,
            "severity": root_cause.severity,
            "confidence": root_cause.confidence,
            "evidence_status": root_cause.evidence_status,
            "evidence_for": root_cause.evidence_for[:8],
            "evidence_against": root_cause.evidence_against[:5],
            "missing_evidence": root_cause.missing_evidence[:5],
            "explanation": explanation,
        },
        "recommendation_agent": {
            "supported_actions_count": 10,
            "ai_selectable_actions_count": len(RecommendationAgent.ALLOWED_ACTIONS),
            "action": recommendation.action,
            "priority": recommendation.priority,
            "target_type": recommendation.target_type,
            "target_name": recommendation.target_name,
            "target_node": recommendation.target_node,
            "target_replicas": ap.target_replicas if ap else None,
            "circuit_breaker_tripped": bool(ap.circuit_breaker_tripped) if ap else False,
            "blocked_actions": list(ap.blocked_actions) if ap else [],
            "reason": recommendation.reason,
            "manual_playbook": list(ap.manual_playbook) if ap else [],
        },
    }


@router.post("/rca", response_model=RCAResponse)
async def analyze_root_cause(
    payload: RCARequest,
    prediction_service: PredictionService = Depends(get_prediction_service),
    openai_rca_service: OpenAIRCAService | None = Depends(get_openai_rca_service),
) -> RCAResponse:
    rca_started = time.perf_counter()
    provider_label = "openai" if openai_rca_service is not None else "deterministic"
    try:
        # Prediction source precedence is deterministic:
        # 1) full /predict response, 2) direct risk_type + confidence,
        # 3) GRU inference from metric_sequence.
        prediction = payload.prediction
        if prediction is None and payload.risk_type is not None and payload.confidence is not None:
            confidence = payload.confidence
            risk_threshold = prediction_service.threshold_for_public_risk(payload.risk_type)
            detected = (
                [RiskScore(risk_type=payload.risk_type, confidence=confidence)]
                if confidence >= risk_threshold
                else []
            )
            prediction = PredictionResponse(
                service_id=payload.service_id,
                threshold=prediction_service.threshold,
                thresholds=prediction_service.public_thresholds,
                detected_risks=detected,
                risk_outputs={
                    payload.risk_type: HeadPrediction(confidence=confidence)
                },
            )
        # A single current metric is not a time series. Only run GRU automatically
        # when the caller supplies metric history; otherwise RCA proceeds without it.
        if prediction is None and payload.metric_sequence:
            pred_started = time.perf_counter()
            generated = await run_in_threadpool(
                prediction_service.predict,
                payload.service_id,
                payload.metric_sequence,
            )
            record_ai_prediction(
                risk_detected=bool(generated.detected_risks),
                status="success",
                duration_s=time.perf_counter() - pred_started,
            )
            prediction = generated

        update_dict: dict[str, Any] = {
            "events": list(dict.fromkeys([
                *payload.kubernetes.events,
                *payload.kubernetes_events,
            ])),
        }
        if not payload.kubernetes.workload_name:
            update_dict["workload_name"] = payload.service_id
        if not payload.kubernetes.workload_id and payload.workload_id:
            update_dict["workload_id"] = payload.workload_id
        if not payload.kubernetes.workload_type and payload.workload_type:
            update_dict["workload_type"] = payload.workload_type
        if not payload.kubernetes.cluster_id and payload.cluster_id:
            update_dict["cluster_id"] = payload.cluster_id
        if not payload.kubernetes.namespace and payload.namespace:
            update_dict["namespace"] = payload.namespace

        if not payload.kubernetes.restart_count and payload.metrics and payload.metrics.pod_restart_count:
            update_dict["restart_count"] = int(payload.metrics.pod_restart_count)

        effective_pod_name = payload.suspected_pod_name or payload.pod_id
        if not payload.kubernetes.all_pods and effective_pod_name:
            from app.schemas.kubernetes import PodInfo
            update_dict["all_pods"] = [
                PodInfo(
                    pod_name=effective_pod_name,
                    pod_id=payload.pod_id or effective_pod_name,
                    status=payload.kubernetes.pod_status or "Running",
                    ready=payload.kubernetes.pod_status == "Running",
                    restart_count=update_dict.get("restart_count", payload.kubernetes.restart_count),
                )
            ]

        kubernetes_raw = payload.kubernetes.model_copy(update=update_dict)
        metrics = MetricsAnalysisAgent().analyze(payload.metrics, payload.metric_sequence)
        logs = LogAnalysisAgent().analyze(payload.logs)
        kubernetes = KubernetesEventAgent().analyze(kubernetes_raw)
        historical = HistoricalIncidentAgent().analyze(payload, metrics, logs, kubernetes)

        # Always derive a safe local recommendation. Besides providing the normal
        # fallback path, this gives the OpenAI guard an evidence-based alternative
        # when a requested action (for example IP blocking) is not permitted.
        conclusion = RootCauseAnalysisAgent().analyze(
            prediction,
            metrics,
            logs,
            kubernetes,
            kubernetes_raw,
            historical,
            payload.previous_action,
            payload.previous_action_result,
            payload.previous_rca_root_cause,
            payload.action_history,
            payload=payload,
        )
        recommendation = RecommendationAgent().recommend(
            conclusion,
            kubernetes_raw,
            historical,
            payload.previous_action,
            payload.previous_action_result,
            payload.action_history,
            kubernetes,
            payload.security,
            payload.security_policy,
            previous_rca_root_cause=payload.previous_rca_root_cause,
            metrics=payload.metrics,
        )

        if openai_rca_service is not None:
            try:
                llm_result = await openai_rca_service.analyze(
                    payload,
                    prediction,
                    metrics,
                    logs,
                    kubernetes,
                    historical,
                    recommendation,
                )
                if conclusion.proactive_ai_overload and normalize_cause(llm_result.root_cause.cause) == "unknown":
                    llm_result.root_cause = conclusion.result.model_copy(deep=True)
                    llm_result.evidence = list(conclusion.evidence)
                    llm_result.recommendation = recommendation.model_copy(deep=True)
                    llm_result.explanation = conclusion.explanation
                record_ai_rca("openai", "success", time.perf_counter() - rca_started)
                agent_outputs = _build_agent_outputs(
                    payload=payload,
                    metrics=metrics,
                    logs=logs,
                    kubernetes=kubernetes,
                    kubernetes_raw=kubernetes_raw,
                    historical=historical,
                    root_cause=llm_result.root_cause,
                    recommendation=llm_result.recommendation,
                    explanation=llm_result.explanation,
                    engine="OpenAI GPT-4o-mini",
                    similar_ids=llm_result.similar_incident_ids,
                )
                return RCAResponse(
                    service_id=payload.service_id,
                    prediction=prediction,
                    root_cause=llm_result.root_cause,
                    evidence=llm_result.evidence,
                    recommendation=llm_result.recommendation,
                    explanation=llm_result.explanation,
                    historical_context_used=llm_result.historical_context_used,
                    similar_incident_ids=llm_result.similar_incident_ids,
                    workload_id=payload.workload_id,
                    namespace=payload.namespace,
                    cluster_id=payload.cluster_id,
                    incident_id=payload.incident_id,
                    request_id=payload.request_id,
                    engine="OpenAI GPT-4o-mini",
                    evidence_status=llm_result.root_cause.evidence_status,
                    evidence_for=llm_result.root_cause.evidence_for,
                    evidence_against=llm_result.root_cause.evidence_against,
                    missing_evidence=llm_result.root_cause.missing_evidence,
                    related_risks=llm_result.root_cause.related_risks,
                    symptoms=llm_result.root_cause.symptoms,
                    agent_outputs=agent_outputs,
                )
            except Exception as exc:
                # Availability of an external model must not make incident analysis unavailable.
                logger.warning("OpenAI RCA failed; using deterministic fallback: %s", type(exc).__name__)
                record_ai_rca("openai", "error", time.perf_counter() - rca_started)

        record_ai_rca("deterministic", "success", time.perf_counter() - rca_started)
        det_similar_ids = conclusion.similar_incident_ids or []
        agent_outputs = _build_agent_outputs(
            payload=payload,
            metrics=metrics,
            logs=logs,
            kubernetes=kubernetes,
            kubernetes_raw=kubernetes_raw,
            historical=historical,
            root_cause=conclusion.result,
            recommendation=recommendation,
            explanation=conclusion.explanation,
            engine="Deterministic Multi-Agent SRE",
            similar_ids=det_similar_ids,
        )
        return RCAResponse(
            service_id=payload.service_id,
            prediction=prediction,
            root_cause=conclusion.result,
            evidence=conclusion.evidence,
            recommendation=recommendation,
            explanation=conclusion.explanation,
            historical_context_used=conclusion.historical_context_used,
            similar_incident_ids=det_similar_ids,
            workload_id=payload.workload_id,
            namespace=payload.namespace,
            cluster_id=payload.cluster_id,
            incident_id=payload.incident_id,
            request_id=payload.request_id,
            engine="Deterministic Multi-Agent SRE",
            evidence_status=conclusion.result.evidence_status,
            evidence_for=conclusion.result.evidence_for,
            evidence_against=conclusion.result.evidence_against,
            missing_evidence=conclusion.result.missing_evidence,
            related_risks=conclusion.result.related_risks,
            symptoms=conclusion.result.symptoms,
            agent_outputs=agent_outputs,
        )
    except Exception:
        record_ai_rca(provider_label, "error", time.perf_counter() - rca_started)
        raise
