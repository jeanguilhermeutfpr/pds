import numpy as np

from backend.app.analysis import report, run_offline
from backend.app.dsp import Detector, Params, find_shutoff, stop_status
from backend.app.metrics import match
from backend.app.synth import SR, synth


def test_deteccao_no_sintetico():
    x, truth = synth()
    det = run_offline(x, SR, Params())
    m = match(det.ev_adapt, truth)
    assert m["f1"] > 0.9, m
    result = report(det, len(x) / SR, truth)
    assert len(result["pk"]) == len(result["db"])
    assert len(result["spectrogram"]["data"]) <= 512
    assert all(len(row) == 64 for row in result["spectrogram"]["data"])


def test_blocos_de_qualquer_tamanho_dao_o_mesmo_resultado():
    x, _ = synth(dur=20)
    a, b = Detector(SR), Detector(SR)
    for i in range(0, len(x), 1000):
        a.process(x[i:i + 1000])
    for i in range(0, len(x), 4096):
        b.process(x[i:i + 4096])
    assert np.allclose(a.ev_adapt, b.ev_adapt) and len(a.ev_adapt) > 10


def test_criterio_de_parada_dispara_depois_do_pico():
    x, _ = synth()
    det = run_offline(x, SR, Params())
    shut = find_shutoff(det.ev_adapt, 60.0, det.p)
    assert shut is not None and 25 < shut < 50, shut


def test_criterio_de_parada_nao_exige_vinte_estouros():
    ev = [0.1, 0.4, 0.7, 1.0, 1.3, 3.5, 5.7, 7.9]
    p = Params()
    assert stop_status(ev, 7.9, p)["state"] != "desligar"
    assert stop_status(ev, 10.1, p)["state"] == "desligar"


def test_criterio_de_parada_aguarda_ritmo_da_rajada_diminuir():
    ev = [0.1, 0.4, 0.7, 1.0, 1.3, 1.6, 1.9, 2.2]
    p = Params()
    assert stop_status(ev, 2.2, p)["armed"]
    assert stop_status(ev, 4.3, p)["state"] != "desligar"
    assert stop_status(ev, 7.3, p)["state"] == "desligar"


def test_criterio_de_parada_usa_silencio_apos_o_ultimo_estouro():
    ev = [0.1, 0.4, 0.7, 5.1, 5.4, 5.7, 9.7, 13.7]
    p = Params()
    assert stop_status(ev, 13.7, p)["state"] != "desligar"
    assert stop_status(ev, 15.8, p)["state"] == "desligar"


def test_so_ruido_nao_gera_estouro():
    rng = np.random.default_rng(1)
    det = run_offline(0.03 * rng.standard_normal(SR * 10), SR, Params())
    assert len(det.ev_adapt) == 0


def test_periodo_refratario_separa_picos_com_20ms_de_distancia():
    rng = np.random.default_rng(2)
    x = 0.01 * rng.standard_normal(SR * 3)
    for t in (1.000, 1.020):  # Pulsos separados por 20 ms
        i = int(t * SR); x[i:i + 200] += 0.8 * rng.standard_normal(200) * np.exp(-np.arange(200) / 40)
    det = run_offline(x, SR, Params())
    nearby = [t for t in det.ev_adapt if 0.95 < t < 1.1]
    assert len(nearby) == 2, nearby
