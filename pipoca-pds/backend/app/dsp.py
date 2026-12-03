"""Núcleo de PDS: detecção de estouros de pipoca e critério de parada.

Cadeia: passa-altas 1ª ordem -> energia por quadro (dB) -> limiar adaptativo
(mediana + k*MAD de uma janela móvel) -> período refratário -> instantes.
Um detector de limiar fixo de amplitude roda em paralelo, para comparação.
"""
from __future__ import annotations

import math
from bisect import bisect_right
from dataclasses import dataclass, fields, replace

import numpy as np
from scipy.signal import lfilter


@dataclass
class Params:
    k: float = 6.0              # sensibilidade: MADs acima da mediana
    min_jump_db: float = 3.0    # salto mínimo sobre a mediana (dB)
    amp_thr: float = 0.12       # limiar fixo de amplitude (detector de comparação)
    refractory_ms: float = 20.0
    t_int: float = 2.0          # silêncio mínimo (s) para recomendar desligamento
    hp_fc: float = 800.0        # frequência de corte do passa-altas (Hz)
    win_s: float = 5.0          # janela da taxa de estouros (s)
    frame: int = 256            # amostras por quadro
    bg_frames: int = 300        # quadros do fundo adaptativo (~1,7 s a 44,1 kHz)
    min_bg_frames: int = 60
    floor_db: float = -70.0
    arm_events: int = 8         # estouros mínimos para armar o critério
    arm_peak: float = 0.6       # taxa mínima (estouros/s) para armar e manter atividade

    @classmethod
    def from_dict(cls, d: dict) -> "Params":
        p = cls()
        for f in fields(cls):
            if f.name in d and d[f.name] not in (None, ""):
                setattr(p, f.name, type(getattr(p, f.name))(float(d[f.name])))
        return p


LIVE_KEYS = ("k", "min_jump_db", "amp_thr", "refractory_ms", "t_int", "win_s")


class Detector:
    """Processa áudio em blocos de qualquer tamanho, mantendo o estado."""

    def __init__(self, sr: int, p: Params | None = None, store_spectrogram: bool = True):
        self.sr = int(sr)
        self.p = replace(p) if p else Params()
        a = math.exp(-2 * math.pi * self.p.hp_fc / self.sr)
        self.b, self.a, self.zi = np.array([a, -a]), np.array([1.0, -a]), np.zeros(1)
        self.spec_bins = 64
        self.spec_max_hz = min(8000.0, self.sr / 2)
        self.spec_nfft = max(1024, 1 << (self.p.frame - 1).bit_length())
        self.spec_window = np.hanning(self.p.frame)
        freqs = np.fft.rfftfreq(self.spec_nfft, 1 / self.sr)
        self.spec_groups = [
            np.flatnonzero((freqs >= i * self.spec_max_hz / self.spec_bins)
                           & (freqs < (i + 1) * self.spec_max_hz / self.spec_bins))
            for i in range(self.spec_bins)
        ]
        self.store_spectrogram = store_spectrogram
        self.left = np.zeros(0)
        self.ring = np.zeros(self.p.bg_frames)
        self.rn = self.rp = self.fi = 0
        self.last_a = self.last_b = -9.0
        self.db: list[float] = []
        self.thr: list[float] = []
        self.pk: list[float] = []
        self.spec: list[np.ndarray] = []
        self.ev_adapt: list[float] = []
        self.ev_fixed: list[float] = []

    @property
    def t(self) -> float:
        return self.fi * self.p.frame / self.sr

    def update_params(self, d: dict) -> None:
        for k in LIVE_KEYS:
            if k in d:
                setattr(self.p, k, float(d[k]))

    def process(self, x) -> dict:
        p, N = self.p, self.p.frame
        y, self.zi = lfilter(self.b, self.a, np.asarray(x, dtype=np.float64), zi=self.zi)
        y = np.concatenate([self.left, y])
        n = len(y) // N
        self.left = y[n * N:]
        out = {"events": [], "db": [], "thr": [], "pk": [], "spec": []}
        if n == 0:
            return out
        fr = y[: n * N].reshape(n, N)
        dbs = 10 * np.log10((fr ** 2).mean(axis=1) + 1e-12)
        pks = np.abs(fr).max(axis=1)
        magnitudes = np.abs(np.fft.rfft(fr * self.spec_window, n=self.spec_nfft, axis=1))
        magnitudes *= 2 / max(float(self.spec_window.sum()), 1e-12)
        spectrum_db = 20 * np.log10(np.maximum(magnitudes, 1e-5))
        bands = np.full((n, self.spec_bins), -100.0, dtype=np.float32)
        for i, indexes in enumerate(self.spec_groups):
            if indexes.size:
                bands[:, i] = spectrum_db[:, indexes].max(axis=1)
        refr = p.refractory_ms / 1000
        for db, pk, spectrum in zip(dbs, pks, bands):
            t = self.fi * N / self.sr
            thr = math.nan
            if self.rn >= p.min_bg_frames:
                bg = self.ring[: self.rn]
                med = float(np.median(bg))
                mad = float(np.median(np.abs(bg - med)))
                thr = med + max(p.k * 1.4826 * mad, p.min_jump_db)
                if db > thr and db > p.floor_db and t - self.last_b > refr:
                    self.ev_adapt.append(t); self.last_b = t
                    out["events"].append(["adapt", t])
            if pk > p.amp_thr and t - self.last_a > refr:
                self.ev_fixed.append(t); self.last_a = t
                out["events"].append(["fixed", t])
            self.ring[self.rp] = db
            self.rp = (self.rp + 1) % len(self.ring)
            self.rn = min(self.rn + 1, len(self.ring))
            self.db.append(float(db)); self.thr.append(thr)
            self.pk.append(float(pk))
            spec_row = spectrum.tolist()
            if self.store_spectrogram:
                self.spec.append(spectrum.copy())
            out["db"].append(float(db)); out["thr"].append(thr); out["pk"].append(float(pk))
            out["spec"].append(spec_row)
            self.fi += 1
        return out


def peak_rates(ev: list[float], win: float) -> list[float]:
    """Máximo acumulado da taxa em `win` segundos, incluindo janelas parciais no início."""
    peaks, lo, best = [], 0, 0.0
    for i, e in enumerate(ev):
        while ev[lo] <= e - win:
            lo += 1
        best = max(best, (i - lo + 1) / win)
        peaks.append(best)
    return peaks


def stop_status(ev: list[float], t: float, p: Params, _peaks: list[float] | None = None) -> dict:
    """Estado do preparo no instante t, usando só estouros com instante <= t."""
    n = bisect_right(ev, t)
    peaks = _peaks if _peaks is not None else peak_rates(ev[:n], p.win_s)
    peak = peaks[n - 1] if n else 0.0
    rate = (n - bisect_right(ev, t - p.win_s)) / p.win_s
    mi = (ev[n - 1] - ev[n - 6]) / 5 if n >= 6 else None
    gap = (t - ev[n - 1]) if n else 0.0
    armed = n >= p.arm_events and peak >= p.arm_peak
    frac = rate / peak if peak else 0.0
    state = "esperando"
    if n >= 3:
        state = "aquecendo"
    if armed:
        state = "desligar" if gap > p.t_int and rate < p.arm_peak else ("pico" if frac >= 0.7 else "diminuindo")
    return {"n": n, "rate": rate, "mi": mi, "peak": peak, "frac": frac, "gap": gap,
            "armed": armed, "state": state}


def find_shutoff(ev: list[float], dur: float, p: Params, step: float = 0.25) -> float | None:
    """Primeiro instante em que o critério manda desligar (None se nunca)."""
    peaks = peak_rates(ev, p.win_s)
    t = 0.0
    while t <= dur:
        if stop_status(ev, t, p, peaks)["state"] == "desligar":
            return t
        t += step
    return None
