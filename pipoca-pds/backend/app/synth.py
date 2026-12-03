"""Gerador de ensaio sintético com gabarito (estouros + ruído + batidas graves)."""
import numpy as np

SR = 44100


def synth(sr: int = SR, dur: float = 60.0, noise: float = 0.03, seed: int = 7, peak_rate: float = 7.0):
    rng = np.random.default_rng(seed)
    n = int(sr * dur)
    x = noise * (rng.random(n) + rng.random(n) + rng.random(n) - 1.5)
    lam = lambda t: peak_rate * np.exp(-(((t - 20) / (8 if t < 20 else 10)) ** 2))
    truth, t, last = [], 0.0, -1.0
    while t < dur:
        t += rng.exponential(1 / peak_rate)
        if t < dur and t - last > 0.06 and rng.random() < lam(t) / peak_rate:
            truth.append(float(t)); last = t
    j = np.arange(int(sr * 0.03))
    env, tone = np.exp(-j / (sr * 0.005)), np.sin(2 * np.pi * 2400 * j / sr)
    for tp in truth:
        i0 = int(tp * sr); m = min(len(j), n - i0)
        a = 0.08 + 0.8 * rng.random() ** 2
        x[i0:i0 + m] += a * env[:m] * ((rng.random(m) * 2 - 1) * 0.6 + 0.4 * tone[:m])
    j = np.arange(int(sr * 0.12))
    for tk in (12.3, 27.8, 33.1, 41.5):  # distratores: batidas graves, não são estouros
        i0 = int(tk * sr)
        m = min(len(j), n - i0)
        if m > 0:
            x[i0:i0 + m] += (np.exp(-j / (sr * 0.04)) * np.sin(2 * np.pi * 90 * j / sr))[:m]
    return np.clip(x, -1, 1), truth
