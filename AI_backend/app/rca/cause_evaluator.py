from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from app.rca.models import (
    EvidenceAttribution,
    EvidenceItem,
    EvidenceSource,
    EvidenceType,
    ValidationResult,
    evaluate_proactive_ai_overload,
    is_traffic_overload_signal,
)
from app.schemas.kubernetes import KubernetesAnalysisResult, KubernetesData
from app.schemas.prediction import PredictionResponse
from app.schemas.rca import RelatedRiskItem, RCARequest


@dataclass
class CauseEvaluationResult:
    """Evaluation result for candidate root cause.
    
    NOTE ON CONFIDENCE SCORES:
    Confidence scores (e.g., 0.95, 0.88, 0.80, 0.78, 0.75, 0.30) are heuristic operational scores
    calibrated to SRE policy thresholds (CONFIRMED vs PROBABLE vs INSUFFICIENT_EVIDENCE).
    They represent uncalibrated heuristic scores, not true Bayesian/frequentist probabilities.
    0.30 is the conventional baseline score for UNKNOWN / unverified states.
    """

    cause_code: str
    cause_label: str
    cause_label_vi: str
    evidence_status: str  # CONFIRMED, PROBABLE, INSUFFICIENT_EVIDENCE, CONFLICTING_EVIDENCE
    confidence: float
    evidence_for: list[str] = field(default_factory=list)
    evidence_against: list[str] = field(default_factory=list)
    missing_evidence: list[str] = field(default_factory=list)
    related_risks: list[RelatedRiskItem] = field(default_factory=list)
    symptoms: list[str] = field(default_factory=list)
    explanation: str = ""
    proactive_ai_overload: bool = False


class CauseEvaluator:
    """Evaluates candidate root causes based strictly on validated EvidenceItems, eliminating arbitrary scoring."""

    CAUSE_LABELS = {
        "memory_exhaustion": "Container memory exhausted",
        "storage_exhaustion": "Storage capacity exhausted",
        "cpu_saturation": "CPU saturation",
        "traffic_overload": "Traffic overload",
        "unstable_pod": "Unstable application pod",
        "deployment_failure": "Deployment failure",
        "dependency_failure": "Upstream dependency failure",
        "application_failure": "Application errors",
        "service_degradation": "Service performance degradation",
        "insufficient_replicas": "Insufficient available replicas",
        "scheduling_failure": "Kubernetes scheduling failure",
        "underutilized": "Workload underutilized (scale down opportunity)",
        "probe_configuration_error": "Probe configuration error",
        "network_degradation": "Network degradation",
        "database_cache_utilization": "Database cache allocation (WiredTiger/Buffer Pool)",
        "unknown": "UNKNOWN",
    }

    CAUSE_LABELS_VI = {
        "memory_exhaustion": "Cạn kiệt bộ nhớ container (OOM)",
        "storage_exhaustion": "Cạn kiệt dung lượng lưu trữ",
        "cpu_saturation": "Bão hòa tài nguyên CPU",
        "traffic_overload": "Quá tải lưu lượng truy cập",
        "unstable_pod": "Pod ứng dụng bất ổn định / CrashLoop",
        "deployment_failure": "Lỗi triển khai phiên bản mới",
        "dependency_failure": "Lỗi dịch vụ phụ thuộc thượng nguồn",
        "application_failure": "Lỗi ứng dụng nội bộ (HTTP 5xx)",
        "service_degradation": "Suy giảm hiệu năng dịch vụ",
        "insufficient_replicas": "Không đủ số lượng Pod replica",
        "scheduling_failure": "Lỗi lập lịch điều phối Kubernetes",
        "underutilized": "Tài nguyên dư thừa (Có thể thu hẹp quy mô)",
        "probe_configuration_error": "Lỗi cấu hình kiểm tra probe",
        "network_degradation": "Suy giảm kết nối mạng",
        "database_cache_utilization": "Bộ nhớ đệm dữ liệu CSDL (WiredTiger Cache)",
        "unknown": "CHƯA XÁC ĐỊNH",
    }

    def evaluate(
        self,
        validation_result: ValidationResult,
        prediction: PredictionResponse | None = None,
        kubernetes_analysis: KubernetesAnalysisResult | None = None,
        kubernetes_raw: KubernetesData | None = None,
        payload: RCARequest | None = None,
    ) -> CauseEvaluationResult:
        valid_evs = validation_result.valid_evidences
        ev_types = {e.evidence_type for e in valid_evs}

        # Build related_risks strictly from GRU prediction (Prediction != Ground Truth)
        related_risks: list[RelatedRiskItem] = []
        if prediction and prediction.detected_risks:
            for r in prediction.detected_risks:
                related_risks.append(RelatedRiskItem(
                    risk_type=r.risk_type,
                    confidence=r.confidence,
                    description=f"Mô hình học sâu AI cảnh báo nguy cơ {r.risk_type} ({r.confidence:.1%})",
                ))

        # Collect observed symptoms (Probe Timeout, Probe Failures, etc.)
        symptoms: list[str] = [
            e.description for e in valid_evs
            if e.evidence_type in {
                EvidenceType.PROBE_TIMEOUT,
                EvidenceType.LIVENESS_PROBE_FAILED,
                EvidenceType.READINESS_PROBE_FAILED,
            } or e.metadata.get("is_symptom")
        ]

        # Check for conflicting evidence (genuine conflicting telemetry only)
        if validation_result.conflicting_evidences:
            conflict_descriptions = [c[2] for c in validation_result.conflicting_evidences]
            return CauseEvaluationResult(
                cause_code="unknown",
                cause_label=self.CAUSE_LABELS["unknown"],
                cause_label_vi=self.CAUSE_LABELS_VI["unknown"],
                evidence_status="CONFLICTING_EVIDENCE",
                confidence=0.30,
                evidence_for=[c[0].description for c in validation_result.conflicting_evidences],
                evidence_against=conflict_descriptions,
                missing_evidence=["Cần đối chiếu lại dữ liệu viễn trắc và nhật ký do có mâu thuẫn giữa các nguồn"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Hệ thống phát hiện các bằng chứng mâu thuẫn trực tiếp giữa các nguồn viễn trắc thực tế; tạm dừng kết luận tự động.",
            )

        # ----------------------------------------------------
        # 1. EVALUATE: MEMORY_EXHAUSTION
        # ----------------------------------------------------
        has_oom_killed = EvidenceType.OOM_KILLED in ev_types
        has_high_ram = EvidenceType.HIGH_RAM_USAGE in ev_types
        has_ram_trend = EvidenceType.RAM_STEEP_INCREASE in ev_types
        has_node_mem_press = EvidenceType.NODE_MEMORY_PRESSURE in ev_types
        has_oom_log = EvidenceType.LOG_OOM_PATTERN in ev_types
        has_normal_ram = EvidenceType.NORMAL_RAM_USAGE in ev_types
        has_exit_137_non_oom = EvidenceType.EXIT_CODE_137_NON_OOM in ev_types

        if has_oom_killed:
            oom_evs = [e.description for e in valid_evs if e.evidence_type == EvidenceType.OOM_KILLED]
            return CauseEvaluationResult(
                cause_code="memory_exhaustion",
                cause_label=self.CAUSE_LABELS["memory_exhaustion"],
                cause_label_vi=self.CAUSE_LABELS_VI["memory_exhaustion"],
                evidence_status="CONFIRMED",
                confidence=0.95,
                evidence_for=oom_evs,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Bằng chứng xác thực trực tiếp: Container bị Linux Kernel OOM-Killer tiêu diệt (OOMKilled).",
            )

        # ----------------------------------------------------
        # 1.1 EVALUATE: DATABASE_CACHE_UTILIZATION (BENIGN WIREDTIGER / BUFFER POOL)
        # Check BEFORE heuristic RAM trend so heavy DB write/read cache growth without OOM/pressure/restarts
        # does not falsely trigger RESTART_POD on databases (e.g., MongoDB WiredTiger cache).
        # ----------------------------------------------------
        target_service = (payload.service_id if payload else "") or ""
        target_pod_name = getattr(kubernetes_raw, "pod_name", None) or getattr(kubernetes_raw, "workload_name", None) or ""
        if not target_pod_name and kubernetes_raw and getattr(kubernetes_raw, "all_pods", None):
            if len(kubernetes_raw.all_pods) > 0 and getattr(kubernetes_raw.all_pods[0], "pod_name", None):
                target_pod_name = kubernetes_raw.all_pods[0].pod_name or ""
        db_engine_regex = r"(mongo|redis|postgres|mysql|mariadb|elasticsearch|etcd|cassandra|clickhouse|neo4j|couchdb|scylladb)"
        is_init_job = target_service.lower().endswith("-init") or "-rs-init" in target_pod_name.lower()
        is_database_service = (not is_init_job) and bool(
            re.search(db_engine_regex, target_service, re.IGNORECASE)
            or re.search(db_engine_regex, target_pod_name, re.IGNORECASE)
        )
        db_restart_count = getattr(kubernetes_raw, "restart_count", 0) or 0
        has_crashloop_ev = EvidenceType.CRASH_LOOP_BACKOFF in ev_types
        has_probe_fail_ev = (
            EvidenceType.LIVENESS_PROBE_FAILED in ev_types
            or EvidenceType.READINESS_PROBE_FAILED in ev_types
        )
        pod_status_raw = getattr(kubernetes_raw, "pod_status", None)
        is_db_pod_unhealthy = bool(pod_status_raw and pod_status_raw not in ("Running", "Succeeded"))
        seq_points = (
            getattr(payload, "metric_sequence", None)
            or getattr(payload, "sequence", None)
            or []
        ) if payload else []
        if len(seq_points) >= 2:
            seq_restarts = [getattr(pt, "pod_restart_count", 0) or 0 for pt in seq_points]
            has_recent_db_restart = max(seq_restarts) > min(seq_restarts)
        else:
            has_recent_db_restart = db_restart_count > 0

        cur_ram_pct = (
            float(payload.metrics.ram or 0.0)
            if (payload and payload.metrics and payload.metrics.ram is not None)
            else 0.0
        )
        has_db_oom_risk = bool(
            prediction
            and any(
                r.risk_type == "OOM" and r.confidence >= 0.45
                for r in (prediction.detected_risks or [])
            )
        )
        # Recognize benign DB cache allocation at >=85% (Rule 3 parity) or >=80% with OOM alert / sustained >=83% tail.
        has_db_cache_ram = (
            has_high_ram
            or cur_ram_pct >= 85.0
            or (
                cur_ram_pct >= 80.0
                and (
                    has_db_oom_risk
                    or any((getattr(pt, "ram", 0) or 0) >= 83.0 for pt in seq_points[-4:])
                )
            )
        )

        if (
            is_database_service
            and has_db_cache_ram
            and not has_oom_log
            and not has_node_mem_press
            and not has_recent_db_restart
            and not is_db_pod_unhealthy
            and not has_crashloop_ev
            and not has_probe_fail_ev
        ):
            cache_name = "WiredTiger Cache (MongoDB)" if "mongo" in target_service.lower() else "Database Buffer Cache"
            ram_pct_str = f"~{payload.metrics.ram:.1f}%" if (payload and payload.metrics and payload.metrics.ram) else "cao"
            for_items = [
                f"Mức sử dụng RAM {ram_pct_str} là cơ chế cấp phát bộ nhớ đệm tự nhiên ({cache_name})",
                "Không ghi nhận sự kiện sập OOMKilled, không có lỗi nhật ký bộ nhớ, không có Node MemoryPressure và Restart = 0",
            ]
            if has_ram_trend:
                for_items.append("Xu hướng RAM tăng theo lưu lượng ghi/đọc là mở rộng vùng đệm bình thường của CSDL")
            return CauseEvaluationResult(
                cause_code="database_cache_utilization",
                cause_label=self.CAUSE_LABELS["database_cache_utilization"],
                cause_label_vi=self.CAUSE_LABELS_VI["database_cache_utilization"],
                evidence_status="CONFIRMED",
                confidence=0.92,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=f"Tiến trình cơ sở dữ liệu ({target_service or 'CSDL'}) tự động cấp phát và duy trì vùng đệm {cache_name} theo lưu lượng để tối ưu hóa tốc độ đọc ghi đĩa. Không phát hiện dấu hiệu OOM hay crash.",
            )

        high_ram_seq_count = sum(1 for pt in seq_points if (getattr(pt, "ram", 0) or 0) >= 88.0)
        has_gru_oom_risk = bool(
            prediction
            and any(
                r.risk_type == "OOM" and r.confidence >= 0.5875
                for r in (prediction.detected_risks or [])
            )
        )
        has_sustained_high_ram = (not is_database_service) and (
            high_ram_seq_count >= 3 or (has_gru_oom_risk and len(seq_points) == 0)
        )

        oom_restart_cnt = getattr(kubernetes_raw, "restart_count", 0) or 0
        has_oom_signal_below_85 = (
            has_oom_log
            and not is_database_service
            and (
                oom_restart_cnt >= 1
                or (payload and payload.metrics and (payload.metrics.ram or 0) >= 65.0)
            )
        )
        if (has_high_ram and (has_ram_trend or has_oom_log or has_node_mem_press or has_sustained_high_ram)) or has_oom_signal_below_85:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type in {EvidenceType.HIGH_RAM_USAGE, EvidenceType.RAM_STEEP_INCREASE, EvidenceType.LOG_OOM_PATTERN, EvidenceType.NODE_MEMORY_PRESSURE}
            ]
            if has_sustained_high_ram and not (has_ram_trend or has_oom_log or has_node_mem_press):
                cur_ram = payload.metrics.ram if (payload and payload.metrics) else 90.0
                if seq_points:
                    for_items.append(
                        f"RAM duy trì liên tục ở ngưỡng nguy hiểm ({high_ram_seq_count}/{len(seq_points)} mẫu >= 88%, hiện tại {cur_ram:.1f}%)"
                    )
                else:
                    for_items.append(
                        f"RAM ở ngưỡng nguy hiểm ({cur_ram:.1f}%) trùng khớp cảnh báo AI OOM"
                    )
            return CauseEvaluationResult(
                cause_code="memory_exhaustion",
                cause_label=self.CAUSE_LABELS["memory_exhaustion"],
                cause_label_vi=self.CAUSE_LABELS_VI["memory_exhaustion"],
                evidence_status="PROBABLE",
                confidence=0.75,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa ghi nhận sự kiện OOMKilled trực tiếp từ Kubelet"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=(
                    "Mức sử dụng RAM duy trì bão hòa liên tục ở ngưỡng nguy hiểm (>= 90%), có nguy cơ cạn kiệt bộ nhớ (OOM)."
                    if has_sustained_high_ram and not (has_ram_trend or has_oom_log or has_node_mem_press)
                    else "Mức sử dụng RAM bão hòa ở ngưỡng nguy hiểm kèm xu hướng tăng dốc hoặc nhật ký cảnh báo bộ nhớ."
                ),
            )

        # ----------------------------------------------------
        # 2. EVALUATE: DEPLOYMENT_FAILURE
        # ----------------------------------------------------
        has_image_pull = EvidenceType.IMAGE_PULL_BACKOFF in ev_types
        has_failed_sched = EvidenceType.FAILED_SCHEDULING in ev_types

        if has_image_pull:
            for_items = [e.description for e in valid_evs if e.evidence_type == EvidenceType.IMAGE_PULL_BACKOFF]
            return CauseEvaluationResult(
                cause_code="deployment_failure",
                cause_label=self.CAUSE_LABELS["deployment_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["deployment_failure"],
                evidence_status="CONFIRMED",
                confidence=0.92,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa có nhật ký chi tiết từ Image Registry để xác định lỗi mạng hay xác thực"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Xác nhận lỗi kéo container image (ImagePullBackOff); không võ đoán nguyên nhân Registry nếu chưa có logs.",
            )

        if has_failed_sched:
            for_items = [e.description for e in valid_evs if e.evidence_type == EvidenceType.FAILED_SCHEDULING]
            return CauseEvaluationResult(
                cause_code="scheduling_failure",
                cause_label=self.CAUSE_LABELS["scheduling_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["scheduling_failure"],
                evidence_status="CONFIRMED",
                confidence=0.92,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Kubernetes Scheduler không thể xếp lịch cho Pod (FailedScheduling) do không đủ tài nguyên khả dụng hoặc ràng buộc Node trên cụm.",
            )

        has_deploy_event = any(
            "deploy fail" in e.description.lower()
            or "rollout fail" in e.description.lower()
            or "deployment fail" in e.description.lower()
            or "deploy" in e.description.lower()
            for e in valid_evs
        )
        has_version_change = bool(
            kubernetes_raw
            and kubernetes_raw.deployment
            and kubernetes_raw.deployment.version
            and kubernetes_raw.deployment.previous_version
            and kubernetes_raw.deployment.version != kubernetes_raw.deployment.previous_version
        )
        has_5xx_regression = bool(
            has_version_change
            and (
                EvidenceType.HIGH_HTTP_5XX_RATE in ev_types
                or (payload and payload.metrics and (payload.metrics.http_5xx_rate or 0.0) >= 5.0)
            )
        )
        if has_5xx_regression:
            dep_ver = kubernetes_raw.deployment.version
            prev_ver = kubernetes_raw.deployment.previous_version
            rate_5xx = payload.metrics.http_5xx_rate if (payload and payload.metrics) else 100.0
            for_items = [
                f"Phát hiện lỗi hồi quy HTTP 5xx ({rate_5xx:.1f}%) ngay trên bản triển khai mới '{dep_ver}' (phiên bản ổn định trước đó: '{prev_ver}')",
                *[e.description for e in valid_evs if e.evidence_type == EvidenceType.HIGH_HTTP_5XX_RATE],
            ]
            return CauseEvaluationResult(
                cause_code="deployment_failure",
                cause_label=self.CAUSE_LABELS["deployment_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["deployment_failure"],
                evidence_status="CONFIRMED",
                confidence=0.95,
                evidence_for=for_items[:5],
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=f"Bản phát hành mới '{dep_ver}' gây lỗi hồi quy nghiệp vụ (HTTP 5xx = {rate_5xx:.1f}%). Cần hoàn nguyên (ROLLBACK_DEPLOYMENT) về bản ổn định '{prev_ver}'.",
            )

        has_degraded_rollout = bool(
            has_version_change
            and kubernetes_raw.deployment.available_replicas is not None
            and kubernetes_raw.deployment.desired_replicas is not None
            and kubernetes_raw.deployment.available_replicas < kubernetes_raw.deployment.desired_replicas
        )

        if (has_deploy_event and has_degraded_rollout) or (has_degraded_rollout and getattr(kubernetes_raw, "restart_count", 0) > 0):
            for_items = [
                e.description for e in valid_evs
                if "deploy" in e.description.lower() or "rollout" in e.description.lower()
            ]
            if not for_items:
                for_items = ["Failures appeared alongside a deployment/rollout event"]
            return CauseEvaluationResult(
                cause_code="deployment_failure",
                cause_label=self.CAUSE_LABELS["deployment_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["deployment_failure"],
                evidence_status="PROBABLE",
                confidence=0.725,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa có nhật ký chi tiết từ container startup logs"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Sự cố phát sinh ngay sau đợt cập nhật phiên bản mới kèm số replica sẵn sàng suy giảm.",
            )

        # ----------------------------------------------------
        # 3. EVALUATE: STORAGE_EXHAUSTION
        # ----------------------------------------------------
        has_disk_full_log = EvidenceType.LOG_DISK_FULL in ev_types
        has_disk_capacity = EvidenceType.STORAGE_CAPACITY_EXHAUSTED in ev_types
        has_node_disk = EvidenceType.NODE_DISK_PRESSURE in ev_types

        if has_disk_full_log:
            for_items = [e.description for e in valid_evs if e.evidence_type == EvidenceType.LOG_DISK_FULL]
            return CauseEvaluationResult(
                cause_code="storage_exhaustion",
                cause_label=self.CAUSE_LABELS["storage_exhaustion"],
                cause_label_vi=self.CAUSE_LABELS_VI["storage_exhaustion"],
                evidence_status="CONFIRMED",
                confidence=0.95,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Nhật ký hệ thống xác nhận lỗi cạn kiệt ổ đĩa (No space left on device).",
            )
        if has_disk_capacity or has_node_disk:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type in {EvidenceType.STORAGE_CAPACITY_EXHAUSTED, EvidenceType.NODE_DISK_PRESSURE}
            ]
            return CauseEvaluationResult(
                cause_code="storage_exhaustion",
                cause_label=self.CAUSE_LABELS["storage_exhaustion"],
                cause_label_vi=self.CAUSE_LABELS_VI["storage_exhaustion"],
                evidence_status="PROBABLE",
                confidence=0.88,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa ghi nhận lỗi I/O ghi đĩa thất bại trong logs"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Dung lượng ổ đĩa lưu trữ chạm ngưỡng cảnh báo nghiêm trọng (>= 85%).",
            )

        # ----------------------------------------------------
        # 3b. EVALUATE: DEPENDENCY_FAILURE (DEF-04 & Strict Gating)
        # ----------------------------------------------------
        probe_event_types = {
            EvidenceType.LIVENESS_PROBE_FAILED,
            EvidenceType.READINESS_PROBE_FAILED,
            EvidenceType.PROBE_TIMEOUT,
        }
        dep_evs = getattr(validation_result, "dependency_evidences", []) or []
        dep_types = {e.evidence_type for e in dep_evs}
        has_dep_conn_log = (
            EvidenceType.LOG_CONNECTION_FAILURE in ev_types
            or EvidenceType.LOG_CONNECTION_FAILURE in dep_types
            or any(
                e.evidence_type not in probe_event_types
                and (
                    "getaddrinfo" in e.description.lower()
                    or "not ready yet" in e.description.lower()
                    or "connection refused" in e.description.lower()
                    or "econnrefused" in e.description.lower()
                    or "enotfound" in e.description.lower()
                )
                for e in [*valid_evs, *dep_evs]
            )
        )
        has_real_dep_fault = any(
            e.evidence_type in {
                EvidenceType.CRASH_LOOP_BACKOFF,
                EvidenceType.POD_RESTART_COUNT_HIGH,
                EvidenceType.LOG_CRASH_PANIC,
                EvidenceType.LOG_OOM_PATTERN,
                EvidenceType.OOM_KILLED,
            }
            for e in dep_evs
        )
        has_dep_unhealthy = has_real_dep_fault or any(
            e.attribution_status == EvidenceAttribution.DEPENDENCY for e in dep_evs
        )

        has_5xx = EvidenceType.HIGH_HTTP_5XX_RATE in ev_types or bool(
            payload and payload.metrics and (payload.metrics.http_5xx_rate or 0.0) >= 1.0
        )
        has_high_latency = EvidenceType.HIGH_LATENCY in ev_types or bool(
            payload and payload.metrics and (payload.metrics.latency or 0.0) >= 250.0
        )
        is_scale_down_flow = str(getattr(payload, "risk_type", "") or "").upper() == "SCALE_DOWN_CANDIDATE"
        has_target_pod_fault = bool(
            (symptoms and not is_scale_down_flow)
            or any(
                e.evidence_type in {
                    EvidenceType.CRASH_LOOP_BACKOFF,
                    EvidenceType.POD_RESTART_COUNT_HIGH,
                    EvidenceType.IMAGE_PULL_BACKOFF,
                    EvidenceType.FAILED_SCHEDULING,
                }
                for e in valid_evs
            )
        )
        conn_log_items = [
            e for e in [*valid_evs, *dep_evs]
            if e.evidence_type == EvidenceType.LOG_CONNECTION_FAILURE
        ]
        stale_dep_cutoff_sec = float(os.getenv("DEPENDENCY_LOG_STALE_SECONDS", "300"))
        now_utc = datetime.now(timezone.utc)
        parsed_conn_dts: list[datetime] = []
        for ce in conn_log_items:
            raw_ts = getattr(ce, "timestamp", None)
            if isinstance(raw_ts, str) and raw_ts.strip():
                try:
                    dt = datetime.fromisoformat(raw_ts.strip().replace("Z", "+00:00"))
                    parsed_conn_dts.append(dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc))
                except ValueError:
                    pass
        all_conn_logs_stale = bool(
            conn_log_items
            and len(parsed_conn_dts) == len(conn_log_items)
            and all((now_utc - dt).total_seconds() > stale_dep_cutoff_sec for dt in parsed_conn_dts)
        )
        ignore_stale_dep_noise = (
            has_dep_conn_log
            and not has_real_dep_fault
            and not has_5xx
            and not has_high_latency
            and not has_target_pod_fault
            and (is_scale_down_flow or all_conn_logs_stale)
        )

        if not ignore_stale_dep_noise and (has_dep_conn_log or (dep_evs and (has_5xx or has_high_latency))):
            conn_logs = [
                e.description for e in [*valid_evs, *dep_evs]
                if e.evidence_type == EvidenceType.LOG_CONNECTION_FAILURE
                or (
                    e.evidence_type not in probe_event_types
                    and any(k in e.description.lower() for k in ["connection", "not ready", "enotfound", "econnrefused", "refused", "timeout"])
                )
            ]
            dep_errors = [
                e.description for e in dep_evs
                if e.attribution_status == EvidenceAttribution.DEPENDENCY
                and e.evidence_type != EvidenceType.LOG_CONNECTION_FAILURE
            ]
            all_dep_for = list(dict.fromkeys([*conn_logs, *dep_errors]))

            target_symptoms = [
                e.description for e in valid_evs
                if e.evidence_type in {EvidenceType.HIGH_HTTP_5XX_RATE, EvidenceType.HIGH_LATENCY}
            ]
            combined_symptoms = list(dict.fromkeys([*symptoms, *target_symptoms]))

            # Gating: CONFIRMED requires both app connection failure logs AND verified dependency unhealthiness/errors
            is_fully_confirmed = bool(conn_logs and dep_errors)
            status = "CONFIRMED" if is_fully_confirmed else "PROBABLE"
            confidence = 0.90 if is_fully_confirmed else 0.74
            missing = [] if is_fully_confirmed else ["Cần đối chiếu thêm trạng thái sẵn sàng (Ready) của Service/Endpoint phụ thuộc và kiểm tra DNS"]

            return CauseEvaluationResult(
                cause_code="dependency_failure",
                cause_label=self.CAUSE_LABELS["dependency_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["dependency_failure"],
                evidence_status=status,
                confidence=confidence,
                evidence_for=all_dep_for or ["Ghi nhận lỗi kết nối phụ thuộc thượng nguồn"],
                evidence_against=[],
                missing_evidence=missing,
                related_risks=related_risks,
                symptoms=combined_symptoms,
                explanation=(
                    "Dịch vụ phụ thuộc thượng nguồn (Database/Upstream Service) gặp sự cố khiến "
                    "ứng dụng mục tiêu phát sinh lỗi kết nối và suy giảm phản hồi (HTTP 5xx / Latency)."
                ),
            )

        # ----------------------------------------------------
        # 4. EVALUATE: APPLICATION_FAILURE / POD UNSTABILITY
        # ----------------------------------------------------
        has_crash_log = EvidenceType.LOG_CRASH_PANIC in ev_types
        has_5xx = EvidenceType.HIGH_HTTP_5XX_RATE in ev_types
        has_crashloop = EvidenceType.CRASH_LOOP_BACKOFF in ev_types
        has_probe_failed = (
            EvidenceType.LIVENESS_PROBE_FAILED in ev_types
            or EvidenceType.READINESS_PROBE_FAILED in ev_types
            or EvidenceType.PROBE_TIMEOUT in ev_types
        )
        has_restarts = EvidenceType.POD_RESTART_COUNT_HIGH in ev_types
        restart_count = getattr(kubernetes_raw, "restart_count", 0)

        if has_crash_log and has_5xx and not has_crashloop and restart_count < 3:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type in {EvidenceType.LOG_CRASH_PANIC, EvidenceType.HIGH_HTTP_5XX_RATE}
            ]
            return CauseEvaluationResult(
                cause_code="application_failure",
                cause_label=self.CAUSE_LABELS["application_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["application_failure"],
                evidence_status="CONFIRMED",
                confidence=0.88,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Ứng dụng gặp sự cố sập nội bộ nghiêm trọng (Panic/Fatal Crash) kèm tỷ lệ lỗi HTTP 5xx cao.",
            )

        has_tight_probe_cfg = EvidenceType.PROBE_CONFIG_TIGHT in ev_types
        has_healthy_probe_target = bool(
            payload
            and payload.health_check
            and str(getattr(payload.health_check, "status", "") or "").strip().lower() in {"up", "ok", "healthy", "true"}
        )
        metrics_ok_for_probe = (
            payload is None
            or payload.metrics is None
            or (
                payload.metrics.cpu < 80.0
                and payload.metrics.ram < 85.0
                and payload.metrics.http_5xx_rate < 5.0
            )
        )
        probe_restart_cnt = getattr(kubernetes_raw, "restart_count", 0) or 0
        has_probe_conn_refused = any(
            "connection refused" in str(e.description or "").lower()
            or "connection refused" in str((e.value or "") if isinstance(e.value, str) else "").lower()
            or "connection refused" in str(e.value.get("raw", "") if isinstance(e.value, dict) else "").lower()
            for e in valid_evs
            if e.evidence_type in {
                EvidenceType.LIVENESS_PROBE_FAILED,
                EvidenceType.READINESS_PROBE_FAILED,
                EvidenceType.PROBE_TIMEOUT,
            }
        )
        has_slow_tight_probe = bool(
            has_tight_probe_cfg
            and metrics_ok_for_probe
            and payload
            and payload.metrics
            and (payload.metrics.latency or 0.0) >= 1000.0
        )
        has_insufficient_replicas_ev = EvidenceType.INSUFFICIENT_REPLICAS in ev_types
        has_http_readiness_503 = any(
            e.evidence_type == EvidenceType.READINESS_PROBE_FAILED
            and ("503" in str(e.description or "") or "statuscode:" in str(e.description or "").lower())
            for e in valid_evs
        )
        traffic_req_threshold = float(os.getenv("TRAFFIC_OVERLOAD_REQ_RATE", "900.0"))
        overload_cpu = float(getattr(getattr(payload, "metrics", None), "cpu", 0.0) or 0.0) if payload else 0.0
        overload_lat = float(getattr(getattr(payload, "metrics", None), "latency", 0.0) or 0.0) if payload else 0.0
        overload_rps = float(getattr(getattr(payload, "metrics", None), "request_rate", 0.0) or 0.0) if payload else 0.0
        overload_5xx = float(getattr(getattr(payload, "metrics", None), "http_5xx_rate", 0.0) or 0.0) if payload else 0.0
        overload_rep = (
            getattr(kubernetes_raw, "desired_replicas", None)
            or (getattr(getattr(kubernetes_raw, "deployment", None), "desired_replicas", None) if kubernetes_raw else None)
            or (getattr(getattr(payload, "metrics", None), "replica_count", None) if payload else None)
            or len(getattr(kubernetes_raw, "all_pods", None) or [])
            or 1
        )
        has_active_load_pressure = (
            is_traffic_overload_signal(
                overload_rps,
                overload_cpu,
                overload_lat,
                traffic_req_threshold,
                http_5xx_rate=overload_5xx,
            )
            or (overload_cpu >= 38.0 and overload_lat >= 250.0)
            or overload_lat >= 450.0
        )

        probe_healthy_fallback = bool(
            has_healthy_probe_target
            and probe_restart_cnt == 0
            and not has_probe_conn_refused
            and not has_insufficient_replicas_ev
            and not has_http_readiness_503
            and not has_active_load_pressure
        )
        if (
            ((has_probe_failed and (has_tight_probe_cfg or probe_healthy_fallback)) or has_slow_tight_probe)
            and (has_tight_probe_cfg or not has_crashloop)
            and not has_crash_log
            and not has_oom_killed
            and not has_oom_log
            and metrics_ok_for_probe
        ):
            probe_for = [
                e.description for e in valid_evs
                if e.evidence_type in {
                    EvidenceType.PROBE_CONFIG_TIGHT,
                    EvidenceType.LIVENESS_PROBE_FAILED,
                    EvidenceType.READINESS_PROBE_FAILED,
                    EvidenceType.PROBE_TIMEOUT,
                }
            ]
            if has_healthy_probe_target:
                probe_for.append("Endpoint kiểm tra sức khỏe (/health) vẫn phản hồi UP/200 trong khi CPU/RAM/5xx đều bình thường")
            return CauseEvaluationResult(
                cause_code="probe_configuration_error",
                cause_label=self.CAUSE_LABELS["probe_configuration_error"],
                cause_label_vi=self.CAUSE_LABELS_VI["probe_configuration_error"],
                evidence_status="CONFIRMED" if has_tight_probe_cfg else "PROBABLE",
                confidence=0.90 if has_tight_probe_cfg else 0.80,
                evidence_for=list(dict.fromkeys(probe_for)),
                evidence_against=[],
                missing_evidence=[] if has_tight_probe_cfg else ["Chưa lấy được spec timeoutSeconds/initialDelaySeconds chi tiết của YAML Probe"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=(
                    "Cấu hình ngưỡng Readiness/Liveness Probe quá chặt hoặc lệch so với thời gian đáp ứng thực tế trong khi tài nguyên và ứng dụng vẫn khỏe; "
                    "không tự restart Pod mà cần điều chỉnh lại cấu hình Probe trong Deployment YAML."
                ),
            )

        # Diagnosed as unstable_pod ONLY when there is actual structural instability:
        # e.g., CrashLoopBackOff, high restart count (>= 3), restart >= 1 with probe failure,
        # or non-zero/non-137 container crash termination (exitCode=1 / Error).
        has_crash_termination = any(
            e.evidence_type == EvidenceType.POD_RESTART_COUNT_HIGH
            and isinstance(e.value, dict)
            and e.value.get("exit_code") not in (None, 0, 137)
            for e in valid_evs
        )
        has_structural_instability = (
            has_crashloop
            or (has_restarts and restart_count >= 3)
            or (has_probe_failed and restart_count >= 1)
            or has_crash_termination
        )
        is_overload_induced_probe_restart = bool(
            not has_crashloop
            and not has_crash_log
            and restart_count < 3
            and overload_5xx < 5.0
            and int(overload_rep) < 5
            and has_active_load_pressure
        )
        if has_structural_instability and not is_overload_induced_probe_restart:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type in {
                    EvidenceType.LIVENESS_PROBE_FAILED,
                    EvidenceType.READINESS_PROBE_FAILED,
                    EvidenceType.POD_RESTART_COUNT_HIGH,
                    EvidenceType.CRASH_LOOP_BACKOFF,
                }
            ]
            conf = 0.85 if (has_probe_failed and has_restarts) else (0.80 if restart_count >= 2 else 0.775)
            return CauseEvaluationResult(
                cause_code="unstable_pod",
                cause_label=self.CAUSE_LABELS["unstable_pod"],
                cause_label_vi=self.CAUSE_LABELS_VI["unstable_pod"],
                evidence_status="PROBABLE",
                confidence=conf,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Pod ứng dụng ở trạng thái bất ổn định nghiêm trọng (khởi động lại nhiều lần hoặc rơi vào CrashLoopBackOff).",
            )

        # ----------------------------------------------------
        # 4.5 EVALUATE: SECURITY IP FLOOD & NETWORK_DEGRADATION (before generic HTTP 5xx fallback)
        # ----------------------------------------------------
        has_security_flood = bool(
            payload
            and getattr(payload, "security", None) is not None
            and getattr(payload, "security_policy", None) is not None
            and payload.security.supports_temporary_ip_block(
                payload.security_policy.request_threshold,
                payload.security_policy.failed_auth_threshold,
            )
        )
        if has_security_flood and payload and payload.security:
            sec = payload.security
            return CauseEvaluationResult(
                cause_code="network_degradation",
                cause_label=self.CAUSE_LABELS["network_degradation"],
                cause_label_vi=self.CAUSE_LABELS_VI["network_degradation"],
                evidence_status="CONFIRMED",
                confidence=0.90,
                evidence_for=[
                    f"Phát hiện lưu lượng tấn công / brute-force từ IP {sec.source_ip} "
                    f"(failed_auth={sec.failed_auth_count or 0}, rate={sec.request_rate or 0:.1f} req/s)"
                ],
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=(
                    f"Phát hiện tấn công IP flood / brute-force từ nguồn {sec.source_ip}; "
                    "cần áp dụng NetworkPolicy chặn IP tạm thời (TEMPORARY_IP_BLOCK)."
                ),
            )

        has_node_net_unavail = EvidenceType.NODE_NETWORK_UNAVAILABLE in ev_types
        has_net_signal = EvidenceType.NETWORK_DEGRADATION_SIGNAL in ev_types
        if has_node_net_unavail or has_net_signal:
            net_for = [
                e.description for e in valid_evs
                if e.evidence_type in {
                    EvidenceType.NODE_NETWORK_UNAVAILABLE,
                    EvidenceType.NETWORK_DEGRADATION_SIGNAL,
                    EvidenceType.HIGH_LATENCY,
                }
            ]
            return CauseEvaluationResult(
                cause_code="network_degradation",
                cause_label=self.CAUSE_LABELS["network_degradation"],
                cause_label_vi=self.CAUSE_LABELS_VI["network_degradation"],
                evidence_status="CONFIRMED" if has_node_net_unavail else "PROBABLE",
                confidence=0.92 if has_node_net_unavail else 0.80,
                evidence_for=list(dict.fromkeys(net_for)),
                evidence_against=[],
                missing_evidence=[] if has_node_net_unavail else ["Cần kiểm tra thêm log CNI / tình trạng kết nối liên-Node"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=(
                    "Phát hiện suy giảm kết nối mạng tầng cụm/Node Kubernetes (NetworkUnavailable hoặc lỗi CNI/mất gói), "
                    "khác với lỗi nội bộ ứng dụng hay đứt kết nối đơn lẻ tới DB."
                ),
            )

        is_idle_probe_blip = bool(
            not has_crash_log
            and not has_probe_failed
            and payload
            and payload.metrics
            and (payload.metrics.request_rate or 0.0) <= 1.0
            and (
                not kubernetes_raw
                or kubernetes_raw.desired_replicas is None
                or kubernetes_raw.available_replicas == kubernetes_raw.desired_replicas
            )
        )
        cpu_val = payload.metrics.cpu if (payload and payload.metrics) else None
        lat_val = float(getattr(payload.metrics, "latency", 0.0) or 0.0) if (payload and payload.metrics) else 0.0
        rps_val = float(getattr(payload.metrics, "request_rate", 0.0) or 0.0) if (payload and payload.metrics) else 0.0
        proactive_cpu_pred, proactive_traffic_pred, _ = evaluate_proactive_ai_overload(
            prediction=prediction,
            metrics=payload.metrics if payload else None,
            current_replicas=int(overload_rep),
        )
        has_cpu_overload_pred = bool(
            prediction
            and prediction.detected_risks
            and any(
                r.risk_type == "CPU_OVERLOAD" and (getattr(r, "confidence", 0) or 0) >= 0.70
                for r in prediction.detected_risks
            )
        )
        is_cpu_starvation_5xx = bool(
            not has_crash_log
            and (restart_count or 0) == 0
            and cpu_val is not None
            and cpu_val >= 85.0
            and (has_cpu_overload_pred or EvidenceType.HIGH_CPU_USAGE in ev_types or cpu_val >= 90.0)
        )
        if has_5xx and not is_idle_probe_blip and not is_cpu_starvation_5xx:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type == EvidenceType.HIGH_HTTP_5XX_RATE
            ]
            return CauseEvaluationResult(
                cause_code="application_failure",
                cause_label=self.CAUSE_LABELS["application_failure"],
                cause_label_vi=self.CAUSE_LABELS_VI["application_failure"],
                evidence_status="PROBABLE",
                confidence=0.75,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa ghi nhận stacktrace hoặc fatal crash panic trong application logs"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Tỷ lệ lỗi HTTP 5xx tăng cao bất thường; ứng dụng đang gặp lỗi nội bộ trong quá trình phục vụ request.",
            )

        # ----------------------------------------------------
        # 5. EVALUATE: CPU_SATURATION
        # ----------------------------------------------------
        has_high_latency = (
            EvidenceType.HIGH_LATENCY in ev_types
            or (payload and payload.metrics and payload.metrics.latency >= 250.0)
        )
        has_high_cpu = (
            (EvidenceType.HIGH_CPU_USAGE in ev_types)
            or proactive_cpu_pred
            or (has_cpu_overload_pred and cpu_val is not None and cpu_val >= 38.0)
            or (cpu_val is not None and cpu_val >= 38.0 and has_high_latency)
        )
        has_normal_cpu = EvidenceType.NORMAL_CPU_USAGE in ev_types and not has_high_cpu

        is_cpu_low = (has_normal_cpu and not has_cpu_overload_pred and not has_high_latency) or (cpu_val is not None and cpu_val < 35.0 and not has_cpu_overload_pred and not has_high_latency)

        if has_high_cpu and not is_cpu_low:
            for_items = [e.description for e in valid_evs if e.evidence_type == EvidenceType.HIGH_CPU_USAGE]
            is_early_proactive_cpu = bool(proactive_cpu_pred and not for_items and (cpu_val is None or cpu_val < 50.0))
            if not for_items and cpu_val is not None:
                if is_early_proactive_cpu:
                    for_items = [
                        f"Mô hình học sâu AI GRU dự báo sớm quá tải CPU (CPU_OVERLOAD >= 82%) kết hợp tải thực đang tăng "
                        f"(CPU {cpu_val:.1f}%, Latency {lat_val:.1f}ms, {rps_val:.1f} req/s trên {int(overload_rep)} Pod)"
                    ]
                else:
                    for_items = [f"Mức sử dụng CPU bão hòa ({cpu_val:.1f}%)" + (" kết hợp mô hình AI dự báo quá tải CPU" if has_cpu_overload_pred else "")]
            elif has_cpu_overload_pred:
                for_items.append("Mô hình học sâu AI GRU dự báo rủi ro bão hòa CPU (CPU_OVERLOAD)")
            if has_high_latency and payload and payload.metrics:
                for_items.append(f"Độ trễ xử lý dịch vụ tăng vọt ({payload.metrics.latency:.1f}ms > 250ms), gây nghẽn kết nối mạng")
            explanation_text = (
                "Mô hình AI dự báo sớm quá tải CPU kết hợp tín hiệu tải thực đang tăng; chủ động mở rộng bản sao trước khi CPU chạm ngưỡng bão hòa."
                if is_early_proactive_cpu
                else "Mức sử dụng CPU bão hòa kết hợp độ trễ mạng gia tăng; ứng dụng chạm ngưỡng năng lực phục vụ."
            )
            return CauseEvaluationResult(
                cause_code="cpu_saturation",
                cause_label=self.CAUSE_LABELS["cpu_saturation"],
                cause_label_vi=self.CAUSE_LABELS_VI["cpu_saturation"],
                evidence_status="PROBABLE",
                confidence=0.85,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Cần kiểm tra thêm số liệu CPU Throttling chi tiết"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=explanation_text,
                proactive_ai_overload=proactive_cpu_pred,
            )

        # ----------------------------------------------------
        # 6. EVALUATE: TRAFFIC_OVERLOAD
        # ----------------------------------------------------
        is_latency_dominated = bool(
            payload
            and payload.metrics
            and (payload.metrics.latency or 0.0) >= 1000.0
            and (payload.metrics.request_rate or 0.0) < (60.0 if proactive_traffic_pred else max(60.0, traffic_req_threshold * 1.5))
        )
        has_ai_traffic_risk = bool(
            prediction
            and prediction.detected_risks
            and any(
                r.risk_type == "TRAFFIC_OVERLOAD" and (getattr(r, "confidence", 0) or 0) >= 0.70
                for r in prediction.detected_risks
            )
        )
        has_ai_traffic_with_load = bool(
            proactive_traffic_pred
            or (
                has_ai_traffic_risk
                and payload is not None
                and payload.metrics is not None
                and (payload.metrics.request_rate or 0.0) >= 60.0
                and (
                    (payload.metrics.cpu or 0.0) >= 50.0
                    or (payload.metrics.latency or 0.0) >= 150.0
                    or (payload.metrics.http_5xx_rate or 0.0) > 1.0
                )
            )
        )
        has_high_req_rate = (
            EvidenceType.HIGH_REQUEST_RATE in ev_types
            or has_ai_traffic_with_load
            or (
                payload is not None
                and payload.metrics is not None
                and is_traffic_overload_signal(
                    payload.metrics.request_rate,
                    payload.metrics.cpu,
                    payload.metrics.latency,
                    traffic_req_threshold,
                    http_5xx_rate=payload.metrics.http_5xx_rate,
                )
            )
        ) and not is_latency_dominated
        if has_high_req_rate:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type == EvidenceType.HIGH_REQUEST_RATE
            ]
            if has_ai_traffic_with_load and not any("dự báo" in str(x).lower() for x in for_items):
                for_items.append(
                    f"Mô hình AI dự báo sớm quá tải lưu lượng (TRAFFIC_OVERLOAD >= 78%) kết hợp tải thực đang tăng ({payload.metrics.request_rate:.1f} req/s trên {int(overload_rep)} Pod, CPU {payload.metrics.cpu:.1f}%, Latency {payload.metrics.latency:.1f}ms)"
                )
            if not for_items and payload and payload.metrics:
                for_items = [f"Lưu lượng yêu cầu cao đột biến: {payload.metrics.request_rate:.1f} req/s"]
            if has_high_latency and payload and payload.metrics:
                for_items.append(f"Độ trễ mạng tăng cao ({payload.metrics.latency:.1f}ms) do hàng đợi kết nối bị ứ đọng")
            explanation_text = (
                "Mô hình AI dự báo đột biến lưu lượng truy cập kết hợp dấu hiệu tải thực đang tăng; chủ động mở rộng bản sao đón đầu tải."
                if proactive_traffic_pred
                else "Lưu lượng yêu cầu dịch vụ tăng cao đột biến gây quá tải tài nguyên xử lý."
            )
            return CauseEvaluationResult(
                cause_code="traffic_overload",
                cause_label=self.CAUSE_LABELS["traffic_overload"],
                cause_label_vi=self.CAUSE_LABELS_VI["traffic_overload"],
                evidence_status="PROBABLE",
                confidence=0.85,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa ghi nhận nghẽn băng thông mạng cụm"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=explanation_text,
                proactive_ai_overload=proactive_traffic_pred,
            )

        # ----------------------------------------------------
        # 6.6 EVALUATE: INSUFFICIENT_REPLICAS (before latency-only service_degradation so surviving pods taking latency don't mask missing replicas)
        # ----------------------------------------------------
        if EvidenceType.INSUFFICIENT_REPLICAS in ev_types:
            rep_for = [
                e.description for e in valid_evs
                if e.evidence_type == EvidenceType.INSUFFICIENT_REPLICAS
            ]
            rep_ev = next((e for e in valid_evs if e.evidence_type == EvidenceType.INSUFFICIENT_REPLICAS), None)
            avail_zero = bool(rep_ev and isinstance(rep_ev.value, dict) and rep_ev.value.get("available_replicas") == 0)
            return CauseEvaluationResult(
                cause_code="insufficient_replicas",
                cause_label=self.CAUSE_LABELS["insufficient_replicas"],
                cause_label_vi=self.CAUSE_LABELS_VI["insufficient_replicas"],
                evidence_status="CONFIRMED",
                confidence=0.92 if avail_zero else 0.88,
                evidence_for=rep_for,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Số lượng Pod sẵn sàng thấp hơn số replica cấu hình mong muốn; cần mở rộng hoặc khôi phục đủ số bản sao phục vụ.",
            )

        # ----------------------------------------------------
        # 7. EVALUATE: SERVICE_DEGRADATION / LATENCY
        # ----------------------------------------------------
        if has_high_latency:
            for_items = [e.description for e in valid_evs if e.evidence_type == EvidenceType.HIGH_LATENCY]
            if not for_items and payload and payload.metrics:
                for_items = [f"Độ trễ xử lý dịch vụ tăng cao ({payload.metrics.latency:.1f}ms > 250ms), gây nghẽn kết nối mạng"]
            return CauseEvaluationResult(
                cause_code="service_degradation",
                cause_label=self.CAUSE_LABELS["service_degradation"],
                cause_label_vi=self.CAUSE_LABELS_VI["service_degradation"],
                evidence_status="PROBABLE",
                confidence=0.82,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=["Chưa có bằng chứng nghẽn cơ sở dữ liệu hoặc phụ thuộc thượng nguồn"],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Dịch vụ bị suy giảm hiệu năng xử lý (độ trễ phản hồi tăng cao, nghẽn hàng đợi kết nối).",
                proactive_ai_overload=bool(proactive_cpu_pred or proactive_traffic_pred),
            )

        # ----------------------------------------------------
        # 7.1. EVALUATE: UNDERUTILIZED / SCALE DOWN CANDIDATE
        # ----------------------------------------------------
        has_scale_down_prediction = bool(
            prediction
            and prediction.detected_risks
            and any(r.risk_type == "SCALE_DOWN_CANDIDATE" for r in prediction.detected_risks)
        )
        has_ai_overload_risk = bool(
            prediction
            and prediction.detected_risks
            and any(
                r.risk_type in ("CPU_OVERLOAD", "TRAFFIC_OVERLOAD", "HIGH_LATENCY", "OOM")
                and (getattr(r, "confidence", 0) or 0) >= 0.50
                for r in prediction.detected_risks
            )
        )
        cur_replicas = (
            getattr(getattr(kubernetes_raw, "deployment", None), "desired_replicas", None)
            or getattr(getattr(kubernetes_raw, "deployment", None), "replicas", None)
            or getattr(kubernetes_raw, "desired_replicas", None)
            or getattr(kubernetes_raw, "available_replicas", None)
            or (len(getattr(kubernetes_raw, "all_pods", None) or []) or None)
        )
        # Never mark 1-pod or 2-pod services underutilized based on stale metric counters alone
        metric_rep = getattr(payload.metrics, "replica_count", None) if (payload and payload.metrics) else None
        if cur_replicas is None:
            cur_replicas = metric_rep

        cpu_val = getattr(payload.metrics, "cpu", None) if (payload and payload.metrics) else None
        ram_val = (getattr(payload.metrics, "ram", None) or getattr(payload.metrics, "memory", None)) if (payload and payload.metrics) else None
        err_val = getattr(payload.metrics, "http_5xx_rate", None) if (payload and payload.metrics) else None

        is_metrics_idle = (
            (cpu_val is None or cpu_val < 35.0)
            and (ram_val is None or ram_val < 60.0)
            and (err_val is None or err_val < 1.0)
        )

        has_unready_workload_pod = any(
            not getattr(p, "ready", True)
            and not any(dep in (getattr(p, "pod_name", "") or "").lower() for dep in ("mongo", "redis", "postgres", "mysql"))
            for p in (getattr(kubernetes_raw, "all_pods", None) or [])
        )
        has_any_critical_fault = (
            has_oom_killed or has_high_ram or has_oom_log
            or has_image_pull or has_failed_sched
            or has_crash_log or has_5xx or has_crashloop or has_restarts
            or has_high_cpu or has_high_req_rate or has_high_latency
            or has_insufficient_replicas_ev or has_unready_workload_pod
            or has_ai_overload_risk
        )

        target_name_lower = (
            (payload.service_id if payload else "")
            or getattr(kubernetes_raw, "workload_name", "")
            or getattr(kubernetes_raw, "pod_name", "")
            or ""
        ).lower()
        workload_type_lower = (getattr(kubernetes_raw, "workload_type", "") or "").lower()
        is_daemonset_workload = (
            workload_type_lower == "daemonset"
            or any(
                getattr(getattr(p, "controller", None), "owner_kind", "").lower() == "daemonset"
                or getattr(getattr(p, "controller", None), "workload_type", "").lower() == "daemonset"
                for p in (getattr(kubernetes_raw, "all_pods", None) or [])
            )
            or any(k in target_name_lower for k in ["node-exporter", "kube-proxy", "kindnet", "calico", "flannel", "cilium", "storage-provisioner"])
        )

        if not has_any_critical_fault and not has_ai_overload_risk and not is_daemonset_workload and (has_scale_down_prediction or is_metrics_idle) and cur_replicas is not None and cur_replicas > 2:
            scale_down_evs = []
            if has_scale_down_prediction:
                scale_down_evs.append("Mô hình AI 7-Heads dự báo cơ hội thu hẹp Pod dư thừa (SCALE_DOWN_CANDIDATE)")
            if cpu_val is not None:
                scale_down_evs.append(f"Mức sử dụng CPU rất thấp ({cpu_val:.1f}%), dưới ngưỡng hoạt động định mức")
            if ram_val is not None:
                scale_down_evs.append(f"Mức sử dụng RAM an toàn ({ram_val:.1f}%)")
            scale_down_evs.append(f"Số lượng bản sao hiện tại ({cur_replicas} replicas) vượt nhu cầu tải thực tế")

            return CauseEvaluationResult(
                cause_code="underutilized",
                cause_label=self.CAUSE_LABELS["underutilized"],
                cause_label_vi=self.CAUSE_LABELS_VI["underutilized"],
                evidence_status="CONFIRMED" if has_scale_down_prediction else "PROBABLE",
                confidence=0.88 if has_scale_down_prediction else 0.72,
                evidence_for=scale_down_evs,
                evidence_against=[],
                missing_evidence=[],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation=f"Dịch vụ đang hoạt động ổn định ở mức tải thấp với {cur_replicas} replicas; có thể thu hẹp quy mô (Scale Down) để tối ưu hóa tài nguyên cụm.",
            )

        # ----------------------------------------------------
        # 8. EVALUATE: EXIT CODE 137 WITH NODE MEMORY PRESSURE
        # ----------------------------------------------------
        if has_exit_137_non_oom and has_node_mem_press:
            for_items = [
                e.description for e in valid_evs
                if e.evidence_type in {EvidenceType.EXIT_CODE_137_NON_OOM, EvidenceType.NODE_MEMORY_PRESSURE}
            ]
            return CauseEvaluationResult(
                cause_code="unknown",
                cause_label=self.CAUSE_LABELS["unknown"],
                cause_label_vi=self.CAUSE_LABELS_VI["unknown"],
                evidence_status="PROBABLE",
                confidence=0.50,
                evidence_for=for_items,
                evidence_against=[],
                missing_evidence=[
                    "Cần đối chiếu Kernel dmesg logs trên Node để phân biệt container bị Kubelet/Node evict hay cgroup OOM",
                ],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Tiến trình nhận SIGKILL (exit 137) đồng thời Node ghi nhận MemoryPressure; đánh giá dựa trên bằng chứng cấp Node mà không suy diễn máy móc.",
            )

        # ----------------------------------------------------
        # 9. EVALUATE: ISOLATED PROBE TIMEOUT (SYMPTOM ONLY -> UNKNOWN)
        # ----------------------------------------------------
        if has_probe_failed:
            probe_evs = [
                e.description for e in valid_evs
                if e.evidence_type in {
                    EvidenceType.PROBE_TIMEOUT,
                    EvidenceType.LIVENESS_PROBE_FAILED,
                    EvidenceType.READINESS_PROBE_FAILED,
                }
            ]
            return CauseEvaluationResult(
                cause_code="unknown",
                cause_label=self.CAUSE_LABELS["unknown"],
                cause_label_vi=self.CAUSE_LABELS_VI["unknown"],
                evidence_status="INSUFFICIENT_EVIDENCE",
                confidence=0.30,
                evidence_for=probe_evs or ["Liveness Probe Timeout"],
                evidence_against=[],
                missing_evidence=[
                    "Application health endpoint response",
                    "Probe configuration",
                    "Application logs",
                    "CPU throttling metrics",
                    "Historical latency",
                ],
                related_risks=related_risks,
                symptoms=symptoms or probe_evs or ["Liveness Probe Timeout"],
                explanation="Phát hiện triệu chứng Probe Timeout nhưng chưa đủ bằng chứng viễn trắc/nhật ký để xác định nguyên nhân gốc rễ (nghẽn endpoint, cấu hình probe, CPU throttling hay deadlock ứng dụng).",
            )

        # ----------------------------------------------------
        # 10. EVALUATE: ISOLATED EXIT CODE 137 (SIGKILL SIGNAL ONLY -> UNKNOWN)
        # ----------------------------------------------------
        if has_exit_137_non_oom:
            exit_evs = [e.description for e in valid_evs if e.evidence_type == EvidenceType.EXIT_CODE_137_NON_OOM]
            return CauseEvaluationResult(
                cause_code="unknown",
                cause_label=self.CAUSE_LABELS["unknown"],
                cause_label_vi=self.CAUSE_LABELS_VI["unknown"],
                evidence_status="INSUFFICIENT_EVIDENCE",
                confidence=0.30,
                evidence_for=exit_evs,
                evidence_against=[],
                missing_evidence=[
                    "Container termination reason chi tiết",
                    "Kubernetes Events tại thời điểm container bị SIGKILL",
                    "Chỉ số bộ nhớ heap/cgroup trước thời điểm kết thúc",
                    "Trạng thái áp lực tài nguyên Node (Node Conditions)",
                ],
                related_risks=related_risks,
                symptoms=symptoms,
                explanation="Tiến trình kết thúc với exitCode 137 (SIGKILL) nhưng thiếu bằng chứng xác nhận nguyên nhân cụ thể (OOM, timeout hay tín hiệu hủy từ bên ngoài).",
            )

        # ----------------------------------------------------
        # 11. INSUFFICIENT EVIDENCE / UNKNOWN FALLBACK
        # ----------------------------------------------------
        return CauseEvaluationResult(
            cause_code="unknown",
            cause_label=self.CAUSE_LABELS["unknown"],
            cause_label_vi=self.CAUSE_LABELS_VI["unknown"],
            evidence_status="INSUFFICIENT_EVIDENCE",
            confidence=0.30,
            evidence_for=[],
            evidence_against=[],
            missing_evidence=validation_result.missing_data or ["Chưa có bằng chứng viễn trắc hoặc sự kiện Kubernetes xác thực nguyên nhân"],
            related_risks=related_risks,
            symptoms=symptoms,
            explanation="Các chỉ số viễn trắc, nhật ký và sự kiện Kubernetes hiện tại chưa cung cấp đủ bằng chứng để xác định nguyên nhân an toàn.",
        )
