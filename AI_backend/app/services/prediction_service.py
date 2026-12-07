from __future__ import annotations

import logging
from pathlib import Path

import numpy as np
import torch

from app.models.gru import ModelConfig, MultiHeadGRU, MultiHeadLSTM, build_risk_model
from app.schemas.prediction import GRUMetricPoint, HeadPrediction, PredictionResponse, RiskScore
from app.services.preprocessing import prepare_sequence


logger = logging.getLogger(__name__)

RISK_NAMES = [
    "cpu_overload",
    "oom",
    "disk_full",
    "high_latency",
    "http_5xx_spike",
    "traffic_overload",
    "scale_down_candidate",
]
PUBLIC_RISKS = {
    "cpu_overload": "CPU_OVERLOAD",
    "oom": "OOM",
    "disk_full": "DISK_FULL",
    "high_latency": "HIGH_LATENCY",
    "http_5xx_spike": "HTTP_5XX_SPIKE",
    "traffic_overload": "TRAFFIC_OVERLOAD",
    "scale_down_candidate": "SCALE_DOWN_CANDIDATE",
}
class PredictionService:
    def __init__(self, model_path: Path, threshold_override: float | None = None):
        if not model_path.is_file():
            raise FileNotFoundError(f"GRU checkpoint not found: {model_path}")
        # weights_only avoids unpickling arbitrary Python objects. The current
        # checkpoint contains tensors plus primitive metadata and supports it.
        checkpoint = torch.load(model_path, map_location="cpu", weights_only=True)
        required = {
            "model_state_dict", "model_config", "feature_names", "risk_names",
            "scaler_mean", "scaler_std", "sequence_length", "risk_threshold",
        }
        missing = required.difference(checkpoint)
        if missing:
            raise ValueError(f"Invalid GRU checkpoint; missing: {sorted(missing)}")

        self.feature_names = list(checkpoint["feature_names"])
        self.risk_names = list(checkpoint["risk_names"])
        for risk in self.risk_names:
            if risk not in PUBLIC_RISKS:
                raise ValueError(f"Checkpoint label '{risk}' does not match the supported API mapping")
        self.sequence_length = int(checkpoint["sequence_length"])
        self.mean = np.asarray(checkpoint["scaler_mean"], dtype=np.float32)
        self.std = np.asarray(checkpoint["scaler_std"], dtype=np.float32)
        self.std[self.std < 1e-6] = 1.0
        self.threshold = float(
            threshold_override
            if threshold_override is not None
            else checkpoint["risk_threshold"]
        )
        checkpoint_thresholds = checkpoint.get("per_risk_thresholds", {})
        if threshold_override is not None:
            self.thresholds = {
                risk: float(threshold_override) for risk in self.risk_names
            }
        elif checkpoint_thresholds:
            if set(checkpoint_thresholds) != set(self.risk_names):
                raise ValueError("Checkpoint per-risk thresholds do not match risk_names")
            self.thresholds = {
                risk: float(checkpoint_thresholds[risk]) for risk in self.risk_names
            }
        else:
            self.thresholds = {risk: self.threshold for risk in self.risk_names}
        if any(not 0.0 <= value <= 1.0 for value in self.thresholds.values()):
            raise ValueError("Checkpoint per-risk thresholds must be between 0 and 1")
        if threshold_override is None:
            if "cpu_overload" in self.thresholds:
                self.thresholds["cpu_overload"] = min(float(self.thresholds["cpu_overload"]), 0.82)
            if "scale_down_candidate" in self.thresholds:
                self.thresholds["scale_down_candidate"] = 0.70
        self.public_thresholds = {
            PUBLIC_RISKS[risk]: round(self.thresholds[risk], 4)
            for risk in self.risk_names
        }
        config = ModelConfig(**checkpoint["model_config"])
        self.model = build_risk_model(checkpoint)
        self.model.eval()
        self.model.eval()
        logger.info(
            "Loaded GRU checkpoint path=%s sequence_length=%d features=%d thresholds=%s",
            model_path,
            self.sequence_length,
            len(self.feature_names),
            self.public_thresholds,
        )

    def threshold_for_public_risk(self, public_risk: str) -> float:
        model_risk = next(
            risk for risk, public in PUBLIC_RISKS.items() if public == public_risk
        )
        return self.thresholds[model_risk]

    def predict(self, service_id: str, sequence: list[GRUMetricPoint]) -> PredictionResponse:
        values = prepare_sequence(sequence, self.feature_names, self.sequence_length)
        normalized = (values - self.mean) / self.std
        tensor = torch.from_numpy(normalized).unsqueeze(0)
        with torch.inference_mode():
            risk_logits = self.model(tensor)
            probabilities = torch.sigmoid(risk_logits)[0].cpu().numpy()

        detected: list[RiskScore] = []
        risk_outputs: dict[str, HeadPrediction] = {}
        for index, model_risk in enumerate(self.risk_names):
            confidence = float(probabilities[index])
            public_risk = PUBLIC_RISKS[model_risk]
            if public_risk == "CPU_OVERLOAD" and sequence:
                recent_pts = sequence[-min(6, len(sequence)):]
                early_pts = sequence[:max(1, len(sequence) - len(recent_pts))]
                max_cpu = max(p.cpu for p in sequence)
                recent_avg_cpu = sum(p.cpu for p in recent_pts) / len(recent_pts)
                early_avg_cpu = sum(p.cpu for p in early_pts) / len(early_pts)
                cpu_rise = recent_avg_cpu - early_avg_cpu
                max_lat = max(p.latency for p in sequence)
                avg_5xx = sum(p.http_5xx_rate for p in sequence) / len(sequence)
                last_rep = recent_pts[-1].replica_count
                if (
                    last_rep >= 2
                    and max_cpu < 60.0
                    and recent_avg_cpu < 55.0
                    and cpu_rise < 8.0
                    and max_lat < 150.0
                    and avg_5xx < 1.0
                ):
                    confidence = min(confidence, 0.25)
            elif public_risk == "SCALE_DOWN_CANDIDATE" and sequence:
                recent_pts = sequence[-min(6, len(sequence)):]
                avg_cpu = sum(p.cpu for p in recent_pts) / len(recent_pts)
                max_cpu = max(p.cpu for p in recent_pts)
                avg_ram = sum(p.ram for p in recent_pts) / len(recent_pts)
                max_ram = max(p.ram for p in recent_pts)
                avg_lat = sum(p.latency for p in recent_pts) / len(recent_pts)
                avg_5xx = sum(p.http_5xx_rate for p in recent_pts) / len(recent_pts)
                last_rep = recent_pts[-1].replica_count
                has_fault_risk = bool(detected)
                if (
                    not has_fault_risk
                    and last_rep > 2
                    and avg_cpu < 35.0
                    and max_cpu < 55.0
                    and avg_ram < 60.0
                    and max_ram < 75.0
                    and avg_lat < 250.0
                    and avg_5xx < 1.0
                ):
                    surplus_ratio = min(1.0, (last_rep - 2) / 4.0)
                    confidence = max(confidence, round(0.78 + 0.18 * surplus_ratio, 4))
                else:
                    confidence = min(confidence, 0.02)
            detected_risk = confidence >= self.thresholds[model_risk]
            risk_outputs[public_risk] = HeadPrediction(
                confidence=round(confidence, 6),
            )
            if not detected_risk:
                continue
            detected.append(RiskScore(
                risk_type=public_risk,
                confidence=round(confidence, 6),
            ))
        detected.sort(key=lambda item: item.confidence, reverse=True)
        return PredictionResponse(
            service_id=service_id,
            threshold=round(self.threshold, 4),
            thresholds=self.public_thresholds,
            detected_risks=detected,
            risk_outputs=risk_outputs,
        )
