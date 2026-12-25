#!/usr/bin/env python3
import argparse
import json
from pathlib import Path

import joblib
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler


ROOT = Path(__file__).resolve().parents[1]
MODEL_PATH = ROOT / "signvision_isl_inference_bundle/models/sign_classifier.joblib"
METADATA_PATH = ROOT / "signvision_isl_inference_bundle/models/model_metadata.json"
DEFAULT_OUTPUT = ROOT / "web/public/models/sign_classifier.json"
FRAME_COUNT = 16
FEATURES_PER_FRAME = 154


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()

    pipeline = joblib.load(MODEL_PATH)
    if list(pipeline.named_steps) != ["scaler", "classifier"]:
        raise ValueError("Expected the trained StandardScaler + classifier pipeline.")

    scaler = pipeline.named_steps["scaler"]
    classifier = pipeline.named_steps["classifier"]
    if not isinstance(scaler, StandardScaler) or not isinstance(classifier, LogisticRegression):
        raise ValueError("Browser inference supports only the existing StandardScaler + LogisticRegression model.")

    metadata = json.loads(METADATA_PATH.read_text(encoding="utf-8"))
    feature_count = FRAME_COUNT * FEATURES_PER_FRAME
    classes = [
        metadata["id_to_class"][str(int(class_id))]
        for class_id in classifier.classes_
    ]
    if len(classes) != 23 or classifier.coef_.shape != (23, feature_count):
        raise ValueError("The classifier shape or class count differs from the verified 23-class model.")
    if scaler.mean_.shape != (feature_count,) or scaler.scale_.shape != (feature_count,):
        raise ValueError("The scaler feature count differs from the 16 x 154 feature specification.")

    payload = {
        "classes": classes,
        "mean": scaler.mean_.tolist(),
        "scale": scaler.scale_.tolist(),
        "coefficients": classifier.coef_.tolist(),
        "intercepts": classifier.intercept_.tolist(),
        "threshold": 0.5,
        "minimumHandCoverage": 0.5,
        "minimumLogitMargin": 0.0,
        "minimumWristMotion": 0.0,
        "sequenceLength": FRAME_COUNT,
        "featuresPerFrame": FEATURES_PER_FRAME,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(payload, separators=(",", ":"), allow_nan=False),
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
