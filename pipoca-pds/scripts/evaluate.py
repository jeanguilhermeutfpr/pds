"""Avalia o detector em ensaios reais (wav + csv de gabarito) e em sintéticos.

Uso (na raiz do projeto):
  python -m scripts.evaluate --dir ensaios --saida resultados      # ensaios reais
  python -m scripts.evaluate --sintetico --saida resultados        # varredura do salto mínimo (dB) x ruído
  python -m scripts.evaluate --exportar-sintetico ensaios          # gera wav + gabarito de exemplo

Cada ensaio real é `nome.wav` (ou flac/ogg) com, opcionalmente, `nome.csv` (primeira coluna = instantes
dos estouros em segundos, marcados à mão, por exemplo no Audacity). Sem gabarito, só contagem e
momento de desligar são calculados.
"""
import argparse
import csv
from pathlib import Path

import numpy as np
import soundfile as sf

from backend.app.analysis import run_offline
from backend.app.dsp import Params, find_shutoff
from backend.app.metrics import match
from backend.app.synth import SR, synth

JUMPS = [3, 4, 6, 8, 10, 12]  # salto mínimo (dB): é ele que manda quando o fundo é estável (MAD pequeno)
NOISES = [0.01, 0.03, 0.06, 0.1]


def load_truth(path: Path):
    out = []
    for row in csv.reader(open(path, newline="")):
        try:
            out.append(float(row[0].replace(",", ".")))
        except (ValueError, IndexError):
            pass
    return sorted(out)


def evaluate(nome, x, sr, truth, jump, extra=None):
    p = Params(min_jump_db=jump, **(extra or {}))
    det = run_offline(x, sr, p)
    row = {"ensaio": nome, "salto_db": jump, "duracao_s": round(len(x) / sr, 1), "n_adapt": len(det.ev_adapt),
           "n_fixo": len(det.ev_fixed), "desligar_s": find_shutoff(det.ev_adapt, len(x) / sr, p)}
    if truth:
        for nm, ev in (("adapt", det.ev_adapt), ("fixo", det.ev_fixed)):
            m = match(ev, truth)
            row.update({f"vp_{nm}": m["tp"], f"fp_{nm}": m["fp"], f"fn_{nm}": m["fn"], f"f1_{nm}": round(m["f1"], 3)})
        row["n_gabarito"] = len(truth)
    return row


def save(rows, path: Path):
    keys = sorted({k for r in rows for k in r}, key=lambda k: (k not in ("ensaio", "salto_db"), k))
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=keys); w.writeheader(); w.writerows(rows)
    print(f"salvo em {path}")


def show(rows):
    for r in rows:
        print({k: v for k, v in r.items() if k in ("ensaio", "salto_db", "n_adapt", "n_fixo", "desligar_s", "f1_adapt", "f1_fixo")})


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", help="pasta com os ensaios reais")
    ap.add_argument("--sintetico", action="store_true")
    ap.add_argument("--exportar-sintetico", metavar="PASTA")
    ap.add_argument("--saida", default="resultados")
    a = ap.parse_args()
    out = Path(a.saida); out.mkdir(exist_ok=True)

    if a.exportar_sintetico:
        d = Path(a.exportar_sintetico); d.mkdir(exist_ok=True)
        x, truth = synth()
        sf.write(d / "sintetico.wav", x, SR, subtype="PCM_16")
        np.savetxt(d / "sintetico.csv", truth, header="t_s", comments="", fmt="%.4f")
        print("gerados:", d / "sintetico.wav", d / "sintetico.csv")
    if a.sintetico:
        rows = []
        for noise in NOISES:
            x, truth = synth(noise=noise)
            rows += [evaluate(f"sintetico_ruido_{noise}", x, SR, truth, j) for j in JUMPS]
        show(rows); save(rows, out / "varredura_sintetico.csv")
    if a.dir:
        rows = []
        for f in sorted(Path(a.dir).iterdir()):
            if f.suffix.lower() not in (".wav", ".flac", ".ogg"):
                continue
            x, sr = sf.read(f, dtype="float64", always_2d=True)
            gt = f.with_suffix(".csv")
            truth = load_truth(gt) if gt.exists() else None
            rows += [evaluate(f.stem, x.mean(axis=1), sr, truth, j) for j in JUMPS]
        show(rows); save(rows, out / "varredura_ensaios.csv")


if __name__ == "__main__":
    main()
