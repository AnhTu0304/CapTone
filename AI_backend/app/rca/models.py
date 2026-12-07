from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any


class EvidenceSource(str, Enum):
    METRICS = "METRICS"
    LOGS = "LOGS"
    KUBERNETES_EVENT = "KUBERNETES_EVENT"
    CONTAINER_TERMINATION = "CONTAINER_TERMINATION"
    NODE_CONDITION = "NODE_CONDITION"
    DEPLOYMENT = "DEPLOYMENT"
    SECURITY = "SECURITY"
    ACTION_HISTORY = "ACTION_HISTORY"


class EvidenceType(str, Enum):
    # Memory Evidence
    OOM_KILLED = "OOM_KILLED"
    EXIT_CODE_137_NON_OOM = "EXIT_CODE_137_NON_OOM"
    HIGH_RAM_USAGE = "HIGH_RAM_USAGE"
    NORMAL_RAM_USAGE = "NORMAL_RAM_USAGE"
    RAM_STEEP_INCREASE = "RAM_STEEP_INCREASE"
    NODE_MEMORY_PRESSURE = "NODE_MEMORY_PRESSURE"
    NODE_NO_MEMORY_PRESSURE = "NODE_NO_MEMORY_PRESSURE"

    # CPU Evidence
    HIGH_CPU_USAGE = "HIGH_CPU_USAGE"
    NORMAL_CPU_USAGE = "NORMAL_CPU_USAGE"
    CPU_THROTTLING = "CPU_THROTTLING"
    NODE_CPU_PRESSURE = "NODE_CPU_PRESSURE"

    # Latency & Traffic Evidence
    HIGH_LATENCY = "HIGH_LATENCY"
    NORMAL_LATENCY = "NORMAL_LATENCY"
    HIGH_REQUEST_RATE = "HIGH_REQUEST_RATE"
    HIGH_HTTP_5XX_RATE = "HIGH_HTTP_5XX_RATE"

    # Probes & Pod Stability Evidence
    PROBE_TIMEOUT = "PROBE_TIMEOUT"
    PROBE_CONFIG_TIGHT = "PROBE_CONFIG_TIGHT"
    READINESS_PROBE_FAILED = "READINESS_PROBE_FAILED"
    LIVENESS_PROBE_FAILED = "LIVENESS_PROBE_FAILED"
    POD_RESTART_COUNT_HIGH = "POD_RESTART_COUNT_HIGH"
    CRASH_LOOP_BACKOFF = "CRASH_LOOP_BACKOFF"
    IMAGE_PULL_BACKOFF = "IMAGE_PULL_BACKOFF"
    FAILED_SCHEDULING = "FAILED_SCHEDULING"
    INSUFFICIENT_REPLICAS = "INSUFFICIENT_REPLICAS"
    CONTAINER_NORMAL_TERMINATION = "CONTAINER_NORMAL_TERMINATION"

    # Network Evidence
    NODE_NETWORK_UNAVAILABLE = "NODE_NETWORK_UNAVAILABLE"
    NETWORK_DEGRADATION_SIGNAL = "NETWORK_DEGRADATION_SIGNAL"

    # Storage Evidence
    STORAGE_CAPACITY_EXHAUSTED = "STORAGE_CAPACITY_EXHAUSTED"
    STORAGE_IO_ERROR = "STORAGE_IO_ERROR"
    NODE_DISK_PRESSURE = "NODE_DISK_PRESSURE"

    # Log Evidence
    LOG_OOM_PATTERN = "LOG_OOM_PATTERN"
    LOG_CRASH_PANIC = "LOG_CRASH_PANIC"
    LOG_CONNECTION_FAILURE = "LOG_CONNECTION_FAILURE"
    LOG_TIMEOUT = "LOG_TIMEOUT"
    LOG_DISK_FULL = "LOG_DISK_FULL"


class EvidenceAttribution(str, Enum):
    DIRECT = "DIRECT"
    DEPENDENCY = "DEPENDENCY"
    UNATTRIBUTED = "UNATTRIBUTED"
    HISTORICAL = "HISTORICAL"
    CONTEXTUAL = "CONTEXTUAL"


@dataclass
class EvidenceItem:
    source: EvidenceSource
    evidence_type: str
    target_resource: str
    target_uid: str | None
    timestamp: str | datetime | None
    value: Any
    description: str
    metadata: dict[str, Any] = field(default_factory=dict)
    reliability: float = 1.0
    attribution_status: EvidenceAttribution = EvidenceAttribution.DIRECT
    resource_kind: str | None = None
    resource_name: str | None = None


@dataclass
class ValidationIssue:
    issue_type: str
    evidence_item: EvidenceItem | None
    reason: str


@dataclass
class ValidationResult:
    is_valid: bool
    valid_evidences: list[EvidenceItem] = field(default_factory=list)
    rejected_evidences: list[EvidenceItem] = field(default_factory=list)
    conflicting_evidences: list[tuple[EvidenceItem, EvidenceItem, str]] = field(default_factory=list)
    issues: list[ValidationIssue] = field(default_factory=list)
    missing_data: list[str] = field(default_factory=list)
    dependency_evidences: list[EvidenceItem] = field(default_factory=list)
    unattributed_evidences: list[EvidenceItem] = field(default_factory=list)


def is_traffic_overload_signal(
    request_rate: float | None,
    cpu: float | None,
    latency: float | None,
    req_threshold: float = 150.0,
    http_5xx_rate: float | None = None,
) -> bool:
    """Classify high RPS as traffic overload only when paired with severe CPU/latency/5xx strain."""
    del req_threshold  # kept for backward call-site compatibility
    rps = float(request_rate or 0.0)
    cpu_val = float(cpu or 0.0)
    lat_val = float(latency or 0.0)
    err_val = float(http_5xx_rate or 0.0)
    if rps >= 500.0 and lat_val >= 200.0:
        return True
    return rps >= 60.0 and (lat_val > 600.0 or cpu_val > 75.0 or err_val > 2.0)


def evaluate_proactive_ai_overload(
    prediction: Any | None,
    metrics: Any | None,
    current_replicas: int | None = None,
) -> tuple[bool, bool, bool]:
    """Return (proactive_cpu, proactive_traffic, has_rising_load) for Mức 1 proactive scaling.

    Triggers when AI predicts TRAFFIC_OVERLOAD >= 0.78 or CPU_OVERLOAD >= 0.82 AND real load is
    already rising (CPU >= 30% OR Latency >= 80ms OR Request Rate >= 80 rps when Pods <= 3).
    """
    if prediction is None or metrics is None:
        return False, False, False

    cpu_val = float(getattr(metrics, "cpu", 0.0) or 0.0)
    lat_val = float(getattr(metrics, "latency", 0.0) or 0.0)
    rps_val = float(getattr(metrics, "request_rate", 0.0) or 0.0)
    rep_val = int(
        current_replicas
        if current_replicas is not None and current_replicas > 0
        else (getattr(metrics, "replica_count", None) or 1)
    )

    has_rising_load = (
        cpu_val >= 30.0
        or lat_val >= 80.0
        or (rps_val >= 80.0 and rep_val <= 3)
    )
    if not has_rising_load:
        return False, False, False

    detected = getattr(prediction, "detected_risks", None) or []
    proactive_cpu = any(
        getattr(r, "risk_type", None) == "CPU_OVERLOAD"
        and float(getattr(r, "confidence", 0.0) or 0.0) >= 0.82
        for r in detected
    )
    proactive_traffic = any(
        getattr(r, "risk_type", None) == "TRAFFIC_OVERLOAD"
        and float(getattr(r, "confidence", 0.0) or 0.0) >= 0.78
        for r in detected
    )
    return proactive_cpu, proactive_traffic, True
