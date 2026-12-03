# Pipoca PDS: analisador de estouros de pipoca

Projeto final de Processamento Digital de Sinais (UTFPR, 2026/2). O celular ou o navegador captura o áudio,
o **back-end em Python** faz o processamento digital de sinais e o **front-end** mostra o estado do preparo,
a contagem de estouros, a latência e a recomendação visual/sonora de desligar.

```
Celular/navegador ──(AudioWorklet, blocos de 2048 amostras)──► WebSocket /ws/stream ──► Detector (NumPy/SciPy)
        ▲                                                                                      │
        └──────── estado, estouros, energia, limiar, momento de desligar (JSON) ◄─────────────┘
Demo sintético ──► GET /api/synth ──► relatório JSON com gabarito e métricas
```

A captura principal é feita pelo microfone em tempo real. Ao parar, os resultados da análise
continuam na tela e podem ser exportados em `pipoca-estouros.csv`, com parâmetros,
aquisição, latência, decisão de parada, métricas disponíveis e instantes detectados. A
interface também apresenta um resumo legível e uma tabela cronológica dos eventos.
O espectrograma mostra a magnitude do áudio filtrado ao longo do tempo e da frequência;
na tabela, cada detecção inclui a medida observada, o limiar aplicado e a margem que o
ultrapassou. Essas visualizações explicam a decisão, mas o espectrograma não altera o detector.
Durante a captura, os blocos de áudio ficam temporariamente na memória do navegador. Ao
encerrar, a gravação é baixada como WAV mono PCM 16-bit. O servidor processa os blocos e
os arquivos enviados sem persistir o áudio.

## Estrutura
```
backend/app/dsp.py        núcleo de PDS: passa-altas, energia, limiar adaptativo, refratário, critério de parada
backend/app/analysis.py   análise offline e relatório JSON
backend/app/metrics.py    VP/FP/FN, precisão, revocação, F1
backend/app/synth.py      gerador de ensaio sintético com gabarito
backend/app/main.py       API FastAPI (REST + WebSocket) e entrega do front-end
backend/tests/            testes automatizados (pytest)
frontend/                 interface (HTML/CSS/JS puro, sem build): captura, gráficos, espectrograma e justificativas por evento
scripts/evaluate.py       avaliação em lote de ensaios reais e varredura de parâmetros
ensaios/                  coloque aqui suas gravações (.wav) e gabaritos (.csv)
resultados/               saída das avaliações (CSV)
```

## Como rodar
```bash
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m pytest                                        # testes automatizados
uvicorn backend.app.main:app --reload                   # abre em http://localhost:8000
```

### Usar no celular (o microfone exige HTTPS)
O navegador só libera o microfone em `localhost` ou HTTPS. Opções:
- **Túnel HTTPS** (mais simples): `cloudflared tunnel --url http://localhost:8000` (ou `ngrok http 8000`) e abra o link no celular.
- **Certificado autoassinado na rede local**:
  `openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 30 -subj "/CN=pipoca"`
  e depois `uvicorn backend.app.main:app --host 0.0.0.0 --port 8443 --ssl-keyfile key.pem --ssl-certfile cert.pem`,
  abrindo `https://IP-DO-PC:8443` no celular e aceitando o aviso de certificado.

### Gerar gabarito e métricas para uma captura ou arquivo
1. Grave pelo microfone e encerre a captura, ou envie uma gravação existente usando **Analisar arquivo de áudio**.
2. No Audacity, anote cada estouro real em segundos, desde o início do áudio analisado, na coluna `t_s` do modelo CSV (um instante por linha).
3. Após a análise terminar, use **Importar gabarito CSV** para selecionar essa referência. A interface compara os detectores com os instantes anotados, considerando correspondência um-a-um dentro de 40 ms. Os tempos do gabarito precisam estar dentro da duração do áudio analisado.
4. Exporte o relatório CSV para guardar aquisição, latência, parâmetros, eventos detectados, gabarito e métricas VP/FP/FN, precisão, revocação e F1.

Também é possível usar **Analisar arquivo de áudio** para enviar arquivos WAV, FLAC ou OGG ao servidor. O detector não pode produzir um gabarito verdadeiro por conta própria: usar as próprias detecções como referência tornaria a validação circular. Sem importar uma anotação independente, a interface mostra as detecções, mas não calcula métricas comparativas. Arquivos enviados são processados em memória e não ficam salvos no servidor.

## API
| Rota | Uso |
|---|---|
| `GET /api/synth?noise=0.03&k=6` | gera o ensaio sintético, analisa e devolve relatório com gabarito e métricas |
| `POST /api/analyze-pcm?sr=48000&k=6` | corpo = float32 little-endian mono; devolve o relatório |
| `POST /api/analyze-file` | upload multipart de wav/flac/ogg: `curl -F file=@ensaio.wav localhost:8000/api/analyze-file` |
| `WS /ws/stream` | `{"type":"start","sr":48000,"params":{}}` e depois blocos float32 binários; uma resposta JSON por bloco |

Parâmetros aceitos (query ou JSON): `k`, `min_jump_db`, `amp_thr`, `refractory_ms`, `t_int`, `hp_fc`, `win_s`, `frame`, `arm_events`, `arm_peak`.

## Método (resumo para o artigo)
1. **Aquisição:** microfone com eco, supressão de ruído e ganho automático desligados (eles distorcem transientes); 44,1 ou 48 kHz.
2. **Pré-processamento:** passa-altas de 1ª ordem, fc = 800 Hz, `y[n] = a(y[n-1] + x[n] - x[n-1])`, `a = exp(-2π·fc/fs)`. Remove batidas e fala grave.
3. **Energia por quadro:** 256 amostras (≈ 5,8 ms a 44,1 kHz), em dB.
4. **Limiar adaptativo:** `med + max(k·1,4826·MAD, salto mínimo)` sobre os últimos 300 quadros (≈ 1,7 s). Os valores iniciais são `k=6` e salto mínimo de `3 dB`; reduzir o salto aumenta a sensibilidade, mas pode aumentar falsos alarmes. A mediana e o MAD são robustos aos próprios estouros. Esses valores ainda precisam ser avaliados em gravações reais.
5. **Visualização espectral:** janela Hann de 256 amostras, FFT com preenchimento até 1024 pontos e 64 bandas de frequência até 8 kHz (ou Nyquist). O espectrograma é informativo; não participa da decisão de detecção.
6. **Justificativa das detecções:** para o método adaptativo, a interface e o CSV mostram energia, limiar adaptativo e margem em dB. Para o limiar fixo, mostram pico de amplitude, limiar configurado e margem de amplitude. O gabarito continua sendo uma anotação independente.
7. **Refratário:** 20 ms, permitindo separar picos próximos. O valor menor pode aumentar contagens duplicadas por caudas ou ruído e precisa ser conferido contra o gabarito real. Eventos acústicos realmente sobrepostos ainda podem ser detectados como um único candidato.
8. **Detector de comparação:** limiar fixo de amplitude, com o mesmo refratário.
9. **Critério de parada:** armado após 8 estouros e pico de taxa de pelo menos 0,6 estouro/s (janela de 5 s). Só recomenda desligar quando o silêncio desde o último estouro excede `t_int` (padrão 2 s) **e** a taxa recente cai abaixo de 0,6 estouro/s. Assim, uma rajada recente não dispara o aviso apenas por ter passado 2 s do último evento. O aviso visual e sonoro não encerra a captura. Esses limites são iniciais e devem ser calibrados com vários preparos reais; o alerta não substitui a supervisão da panela.


1. Gravar vários preparos reais (marcas, panelas, distâncias) e salvar em `ensaios/`.
2. Marcar estouros à mão em alguns trechos (Audacity) e salvar como `nome.csv` com a coluna `t_s`.
3. `python -m scripts.evaluate --dir ensaios` para a varredura do salto mínimo (dB) e as tabelas de F1.
4. Escolher `t_int` com base no momento real em que a pipoca ficou pronta, em vários ensaios, e relatar a repetibilidade.
5. Medir a latência real (a interface já mostra a de ida e volta) e descrever as limitações no artigo.
