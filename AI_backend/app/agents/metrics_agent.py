from __future__ import annotations

from typing import Any

from app.schemas.metrics import MetricPoint, MetricsAnalysisResult
from app.schemas.prediction import GRUMetricPoint


def _estimate_linear_slope(
    values: list[float],
    steep_threshold: float,
    steady_threshold: float,
) -> dict[str, Any]:
    """Estimate OLS linear slope per timestep across the telemetry window."""
    n = len(values)
    start = float(values[0]) if n else 0.0
    end = float(values[-1]) if n else 0.0
    delta = end - start
    if n < 2:
        return {
            "slope": 0.0,
            "start": round(start, 2),
            "end": round(end, 2),
            "delta": round(delta, 2),
            "trend": "STABLE",
            "label_vi": "Ổn định",
        }

    mean_x = (n - 1) / 2.0
    mean_y = sum(values) / n
    denom = sum((i - mean_x) ** 2 for i in range(n))
    slope = (
        sum((i - mean_x) * (float(v) - mean_y) for i, v in enumerate(values)) / denom
        if denom > 0
        else 0.0
    )
    if slope >= steep_threshold:
        trend, label_vi = "STEEP_UPWARD", "Tăng dốc đứng"
    elif slope >= steady_threshold:
        trend, label_vi = "STEADY_INCREASE", "Tăng đều"
    elif slope <= -steep_threshold:
        trend, label_vi = "STEEP_DOWNWARD", "Giảm nhanh"
    elif slope <= -steady_threshold:
        trend, label_vi = "DECREASING", "Đang giảm"
    else:
        trend, label_vi = "STABLE", "Ổn định"

    return {
        "slope": round(slope, 3),
        "start": round(start, 2),
        "end": round(end, 2),
        "delta": round(delta, 2),
        "trend": trend,
        "label_vi": label_vi,
    }


class MetricsAnalysisAgent:
    def analyze(
        self, current: MetricPoint, history: list[GRUMetricPoint] | None = None
    ) -> MetricsAnalysisResult:
        findings: list[str] = []
        causes: set[str] = set()
        trend_slopes: dict[str, dict[str, Any]] = {}

        checks = [
            (current.cpu >= 90, f"Mức sử dụng CPU ở ngưỡng nguy hiểm ({current.cpu:.1f}%)", "cpu_saturation"),
            (current.ram >= 92, f"Mức sử dụng RAM ở ngưỡng nguy hiểm ({current.ram:.1f}%)", "memory_exhaustion"),
            (current.disk >= 92, f"Mức sử dụng ổ đĩa ở ngưỡng nguy hiểm ({current.disk:.1f}%)", "storage_exhaustion"),
            (current.latency >= 650, f"Độ trễ xử lý cao hơn bình thường ({current.latency:.1f} ms)", "service_degradation"),
            (current.http_5xx_rate >= 5, f"Tỷ lệ lỗi HTTP 5xx ở mức cao ({current.http_5xx_rate:.2f}%)", "application_failure"),
            (current.request_rate >= 900, f"Lưu lượng yêu cầu (Request rate) tăng cao ({current.request_rate:.1f})", "traffic_overload"),
        ]
        for condition, finding, cause in checks:
            if condition:
                findings.append(finding)
                causes.add(cause)

        if history and len(history) > 1:
            first = history[0]
            trend_slopes = {
                "cpu": _estimate_linear_slope([float(p.cpu) for p in history], steep_threshold=2.0, steady_threshold=0.4),
                "ram": _estimate_linear_slope([float(p.ram) for p in history], steep_threshold=2.0, steady_threshold=0.4),
                "latency": _estimate_linear_slope([float(p.latency) for p in history], steep_threshold=30.0, steady_threshold=5.0),
                "request_rate": _estimate_linear_slope([float(p.request_rate) for p in history], steep_threshold=30.0, steady_threshold=5.0),
                "http_5xx_rate": _estimate_linear_slope([float(p.http_5xx_rate) for p in history], steep_threshold=1.0, steady_threshold=0.2),
            }
            trends = [
                ("CPU", first.cpu, current.cpu, 15, trend_slopes["cpu"]),
                ("RAM", first.ram, current.ram, 15, trend_slopes["ram"]),
                ("Độ trễ (Latency)", first.latency, current.latency, 250, trend_slopes["latency"]),
                ("Lưu lượng truy cập", first.request_rate, current.request_rate, 250, trend_slopes["request_rate"]),
            ]
            for name, start, end, delta, slope_meta in trends:
                if end - start >= delta:
                    findings.append(
                        f"{name} tăng nhanh đột biến ({start:.1f} lên {end:.1f}; "
                        f"độ dốc tuyến tính {slope_meta['slope']:+.2f}/bước - {slope_meta['label_vi']})"
                    )

            # Fine-grained slope analysis for memory exhaustion
            if current.ram >= 90 and current.ram - first.ram >= 15:
                ram_slope = float(trend_slopes["ram"]["slope"])
                slope_label = "STEEP_UPWARD (Dốc đứng)" if ram_slope >= 2.0 else "STEADY_INCREASE (Tăng đều)"
                findings.append(
                    f"Xu hướng RAM tăng dốc {slope_label} (+{current.ram - first.ram:.1f}% "
                    f"qua {len(history)} mốc đo), chạm mức bão hòa ({current.ram:.1f}%)"
                )
                causes.add("memory_exhaustion")

        return MetricsAnalysisResult(
            status="ABNORMAL" if findings else "NORMAL",
            findings=findings or ["Các chỉ số viễn trắc nằm trong ngưỡng an toàn"],
            suspected_causes=sorted(causes),
            trend_slopes=trend_slopes,
        )
