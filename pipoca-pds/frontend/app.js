// Frontend: captura/entrada de áudio, comunicação com a API e visualização. Todo o PDS roda no back-end.
const $ = s => document.querySelector(s), fmt = (v, d = 1) => Number(v).toFixed(d).replace('.', ',');
const P = { k: 6, min_jump_db: 3, amp_thr: 0.12, refractory_ms: 20, t_int: 2, arm_events: 8, arm_peak: 0.6, win_s: 5, hp_fc: 800 };
let noise = 0.03;
const DEFS = [['k', 'Sensibilidade k (MADs acima da mediana)', 2, 15, 0.5], ['min_jump_db', 'Salto mínimo (dB)', 2, 20, 0.5],
  ['amp_thr', 'Limiar fixo de amplitude', 0.02, 0.8, 0.01], ['t_int', 'Intervalo limite para desligar (s)', 1, 6, 0.1],
  ['refractory_ms', 'Período refratário (ms)', 20, 150, 5], ['noise', 'Ruído de fundo do demo', 0.005, 0.15, 0.005]];
const NAME = { esperando: 'Escutando', aquecendo: 'Aquecendo', pico: 'Pico', diminuindo: 'Diminuindo', desligar: 'Desligue agora' };
const HINT = { esperando: 'Aguardando estouros válidos; o critério de desligamento ainda não está armado.', aquecendo: 'Estouros começando: são necessários 8 eventos e pico de taxa de 0,6/s para armar o critério.', pico: 'Taxa perto do máximo.', diminuindo: 'A taxa está caindo.', desligar: 'Sem novo estouro dentro do intervalo limite: desligue o fogo.' };
let V = null;                 // visão atual (ao vivo ou relatório do servidor)
let src = null;               // demo sintético, reprocessado ao alterar parâmetros
let ws = null, ctx = null, stream = null, node = null, sendQ = [], lat = [], firstBlockTimer = null, gotFirstBlock = false;
let recordedChunks = [], recordedSamples = 0, recordingSr = 0, recordingName = '';
let lastCsvUpdate = 0, lastReportUpdate = 0;
const FONT = '11px Tahoma, "MS Sans Serif", Verdana, sans-serif';
const setMsg = m => $('#msg').textContent = m;
function setConnection(status, label) {
  $('#connection').className = 'connection ' + status;
  $('#connectionText').textContent = label;
  const tag = $('#liveTag');
  const tagStatus = status === 'live' ? 'live' : status === 'alert' ? 'alert' : status === 'warning' ? 'warning' : status === 'file' ? 'file' : '';
  tag.className = 'live-tag ' + tagStatus;
  tag.textContent = status === 'live' ? 'AO VIVO' : status === 'warning' || status === 'alert' ? 'ATENÇÃO'
    : status === 'demo' ? 'DEMO' : status === 'file' ? 'ARQUIVO' : status === 'pending' ? 'CONECTANDO' : label === 'Captura encerrada' ? 'ENCERRADO' : 'AGUARDANDO';
}
function setCapturing(active, canStop = active) {
  $('#bMic').disabled = active;
  $('#bStop').disabled = !canStop;
  $('#bSyn').disabled = active;
  $('#bAnalyze').disabled = active;
  $('#bRst').disabled = active;
}
const qs = (extra = {}) => new URLSearchParams({ ...P, ...extra }).toString();

function fromReport(r, mode, source = 'demo sintético') {
  V = { sr: r.sr, frame: r.frame, db: r.db, thr: r.thr, evB: r.ev_adapt, evA: r.ev_fixed, truth: r.truth || null,
        pk: r.pk || [], spec: r.spectrogram ? r.spectrogram.data : [], specMaxHz: r.spectrogram ? r.spectrogram.max_hz : Math.min(8000, r.sr / 2),
        shut: r.shut, st: r.status, t: r.duration, dur: r.duration, metrics: r.metrics || null, mode, source,
        params: { ...P, hp_fc: 800, frame: r.frame }, inputSettings: null };
  refreshInfo(true);
}
async function api(url, opt) {
  const r = await fetch(url, opt);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
  return r.json();
}
async function runSynth() {
  stopLive(); src = { type: 'synth' }; setMsg('Gerando e analisando o demo no servidor…');
  setConnection('pending', 'Analisando demo');
  try { fromReport(await api('/api/synth?' + qs({ noise })), 'report', 'demo sintético');
    setConnection('demo', 'Demonstração');
    setMsg('Demo sintético: ' + V.truth.length + ' estouros reais, 4 batidas graves como distratores, taxa em forma de sino com pico perto de 20 s.');
  } catch (e) { setConnection('error', 'Falha na análise'); setMsg('Falha na API: ' + e.message); }
}
async function analyzeAudioFile(file) {
  if (V && V.mode === 'live') {
    setMsg('Encerre a captura pelo microfone antes de analisar um arquivo.');
    return;
  }
  const form = new FormData();
  form.append('file', file);
  setCapturing(true, false);
  setConnection('pending', 'Analisando arquivo');
  setMsg('Enviando ' + file.name + ' ao servidor para análise…');
  try {
    const report = await api('/api/analyze-file?' + qs(), { method: 'POST', body: form });
    src = null;
    recordedChunks = []; recordedSamples = 0; recordingSr = 0; recordingName = '';
    fromReport(report, 'report', 'Arquivo: ' + file.name);
    setConnection('file', 'Arquivo analisado');
    setMsg('Análise concluída para ' + file.name + '. Os eventos, o relatório e o CSV estão disponíveis.');
  } catch (e) {
    setConnection('error', 'Falha na análise');
    setMsg('Não foi possível analisar ' + file.name + ': ' + e.message);
  } finally {
    setCapturing(false);
  }
}

// ---- ao vivo: AudioWorklet -> WebSocket -> servidor ----
async function startLive() {
  stopLive(); src = null; lat = []; sendQ = []; lastCsvUpdate = 0; gotFirstBlock = false; V = null;
  clearView('Solicitando acesso ao microfone…');
  recordedChunks = []; recordedSamples = 0; recordingSr = 0;
  recordingName = 'ensaio-pipoca-' + new Date().toISOString().replace(/[:.]/g, '-');
  setCapturing(true, false);
  setConnection('pending', 'Solicitando microfone');
  $('#stName').textContent = 'Iniciando';
  $('#stHint').textContent = 'Aguardando permissão do microfone.';
  try {
    ctx = new AudioContext();
    recordingSr = ctx.sampleRate;
    await ctx.resume();
    if (ctx.state !== 'running') throw new Error('o áudio do navegador não foi ativado');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('o navegador só permite microfone em HTTPS ou localhost');
    }
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    setConnection('pending', 'Conectando ao servidor');
    setMsg('Microfone autorizado; conectando ao servidor…');
    await ctx.audioWorklet.addModule('worklet.js');
    const s = ctx.createMediaStreamSource(stream); node = new AudioWorkletNode(ctx, 'capture');
    const mute = ctx.createGain(); mute.gain.value = 0; s.connect(node); node.connect(mute); mute.connect(ctx.destination);
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/stream'); ws.binaryType = 'arraybuffer';
    V = { sr: ctx.sampleRate, frame: 256, db: [], thr: [], pk: [], spec: [], specMaxHz: Math.min(8000, ctx.sampleRate / 2),
      evB: [], evA: [], truth: null, shut: null, st: null,
      t: 0, dur: 0, metrics: null, mode: 'live', source: 'microfone',
      params: { ...P, hp_fc: 800, frame: 256 }, inputSettings: null };
    setCapturing(true);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'start', sr: ctx.sampleRate, params: P }));
      setConnection('online', 'Servidor conectado');
      setMsg('Microfone conectado; aguardando os primeiros blocos de áudio…');
      firstBlockTimer = setTimeout(() => {
        firstBlockTimer = null;
        if (V && V.mode === 'live' && !gotFirstBlock) {
          setConnection('warning', 'Sem áudio');
          setMsg('Servidor conectado, mas ainda sem áudio. Confira a permissão e a entrada do microfone.');
        }
      }, 5000);
    };
    node.port.onmessage = e => {
      const bytes = new Uint8Array(e.data.length * 2), view = new DataView(bytes.buffer);
      for (let i = 0; i < e.data.length; i++) {
        const sample = Math.max(-1, Math.min(1, e.data[i]));
        view.setInt16(i * 2, Math.round(sample < 0 ? sample * 32768 : sample * 32767), true);
      }
      recordedChunks.push(bytes);
      recordedSamples += e.data.length;
      if (ws && ws.readyState === 1) { sendQ.push(performance.now()); ws.send(e.data.buffer); }
    };
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.type === 'ready') { V.frame = m.frame; return; }
      if (!gotFirstBlock) {
        gotFirstBlock = true;
        if (firstBlockTimer) { clearTimeout(firstBlockTimer); firstBlockTimer = null; }
        setConnection('live', 'Captura ao vivo');
        setMsg('Captura ao vivo: blocos de áudio recebidos e analisados.');
      }
      if (sendQ.length) lat.push(performance.now() - sendQ.shift());
      V.db.push(...m.db); V.thr.push(...m.thr); V.pk.push(...m.pk);
      V.spec.push(...m.spec);
      const maxSpecRows = Math.ceil(30 * V.sr / V.frame);
      if (V.spec.length > maxSpecRows) V.spec.splice(0, V.spec.length - maxSpecRows);
      V.t = m.t; V.st = m.status;
      for (const [k, t] of m.events) (k === 'adapt' ? V.evB : V.evA).push(t);
      if (m.shut != null && V.shut == null) announceShutoff(m.shut);
      refreshInfo();
    };
    ws.onclose = () => {
      if (V && V.mode === 'live') {
        if (firstBlockTimer) { clearTimeout(firstBlockTimer); firstBlockTimer = null; }
        V.mode = 'done'; V.dur = V.t;
        if (stream) stream.getTracks().forEach(t => t.stop());
        if (ctx) ctx.close();
        ws = stream = ctx = node = null;
        setCapturing(false);
        refreshInfo(true);
        setConnection('error', 'Conexão perdida');
        setMsg('Conexão com o servidor encerrada; captura interrompida. Verifique se o back-end continua ativo.');
      }
    };
    ws.onerror = () => {
      if (V && V.mode === 'live') {
        setConnection('error', 'Falha no servidor');
        setMsg('Falha na conexão com o servidor de análise; verifique o back-end e tente novamente.');
      }
    };
    const st = stream.getAudioTracks()[0].getSettings();
    V.inputSettings = st;
    refreshInfo();
    setMsg('Microfone ativo; aguardando conexão e primeiros blocos de áudio.');
  } catch (e) {
    stopLive();
    setCapturing(false);
    const reason = e.name === 'NotAllowedError' ? 'Permita o acesso ao microfone nas configurações do navegador.'
      : e.name === 'NotFoundError' ? 'Nenhum microfone foi encontrado.'
      : e.name === 'NotReadableError' ? 'O microfone está ocupado ou bloqueado pelo sistema.'
      : e.message;
    clearView('Captura não iniciada: ' + reason);
    setConnection('error', 'Falha na captura');
  }
}
function stopLive() {
  if (firstBlockTimer) { clearTimeout(firstBlockTimer); firstBlockTimer = null; }
  if (ws) { ws.onclose = null; ws.close(); }
  if (stream) stream.getTracks().forEach(t => t.stop());
  if (ctx) ctx.close();
  if (V && V.mode === 'live') { V.mode = 'done'; V.dur = V.t; refreshInfo(true); }
  ws = stream = ctx = node = null;
}
function announceShutoff(t) {
  V.shut = t;
  setConnection('alert', 'Desligue agora');
  $('#state').className = 'desligar';
  $('#stName').textContent = NAME.desligar;
  $('#stHint').textContent = HINT.desligar + ' Momento indicado: ' + fmt(t) + ' s.';
  setMsg('ALERTA: o critério de silêncio foi atingido. Desligue o fogo e confira a panela.');
  beep();
  if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
}
function beep() {
  if (!ctx || ctx.state !== 'running') return;
  for (let i = 0; i < 3; i++) { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = 880; g.gain.value = 0.2; o.connect(g); g.connect(ctx.destination); o.start(ctx.currentTime + i * 0.35); o.stop(ctx.currentTime + i * 0.35 + 0.2); }
}

// ---- informações, tabela, CSV ----
function clearView(message = '') {
  V = null;
  $('#state').className = '';
  $('#stName').textContent = 'Parado';
  $('#stHint').textContent = 'Inicie o microfone ou rode o demo sintético.';
  ['#vN', '#vR', '#vI', '#vF', '#vT'].forEach(s => $(s).textContent = '–');
  $('#ev').innerHTML = '';
  $('#csv').value = '';
  $('#bCsv').disabled = true;
  $('#bWav').disabled = true;
  $('#bTemplate').disabled = true;
  $('#bTruth').disabled = true;
  $('#truthFile').value = '';
  recordedChunks = []; recordedSamples = 0; recordingSr = 0; recordingName = '';
  $('#acq').textContent = 'Sem aquisição ainda.';
  renderStructuredReport();
  setCapturing(false);
  setConnection('idle', 'Pronto');
  setMsg(message);
  fit($('#tl'));
  fit($('#bars'));
  fit($('#spectrogram'));
}
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
function canAnnotateCurrentAudio() {
  return Boolean(V && V.mode !== 'live' && V.t > 0
    && (V.source === 'microfone' || (typeof V.source === 'string' && V.source.startsWith('Arquivo:'))));
}
function eventsAfterShutoff() {
  return V && V.shut != null ? V.evB.filter(time => time > V.shut).length : 0;
}
function eventEvidence(method, time) {
  const index = Math.round(time * V.sr / V.frame);
  if (method === 'Energia adaptativa') {
    const measure = V.db[index], threshold = V.thr[index];
    if (!Number.isFinite(measure) || !Number.isFinite(threshold)) return null;
    return { measure, threshold, margin: measure - threshold, unit: 'dB', measureName: 'energia_db' };
  }
  if (method === 'Limiar fixo') {
    const measure = V.pk[index], threshold = Number(V.params.amp_thr);
    if (!Number.isFinite(measure) || !Number.isFinite(threshold)) return null;
    return { measure, threshold, margin: measure - threshold, unit: 'amplitude', measureName: 'pico_amplitude' };
  }
  return null;
}
function buildCsv() {
  const rows = [['tipo', 'metodo', 'campo', 'valor', 'unidade']];
  const add = (type, method, field, value, unit = '') => rows.push([type, method, field, value == null ? '' : value, unit]);
  const p = V.params || {};
  const latMedian = percentile(lat, 0.5), latP95 = percentile(lat, 0.95);
  add('aquisicao', '', 'origem', V.source);
  add('aquisicao', '', 'duracao', V.t, 's');
  add('aquisicao', '', 'taxa_amostragem', V.sr, 'Hz');
  add('aquisicao', '', 'nyquist', V.sr / 2000, 'kHz');
  add('aquisicao', '', 'amostras_por_quadro', V.frame, 'amostras');
  add('aquisicao', '', 'resolucao_temporal', V.frame / V.sr * 1000, 'ms');
  if (V.source === 'microfone') {
    add('aquisicao', '', 'arquivo_audio', recordingName + '.wav');
    add('aquisicao', '', 'formato_audio', 'WAV PCM mono');
    add('aquisicao', '', 'resolucao_audio', '16-bit');
    add('aquisicao', '', 'amostras_capturadas', recordedSamples, 'amostras');
    add('aquisicao', '', 'duracao_audio', recordingSr ? recordedSamples / recordingSr : null, 's');
  }
  add('processamento', '', 'passa_altas', p.hp_fc || 800, 'Hz');
  for (const key of ['k', 'min_jump_db', 'amp_thr', 'refractory_ms', 't_int', 'arm_events', 'arm_peak', 'win_s', 'hp_fc']) {
    if (p[key] != null) {
      const unit = { min_jump_db: 'dB', refractory_ms: 'ms', t_int: 's', arm_events: 'eventos', arm_peak: 'eventos/s', win_s: 's', hp_fc: 'Hz' }[key] || '';
      add('parametro', '', key, p[key], unit);
    }
  }
  add('aquisicao', '', 'amostras_por_bloco_websocket', 2048, 'amostras');
  if (V.inputSettings) {
    for (const key of ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'channelCount']) {
      add('microfone', '', key, V.inputSettings[key]);
    }
  }
  add('latencia', '', 'mediana', latMedian, 'ms');
  add('latencia', '', 'p95', latP95, 'ms');
  add('latencia', '', 'blocos_medidos', lat.length, 'blocos');
  add('decisao', '', 'estado_final', V.st && V.st.state);
  add('decisao', '', 'criterio_armado', V.st && V.st.armed);
  add('decisao', '', 'estouros_considerados', V.st && V.st.n, 'eventos');
  add('decisao', '', 'taxa_final', V.st && V.st.rate, 'eventos/s');
  add('decisao', '', 'intervalo_medio_ultimos_5', V.st && V.st.mi, 's');
  add('decisao', '', 'silencio_apos_ultimo', V.st && V.st.gap, 's');
  add('decisao', '', 'pico_taxa', V.st && V.st.peak, 'eventos/s');
  add('decisao', '', 'taxa_sobre_pico', V.st && V.st.frac);
  add('decisao', '', 'instante_desligar', V.shut, 's');
  add('decisao', '', 'estouros_apos_aviso', eventsAfterShutoff(), 'eventos');
  add('decisao', '', 'intervalo_limite', p.t_int, 's');
  for (const [name, events, metric] of [
    ['energia_adaptativa', V.evB, V.metrics && V.metrics.adapt],
    ['limiar_fixo_amplitude', V.evA, V.metrics && V.metrics.fixed]
  ]) {
    add('deteccao', name, 'total', events.length, 'eventos');
    if (metric) {
      for (const key of ['tp', 'fp', 'fn', 'precision', 'recall', 'f1']) add('validacao', name, key, metric[key]);
    } else add('validacao', name, 'gabarito', 'não informado; métricas indisponíveis');
    for (let i = 0; i < events.length; i++) {
      const number = String(i + 1).padStart(3, '0'), evidence = eventEvidence(
        name === 'energia_adaptativa' ? 'Energia adaptativa' : 'Limiar fixo', events[i]);
      add('evento', name, 'instante_' + number, events[i], 's');
      if (evidence) {
        add('evento', name, evidence.measureName + '_' + number, evidence.measure, evidence.unit);
        add('evento', name, 'limiar_' + number, evidence.threshold, evidence.unit);
        add('evento', name, 'margem_sobre_limiar_' + number, evidence.margin, evidence.unit);
      }
    }
  }
  if (V.truth) {
    add('validacao', '', 'arquivo_gabarito', V.truthName || '');
    add('validacao', '', 'gabarito_total', V.truth.length, 'eventos');
    add('validacao', '', 'tolerancia', 0.04, 's');
    for (let i = 0; i < V.truth.length; i++) {
      add('gabarito', 'referencia', 'instante_' + String(i + 1).padStart(3, '0'), V.truth[i], 's');
    }
  }
  return rows.map(row => row.map(value => '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"').join(',')).join('\n');
}
function refreshInfo(forceCsv = false) {
  if (!V) return;
  const median = percentile(lat, 0.5), p95 = percentile(lat, 0.95), p = V.params || {};
  const flag = value => value == null ? 'indisponível' : value ? 'ligado' : 'desligado';
  const mic = V.inputSettings ? ' Filtros do navegador: eco ' + flag(V.inputSettings.echoCancellation)
    + ', redução de ruído ' + flag(V.inputSettings.noiseSuppression) + ', ganho automático '
    + flag(V.inputSettings.autoGainControl) + '.' : '';
  const truthInfo = V.truth ? ' Gabarito carregado: ' + (V.truthName || 'referência do demo') + ' (' + V.truth.length + ' estouros).' : '';
  const decision = V.shut == null ? 'Critério de desligamento ainda não atingido.' : 'Desligar indicado em ' + fmt(V.shut) + ' s.';
  const finalStats = V.st ? ' Contagem adaptativa/fixa: ' + V.evB.length + '/' + V.evA.length + '. Estado: ' + V.st.state + '; taxa final ' + fmt(V.st.rate) + '/s; silêncio desde o último estouro ' + fmt(V.st.gap, 2) + ' s.' : '';
  $('#acq').textContent = 'Origem: ' + V.source + '. Duração: ' + fmt(V.t) + ' s. Amostragem: ' + V.sr + ' Hz (Nyquist ' + fmt(V.sr / 2000) + ' kHz). Blocos de aquisição: 2048 amostras. Quadro DSP: ' + V.frame + ' amostras (' + fmt(V.frame / V.sr * 1000) + ' ms). Passa-altas: ' + (p.hp_fc || 800) + ' Hz. Critério: após ' + (p.arm_events || 8) + ' estouros e pico de ' + (p.arm_peak || 0.6) + '/s na janela de ' + (p.win_s || 5) + ' s, recomenda desligar se não houver novo estouro por ' + (p.t_int || 2) + ' s. ' + decision + finalStats
    + (median == null ? ' Latência ainda indisponível.' : ' Latência de ida e volta: mediana ' + fmt(median, 1) + ' ms, p95 ' + fmt(p95, 1) + ' ms (' + lat.length + ' blocos).') + truthInfo + mic;
  const rows = [['Energia adaptativa', V.evB, V.metrics && V.metrics.adapt], ['Limiar fixo de amplitude', V.evA, V.metrics && V.metrics.fixed]];
  $('#ev').innerHTML = rows.map(([nm, ev, m]) => m ? '<tr><td>' + nm + '</td><td>' + m.n + '</td><td>' + m.tp + '</td><td>' + m.fp + '</td><td>' + m.fn + '</td><td>' + fmt(m.precision * 100) + '%</td><td>' + fmt(m.recall * 100) + '%</td><td>' + fmt(m.f1, 2) + '</td></tr>'
    : '<tr><td>' + (V.source === 'microfone' ? 'Microfone · ' : '') + nm + '</td><td>' + ev.length + '</td><td colspan="6">gabarito de referência não informado; métricas indisponíveis</td></tr>').join('');
  const now = performance.now();
  if (forceCsv || V.mode !== 'live' || now - lastCsvUpdate > 1000) {
    $('#csv').value = buildCsv();
    renderStructuredReport();
    lastCsvUpdate = now;
    lastReportUpdate = now;
  } else if (now - lastReportUpdate > 1000) {
    renderStructuredReport();
    lastReportUpdate = now;
  }
  $('#bCsv').disabled = false;
  const canSaveWav = V.source === 'microfone' && V.mode !== 'live' && recordedSamples > 0;
  $('#bWav').disabled = !canSaveWav;
  const canAnnotate = canAnnotateCurrentAudio();
  $('#bTemplate').disabled = !canAnnotate;
  $('#bTruth').disabled = !canAnnotate;
}

function elapsedTime(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = (seconds - minutes * 60).toFixed(3).replace('.', ',').padStart(6, '0');
  return String(minutes).padStart(2, '0') + ':' + remainder;
}
function renderStructuredReport() {
  const summary = $('#reportSummary'), body = $('#reportEvents'), note = $('#reportNote');
  if (!V) {
    summary.innerHTML = '';
    body.innerHTML = '';
    note.textContent = 'Execute o demo ou encerre uma captura para organizar os dados do ensaio.';
    return;
  }
  const refIntervals = V.truth ? V.truth.slice(1).map((time, index) => time - V.truth[index]) : [];
  const meanInterval = refIntervals.length ? refIntervals.reduce((sum, value) => sum + value, 0) / refIntervals.length : null;
  const median = percentile(lat, 0.5), p95 = percentile(lat, 0.95);
  const cards = [
    ['Origem', V.source === 'microfone' ? 'Microfone' : V.source === 'demo sintético' ? 'Demonstração sintética' : V.source],
    ['Duração analisada', fmt(V.t) + ' s'],
    ['Amostragem', V.sr.toLocaleString('pt-BR') + ' Hz'],
    ['Energia adaptativa', V.evB.length.toLocaleString('pt-BR') + ' eventos'],
    ['Limiar fixo', V.evA.length.toLocaleString('pt-BR') + ' eventos'],
    ['Estouros após o aviso', V.shut == null ? 'Alerta ainda não emitido' : eventsAfterShutoff().toLocaleString('pt-BR')],
    ['Gabarito', V.truth ? V.truth.length.toLocaleString('pt-BR') + ' eventos' : 'Não importado'],
    ['Intervalo médio do gabarito', meanInterval == null ? 'Indisponível' : fmt(meanInterval, 3) + ' s'],
    ['Latência mediana / p95', median == null ? 'Indisponível' : fmt(median, 1) + ' / ' + fmt(p95, 1) + ' ms'],
    ['Recomendação', V.shut == null ? 'Ainda não atingida' : 'Desligar em ' + fmt(V.shut) + ' s']
  ];
  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  summary.innerHTML = cards.map(([label, value]) => '<div class="report-card"><span>' + escapeHtml(label) + '</span><strong>' + escapeHtml(value) + '</strong></div>').join('');

  const rows = [];
  const appendSeries = (name, events, method = null) => [...events].sort((a, b) => a - b).forEach(time => rows.push({
    name: V.shut != null && time > V.shut ? name + ' · após aviso' : name,
    time, evidence: method ? eventEvidence(method, time) : null
  }));
  appendSeries('Energia adaptativa', V.evB, 'Energia adaptativa');
  appendSeries('Limiar fixo', V.evA, 'Limiar fixo');
  if (V.truth) appendSeries('Gabarito', V.truth);
  rows.sort((a, b) => a.time - b.time || a.name.localeCompare(b.name));
  body.innerHTML = rows.length ? rows.map((row, index) => {
    const evidence = row.evidence, digits = evidence && evidence.unit === 'amplitude' ? 3 : 1;
    return '<tr><td>' + (index + 1) + '</td><td>' + escapeHtml(row.name) + '</td><td>' + elapsedTime(row.time)
      + '</td><td>' + fmt(row.time, 3) + '</td><td>' + (evidence ? fmt(evidence.measure, digits) + ' ' + evidence.unit : '—')
      + '</td><td>' + (evidence ? fmt(evidence.threshold, digits) + ' ' + evidence.unit : '—')
      + '</td><td>' + (evidence ? '+' + fmt(evidence.margin, digits) + ' ' + evidence.unit : '—') + '</td></tr>';
  }).join('')
    : '<tr><td colspan="7">Nenhum evento foi detectado ou importado.</td></tr>';
  note.textContent = V.truth
    ? 'Exibindo ' + V.evB.length + ' eventos adaptativos, ' + V.evA.length + ' eventos do limiar fixo e ' + V.truth.length + ' referências do gabarito.'
    : 'Sem gabarito independente: os horários abaixo são detecções dos algoritmos, não eventos confirmados.';
  note.textContent += ' Para cada detecção, a medida, o limiar e a margem são apresentados na tabela.';
  if (V.shut != null) {
    note.textContent += ' ' + eventsAfterShutoff() + ' eventos adaptativos após o aviso estão identificados na tabela.';
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = filename;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function saveRecording() {
  const dataSize = recordedSamples * 2;
  if (!recordedSamples || !recordingSr) {
    setMsg('Não há amostras de áudio para exportar.');
    return false;
  }
  if (dataSize > 0xffffffff - 36) {
    setMsg('A gravação excede o tamanho máximo do formato WAV; o áudio não foi exportado.');
    return false;
  }
  const header = new ArrayBuffer(44), view = new DataView(header);
  const write = (offset, value) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  write(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, recordingSr, true); view.setUint32(28, recordingSr * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, 'data');
  view.setUint32(40, dataSize, true);
  downloadBlob(new Blob([header, ...recordedChunks], { type: 'audio/wav' }), recordingName + '.wav');
  return true;
}
function downloadTruthTemplate() {
  downloadBlob(new Blob(['t_s\n'], { type: 'text/csv;charset=utf-8' }), 'gabarito-pipoca.csv');
}
function compareEvents(detected, truth, tolerance = 0.04) {
  const reference = [...truth].sort((a, b) => a - b), used = new Array(reference.length).fill(false);
  let tp = 0;
  for (const time of detected) {
    let best = -1, distance = tolerance + 1;
    for (let i = 0; i < reference.length; i++) {
      const current = Math.abs(reference[i] - time);
      if (!used[i] && current <= tolerance && current < distance) { best = i; distance = current; }
    }
    if (best >= 0) { used[best] = true; tp++; }
  }
  const fp = detected.length - tp, fn = reference.length - tp;
  const precision = detected.length ? tp / detected.length : 0;
  const recall = reference.length ? tp / reference.length : 0;
  return { n: detected.length, tp, fp, fn, precision, recall,
    f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0 };
}
async function importTruth(file) {
  if (!canAnnotateCurrentAudio()) {
    setMsg('Analise um arquivo de áudio ou encerre uma captura do microfone antes de importar o gabarito.');
    return;
  }
  try {
    const text = (await file.text()).replace(/^\uFEFF/, '');
    const truth = [];
    for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!truth.length && /^"?t_s"?$/i.test(line)) continue;
      const value = line.split(/[;\t]/, 1)[0].trim().replace(/^"|"$/g, '').replace(',', '.');
      const time = Number(value);
      if (!Number.isFinite(time) || time < 0) throw new Error('instante inválido na linha ' + (index + 1));
      if (time > V.t) throw new Error('instante fora da duração analisada na linha ' + (index + 1));
      truth.push(time);
    }
    if (!truth.length) throw new Error('o CSV não contém instantes válidos na coluna t_s');
    V.truth = truth.sort((a, b) => a - b);
    V.truthName = file.name;
    V.metrics = { adapt: compareEvents(V.evB, truth), fixed: compareEvents(V.evA, truth) };
    refreshInfo(true);
    setMsg('Gabarito importado: ' + truth.length + ' estouros de referência; métricas calculadas com tolerância de 40 ms.');
  } catch (e) {
    setMsg('Não foi possível importar o gabarito: ' + e.message);
  }
}
function exportCsv() {
  const csv = V ? buildCsv() : '';
  if (!csv) return;
  $('#csv').value = csv;
  downloadBlob(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }), 'pipoca-estouros.csv');
}

// ---- laço de desenho ----
let lastDom = 0, lastSpectrogramDraw = 0;
function tick(now) {
  requestAnimationFrame(tick); if (!V) return;
  const st = V.st; if (!st) return;
  const shown = st.state;
  if (now - lastDom > 120 || V.mode !== 'live') {
    lastDom = now; $('#state').className = shown; $('#stName').textContent = NAME[shown];
    const alertNote = V.shut == null ? '' : V.mode === 'live'
      ? ' Recomendação emitida em ' + fmt(V.shut) + ' s. Captura ativa; ' + eventsAfterShutoff() + ' estouros registrados após o aviso.'
      : ' Recomendação emitida em ' + fmt(V.shut) + ' s; ' + eventsAfterShutoff() + ' estouros registrados após o aviso.';
    $('#stHint').textContent = HINT[shown] + alertNote;
    $('#vN').textContent = st.n; $('#vR').textContent = fmt(st.rate) + '/s'; $('#vI').textContent = st.mi == null ? '–' : fmt(st.mi, 2) + ' s';
    $('#vF').textContent = st.peak ? fmt(st.frac * 100, 0) + '%' : '–'; $('#vT').textContent = fmt(V.t) + ' s';
    if (V.mode === 'live') refreshInfo();
    if (V.mode === 'live' && V.shut != null) {
      setConnection('alert', st.state === 'desligar' ? 'Desligue agora' : 'Captura ativa após aviso');
      setMsg('Captura ativa após o aviso. ' + eventsAfterShutoff() + ' estouros adaptativos registrados desde então; encerre manualmente quando terminar.');
    }
  }
  drawTL(); drawBars();
  if (now - lastSpectrogramDraw > 100) { drawSpectrogram(); lastSpectrogramDraw = now; }
}
function fit(c) { const d = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; if (c.width !== w * d || c.height !== h * d) { c.width = w * d; c.height = h * d; } const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h); return [g, w, h]; }
const cv = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
function drawTL() {
  const [g, W, H] = fit($('#tl')), fps = V.sr / V.frame, live = V.mode === 'live';
  const t1 = live ? Math.max(30, V.t) : V.dur, t0 = live ? t1 - 30 : 0, Y = d => H - Math.max(0, Math.min(1, (d + 80) / 80)) * H, X = t => (t - t0) / (t1 - t0) * W;
  g.fillStyle = cv('--mut'); g.font = FONT; g.strokeStyle = cv('--line'); g.lineWidth = 1;
  for (const d of [-60, -40, -20]) { g.beginPath(); g.moveTo(0, Y(d)); g.lineTo(W, Y(d)); g.stroke(); g.fillText(d + ' dB', 4, Y(d) - 2); }
  const line = (arr, col, dash = []) => { g.strokeStyle = col; g.setLineDash(dash); g.beginPath(); let on = false;
    for (let x = 0; x < W; x++) { const f0 = Math.max(0, Math.floor((t0 + x / W * (t1 - t0)) * fps)), f1 = Math.max(f0 + 1, Math.floor((t0 + (x + 1) / W * (t1 - t0)) * fps)); let m = -Infinity;
      for (let f = f0; f < f1 && f < arr.length; f++) if (arr[f] != null && arr[f] > m) m = arr[f];
      if (m === -Infinity) { on = false; continue; } on ? g.lineTo(x, Y(m)) : g.moveTo(x, Y(m)); on = true; } g.stroke(); g.setLineDash([]); };
  line(V.thr, cv('--cmp'), [4, 3]); line(V.db, cv('--ink'));
  const ticks = (ev, col, y0, y1) => { g.strokeStyle = col; g.lineWidth = 1.5; g.beginPath(); for (const e of ev) if (e >= t0 && e <= t1) { g.moveTo(X(e), y0); g.lineTo(X(e), y1); } g.stroke(); };
  if (V.truth) ticks(V.truth, cv('--ok'), H - 12, H);
  ticks(V.evA, cv('--bad'), 12, 24); ticks(V.evB, cv('--pop'), 0, 12);
  if (V.shut != null && V.shut >= t0) { g.strokeStyle = cv('--bad'); g.lineWidth = 2; g.beginPath(); g.moveTo(X(V.shut), 0); g.lineTo(X(V.shut), H); g.stroke(); }
  g.fillStyle = cv('--mut'); g.fillText(fmt(t0, 0) + ' s', 4, H - 14); g.fillText(fmt(t1, 0) + ' s', W - 34, H - 14);
}
function drawSpectrogram() {
  const [g, W, H] = fit($('#spectrogram'));
  const rows = V.spec || [], bins = 64, left = 44, right = 8, top = 8, bottom = 24;
  const plotW = Math.max(1, W - left - right), plotH = Math.max(1, H - top - bottom);
  const live = V.mode === 'live', frameSeconds = V.frame / V.sr;
  const t1 = live ? V.t : V.dur;
  const span = live ? Math.min(t1, rows.length * frameSeconds) : V.dur;
  const t0 = Math.max(0, t1 - span), maxHz = V.specMaxHz || Math.min(8000, V.sr / 2);
  if (!rows.length || span <= 0) {
    g.fillStyle = cv('--mut'); g.font = FONT; g.fillText('Aguardando dados de áudio para gerar o espectrograma.', 12, 24);
    return;
  }
  const imageWidth = Math.min(512, rows.length), heat = document.createElement('canvas');
  heat.width = imageWidth; heat.height = bins;
  const heatContext = heat.getContext('2d'), image = heatContext.createImageData(imageWidth, bins);
  for (let x = 0; x < imageWidth; x++) {
    const row = rows[Math.min(rows.length - 1, Math.floor(x * rows.length / imageWidth))];
    for (let y = 0; y < bins; y++) {
      const db = row[bins - y - 1] ?? -100;
      const v = Math.max(0, Math.min(1, (db + 80) / 60));
      const offset = (y * imageWidth + x) * 4;
      image.data[offset] = Math.round(255 * Math.max(0, Math.min(1, (v - 0.45) * 2)));
      image.data[offset + 1] = Math.round(255 * Math.max(0, Math.min(1, v * 1.7)));
      image.data[offset + 2] = Math.round(255 * Math.max(0, Math.min(1, 1 - v * 1.3)));
      image.data[offset + 3] = 255;
    }
  }
  heatContext.putImageData(image, 0, 0);
  g.imageSmoothingEnabled = false;
  g.drawImage(heat, left, top, plotW, plotH);
  g.strokeStyle = cv('--line'); g.lineWidth = 1; g.fillStyle = cv('--mut'); g.font = FONT;
  for (let i = 0; i <= 4; i++) {
    const y = top + plotH * (1 - i / 4);
    g.beginPath(); g.moveTo(left, y); g.lineTo(left + plotW, y); g.stroke();
    g.fillText(fmt(maxHz * i / 4 / 1000, 0) + ' kHz', 2, y + 4);
  }
  g.strokeStyle = 'rgba(34, 211, 238, 0.7)'; g.lineWidth = 1;
  for (const time of V.evB) {
    if (time < t0 || time > t1) continue;
    const x = left + (time - t0) / span * plotW;
    g.beginPath(); g.moveTo(x, top); g.lineTo(x, top + plotH); g.stroke();
  }
  g.fillStyle = cv('--mut');
  g.fillText(fmt(t0, 1) + ' s', left, H - 5);
  g.fillText(fmt(t1, 1) + ' s', left + plotW - 36, H - 5);
}
function drawBars() {
  const [g, W, H] = fit($('#bars')), B = 5, nb = Math.max(6, Math.ceil(V.t / B)), c = new Array(nb).fill(0);
  for (const e of V.evB) { const i = Math.floor(e / B); if (i < nb) c[i]++; }
  const mx = Math.max(5, ...c), bw = W / nb; g.fillStyle = cv('--pop');
  c.forEach((v, i) => { const h = v / mx * (H - 18); g.fillRect(i * bw + 1, H - 14 - h, Math.max(1, bw - 2), h); });
  g.fillStyle = cv('--mut'); g.font = FONT; g.fillText('máx. ' + mx + ' por 5 s', 4, 11);
  for (let i = 0; i < nb; i += Math.ceil(nb / 12)) g.fillText(i * B + 's', i * bw + 2, H - 2);
  if (V.shut != null) { g.strokeStyle = cv('--bad'); g.lineWidth = 2; g.beginPath(); g.moveTo(V.shut / B * bw, 0); g.lineTo(V.shut / B * bw, H); g.stroke(); }
}

// ---- controles ----
let deb = null;
$('#sl').innerHTML = DEFS.map(([k, l, mn, mx, st]) => { const v = k === 'noise' ? noise : P[k];
  return '<label>' + l + ': <b id="o_' + k + '">' + fmt(v, st < 0.1 ? 3 : 1) + '</b><input type="range" id="r_' + k + '" min="' + mn + '" max="' + mx + '" step="' + st + '" value="' + v + '"></label>'; }).join('');
DEFS.forEach(([k, , , , st]) => $('#r_' + k).addEventListener('input', e => {
  const v = +e.target.value; if (k === 'noise') noise = v; else P[k] = v; $('#o_' + k).textContent = fmt(v, st < 0.1 ? 3 : 1);
  if (V && V.mode === 'live' && ws && ws.readyState === 1 && k !== 'noise') {
    V.params = { ...V.params, [k]: v };
    ws.send(JSON.stringify({ type: 'params', params: P }));
  } else if (src) { clearTimeout(deb); deb = setTimeout(runSynth, 300); }
}));
$('#bMic').onclick = startLive;
$('#bStop').onclick = () => {
  const wasLive = V && V.mode === 'live'; stopLive();
  if (wasLive) {
    setCapturing(false);
    const saved = saveRecording();
    setConnection(V.shut == null ? 'idle' : 'alert', V.shut == null ? 'Captura encerrada' : 'Desligue agora');
    setMsg(saved
      ? 'Captura encerrada. O áudio WAV foi baixado como ' + recordingName + '.wav. As detecções e o relatório permanecem disponíveis.'
      : recordedSamples
        ? 'Captura encerrada, mas não foi possível exportar o WAV. Verifique a duração da gravação e tente baixar novamente.'
        : V.shut == null
          ? 'Captura encerrada sem amostras para salvar. As detecções e o relatório permanecem disponíveis.'
          : 'Captura encerrada sem amostras para salvar. O critério indicou desligar em ' + fmt(V.shut) + ' s.');
  }
};
$('#bWav').onclick = () => {
  if (saveRecording()) setMsg('Áudio WAV baixado: ' + recordingName + '.wav');
};
$('#bTemplate').onclick = downloadTruthTemplate;
$('#bTruth').onclick = () => $('#truthFile').click();
$('#truthFile').onchange = e => {
  const file = e.target.files[0];
  if (file) importTruth(file);
  e.target.value = '';
};
$('#bAnalyze').onclick = () => $('#audioFile').click();
$('#audioFile').onchange = e => {
  const file = e.target.files[0];
  if (file) analyzeAudioFile(file);
  e.target.value = '';
};
$('#bSyn').onclick = runSynth;
$('#bCsv').onclick = exportCsv;
$('#bRst').onclick = () => { stopLive(); src = null; clearView(); };
requestAnimationFrame(tick);
