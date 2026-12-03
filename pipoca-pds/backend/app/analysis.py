"""Análise offline completa -> relatório JSON-serializável."""
import math

import numpy as np

from .dsp import Detector, Params, find_shutoff, stop_status
from .metrics import match


def clean(o):
    """NaN/inf não existem em JSON: viram None."""
    if isinstance(o, float):
        return None if math.isnan(o) or math.isinf(o) else o
    if isinstance(o, dict):
        return {k: clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    return o


def run_offline(x, sr: int, p: Params) -> Detector:
    det = Detector(sr, p)
    for i in range(0, len(x), 4096):
        det.process(x[i:i + 4096])
    return det


def compact_spectrogram(det: Detector, max_columns: int = 512) -> list[list[float]]:
    if not det.spec:
        return []
    rows = np.asarray(det.spec, dtype=np.float32)
    if len(rows) > max_columns:
        edges = np.linspace(0, len(rows), max_columns + 1, dtype=int)
        rows = np.stack([rows[edges[i]:edges[i + 1]].max(axis=0) for i in range(max_columns)])
    return np.round(rows, 1).tolist()


def report(det: Detector, dur: float, truth=None, tol: float = 0.04) -> dict:
    r1 = lambda a: [None if (v is None or math.isnan(v)) else round(v, 1) for v in a]
    r = {"sr": det.sr, "frame": det.p.frame, "duration": dur, "db": r1(det.db), "thr": r1(det.thr),
         "pk": [round(v, 4) for v in det.pk],
         "spectrogram": {"max_hz": det.spec_max_hz, "data": compact_spectrogram(det)},
         "ev_adapt": [round(t, 4) for t in det.ev_adapt], "ev_fixed": [round(t, 4) for t in det.ev_fixed],
         "shut": find_shutoff(det.ev_adapt, dur, det.p), "status": stop_status(det.ev_adapt, dur, det.p)}
    if truth is not None:
        r["truth"] = [round(t, 4) for t in truth]
        r["metrics"] = {"adapt": match(det.ev_adapt, truth, tol), "fixed": match(det.ev_fixed, truth, tol)}
    return clean(r)


def analyze(x, sr: int, p: Params, truth=None) -> dict:
    return report(run_offline(x, sr, p), len(x) / sr, truth)
