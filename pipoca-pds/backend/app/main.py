"""API FastAPI: análise offline (POST), geração de demo (GET) e streaming ao vivo (WebSocket)."""
import io
import json
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from .analysis import analyze, clean
from .dsp import Detector, Params, stop_status
from .synth import SR, synth

FRONT = Path(__file__).resolve().parents[2] / "frontend"
app = FastAPI(title="Pipoca PDS")


@app.get("/api/health")
def health():
    return {"ok": True}


@app.get("/api/synth")
def api_synth(request: Request):
    q = dict(request.query_params)
    noise, seed = float(q.pop("noise", 0.03)), int(q.pop("seed", 7))
    x, truth = synth(noise=noise, seed=seed)
    return analyze(x, SR, Params.from_dict(q), truth)


@app.post("/api/analyze-pcm")
async def api_pcm(request: Request):
    """Corpo: float32 little-endian mono. Query: sr + parâmetros."""
    q = dict(request.query_params)
    if "sr" not in q:
        raise HTTPException(400, "informe ?sr=")
    data = await request.body()
    if len(data) < 4 * 4096 or len(data) % 4:
        raise HTTPException(400, "PCM float32 inválido ou curto demais")
    x = np.frombuffer(data, dtype="<f4").astype(np.float64)
    return await run_in_threadpool(analyze, x, int(q.pop("sr")), Params.from_dict(q))


@app.post("/api/analyze-file")
async def api_file(request: Request, file: UploadFile = File(...)):
    """Arquivo wav/flac/ogg (para uso via curl ou scripts)."""
    try:
        x, sr = sf.read(io.BytesIO(await file.read()), dtype="float64", always_2d=True)
    except Exception as e:
        raise HTTPException(400, f"não consegui ler o áudio: {e}")
    return await run_in_threadpool(analyze, x.mean(axis=1), sr, Params.from_dict(dict(request.query_params)))


@app.websocket("/ws/stream")
async def stream(ws: WebSocket):
    """Cliente: JSON {type:start, sr, params} e depois blocos binários float32.
    Servidor: um JSON {type:block,...} por bloco recebido (permite medir a latência)."""
    await ws.accept()
    det, shut = None, None
    try:
        while True:
            m = await ws.receive()
            if m["type"] == "websocket.disconnect":
                break
            if m.get("text") is not None:
                d = json.loads(m["text"])
                if d.get("type") == "start":
                    det, shut = Detector(int(d["sr"]), Params.from_dict(d.get("params", {})),
                                         store_spectrogram=False), None
                    await ws.send_json({"type": "ready", "frame": det.p.frame})
                elif d.get("type") == "params" and det:
                    det.update_params(d.get("params", {}))
            elif m.get("bytes") is not None and det:
                if len(m["bytes"]) % 4:
                    continue
                out = det.process(np.frombuffer(m["bytes"], dtype="<f4").astype(np.float64))
                st = stop_status(det.ev_adapt, det.t, det.p)
                if shut is None and st["state"] == "desligar":
                    shut = det.t
                await ws.send_json(clean({"type": "block", "t": det.t, "events": out["events"],
                                          "db": [round(v, 1) for v in out["db"]],
                                          "thr": out["thr"], "pk": out["pk"], "spec": out["spec"],
                                          "status": st, "shut": shut}))
    except WebSocketDisconnect:
        pass


app.mount("/", StaticFiles(directory=FRONT, html=True), name="front")
