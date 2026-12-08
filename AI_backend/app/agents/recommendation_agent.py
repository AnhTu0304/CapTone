from __future__ import annotations

import json

from app.agents.historical_incident_agent import HistoricalContext, normalize_cause
from app.agents.rca_agent import RCAConclusion, RootCauseAnalysisAgent
from app.rca.capacity_evaluator import TwoTierScalingEngine
from app.schemas.kubernetes import KubernetesAnalysisResult, KubernetesData
from app.schemas.metrics import MetricPoint
from app.schemas.rca import (
    Action,
    ActionHistoryContext,
    ActionParameters,
    RecommendationResult,
    SecurityContext,
    SecurityPolicyContext,
)


def _canonicalize_action_name(raw_action: str | None) -> str:
    norm = str(raw_action or "").upper().strip().replace("-", "_").replace(" ", "_")
    if norm in {"CLEANUP_TEMP_FILES", "CLEANUP_TEMPORARY_FILES"}:
        return "CLEANUP_STORAGE"
    if norm in {"BLOCK_IP_TEMP", "BLOCK_IP", "IP_BLOCK"}:
        return "TEMPORARY_IP_BLOCK"
    return norm


def assess_k8s_pod_health(
    kubernetes: KubernetesData | None,
    kubernetes_analysis: KubernetesAnalysisResult | None = None,
    evidence: list | None = None,
    logs: list | None = None,
) -> tuple[bool, bool]:
    """Assess whether Kubernetes reports a faulty Pod vs all Pods explicitly Running/Ready/0 restarts.

    Returns ``(has_unhealthy_pod, all_pods_explicitly_healthy)``. HTTP 5xx rates alone do
    not indicate a container fault when Pods are healthy, matching Agent's REPLACE_POD guard.
    """
    target_pod = bool(kubernetes_analysis and getattr(kubernetes_analysis, "target_pod_name", None))
    pods = list(getattr(kubernetes, "all_pods", None) or []) if kubernetes else []
    restart_cnt = (getattr(kubernetes, "restart_count", 0) or 0) if kubernetes else 0
    pod_status_norm = str(getattr(kubernetes, "pod_status", "") or "").strip().lower()
    top_pod_fault = restart_cnt > 0 or (bool(pod_status_norm) and pod_status_norm != "running")

    any_pod_fault = any(
        str(getattr(p, "status", "Running") or "Running").strip().lower() != "running"
        or getattr(p, "ready", True) is False
        or (getattr(p, "restart_count", 0) or 0) > 0
        or (
            getattr(p, "termination", None) is not None
            and getattr(p.termination, "last_exit_code", None) not in (None, 0)
        )
        for p in pods
    )

    if target_pod or top_pod_fault or any_pod_fault:
        return True, False

    if pods:
        # All listed K8s Pods are Running, Ready, and have 0 restarts -> Agent REPLACE_POD guard would abort.
        return False, True

    ev_text = " ".join(str(e) for e in (evidence or [])).lower()
    k8s_ev_text = " ".join(str(e) for e in (getattr(kubernetes, "events", None) or [])).lower() if kubernetes else ""
    log_text = " ".join(str(line) for line in (logs or [])).lower()

    has_crash_signal = (
        any(tok in ev_text for tok in ("crash", "backoff", "oom"))
        or any(
            tok in k8s_ev_text
            for tok in (
                "crashloopbackoff",
                "oomkilled",
                "readiness probe failed",
                "liveness probe failed",
                "imagepullbackoff",
                "errimageneverpull",
            )
        )
        or any(tok in log_text for tok in ("oomkilled", "out of memory", "fatal crash", "panic:"))
    )
    return has_crash_signal, False


def _extract_latest_failure_detail(action_history: ActionHistoryContext | None) -> str | None:
    if not action_history or not action_history.history:
        return None
    failed_items = [
        item for item in action_history.history
        if str(getattr(item, "result", "") or "").upper() in {"FAILED", "PARTIAL"}
    ]
    candidates = failed_items or list(action_history.history)
    for item in candidates:
        vr = getattr(item, "verification_result", None)
        vr_msg: str | None = None
        if isinstance(vr, str) and vr.strip():
            try:
                parsed = json.loads(vr)
                if isinstance(parsed, dict):
                    vr_msg = str(parsed.get("error") or parsed.get("message") or parsed.get("reason") or "").strip() or None
                else:
                    vr_msg = vr.strip()
            except Exception:
                vr_msg = vr.strip()
        elif isinstance(vr, dict):
            vr_msg = str(vr.get("error") or vr.get("message") or vr.get("reason") or "").strip() or None

        fr = getattr(item, "failure_reason", None)
        fr_str: str | None = None
        if isinstance(fr, dict):
            fr_str = str(fr.get("error") or fr.get("message") or fr.get("reason") or "").strip() or None
        elif fr is not None:
            cand = str(fr).strip()
            if cand and cand.lower() not in {"none", "null"}:
                fr_str = cand

        chosen = None
        if fr_str and fr_str.upper() not in {"EXECUTION_FAILED", "UNKNOWN", "FAILED"}:
            chosen = fr_str
        elif vr_msg:
            chosen = vr_msg
        elif fr_str:
            chosen = fr_str

        if chosen:
            clean = " ".join(chosen.split())
            return clean[:137] + "..." if len(clean) > 140 else clean
    return None


def _build_manual_playbook(
    cause: str,
    target_name: str | None,
    workload_name: str | None,
    workload_type: str | None,
    namespace: str | None,
    target_node: str | None,
    recommended_dest_node: str | None,
    is_primary: bool,
    exit_code_137: bool,
    tried_actions: list[str],
    latest_err: str | None,
) -> list[str]:
    wl_kind = (workload_type or "deployment").lower()
    if is_primary and wl_kind in {"statefulset", "mongodb"}:
        return [
            "1. Failover an toàn: Chuyển quyền Primary sang Pod khác bằng lệnh 'rs.stepDown(60)' trên MongoDB Shell.",
            "2. Tăng cấu hình cgroup: Cập nhật StatefulSet với resources.limits.memory: 2Gi để tương thích với WiredTiger cache 512MB + query overhead.",
            "3. Đánh Index: Tạo Index cho trường truy vấn 'createdAt' trên collection 'orders' để ngăn chặn CollScan toàn bộ 250,000 documents.",
        ]

    pod_ref = target_name or workload_name or "target-pod"
    wl_ref = workload_name or target_name or "service"
    ns_flag = f"-n {namespace} " if namespace else ""
    tried_summary = f" (đã thử {', '.join(tried_actions)})" if tried_actions else ""
    err_note = ""

    if cause == "database_cache_utilization":
        return [
            f"1. Xác thực WiredTiger Cache '{pod_ref}': Chạy 'kubectl exec -it {ns_flag}{pod_ref} -- mongosh --eval \"db.serverStatus().wiredTiger.cache\"' để kiểm tra dung lượng cache đang sử dụng.",
            f"2. Giám sát an toàn: Mức RAM ~96% là bộ nhớ đệm tự nhiên để tăng tốc độ đọc ghi đĩa; hệ thống đang hoạt động tối ưu và ổn định.",
            "3. Duy trì hoạt động: Giữ nguyên trạng thái vận hành, tuyệt đối không can thiệp khởi động lại để tránh làm mất vùng đệm dữ liệu.",
        ]

    if cause == "probe_configuration_error":
        return [
            f"1. Kiểm tra thông số Readiness/Liveness Probe hiện tại{tried_summary}: Chạy 'kubectl describe pod {ns_flag}{pod_ref}' hoặc 'kubectl get {wl_kind}/{wl_ref} {ns_flag}-o yaml' để xem timeoutSeconds, initialDelaySeconds và path.{err_note}",
            f"2. Nới ngưỡng Probe cho khớp thực tế ứng dụng: Tăng timeoutSeconds (tối thiểu 3-5s), initialDelaySeconds (>= 10-15s) và failureThreshold (>= 3) trong Deployment '{wl_ref}'.",
            "3. Xác nhận hết false-positive: Theo dõi K8s Events không còn cảnh báo 'Probe failed' và bấm 'Xác Nhận & Đóng Sự Cố'.",
        ]

    if cause == "network_degradation":
        return [
            f"1. Kiểm tra tình trạng mạng Node & CNI{tried_summary}: Chạy 'kubectl get nodes -o wide' và 'kubectl get pods -n kube-system' để kiểm tra NetworkUnavailable/CoreDNS/CNI.{err_note}",
            f"2. Kiểm tra NetworkPolicy & kết nối giữa các Node: Chạy 'kubectl get networkpolicy {ns_flag}' và test ping/DNS từ '{pod_ref}'.",
            f"3. Điều phối hoặc khôi phục mạng: Nếu Node '{target_node or 'host'}' mất mạng, thực hiện Drain sang '{recommended_dest_node or 'Node khỏe khác'}' và xác nhận đóng sự cố.",
        ]

    if cause == "dependency_failure":
        return [
            f"1. Kiểm tra dịch vụ phụ thuộc thượng nguồn (Database/Upstream Services){tried_summary}: Chạy 'kubectl get pods {ns_flag}' và kiểm tra tính sẵn sàng của Service/Endpoints (MongoDB, Redis, Postgres...).{err_note}",
            f"2. Kiểm tra nhật ký kết nối mạng và DNS: Xác thực cấu hình DNS ('nslookup') và thông tin xác thực/URI kết nối trong ConfigMap/Secret của {wl_kind}/{wl_ref}.",
            "3. Phục hồi phụ thuộc & Xác nhận: Sau khi khôi phục dịch vụ phụ thuộc và kết nối thông suốt, bấm 'Xác Nhận & Đóng Sự Cố'.",
        ]

    if exit_code_137 or cause == "memory_exhaustion":
        return [
            f"1. Điều tra OOM Pod '{pod_ref}'{tried_summary}: Chạy 'kubectl describe pod {ns_flag}{pod_ref}' và 'kubectl top pod {ns_flag}{pod_ref}' để phân tích heap memory và container cgroup limit.{err_note}",
            f"2. Nâng ngưỡng tài nguyên: Tăng 'resources.limits.memory' trong cấu hình {wl_kind}/{wl_ref} để đáp ứng đỉnh tải đột biến (do khởi động lại/thay Pod không làm tăng giới hạn RAM).",
            f"3. Lập lịch sang node khỏe & Xác nhận: Di dời Pod sang '{recommended_dest_node or 'node khả dụng'}' có đủ bộ nhớ trống hoặc bấm 'Xác Nhận & Đóng Sự Cố' sau khi nâng cấu hình.",
        ]

    if cause == "storage_exhaustion":
        return [
            f"1. Kiểm tra dung lượng thực tế{tried_summary}: Chạy 'kubectl exec -it {ns_flag}{pod_ref} -- df -h' và 'du -sh /*' để xác định phân vùng hoặc thư mục chiếm dụng ổ đĩa.{err_note}",
            f"2. Mở rộng PVC hoặc dọn dẹp dữ liệu: Xóa tệp log/temp quá hạn hoặc tăng dung lượng PersistentVolumeClaim của {wl_kind}/{wl_ref}.",
            "3. Khôi phục & Mở lại cầu dao: Kiểm tra mức sử dụng đĩa giảm xuống dưới 80% và bấm 'Xác Nhận & Đóng Sự Cố' để mở lại chế độ tự phục hồi.",
        ]

    if cause == "deployment_failure":
        return [
            f"1. Kiểm tra lịch sử triển khai{tried_summary}: Chạy 'kubectl rollout history {wl_kind}/{wl_ref} {ns_flag}' và 'kubectl describe pod {ns_flag}{pod_ref}' để kiểm tra lỗi ImagePullBackOff hoặc ConfigMap/Secret thiếu.{err_note}",
            f"2. Khôi phục bản phát hành ổn định: Kiểm tra tag container image hoặc chạy 'kubectl rollout undo {wl_kind}/{wl_ref} {ns_flag}' về revision ổn định.",
            "3. Xác nhận trạng thái Ready: Đảm bảo toàn bộ Pod đạt Running/Ready và bấm 'Xác Nhận & Đóng Sự Cố'.",
        ]

    if cause in {"cpu_saturation", "traffic_overload", "insufficient_replicas", "service_degradation"}:
        return [
            f"1. Kiểm tra tải CPU & độ trễ{tried_summary}: Chạy 'kubectl top pod {ns_flag}' trên node '{target_node or 'cluster'}' để kiểm tra hiện tượng CPU throttling và nghẽn kết nối.{err_note}",
            f"2. Điều chỉnh quy mô & giới hạn CPU: Mở rộng số lượng replica hoặc nâng 'resources.limits.cpu' cho {wl_kind}/{wl_ref} (kiểm tra quota tài nguyên của Node).",
            "3. Xác nhận SLO & Mở lại cầu dao: Theo dõi CPU và độ trễ ổn định trong 5 phút rồi bấm 'Xác Nhận & Đóng Sự Cố'.",
        ]

    return [
        f"1. Kiểm tra nhật ký tiến trình sập{tried_summary}: Chạy 'kubectl logs {ns_flag}{pod_ref} --previous --tail=100' và 'kubectl describe pod {ns_flag}{pod_ref}' để xem stacktrace/lỗi kết nối.{err_note}",
        f"2. Xử lý nguyên nhân gốc rễ trên {wl_kind}/{wl_ref}: Kiểm tra biến môi trường, kết nối cơ sở dữ liệu/dịch vụ phụ thuộc và cấu hình Liveness/Readiness probe.",
        "3. Mở lại cầu dao tự động: Sau khi xử lý triệt để và Pod ổn định, bấm nút 'Xác Nhận & Đóng Sự Cố' để khôi phục chế độ tự phục hồi.",
    ]


class RecommendationAgent:
    ALLOWED_ACTIONS = {
        "RESTART_POD", "REPLACE_POD", "RESTART_DEPLOYMENT", "SCALE_REPLICAS",
        "ROLLBACK_DEPLOYMENT", "CLEANUP_STORAGE", "TEMPORARY_IP_BLOCK", "DRAIN_NODE", "NO_ACTION",
    }

    @staticmethod
    def _resolve_underutilized_action(
        kubernetes: KubernetesData,
        desired_rep: int | None,
        avail_rep: int | None,
        metrics: MetricPoint | None = None,
    ) -> tuple[Action, int | None, str]:
        """Return safe scale-down action only when current replicas strictly exceed 2."""
        target_name_lower = (
            getattr(kubernetes, "workload_name", "")
            or getattr(kubernetes, "pod_name", "")
            or ""
        ).lower()
        workload_type_lower = (getattr(kubernetes, "workload_type", "") or "").lower()
        is_daemonset = (
            workload_type_lower == "daemonset"
            or any(
                getattr(getattr(p, "controller", None), "owner_kind", "").lower() == "daemonset"
                or getattr(getattr(p, "controller", None), "workload_type", "").lower() == "daemonset"
                for p in (getattr(kubernetes, "all_pods", None) or [])
            )
            or any(k in target_name_lower for k in ["node-exporter", "kube-proxy", "kindnet", "calico", "flannel", "cilium", "storage-provisioner"])
        )
        if is_daemonset:
            return (
                "NO_ACTION",
                None,
                "Workload là DaemonSet hoặc thành phần hạ tầng cố định theo Node; không thể thu hẹp số lượng Pod (SCALE_REPLICAS). Duy trì trạng thái vận hành hiện tại.",
            )

        effective_rep = desired_rep if (desired_rep is not None and desired_rep >= 1) else (
            avail_rep if (avail_rep is not None and avail_rep >= 1) else (
                len(getattr(kubernetes, "all_pods", None) or []) or (getattr(metrics, "replica_count", None) if metrics else None)
            )
        )
        if effective_rep is None or effective_rep <= 2:
            cur_txt = f"{effective_rep} Pod" if effective_rep is not None else "ngưỡng tối thiểu"
            return (
                "NO_ACTION",
                effective_rep,
                f"Workload hiện đang chạy ở {cur_txt} (<= 2 Pods tối thiểu an toàn); không thu hẹp thêm để đảm bảo tính sẵn sàng.",
            )

        target_replicas = max(2, effective_rep - 1)
        return (
            "SCALE_REPLICAS",
            target_replicas,
            f"Chỉ số tải ở mức thấp kéo dài; thu hẹp số lượng replica (về {target_replicas} replica) để tối ưu hóa tài nguyên",
        )

    def recommend(
        self,
        conclusion: RCAConclusion,
        kubernetes: KubernetesData,
        historical: HistoricalContext | None = None,
        previous_action: str | None = None,
        previous_action_result: str | None = None,
        action_history: ActionHistoryContext | None = None,
        kubernetes_analysis: KubernetesAnalysisResult | None = None,
        security: SecurityContext | None = None,
        security_policy: SecurityPolicyContext | None = None,
        previous_rca_root_cause: str | None = None,
        metrics: MetricPoint | None = None,
    ) -> RecommendationResult:
        historical = historical or HistoricalContext()
        cause = conclusion.cause_code
        action: Action = "NO_ACTION"
        reason = "Chưa có hành động hạ tầng nào đủ an toàn dựa trên bằng chứng hiện tại (Kích hoạt Circuit Breaker)"
        target_replicas: int | None = None
        preferred_pod_name: str | None = None

        desired_rep = kubernetes.desired_replicas
        avail_rep = kubernetes.available_replicas
        if kubernetes.deployment:
            if kubernetes.deployment.desired_replicas is not None:
                desired_rep = kubernetes.deployment.desired_replicas
            if kubernetes.deployment.available_replicas is not None:
                avail_rep = kubernetes.deployment.available_replicas

        # ========================================================
        # BẬC THANG CẤP 1: Lựa chọn hành động ban đầu theo nguyên nhân
        # ========================================================
        if (
            security
            and security_policy
            and security.supports_temporary_ip_block(
                security_policy.request_threshold,
                security_policy.failed_auth_threshold,
            )
        ):
            action = "TEMPORARY_IP_BLOCK"
            reason = f"Phát hiện bất thường bảo mật từ IP nguồn {security.source_ip}; tạm thời chặn IP để bảo vệ dịch vụ"
        elif cause == "deployment_failure":
            has_prev_version = bool(
                kubernetes
                and kubernetes.deployment
                and getattr(kubernetes.deployment, "previous_version", None)
                and getattr(kubernetes.deployment, "version", None)
                and kubernetes.deployment.previous_version != kubernetes.deployment.version
            )
            has_bad_image_ev = any(
                tok in str(e).lower()
                for e in (getattr(conclusion, "evidence", None) or getattr(conclusion, "evidence_for", None) or [])
                for tok in ("imagepullbackoff", "errimagepull", "errimageneverpull")
            )
            if has_prev_version or has_bad_image_ev:
                action = "ROLLBACK_DEPLOYMENT"
                if has_prev_version:
                    reason = f"Sự cố có tương quan trực tiếp với bản triển khai vừa cập nhật ({kubernetes.deployment.version}); đề xuất hoàn nguyên về phiên bản ổn định trước đó ({kubernetes.deployment.previous_version})"
                else:
                    reason = "Phát hiện lỗi kéo container image (ImagePullBackOff / ErrImageNeverPull) trên bản triển khai mới; đề xuất hoàn nguyên (ROLLBACK_DEPLOYMENT) về bản ổn định trước đó."
            else:
                action = "REPLACE_POD"
                reason = "Phát hiện lỗi triển khai (Deployment Failure) nhưng không tìm thấy phiên bản ổn định trước đó để Rollback; đề xuất tạo mới lại Pod (REPLACE_POD) để thử lại quá trình khởi tạo."
        elif cause == "storage_exhaustion":
            action = "CLEANUP_STORAGE"
            reason = "Dung lượng ổ đĩa đã cạn kiệt hoặc sắp chạm ngưỡng tới hạn; cần dọn dẹp lưu trữ"
        elif cause == "unstable_pod":
            action = "REPLACE_POD" if kubernetes.restart_count >= 3 else "RESTART_POD"
            reason = "Pod bị ảnh hưởng đang ở trạng thái không khỏe mạnh hoặc liên tục khởi động lại"
        elif cause == "insufficient_replicas":
            avail_rep = kubernetes.available_replicas
            if kubernetes.deployment and kubernetes.deployment.available_replicas is not None:
                avail_rep = kubernetes.deployment.available_replicas
            node_assessment = TwoTierScalingEngine().node_validator.validate(kubernetes.nodes or [])
            workload_pods = [
                p for p in (kubernetes.all_pods or [])
                if not getattr(p, "status", "").lower().startswith("terminating")
            ]
            unready_pods = [p for p in workload_pods if not getattr(p, "ready", True)]
            desired_base = desired_rep if (desired_rep is not None and desired_rep >= 2) else 2
            pods_already_at_desired = desired_rep is not None and len(workload_pods) >= desired_base and len(unready_pods) > 0
            if kubernetes.nodes and node_assessment.cluster_resource_exhausted:
                action = "NO_ACTION"
                reason = (
                    f"Phát hiện thiếu hụt bản sao Pod ({avail_rep if avail_rep is not None else '?'}/{desired_rep or '?'}); "
                    f"tuy nhiên cụm Node không còn đủ tài nguyên cấp phát ({node_assessment.reason}). Tạm ngưng Scale tự động để tránh tạo Pod Pending."
                )
            elif pods_already_at_desired and (
                any(
                    (getattr(p, "restart_count", 0) or 0) > 0
                    or (getattr(p, "status", "Running") or "Running") not in {"Running", "Pending"}
                    for p in unready_pods
                )
                or desired_base >= 5
                or (kubernetes.nodes and not node_assessment.can_fit_new_pod)
            ):
                action = "REPLACE_POD"
                preferred_pod_name = unready_pods[0].pod_name
                reason = (
                    f"Deployment đã đủ {len(workload_pods)}/{desired_base} Pod nhưng '{preferred_pod_name}' không sẵn sàng (NotReady); "
                    f"thay thế Pod lỗi (REPLACE_POD) thay vì giữ nguyên scale gây no-op."
                )
            elif pods_already_at_desired:
                action = "SCALE_REPLICAS"
                target_replicas = min(5, desired_base + 1)
                reason = (
                    f"Deployment đã có {desired_base} Pod nhưng chỉ {avail_rep if avail_rep is not None else 0}/{desired_base} sẵn sàng; "
                    f"mở rộng thêm lên {target_replicas} bản sao để bù đắp năng lực phục vụ."
                )
            else:
                action = "SCALE_REPLICAS"
                target_replicas = min(5, max(desired_base, (avail_rep or 0) + 1))
                reason = (
                    f"Số lượng Pod sẵn sàng ({avail_rep if avail_rep is not None else 'thiếu'}/{desired_rep or target_replicas}) thấp hơn mong muốn; "
                    f"đề xuất SCALE_REPLICAS lên {target_replicas} bản sao để khôi phục năng lực phục vụ."
                )
        elif cause in {"traffic_overload", "cpu_saturation", "service_degradation"}:
            if desired_rep is not None and desired_rep >= 1:
                base_rep = desired_rep
            elif metrics and (getattr(metrics, "replica_count", None) or 0) >= 1:
                base_rep = int(metrics.replica_count)
            else:
                base_rep = len(kubernetes.all_pods or []) or 1
            # Two-Tier Capacity Assessment: Check if sibling pods have headroom or cluster nodes have capacity
            target_pods = [
                p for p in (kubernetes.all_pods or [])
                if getattr(p, "cpu_usage_pct", None) is not None
            ]
            two_tier_res = TwoTierScalingEngine().evaluate_scaling(
                pods=target_pods,
                nodes=kubernetes.nodes or [],
                current_replicas=base_rep,
                service_metrics=metrics,
                proactive_overload=bool(getattr(conclusion, "proactive_ai_overload", False)),
            )
            action = two_tier_res.recommended_action
            target_replicas = two_tier_res.target_replicas
            reason = two_tier_res.reason
            if two_tier_res.destination_node:
                recommended_destination_node = two_tier_res.destination_node
        elif cause == "underutilized":
            action, target_replicas, reason = self._resolve_underutilized_action(
                kubernetes=kubernetes,
                desired_rep=desired_rep,
                avail_rep=avail_rep,
                metrics=metrics,
            )
        elif cause == "database_cache_utilization":
            action = "NO_ACTION"
            reason = "Mức RAM cao (~96%) là bộ nhớ đệm WiredTiger chuẩn của MongoDB. Duy trì giám sát an toàn, không can thiệp hạ tầng để đảm bảo tính sẵn sàng và hiệu năng cơ sở dữ liệu."
        elif cause == "memory_exhaustion":
            action = "RESTART_POD"
            reason = "Container bị cạn kiệt bộ nhớ RAM (OOM - Cấp 1); đề xuất khởi động lại Pod (RESTART_POD) trước và chờ Verification kiểm tra sức khỏe thực tế"
        elif cause == "dependency_failure":
            action = "NO_ACTION"
            reason = (
                "Phát hiện lỗi dịch vụ phụ thuộc thượng nguồn (Dependency Failure); "
                "không thực hiện can thiệp tự động (Restart/Replace/Scale) trên workload này để bảo vệ an toàn hệ thống."
            )
        elif cause == "application_failure":
            has_prev_version = bool(
                kubernetes
                and kubernetes.deployment
                and getattr(kubernetes.deployment, "previous_version", None)
                and getattr(kubernetes.deployment, "version", None)
                and kubernetes.deployment.previous_version != kubernetes.deployment.version
            )
            if has_prev_version:
                action = "ROLLBACK_DEPLOYMENT"
                reason = f"Phát hiện lỗi HTTP 5xx diện rộng trên phiên bản '{kubernetes.deployment.version}'; đề xuất hoàn nguyên (ROLLBACK_DEPLOYMENT) về phiên bản ổn định '{kubernetes.deployment.previous_version}'"
            elif kubernetes.deployment and kubernetes.restart_count == 0:
                action = "RESTART_DEPLOYMENT"
                reason = "Lỗi ứng dụng xảy ra phân tán trên nhiều replica; khuyến nghị rolling restart toàn bộ deployment"
            elif kubernetes.restart_count > 0:
                action = "RESTART_POD"
                reason = "Lỗi ứng dụng trùng khớp với Pod đang không khỏe mạnh; khuyến nghị khởi động lại Pod"
        elif cause == "scheduling_failure":
            if kubernetes_analysis and kubernetes_analysis.recommended_destination_node:
                action = "DRAIN_NODE"
                reason = f"Pod không thể lập lịch trên Node hiện tại; đề xuất điều phối (DRAIN_NODE) sang Node khỏe '{kubernetes_analysis.recommended_destination_node}'"
            else:
                action = "REPLACE_POD"
                reason = "Pod gặp lỗi lập lịch (Scheduling Failure); đề xuất tạo lại Pod để Kubernetes Scheduler phân bổ lại"
        elif cause == "probe_configuration_error":
            action = "NO_ACTION"
            reason = (
                "Phát hiện lỗi cấu hình Liveness/Readiness Probe quá chặt trong YAML (ứng dụng và tài nguyên vẫn khỏe); "
                "tuyệt đối không tự restart/replace Pod để tránh lặp vô ích, chuyển kỹ sư điều chỉnh Probe."
            )
        elif cause == "network_degradation":
            has_node_net_issue = bool(
                kubernetes_analysis and kubernetes_analysis.target_node_pressure and kubernetes_analysis.recommended_destination_node
            )
            if has_node_net_issue and not (kubernetes_analysis and kubernetes_analysis.is_primary_database):
                action = "DRAIN_NODE"
                reason = (
                    f"Node '{kubernetes_analysis.target_node_name or 'hiện tại'}' gặp lỗi NetworkUnavailable; "
                    f"đề xuất di tản workload (DRAIN_NODE) sang Node khỏe '{kubernetes_analysis.recommended_destination_node}'."
                )
            else:
                action = "NO_ACTION"
                reason = (
                    "Phát hiện suy giảm kết nối mạng nội bộ cụm Kubernetes; không tự restart container, "
                    "chuyển qua Audit để kỹ sư kiểm tra CNI/DNS/NetworkPolicy hoặc lưu lượng nguồn."
                )

        # History may explain/support the action selected from current evidence,
        # but must never replace that action merely because it succeeded once.
        for incident in historical.incidents:
            historical_cause = normalize_cause(
                incident.confirmed_root_cause or incident.root_cause
            )
            historical_action = incident.executed_action or incident.recommended_action
            if (
                historical_cause == cause
                and incident.action_result == "SUCCESS"
                and historical_action == action
                and action != "NO_ACTION"
            ):
                reason = (
                    f"Current evidence independently supports {action}; similar confirmed "
                    f"incident {incident.incident_id} is supporting context where it succeeded"
                )
                break

        # Safeguard: Never repeat ROLLBACK_DEPLOYMENT if it was already executed recently.
        if action == "ROLLBACK_DEPLOYMENT" and previous_action in {"ROLLBACK_DEPLOYMENT", "Rollback Deployment"}:
            if kubernetes.restart_count > 0 or kubernetes.pod_status != "Running":
                action = "RESTART_POD"
                reason = "Dịch vụ đã được rollback trước đó nhưng sự cố vẫn tiếp diễn; đề xuất khởi động lại Pod thay vì tiếp tục rollback"
            else:
                action = "NO_ACTION"
                reason = "Dịch vụ đã được rollback trước đó nhưng sự cố vẫn tiếp diễn; kích hoạt rào chắn Circuit Breaker để kỹ sư can thiệp thủ công"

        # ========================================================
        # BẬC THANG CẤP 2: Khi RESTART_POD thất bại hậu kiểm -> RCA lại & Leo thang lên REPLACE_POD
        # ========================================================
        blocked_set = (
            {_canonicalize_action_name(a) for a in (action_history.blocked_actions or []) if a}
            if action_history
            else set()
        )
        consecutive_failures = action_history.consecutive_failures if action_history else 0
        prev_act_norm = _canonicalize_action_name(previous_action)
        local_cb_tripped = False
        # Miễn rào chắn lịch sử SCALE_REPLICAS/RESTART_POD/REPLACE_POD nếu hành động phù hợp là ROLLBACK_DEPLOYMENT chưa từng thử
        is_untried_rollback = (
            action == "ROLLBACK_DEPLOYMENT"
            and "ROLLBACK_DEPLOYMENT" not in blocked_set
            and prev_act_norm != "ROLLBACK_DEPLOYMENT"
        )

        explicit_cb_early = bool(action_history and action_history.circuit_breaker_tripped)
        prev_cause_norm = (previous_rca_root_cause or "").lower().strip()
        explicit_pod_fault_causes = {
            "unstable_pod",
            "memory_exhaustion",
            "deployment_failure",
        }
        load_escalation_causes = {
            "cpu_saturation",
            "traffic_overload",
            "insufficient_replicas",
            "service_degradation",
        }
        conclusion_ev = getattr(conclusion, "evidence", None) or getattr(conclusion, "evidence_for", None) or []
        has_observed_unhealthy_pod, all_pods_explicitly_healthy = assess_k8s_pod_health(
            kubernetes=kubernetes,
            kubernetes_analysis=kubernetes_analysis,
            evidence=conclusion_ev,
        )

        # Require actual K8s pod fault (never fire blind REPLACE_POD when all K8s pods are Running/Ready/0 restarts)
        has_pod_failure_evidence = (not all_pods_explicitly_healthy) and (
            has_observed_unhealthy_pod
            or cause in explicit_pod_fault_causes
            or prev_cause_norm in explicit_pod_fault_causes
        )
        all_pods_verified_healthy = bool(
            not has_observed_unhealthy_pod
            and cause != "unknown"
            and (
                all_pods_explicitly_healthy
                or cause == "application_failure"
                or prev_cause_norm == "application_failure"
                or (
                    getattr(kubernetes, "all_pods", None)
                    and (cause in load_escalation_causes or prev_cause_norm in load_escalation_causes)
                )
            )
        )
        direct_k8s_error_tokens = ("403", "forbidden", "not found", "timeout", "unsupported")
        has_direct_scale_err = any(
            token in f"{getattr(item, 'failure_reason', '') or ''} {getattr(item, 'verification_result', '') or ''}".lower()
            for item in (action_history.history if action_history else [])
            if _canonicalize_action_name(getattr(item, "action", None)) == "SCALE_REPLICAS"
            for token in direct_k8s_error_tokens
        )
        # Never blindly restart healthy Pods during pure traffic/CPU overload when scaling reached max_replicas (>= 5) or latency is normal (< 250ms).
        reached_scale_ceiling = bool(
            (desired_rep is not None and desired_rep >= 5)
            or (len(kubernetes.all_pods or []) >= 5)
            or (metrics is not None and (getattr(metrics, "replica_count", 0) or 0) >= 5)
        )
        has_normal_latency = bool(metrics is not None and float(getattr(metrics, "latency", 0.0) or 0.0) < 250.0)
        healthy_load_only_no_restart = bool(
            all_pods_verified_healthy
            and not has_direct_scale_err
            and cause in {"cpu_saturation", "traffic_overload", "insufficient_replicas"}
            and (metrics is None or (metrics.http_5xx_rate < 5.0 and metrics.pod_restart_count == 0))
            and (reached_scale_ceiling or has_normal_latency or metrics is None)
        )
        # Protect healthy app pods from blind RESTART_POD when ultra-low RPS (< 12 req/s), low CPU (< 25%),
        # zero pod restarts, and high latency (>= 1000ms) point to downstream I/O or DB slow-query blocking.
        healthy_low_rps_io_no_restart = bool(
            all_pods_verified_healthy
            and not has_direct_scale_err
            and cause == "service_degradation"
            and metrics is not None
            and float(getattr(metrics, "request_rate", 0.0) or 0.0) < 12.0
            and float(getattr(metrics, "cpu", 0.0) or 0.0) < 25.0
            and float(getattr(metrics, "latency", 0.0) or 0.0) >= 1000.0
            and float(getattr(metrics, "http_5xx_rate", 0.0) or 0.0) < 5.0
            and int(getattr(metrics, "pod_restart_count", 0) or 0) == 0
        )

        if (
            not is_untried_rollback
            and action in {"RESTART_POD", "RESTART_DEPLOYMENT", "REPLACE_POD", "NO_ACTION"}
            and cause not in {"dependency_failure", "database_cache_utilization", "probe_configuration_error", "network_degradation", "underutilized"}
            and (
                (prev_act_norm in {"RESTART_POD", "RESTART_DEPLOYMENT"} and previous_action_result in {"FAILED", "PARTIAL"})
                or ("RESTART_POD" in blocked_set and "REPLACE_POD" not in blocked_set)
            )
            and "REPLACE_POD" not in blocked_set
            and not explicit_cb_early
        ):
            if has_pod_failure_evidence:
                action = "REPLACE_POD"
                reason = (
                    f"Hành động {previous_action or 'RESTART_POD'} ở Cấp 1 có kết quả hậu kiểm là {previous_action_result or 'FAILED'}; "
                    "hệ thống đã phân tích RCA lại trên dữ liệu mới và xác nhận bằng chứng lỗi thuộc Pod; leo thang lên Cấp 2: REPLACE_POD (tạo container mới tinh)"
                )
            elif all_pods_verified_healthy:
                action = "NO_ACTION"
                local_cb_tripped = True
                reason = (
                    "Đã kiểm tra toàn bộ Pod hiện tại đều Running/Ready (0 restart, không phát hiện Pod lỗi K8s) — "
                    "không phát hiện Pod hư để thay thế (REPLACE_POD). Ngắt mạch an toàn (Circuit Breaker - NO_ACTION) để tránh xóa nhầm Pod đang phục vụ tải."
                )
            elif cause == "unknown" or getattr(conclusion, "evidence_status", None) == "INSUFFICIENT_EVIDENCE" or getattr(getattr(conclusion, "result", None), "evidence_status", None) == "INSUFFICIENT_EVIDENCE":
                action = "NO_ACTION"
                reason = (
                    f"Hành động {previous_action or 'RESTART_POD'} trước đó có kết quả hậu kiểm là {previous_action_result or 'FAILED'}, "
                    "tuy nhiên kết quả Re-RCA hiện tại chưa đủ bằng chứng xác nhận nguyên nhân do Pod (UNKNOWN / INSUFFICIENT_EVIDENCE). "
                    "Dừng tự động hóa (NO_ACTION) để thu thập thêm dữ liệu hoặc chuyển giao kỹ sư vận hành xử lý theo Playbook."
                )
        elif (
            cause == "storage_exhaustion"
            and ("CLEANUP_STORAGE" in blocked_set or (prev_act_norm == "CLEANUP_STORAGE" and previous_action_result in {"FAILED", "PARTIAL"}))
            and not explicit_cb_early
        ):
            direct_cleanup_err = any(
                token in f"{getattr(item, 'failure_reason', '') or ''} {getattr(item, 'verification_result', '') or ''}".lower()
                for item in (action_history.history if action_history else [])
                if _canonicalize_action_name(getattr(item, "action", None)) == "CLEANUP_STORAGE"
                for token in ("403", "forbidden", "not found", "timeout", "unsupported", "disallowed")
            )
            ev_texts = [
                str(e).lower()
                for e in (getattr(conclusion, "evidence", None) or getattr(conclusion, "evidence_for", None) or [])
            ]
            has_pvc_exhaustion = any("pvc" in t or "persistentvolume" in t for t in ev_texts) or bool(
                getattr(kubernetes, "has_local_storage", False)
            )
            is_stateful = bool(getattr(kubernetes, "workload_type", None) and kubernetes.workload_type.lower() == "statefulset")
            if not direct_cleanup_err and not has_pvc_exhaustion and not is_stateful and "REPLACE_POD" not in blocked_set:
                action = "REPLACE_POD"
                reason = (
                    "Hành động dọn dẹp lưu trữ (CLEANUP_STORAGE) ở Cấp 1 chưa hạ được dung lượng ổ đĩa; "
                    "hệ thống Re-RCA và chuyển sang thay thế Pod (REPLACE_POD) để cấp lại container/emptyDir sạch."
                )
            else:
                action = "NO_ACTION"
                local_cb_tripped = True
                reason = (
                    "Hành động dọn dẹp lưu trữ (CLEANUP_STORAGE) thất bại hoặc ổ đĩa PVC/StatefulSet không thể thu hồi tự động; "
                    "kích hoạt Cầu dao an toàn (Circuit Breaker - NO_ACTION) để kỹ sư kiểm tra dung lượng lưu trữ."
                )
        elif (
            not is_untried_rollback
            and cause == "insufficient_replicas"
            and "SCALE_REPLICAS" in blocked_set
            and not explicit_cb_early
        ):
            if has_observed_unhealthy_pod and "REPLACE_POD" not in blocked_set:
                action = "REPLACE_POD"
                reason = (
                    "Mở rộng bản sao (SCALE_REPLICAS) thất bại nhưng Re-RCA phát hiện có Pod đang bất ổn/NotReady; "
                    "chuyển sang thay thế Pod lỗi (REPLACE_POD) thay vì khởi động lại Pod đang chạy khỏe."
                )
            else:
                action = "NO_ACTION"
                local_cb_tripped = True
                reason = (
                    "Không thể mở rộng bản sao (SCALE_REPLICAS bị khóa/thất bại) và không có Pod lỗi cần thay thế; "
                    "kích hoạt Cầu dao an toàn (Circuit Breaker - NO_ACTION) để tránh restart nhầm Pod đang phục vụ."
                )
        elif (
            not is_untried_rollback
            and "SCALE_REPLICAS" in blocked_set
            and not explicit_cb_early
            and cause != "underutilized"
        ):
            if healthy_load_only_no_restart or healthy_low_rps_io_no_restart or "RESTART_POD" in blocked_set:
                action = "NO_ACTION"
                local_cb_tripped = True
                reason = (
                    "Đã kiểm tra toàn bộ Pod hiện tại đều Running/Ready (0 restart, HTTP 5xx < 5%) và SCALE_REPLICAS "
                    "đã chạm trần/không giảm được tải thuần; không phát hiện Pod hư hay treo để khởi động lại (RESTART_POD). "
                    "Kích hoạt Cầu dao an toàn (Circuit Breaker - NO_ACTION) để bảo vệ kết nối đang phục vụ."
                )
            else:
                action = "RESTART_POD"
                reason = (
                    "Hành động mở rộng bản sao (SCALE_REPLICAS) ở Bậc 1 chưa khắc phục được độ trễ/suy giảm hiệu năng; "
                    "hệ thống phân tích RCA lại và leo thang lên Bậc 2: RESTART_POD để giải phóng tiến trình bị treo."
                )

        # Reassess an unsuccessful or partially successful non-escalated action (e.g., SCALE_REPLICAS).
        elif not is_untried_rollback and previous_action_result in {"FAILED", "PARTIAL"} and action == prev_act_norm:
            hist_items = list(action_history.history) if action_history else []
            if any(getattr(item, "executed_at", None) for item in hist_items):
                hist_items.sort(key=lambda item: str(getattr(item, "executed_at", "") or ""), reverse=True)

            # Count consecutive failed SCALE_REPLICAS only since the most recent SUCCESS action,
            # so older recovery cycles before a clean scale-down do not poison the next burst test.
            scale_fail_count = 0
            for item in hist_items:
                item_res = str(getattr(item, "result", "") or "").upper()
                item_act = str(getattr(item, "action", "") or "").upper()
                if item_res == "SUCCESS":
                    break
                if item_act == "SCALE_REPLICAS" and item_res == "FAILED":
                    scale_fail_count += 1
            effective_current_rep = (
                desired_rep
                if (desired_rep is not None and desired_rep >= 1)
                else (len(kubernetes.all_pods or []) or 1)
            )
            has_staircase_history = bool(
                action_history and (action_history.history or action_history.blocked_actions)
            )
            has_crashloop_pod = (
                getattr(kubernetes, "pod_status", None) in {"CrashLoopBackOff", "Error", "OOMKilled"}
                or any(
                    str(getattr(p, "status", "Running") or "Running").strip().lower()
                    in {"crashloopbackoff", "error", "oomkilled", "failed"}
                    for p in (getattr(kubernetes, "all_pods", None) or [])
                )
            )
            is_clean_staircase_load = (
                action == "SCALE_REPLICAS"
                and not has_direct_scale_err
                and max(scale_fail_count, 1) < 2
                and target_replicas is not None
                and target_replicas > effective_current_rep
                and cause in {"traffic_overload", "cpu_saturation", "insufficient_replicas", "service_degradation"}
                and (kubernetes.restart_count < 3)
                and not has_crashloop_pod
                and (not kubernetes.pod_status or kubernetes.pod_status == "Running")
                and (metrics is None or metrics.http_5xx_rate < 5.0)
                and has_staircase_history
                and (
                    cause in {"traffic_overload", "cpu_saturation", "insufficient_replicas"}
                    or (metrics is not None and (metrics.request_rate >= 30.0 or metrics.cpu >= 35.0))
                )
            )
            if is_clean_staircase_load:
                reason = (
                    f"Lần SCALE_REPLICAS trước đã thực thi trên Kubernetes nhưng lưu lượng/tải vẫn tăng ({target_replicas} replicas được duyệt tiếp); "
                    f"không phát hiện lỗi Pod hay HTTP 5xx nên tiếp tục mở rộng bậc thang lên {target_replicas} replicas."
                )
            elif action == "SCALE_REPLICAS" and has_staircase_history:
                if (
                    "RESTART_POD" not in blocked_set
                    and not explicit_cb_early
                    and not healthy_load_only_no_restart
                    and not healthy_low_rps_io_no_restart
                ):
                    action = "RESTART_POD"
                    reason = (
                        "Mở rộng bản sao (SCALE_REPLICAS) trước đó chưa khắc phục được sự cố (đã chạm giới hạn thử scale, gặp lỗi K8s hoặc không thuộc kịch bản tải tăng thuần); "
                        "chuyển sang hành động RESTART_POD để xử lý tiến trình."
                    )
                else:
                    action = "NO_ACTION"
                    local_cb_tripped = True
                    reason = (
                        "Đã kiểm tra toàn bộ Pod hiện tại đều Running/Ready (0 restart, HTTP 5xx < 5%) hoặc hành động thay thế đã bị chặn; "
                        "không khởi động lại nhầm Pod khỏe — kích hoạt rào chắn Circuit Breaker (NO_ACTION)."
                    )
            else:
                successful_retry = any(
                    (item.executed_action or item.recommended_action) == action
                    and item.action_result == "SUCCESS"
                    and normalize_cause(item.confirmed_root_cause or item.root_cause) == cause
                    for item in historical.incidents
                )
                current_evidence = [
                    item for item in (getattr(conclusion, "evidence", None) or getattr(conclusion, "evidence_for", None) or [])
                    if not str(item).startswith("Similar incident")
                    and not str(item).startswith("Previous ")
                ]
                conf_score = getattr(conclusion, "confidence", None) or getattr(getattr(conclusion, "result", None), "confidence", 0.0)
                strong_new_evidence = (
                    conf_score >= 0.75 and len(current_evidence) >= 2
                )
                if not successful_retry and not strong_new_evidence:
                    if (
                        action == "SCALE_REPLICAS"
                        and has_staircase_history
                        and "RESTART_POD" not in blocked_set
                        and not explicit_cb_early
                        and not healthy_load_only_no_restart
                    ):
                        action = "RESTART_POD"
                        reason = (
                            "Mở rộng bản sao (SCALE_REPLICAS) trước đó chưa khắc phục được sự cố và không thuộc kịch bản tải tăng thuần; "
                            "chuyển sang hành động RESTART_POD để xử lý tiến trình."
                        )
                    else:
                        action = "NO_ACTION"
                        if healthy_load_only_no_restart:
                            local_cb_tripped = True
                        reason = (
                            "Đã kiểm tra toàn bộ Pod đều Running/Ready (0 restart, HTTP 5xx < 5%), không có Pod hư cần RESTART_POD; "
                            "kích hoạt NO_ACTION an toàn."
                            if healthy_load_only_no_restart
                            else (
                                f"Hành động {previous_action} trước đó có kết quả là {previous_action_result}; "
                                "không ưu tiên lặp lại vì bằng chứng hiện tại chưa đủ mạnh để đảm bảo an toàn"
                            )
                        )
                elif strong_new_evidence:
                    reason = (
                        f"Although previous {previous_action} result was {previous_action_result}, "
                        f"strong current signals independently support this action under the new conditions "
                        f"(Mặc dù hành động {previous_action} trước đó có kết quả là {previous_action_result}, "
                        "nhưng nhiều tín hiệu mới ủng hộ mạnh mẽ hành động này trong điều kiện mới)"
                    )

        # Safeguard: Dependency failure, Database cache, or Probe config error must NEVER be escalated to restart/replace/scale target
        if cause in {"dependency_failure", "database_cache_utilization", "probe_configuration_error"}:
            action = "NO_ACTION"
            if cause == "database_cache_utilization":
                reason = "Mức RAM cao (~96%) là bộ nhớ đệm WiredTiger chuẩn của MongoDB. Duy trì giám sát an toàn, không can thiệp hạ tầng để đảm bảo tính sẵn sàng của cơ sở dữ liệu."
            elif cause == "probe_configuration_error":
                reason = "Cấu hình Health Probe quá chặt trong Deployment YAML (ứng dụng vẫn khỏe); giữ nguyên Pod (NO_ACTION) và hướng dẫn kỹ sư nới timeoutSeconds/initialDelaySeconds."
            else:
                reason = "Phát hiện lỗi dịch vụ phụ thuộc thượng nguồn (Dependency Failure); không thực hiện can thiệp tự động (Restart/Replace/Scale) trên workload này để bảo vệ an toàn hệ thống."
        elif cause == "network_degradation" and action in {"RESTART_POD", "REPLACE_POD", "RESTART_DEPLOYMENT", "SCALE_REPLICAS"}:
            action = "NO_ACTION"
            reason = (
                "Phát hiện suy giảm kết nối mạng tầng cụm/Node; không thực hiện restart/replace/scale container ứng dụng, "
                "chuyển qua Audit để kiểm tra CNI/DNS/NetworkPolicy hoặc lưu lượng nguồn."
            )
        elif cause == "underutilized":
            action, target_replicas, reason = self._resolve_underutilized_action(
                kubernetes=kubernetes,
                desired_rep=desired_rep,
                avail_rep=avail_rep,
                metrics=metrics,
            )

        # Safeguard: Never auto-scale StatefulSets / primary DBs (avoids 403 RBAC & replica-set quorum risk)
        is_stateful_or_primary_db = (
            (getattr(kubernetes, "workload_type", "") or "").strip().lower() == "statefulset"
            or bool(kubernetes_analysis and kubernetes_analysis.is_primary_database)
            or any(
                getattr(getattr(p, "controller", None), "owner_kind", "").strip().lower() == "statefulset"
                or getattr(getattr(p, "controller", None), "workload_type", "").strip().lower() == "statefulset"
                for p in (getattr(kubernetes, "all_pods", None) or [])
            )
        )
        if action == "SCALE_REPLICAS" and is_stateful_or_primary_db:
            action = "NO_ACTION"
            target_replicas = None
            reason = (
                "Không tự động điều chỉnh số replica (SCALE_REPLICAS) đối với StatefulSet / cơ sở dữ liệu có trạng thái "
                "để đảm bảo an toàn Quorum và tránh lỗi phân quyền K8s; chuyển sang giám sát hoặc xử lý theo Playbook thủ công."
            )

        # ========================================================
        # BẬC THANG CẤP 3: Sau khi REPLACE_POD cũng thất bại -> Node Recovery (DRAIN_NODE) hoặc Circuit Breaker (NO_ACTION)
        # ========================================================
        target_type = None
        target_name = None
        target_id = None
        target_node = None
        faulty_node_id = None
        recommended_dest_node = None
        dest_node_id = None
        is_primary = False
        exit_code_137 = False
        node_pressure = False

        if kubernetes_analysis:
            target_name = preferred_pod_name or kubernetes_analysis.target_pod_name
            target_id = kubernetes_analysis.target_pod_id
            target_node = kubernetes_analysis.target_node_name
            faulty_node_id = kubernetes_analysis.target_node_id
            recommended_dest_node = kubernetes_analysis.recommended_destination_node
            dest_node_id = kubernetes_analysis.destination_node_id
            # Gating: Stateless Deployments are never primary databases
            is_deploy = (kubernetes.workload_type and kubernetes.workload_type.lower() == "deployment") or (
                kubernetes.deployment is not None
            )
            is_primary = False if is_deploy else bool(kubernetes_analysis.is_primary_database)
            exit_code_137 = kubernetes_analysis.exit_code_137_detected
            node_pressure = kubernetes_analysis.target_node_pressure
        elif preferred_pod_name:
            target_name = preferred_pod_name

        circuit_breaker_tripped = local_cb_tripped
        latest_err = _extract_latest_failure_detail(action_history)
        detail_suffix = f" Lỗi gần nhất: {latest_err}." if latest_err else ""
        cause_label_vi = getattr(conclusion, "cause_label_vi", None) or RootCauseAnalysisAgent.CAUSE_LABELS_VI.get(cause, getattr(conclusion, "cause_label", cause))

        is_pod_lifecycle_action = action in {"RESTART_POD", "REPLACE_POD"}
        replace_failed = is_pod_lifecycle_action and (
            (prev_act_norm == "REPLACE_POD" and previous_action_result in {"FAILED", "PARTIAL"})
            or "REPLACE_POD" in blocked_set
            or consecutive_failures >= 3
        )

        if (
            (action_history or replace_failed)
            and not is_untried_rollback
            and (action != "SCALE_REPLICAS" or cause != "underutilized")
        ):
            explicit_cb = bool(action_history and action_history.circuit_breaker_tripped)
            
            # Additional Safety Checks for DRAIN_NODE (Audit 4)
            pdb_blocks_eviction = bool(
                getattr(kubernetes, "pdb_blocks_eviction", False)
                or (getattr(kubernetes, "disruptions_allowed", None) is not None and getattr(kubernetes, "disruptions_allowed", 1) <= 0)
                or any("poddisruptionbudget" in str(ev).lower() and ("cannot evict" in str(ev).lower() or "0 disruptions allowed" in str(ev).lower()) for ev in (kubernetes.events or []))
            )
            has_unmovable_storage = bool(
                getattr(kubernetes, "has_local_storage", False)
                or any("local storage" in str(ev).lower() or "cannot migrate pvc" in str(ev).lower() for ev in (kubernetes.events or []))
            )
            is_same_destination = bool(recommended_dest_node and target_node and recommended_dest_node == target_node)

            can_reschedule_to_healthy_node = (
                not explicit_cb
                and not is_primary
                and not pdb_blocks_eviction
                and not has_unmovable_storage
                and not is_same_destination
                and consecutive_failures <= 3
                and "DRAIN_NODE" not in blocked_set
                and node_pressure
                and bool(recommended_dest_node)
            )

            if replace_failed and can_reschedule_to_healthy_node:
                action = "DRAIN_NODE"
                circuit_breaker_tripped = False
                reason = (
                    f"Sau khi thử thay thế Pod (REPLACE_POD) không hiệu quả, kết quả phân tích RCA lại phát hiện Node '{target_node}' "
                    f"đang suy thoái tài nguyên (Node Pressure); leo thang lên Cấp 3: DRAIN_NODE để cô lập Node lỗi và điều phối Pod sang Node khỏe '{recommended_dest_node}'."
                )
            elif explicit_cb or replace_failed:
                circuit_breaker_tripped = True
                action = "NO_ACTION"
                safety_notes = []
                if pdb_blocks_eviction:
                    safety_notes.append("PodDisruptionBudget không cho phép trục xuất Pod (0 disruptions allowed)")
                if has_unmovable_storage:
                    safety_notes.append("Workload sử dụng PersistentVolume cục bộ không thể di dời")
                if is_same_destination:
                    safety_notes.append("Không thể chọn lại chính Node lỗi làm Node đích")
                if not recommended_dest_node:
                    safety_notes.append(f"Cụm hiện chỉ có 1 Node '{target_node or 'minikube'}', không có Node dự phòng an toàn")
                
                safety_note_str = f" ({'; '.join(safety_notes)})" if safety_notes else ""
                reason = (
                    f"Đã thử các hành động tự khắc phục trước đó nhưng sự cố vẫn tiếp diễn{safety_note_str}. "
                    f"Kích hoạt Cầu dao an toàn (Circuit Breaker - NO_ACTION) để tránh lặp vô hạn và chuyển sang quy trình kiểm tra thủ công.{detail_suffix}"
                )
            elif action in blocked_set:
                blocked_name = action
                circuit_breaker_tripped = True
                action = "NO_ACTION"
                reason = (
                    f"Hành động '{blocked_name}' tạm khóa do đã thất bại trước đó. "
                    f"Kích hoạt Cầu dao an toàn (Circuit Breaker - NO_ACTION) để tránh lặp lại.{detail_suffix}"
                )

        # ========================================================
        # Target & Playbook Resolution
        # ========================================================
        if action in {"RESTART_DEPLOYMENT", "ROLLBACK_DEPLOYMENT", "SCALE_REPLICAS", "TEMPORARY_IP_BLOCK"}:
            target_type = "DEPLOYMENT"
            target_name = kubernetes.workload_name or (kubernetes.deployment.version if kubernetes.deployment else None) or "deployment"
            target_id = kubernetes.workload_id or target_id
        elif target_name or kubernetes.pod_status or kubernetes.restart_count > 0:
            target_type = "POD"
            if not target_name:
                target_name = kubernetes.workload_name or "pod"
        elif kubernetes.deployment:
            target_type = "DEPLOYMENT"
            target_name = kubernetes.workload_name or kubernetes.deployment.version or "deployment"
            target_id = kubernetes.workload_id or target_id

        tried_actions_for_pb = list(dict.fromkeys([
            *( [ item.action for item in (action_history.history if action_history else []) if getattr(item, "action", None) ] ),
            *( [previous_action] if previous_action else [] ),
        ]))

        manual_playbook: list[str] = []
        if circuit_breaker_tripped or action == "NO_ACTION":
            manual_playbook = _build_manual_playbook(
                cause=cause,
                target_name=target_name,
                workload_name=kubernetes.workload_name,
                workload_type=kubernetes.workload_type,
                namespace=kubernetes.namespace,
                target_node=target_node,
                recommended_dest_node=recommended_dest_node,
                is_primary=is_primary,
                exit_code_137=exit_code_137,
                tried_actions=tried_actions_for_pb,
                latest_err=latest_err,
            )

        blocked_source_ip = (
            str(security.source_ip).strip()
            if action == "TEMPORARY_IP_BLOCK" and security and getattr(security, "source_ip", None)
            else ""
        ) or None

        action_params = ActionParameters(
            faulty_pod_id=target_id if target_type == "POD" else None,
            faulty_pod_name=target_name if target_type == "POD" else None,
            faulty_node_id=faulty_node_id,
            faulty_node_name=target_node,
            recommended_destination_node=recommended_dest_node,
            destination_node_id=dest_node_id,
            target_replicas=target_replicas if action == "SCALE_REPLICAS" else None,
            ip=blocked_source_ip,
            source_ip=blocked_source_ip,
            duration_minutes=15 if blocked_source_ip else None,
            is_primary_database=is_primary,
            consecutive_failures=consecutive_failures,
            circuit_breaker_tripped=circuit_breaker_tripped,
            blocked_actions=sorted(blocked_set),
            manual_playbook=manual_playbook,
        )

        priority = "CRITICAL" if circuit_breaker_tripped else (getattr(conclusion, "severity", None) or getattr(getattr(conclusion, "result", None), "severity", "LOW"))

        return RecommendationResult(
            action=action,
            reason=reason,
            priority=priority,
            target_type=target_type,
            target_name=target_name,
            target_id=target_id,
            target_node=target_node,
            action_parameters=action_params,
        )
