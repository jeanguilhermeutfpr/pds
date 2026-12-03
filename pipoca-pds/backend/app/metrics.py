"""Métricas de detecção contra gabarito (VP/FP/FN, precisão, revocação, F1)."""
from bisect import bisect_left, bisect_right


def match(det, truth, tol: float = 0.04) -> dict:
    truth = sorted(truth)
    used = [False] * len(truth)
    tp = 0
    for d in det:
        lo, hi = bisect_left(truth, d - tol), bisect_right(truth, d + tol)
        best, bd = -1, tol + 1
        for i in range(lo, hi):
            e = abs(truth[i] - d)
            if not used[i] and e < bd:
                best, bd = i, e
        if best >= 0:
            used[best] = True
            tp += 1
    fp, fn = len(det) - tp, len(truth) - tp
    pr = tp / len(det) if det else 0.0
    rc = tp / len(truth) if truth else 0.0
    f1 = 2 * pr * rc / (pr + rc) if pr + rc else 0.0
    return {"n": len(det), "tp": tp, "fp": fp, "fn": fn, "precision": pr, "recall": rc, "f1": f1}
