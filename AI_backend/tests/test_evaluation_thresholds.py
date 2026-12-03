from pathlib import Path
import tempfile
import torch

from app.models.gru import ModelConfig, MultiHeadGRU
from app.services.evaluation_service import FEATURES, evaluate_checkpoint_file


def _write_dummy_checkpoint(path: Path, per_risk_thresholds: dict[str, float] | None) -> None:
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
        for param in model.parameters():
            param.zero_()
        # Set bias logits such that sigmoid(0.8) ~= 0.690 for high_latency (index 3)
        # and sigmoid(2.2) ~= 0.900 for scale_down_candidate (index 6).
        model.risk_heads[3].bias.fill_(0.8)
        model.risk_heads[6].bias.fill_(2.2)

    ckpt = {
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
        "risk_threshold": 0.97,
    }
    if per_risk_thresholds is not None:
        ckpt["per_risk_thresholds"] = per_risk_thresholds
    torch.save(ckpt, path)


def _write_single_row_csv(csv_path: Path) -> None:
    header = ["instance", "service_id", "episode_id", "split"]
    for step in range(1, 13):
        header.extend(f"t{step:02d}_{feat}" for feat in FEATURES)
    risks = [
        "cpu_overload",
        "oom",
        "disk_full",
        "high_latency",
        "http_5xx_spike",
        "traffic_overload",
        "scale_down_candidate",
    ]
    header.extend(f"label_{r}" for r in risks)
    row = ["s1", "svc", "ep1", "test"] + ["0.0"] * (12 * len(FEATURES)) + ["0", "0", "0", "1", "0", "0", "0"]
    csv_path.write_text(",".join(header) + "\n" + ",".join(row) + "\n", encoding="utf-8")


def test_evaluate_checkpoint_uses_per_risk_thresholds() -> None:
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_path = Path(tmp_dir)
        csv_path = tmp_path / "mini_test.csv"
        _write_single_row_csv(csv_path)

        ckpt_path = tmp_path / "dummy_per_risk.pth"
        thresholds = {
            "cpu_overload": 0.91,
            "oom": 0.96,
            "disk_full": 0.66,
            "high_latency": 0.58,
            "http_5xx_spike": 0.85,
            "traffic_overload": 0.78,
            "scale_down_candidate": 0.97,
        }
        _write_dummy_checkpoint(ckpt_path, thresholds)

        result = evaluate_checkpoint_file(ckpt_path, test_csv_path=csv_path)
        assert result["evaluated"] is True
        assert result["threshold_mode"] == "per_risk"
        assert result["per_risk_thresholds"] == thresholds
        # high_latency prob ~= 0.69 >= 0.58 -> TP=1 (would be FN=1 if using scalar 0.97)
        assert result["per_risk"]["high_latency"]["recall"] == 100.0
        # scale_down_candidate prob ~= 0.90 < 0.97 -> TN=1, FPR=0%
        assert result["per_risk"]["scale_down_candidate"]["false_positive_rate"] == 0.0


def test_evaluate_checkpoint_falls_back_to_scalar_threshold() -> None:
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_path = Path(tmp_dir)
        csv_path = tmp_path / "mini_test.csv"
        _write_single_row_csv(csv_path)

        ckpt_path = tmp_path / "dummy_scalar.pth"
        _write_dummy_checkpoint(ckpt_path, None)

        result = evaluate_checkpoint_file(ckpt_path, test_csv_path=csv_path)
        assert result["evaluated"] is True
        assert result["threshold_mode"] == "scalar"
        assert result["per_risk"]["high_latency"]["recall"] == 0.0
