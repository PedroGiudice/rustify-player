/* ============================================================
   views/Signal.tsx — DSP chain (Parametric EQ + Limiter + Bass).
   Porta integral do src/js/views/signal.js (vanilla legacy) pra
   Solid + store/dsp.ts. Layout pixel-a-pixel do handoff HTML.
   ============================================================ */

import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import {
  dsp,
  toggleBypass,
  toggleEq,
  toggleLimiter,
  toggleBass,
  setActiveBand,
  setEqBandGain,
  setEqBandType,
  setEqBandMode,
  setEqBandFreq,
  setEqBandQ,
  setEqBandSlope,
  setEqBandSolo,
  setEqBandMute,
  setEqMode,
  setEqGain,
  setLimiterMode,
  setLimiterOvs,
  setLimiterDither,
  setLimiterBoost,
  setLimiterThreshold,
  setLimiterKnee,
  setLimiterLookahead,
  setLimiterAttack,
  setLimiterRelease,
  setLimiterScPreamp,
  setLimiterStereoLink,
  setLimiterGain,
  setLimiterAlr,
  setLimiterAlrAttack,
  setLimiterAlrRelease,
  setBassAmount,
  setBassDrive,
  setBassBlend,
  setBassFreq,
  setBassFloor,
  setBassFloorActive,
  setBassListen,
  setBassLevels,
  applyFullDspState,
  dspError,
  reapplyDsp,
  FILTER_TYPES,
  FILTER_MODES,
  SLOPES,
  LIMITER_MODES,
  LIMITER_OVS,
  LIMITER_DITHER,
} from "../store/dsp";
import { tweaks } from "../store/tweaks";
import { ParamRow } from "../components/dsp/ParamRow";
import { Switch } from "../components/Switch";
import { Icon, ICONS } from "../components/Icon";
import { Fader } from "../components/dsp/Fader";
import { EqCanvas } from "../components/dsp/EqCanvas";
import {
  loadPresets,
  savePresets,
  getActivePresetName,
  setActivePresetName,
  snapshotCurrentDsp,
  applyPresetToStore,
  parseEasyEffects,
  toEasyEffects,
  FLAT_PRESET,
  DEFAULT_PRESET,
  BUILTIN_PRESETS,
  resolveActivePreset,
  presetNameError,
  importPresetName,
  type DspPreset,
} from "../store/dsp-presets";
import { resetToFlat, resetToDefault } from "../store/dsp";
import { failNotice } from "../lib/failNotice";

const ENGINE_MODES = ["IIR", "FIR", "FFT", "SPM"] as const;

export default function Signal() {
  // Loudness normalization: fonte unica de verdade e o store de tweaks
  // (tweaks().loudnessNorm / loudnessTarget). A Signal so EXIBE — o
  // controle on/off + target vive no painel Tweaks. Antes a Signal tinha
  // estado IPC proprio (normGetState) que ficava stale ao mexer no Tweaks.

  // Sincronizacao backend no mount.
  onMount(() => { applyFullDspState(); });

  // Presets reais (localStorage). "Flat" e "Padrão" são sempre os primeiros
  // chips (embutidos, sem registro salvo).
  const [presets, setPresets] = createSignal<DspPreset[]>(loadPresets());
  const [activePreset, setActivePreset] = createSignal<string>(
    resolveActivePreset(getActivePresetName(), dsp.eq.bands),
  );

  function refreshPresets() {
    setPresets(loadPresets());
  }

  function handlePresetClick(name: string) {
    setDeleteArmed(false);
    setActivePreset(name);
    setActivePresetName(name);
    if (name === FLAT_PRESET) {
      resetToFlat();
      return;
    }
    if (name === DEFAULT_PRESET) {
      resetToDefault();
      return;
    }
    const p = presets().find((x) => x.name === name);
    if (p) applyPresetToStore(p);
  }

  function handleSave() {
    const current = activePreset();
    const suggestion = current && !BUILTIN_PRESETS.includes(current) ? current : "";
    const raw = window.prompt("Nome do preset:", suggestion);
    if (!raw?.trim()) return;
    // Salvar com o nome de um preset existente sobrescreve (é o fluxo de
    // "salvar alterações"); só nome vazio ou embutido é recusado.
    const err = presetNameError(raw, []);
    if (err) { window.alert(err); return; }
    const name = raw.trim();
    const list = loadPresets().filter((p) => p.name !== name);
    list.push(snapshotCurrentDsp(name));
    savePresets(list);
    setActivePresetName(name);
    setActivePreset(name);
    refreshPresets();
  }

  function handleRename() {
    const cur = activePreset();
    if (!cur || BUILTIN_PRESETS.includes(cur)) return;
    const raw = window.prompt(`Renomear "${cur}" para:`, cur);
    if (!raw?.trim()) return;
    const err = presetNameError(raw, loadPresets().map((p) => p.name), cur);
    if (err) { window.alert(err); return; }
    const newName = raw.trim();
    if (newName === cur) return;
    const list = loadPresets().map((p) => (p.name === cur ? { ...p, name: newName } : p));
    savePresets(list);
    setActivePresetName(newName);
    setActivePreset(newName);
    refreshPresets();
  }

  // Apagar preset: 1º clique arma, 2º apaga (B4, o mesmo gesto do apagar
  // station); desarma sozinho em 4 s. Trocar de preset também desarma.
  const [deleteArmed, setDeleteArmed] = createSignal(false);
  let disarmTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(disarmTimer));
  const ownPreset = () => {
    const cur = activePreset();
    return !!cur && !BUILTIN_PRESETS.includes(cur) && presets().some((p) => p.name === cur);
  };

  function handleDelete() {
    const cur = activePreset();
    if (!cur || BUILTIN_PRESETS.includes(cur)) return;
    clearTimeout(disarmTimer);
    if (!deleteArmed()) {
      setDeleteArmed(true);
      disarmTimer = setTimeout(() => setDeleteArmed(false), 4000);
      return;
    }
    setDeleteArmed(false);
    savePresets(loadPresets().filter((p) => p.name !== cur));
    // Apagar o registro não muda o que toca: só marca Flat/Padrão se a
    // curva atual for uma delas.
    const next = resolveActivePreset("", dsp.eq.bands);
    setActivePresetName(next);
    setActivePreset(next);
    refreshPresets();
  }

  function handleImport() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const json = JSON.parse(text);
        const name = importPresetName(file.name.replace(/\.json$/i, ""));
        const preset = parseEasyEffects(json, name);
        const list = loadPresets().filter((p) => p.name !== name);
        list.push(preset);
        savePresets(list);
        setActivePresetName(name);
        setActivePreset(name);
        refreshPresets();
        applyPresetToStore(preset);
      } catch (e) {
        // Falha de gesto avisa pelo toast da casa (failNotice), não pelo
        // alert nativo do GTK, que travava a janela fora do tema.
        failNotice("Não consegui importar: o arquivo não é um preset do EasyEffects (.json).", e, handleImport);
      }
    };
    input.click();
  }

  // Estado real de cada estágio. O master bypass desliga EQ, Limiter e Bass
  // (set_bypassed em dsp.rs), mas NÃO o norm_gain: a normalização só segue
  // o toggle do Tweaks.
  const eqLive = () => dsp.eq.enabled && !dsp.bypass;
  const limLive = () => dsp.limiter.enabled && !dsp.bypass;
  const bassLive = () => dsp.bass.enabled && !dsp.bypass;
  const normLive = () => tweaks().loudnessNorm;
  /** Rótulo de um estágio que não processa: bypass vence o "off" próprio. */
  const offLabel = () => (dsp.bypass ? "ignorado" : "desligado");

  function handleExport() {
    const snap = snapshotCurrentDsp(activePreset() || "rustify-export");
    const json = toEasyEffects({ eq: snap.eq, limiter: snap.limiter, bass: snap.bass_enhancer });
    const blob = new Blob([JSON.stringify(json, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${snap.name || "rustify-preset"}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <article class="view view--sig">
      <header class="view__head">
        <div>
          <h1>Signal</h1>
          <p class="view__head-hint">Equalizador paramétrico, normalização, limitador e reforço de grave, na ordem do sinal</p>
        </div>
      </header>

      <div class="sig">

        {/* Coluna principal: visão da cadeia, presets e o EQ. Em tela larga a
            .sig vira duas colunas (regra @container sig no CSS); a ordem do DOM
            segue a do sinal, que é a de leitura e a do Tab nas duas disposições. */}
        <div class="sig-main">

          {/* ── Recusa do motor (A32): o ajuste não valeu, e a tela diz. ── */}
          <Show when={dspError()}>
            {(err) => (
              <div class="sig-alert" role="alert">
                <span class="sig-alert__text" title={err().detail}>{err().message}</span>
                <button type="button" class="sig-pbtn" onClick={() => void reapplyDsp()}>
                  Reaplicar
                </button>
              </div>
            )}
          </Show>

          {/* ── Master (bypass) bar ──
              Mesma polaridade dos interruptores dos estágios: ligado = processando.
              O bypass não alcança a normalização (norm_gain), que é do Tweaks. */}
          <div class="sig-master-bar">
            <div class="sig-master-bar__meta">
              <h3 class="sig-master-bar__title" id="sig-master-label">Cadeia DSP</h3>
              <span class="sig-master-bar__sub">
                EQ, limitador e grave <b>{dsp.bypass ? "ignorados" : "processando"}</b>. A normalização fica no Tweaks.
              </span>
            </div>
            <Switch
              checked={!dsp.bypass}
              onChange={toggleBypass}
              labelledBy="sig-master-label"
              title={dsp.bypass ? "Religar EQ, limitador e grave" : "Ignorar EQ, limitador e grave (bypass)"}
            />
          </div>

          {/* ── Linha de estado (B21): os cartões, na ordem real do sinal
              (EQ → norm_gain → Limiter → Bass, dsp.rs). É o único lugar que
              diz o estado de cada estágio; o fluxo de nós fixos e os selos
              saíram. ── */}
          <div class="sig-stat-row">
            <StatTile
              label="EQ"
              on={eqLive()}
              value={eqLive() ? `${dsp.eq.bands.length} bandas` : offLabel()}
              sub={`${FILTER_MODES[dsp.eq.bands[dsp.activeBand]?.filterMode ?? 6]} · modo ${ENGINE_MODES[dsp.eq.mode]}`}
            />
            <StatTile
              label="Normalização"
              on={normLive()}
              value={normLive() ? `${tweaks().loudnessTarget.toFixed(1).replace(".", ",")} LUFS` : "desligada"}
              sub="por faixa · no Tweaks"
            />
            <StatTile
              label="Limitador"
              on={limLive()}
              value={limLive() ? `${dsp.limiter.threshold.toFixed(1)} dB` : offLabel()}
              sub={`${LIMITER_MODES[dsp.limiter.mode]} · antecipação ${dsp.limiter.lookahead.toFixed(1)} ms`}
            />
            <StatTile
              label="Grave"
              on={bassLive()}
              value={bassLive() ? `${dsp.bass.amount.toFixed(1)} dB` : offLabel()}
              sub={`escopo ${dsp.bass.freq.toFixed(0)} Hz · piso ${dsp.bass.floor.toFixed(0)} Hz`}
            />
          </div>

          {/* ── Presets ── */}
          <div class="sig-presets">
            <div class="sig-preset-chips">
              <span class="sig-preset-chips__label">Presets</span>
              <button
                class="sig-pre"
                aria-pressed={activePreset() === FLAT_PRESET ? "true" : undefined}
                onClick={() => handlePresetClick(FLAT_PRESET)}
                title="Zera todas as bandas (0 dB)"
              >
                {FLAT_PRESET}
              </button>
              <button
                class="sig-pre"
                aria-pressed={activePreset() === DEFAULT_PRESET ? "true" : undefined}
                onClick={() => handlePresetClick(DEFAULT_PRESET)}
                title="Aplica a curva padrão do Rustify"
              >
                {DEFAULT_PRESET}
              </button>
              <For each={presets()}>{(p) => (
                <button
                  class="sig-pre"
                  aria-pressed={activePreset() === p.name ? "true" : undefined}
                  onClick={() => handlePresetClick(p.name)}
                  title={`Aplica o preset "${p.name}"`}
                >
                  {p.name}
                </button>
              )}</For>
              <Show when={presets().length === 0}>
                <span class="sig-preset-chips__empty">
                  Nenhum preset salvo: use Salvar ou Importar .json
                </span>
              </Show>
            </div>
            <div class="sig-preset-actions">
              <button class="sig-pbtn" onClick={handleSave} title="Salva o ajuste atual como preset novo">
                {/* @ts-ignore */}
                <iconify-icon icon="lucide:save" noobserver />Salvar
              </button>
              {/* Renomear e apagar só existem para preset próprio (A32): nos de
                  fábrica (Flat, Padrão) ficavam acesos e mortos. */}
              <Show when={ownPreset()}>
                <button class="sig-pbtn" onClick={handleRename} title="Renomeia o preset selecionado">
                  {/* @ts-ignore */}
                  <iconify-icon icon="lucide:pencil" noobserver />Renomear
                </button>
                {/* Arma e confirma (B4): o 1º clique pede o 2º, e desarma sozinho. */}
                <button
                  class="sig-pbtn"
                  classList={{ "is-armed": deleteArmed() }}
                  onClick={handleDelete}
                  title={deleteArmed() ? "Clique de novo para apagar" : "Apaga o preset selecionado"}
                  aria-label={deleteArmed() ? `Confirmar: apagar o preset ${activePreset()}` : `Apagar o preset ${activePreset()}`}
                >
                  {/* @ts-ignore */}
                  <iconify-icon icon="lucide:trash-2" noobserver />{deleteArmed() ? "Apagar?" : "Apagar"}
                </button>
              </Show>
              <button class="sig-pbtn" onClick={handleImport} title="Importa um preset do EasyEffects (.json)">
                {/* @ts-ignore */}
                <iconify-icon icon="lucide:upload" noobserver />Importar .json
              </button>
              <button class="sig-pbtn" onClick={handleExport} title="Exporta o ajuste atual como JSON do EasyEffects">
                {/* @ts-ignore */}
                <iconify-icon icon="lucide:download" noobserver />Exportar
              </button>
            </div>
          </div>

          {/* ── Parametric EQ panel ── */}
          <div class="sig-panel" data-live={eqLive() ? "true" : "false"}>
            <div class="sig-panel__head">
              <h3 class="sig-panel__title" id="sig-eq-label">Equalizador paramétrico</h3>
              <Show when={!eqLive()}><span class="sig-panel__state">{offLabel()}</span></Show>
              <span class="sig-panel__meta">
                modo <b>{ENGINE_MODES[dsp.eq.mode]}</b> · ganho <b>{dsp.eq.input_gain.toFixed(1)}</b> / <b>{dsp.eq.output_gain.toFixed(1)}</b> dB
              </span>
              <Switch checked={dsp.eq.enabled} onChange={toggleEq} labelledBy="sig-eq-label" variant="blue" />
            </div>
            <div class="sig-panel__body">

              <EqCanvas bands={dsp.eq.bands} activeBand={dsp.activeBand} eqLive={eqLive()} />

              <div class="faders">
                <For each={dsp.eq.bands}>{(band, i) => (
                  <Fader
                    bandIdx={i()}
                    freq={band.freq}
                    gainDb={band.gain_db}
                    active={dsp.activeBand === i()}
                    onActivate={() => setActiveBand(i())}
                    onChange={(db) => setEqBandGain(i(), db)}
                  />
                )}</For>
              </div>

              <BandDetail />

              {/* EQ footer: engine mode + I/O gain */}
              <div class="eq-footer">
                <div>
                  <div class="mode-group__label">Modo do motor</div>
                  <div class="segmented">
                    <For each={ENGINE_MODES}>{(name, i) => (
                      <button
                        aria-pressed={dsp.eq.mode === i() ? "true" : undefined}
                        onClick={() => setEqMode(i())}
                      >
                        {name}
                      </button>
                    )}</For>
                  </div>
                </div>
                <div class="eq-gains">
                  <ParamRow
                    label="Ganho de entrada"
                    value={dsp.eq.input_gain}
                    min={-12}
                    max={12}
                    unit="dB"
                    onInput={(v) => setEqGain(v, dsp.eq.output_gain)}
                  />
                  <ParamRow
                    label="Ganho de saída"
                    value={dsp.eq.output_gain}
                    min={-12}
                    max={12}
                    unit="dB"
                    onInput={(v) => setEqGain(dsp.eq.input_gain, v)}
                  />
                </div>
              </div>

            </div>
          </div>
        </div>

        {/* Faixa lateral: os dois estágios de dinâmica. */}
        <div class="sig-rail">

          {/* ── Limiter panel ── */}
          <div class="sig-panel" data-live={limLive() ? "true" : "false"}>
            <div class="sig-panel__head">
              <h3 class="sig-panel__title" id="sig-lim-label">Limitador</h3>
              <Show when={!limLive()}><span class="sig-panel__state">{offLabel()}</span></Show>
              <span class="sig-panel__meta">
                limiar <b>{dsp.limiter.threshold.toFixed(1)}</b> dB · vínculo estéreo <b>{dsp.limiter.stereo_link.toFixed(0)}</b>%
              </span>
              <Switch checked={dsp.limiter.enabled} onChange={toggleLimiter} labelledBy="sig-lim-label" variant="blue" />
            </div>
            <div class="sig-panel__body">

              <div class="lim-selects">
                <Select
                  label="Modo"
                  title="Curva do limitador (nomes do LSP): Herm e Exp mudam o quão suave ele age; Thin, Wide, Tail e Duck mudam a forma da redução."
                  options={LIMITER_MODES}
                  value={dsp.limiter.mode}
                  onChange={setLimiterMode}
                />
                <Select
                  label="Sobreamostragem"
                  title="Calcula o limitador em taxa maior para evitar picos entre amostras. Mais alto = mais CPU."
                  options={LIMITER_OVS}
                  value={dsp.limiter.ovs}
                  onChange={setLimiterOvs}
                />
                <Select
                  label="Dither"
                  title="Ruído mínimo somado na redução de bits da saída. Nenhum é o padrão."
                  options={LIMITER_DITHER}
                  value={dsp.limiter.dither}
                  onChange={setLimiterDither}
                />
                <div class="lim-boost">
                  <span class="lim-boost__label" id="sig-boost-label">Boost</span>
                  <Switch
                    checked={dsp.limiter.boost}
                    onChange={() => setLimiterBoost(!dsp.limiter.boost)}
                    labelledBy="sig-boost-label"
                  />
                </div>
              </div>

              <div class="params">
                <ParamRow label="Limiar" value={dsp.limiter.threshold} min={-60} max={0} unit="dB" decimals={1} onInput={setLimiterThreshold} />
                <ParamRow label="Joelho" value={dsp.limiter.knee} min={0} max={12} unit="dB" decimals={1} onInput={setLimiterKnee} />
                <ParamRow label="Antecipação" value={dsp.limiter.lookahead} min={0} max={20} unit="ms" decimals={1} onInput={setLimiterLookahead} />
                <ParamRow label="Ataque" value={dsp.limiter.attack} min={0.1} max={20} unit="ms" decimals={1} onInput={setLimiterAttack} />
                <ParamRow label="Liberação" value={dsp.limiter.release} min={0.1} max={20} unit="ms" decimals={1} onInput={setLimiterRelease} />
                <ParamRow label="Pré-amp do side-chain" value={dsp.limiter.sc_preamp} min={-10} max={10} unit="dB" decimals={1} onInput={setLimiterScPreamp} />
                <ParamRow label="Vínculo estéreo" value={dsp.limiter.stereo_link} min={0} max={100} unit="%" decimals={0} onInput={setLimiterStereoLink} />
                <ParamRow label="Ganho de entrada" value={dsp.limiter.input_gain} min={-12} max={12} unit="dB" decimals={1} onInput={(v) => setLimiterGain(v, dsp.limiter.output_gain)} />
                <ParamRow label="Ganho de saída" value={dsp.limiter.output_gain} min={-12} max={12} unit="dB" decimals={1} onInput={(v) => setLimiterGain(dsp.limiter.input_gain, v)} />
              </div>

              <div class="alr">
                <div class="alr__head">
                  <span class="alr__title" id="sig-alr-label">Liberação automática (ALR)</span>
                  <span class="alr__hint">estabiliza o ataque e a liberação ao longo do tempo</span>
                  <Switch
                    checked={dsp.limiter.alr}
                    onChange={() => setLimiterAlr(!dsp.limiter.alr)}
                    labelledBy="sig-alr-label"
                    style={{ "margin-left": "auto" }}
                  />
                </div>
                <div class="params">
                  <ParamRow label="Ataque do ALR" value={dsp.limiter.alr_attack} min={0.1} max={200} unit="ms" decimals={1} onInput={setLimiterAlrAttack} />
                  <ParamRow label="Liberação do ALR" value={dsp.limiter.alr_release} min={1} max={1000} unit="ms" decimals={0} onInput={setLimiterAlrRelease} />
                </div>
              </div>

            </div>
          </div>

          {/* ── Bass Enhancer panel ── */}
          <div class="sig-panel" data-live={bassLive() ? "true" : "false"}>
            <div class="sig-panel__head">
              <h3 class="sig-panel__title" id="sig-bass-label">Reforço de grave</h3>
              <Show when={!bassLive()}><span class="sig-panel__state">{offLabel()}</span></Show>
              <span class="sig-panel__meta">
                quantidade <b>{dsp.bass.amount.toFixed(1)}</b> dB · escopo <b>{dsp.bass.freq.toFixed(0)}</b> Hz
              </span>
              <Switch checked={dsp.bass.enabled} onChange={toggleBass} labelledBy="sig-bass-label" />
            </div>
            <div class="sig-panel__body">

              <div class="bass-toggles">
                <div class="bass-toggle">
                  <span class="bass-toggle__label" id="sig-listen-label">Ouvir só o grave</span>
                  <Switch
                    checked={dsp.bass.listen}
                    onChange={() => setBassListen(!dsp.bass.listen)}
                    labelledBy="sig-listen-label"
                    title="Toca só o sinal de grave, para ajustar"
                  />
                </div>
                <div class="bass-toggle">
                  <span class="bass-toggle__label" id="sig-floor-label">Piso</span>
                  <Switch
                    checked={dsp.bass.floor_active}
                    onChange={() => setBassFloorActive(!dsp.bass.floor_active)}
                    labelledBy="sig-floor-label"
                    title="Liga o filtro de piso (corta abaixo da frequência do piso)"
                  />
                </div>
              </div>

              <div class="params">
                <ParamRow label="Quantidade" value={dsp.bass.amount} min={0} max={12} unit="dB" decimals={1} onInput={setBassAmount} />
                <ParamRow label="Harmônicos" value={dsp.bass.drive} min={0} max={10} unit="" decimals={1} onInput={setBassDrive} />
                <ParamRow label="Mistura" value={dsp.bass.blend} min={-1} max={1} unit="" decimals={2} onInput={setBassBlend} />
                <ParamRow label="Escopo" value={dsp.bass.freq} min={20} max={500} unit="Hz" decimals={0} onInput={setBassFreq} />
                <ParamRow label="Piso" value={dsp.bass.floor} min={20} max={200} unit="Hz" decimals={0} onInput={setBassFloor} />
                <ParamRow label="Ganho de entrada" value={dsp.bass.input_gain} min={-12} max={12} unit="dB" decimals={1} onInput={(v) => setBassLevels(v, dsp.bass.output_gain)} />
                <ParamRow label="Ganho de saída" value={dsp.bass.output_gain} min={-12} max={12} unit="dB" decimals={1} onInput={(v) => setBassLevels(dsp.bass.input_gain, v)} />
              </div>

            </div>
          </div>
        </div>

      </div>
    </article>
  );
}

// ── Sub-componentes ───────────────────────────────────────────

function StatTile(props: { label: string; value: string; sub: string; on: boolean }) {
  return (
    <div class="sig-stat" data-on={props.on ? "true" : "false"}>
      <div class="sig-stat__head">
        <span class="sig-stat__label">{props.label}</span>
        <span class="sig-stat__dot" />
      </div>
      <span class="sig-stat__value">{props.value}</span>
      <span class="sig-stat__sub">{props.sub}</span>
    </div>
  );
}

/** Rótulo de tela de uma opção de lista do LSP: só "Off" e "None" têm
    tradução honesta; o resto é nome de ofício e fica. O índice, não o
    texto, vai ao backend, e o preset do EasyEffects segue com o nome
    original (store/dsp-presets.ts). */
function optionLabel(opt: string): string {
  if (opt === "Off") return "Desligado";
  if (opt === "None") return "Nenhum";
  return opt;
}

function Select<T extends readonly string[]>(props: {
  label: string;
  title?: string;
  options: T;
  value: number;
  onChange: (idx: number) => void;
}) {
  return (
    <label class="select-control" title={props.title}>
      <span class="select-control__label">{props.label}</span>
      <span class="select-shell select-shell--block">
        <select
          value={props.value}
          onChange={(e) => props.onChange(Number((e.currentTarget as HTMLSelectElement).value))}
        >
          <For each={props.options}>{(opt, i) => (
            <option value={i()}>{optionLabel(opt)}</option>
          )}</For>
        </select>
        <Icon class="select-shell__chev" name={ICONS.chevronDown} size={12} />
      </span>
    </label>
  );
}

function BandDetail() {
  const band = () => dsp.eq.bands[dsp.activeBand];

  function onFreqInput(e: Event) {
    const raw = parseFloat((e.currentTarget as HTMLInputElement).value);
    if (!isNaN(raw)) setEqBandFreq(dsp.activeBand, raw);
  }

  function onQInput(e: Event) {
    const raw = parseFloat((e.currentTarget as HTMLInputElement).value);
    if (!isNaN(raw)) setEqBandQ(dsp.activeBand, raw);
  }

  return (
    <div class="band-detail">
      <div class="band-detail__ctx">
        <span class="band-detail__title">Banda {String(dsp.activeBand + 1).padStart(2, "0")}</span>
        <span class="band-detail__ctx-row">
          <input
            class="band-detail__freq"
            type="number"
            min={10}
            max={24000}
            step={1}
            value={band().freq}
            onChange={onFreqInput}
            onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
            title="Frequência central (Hz), de 10 a 24.000."
          />
          <span class="band-detail__unit"> Hz</span>
          {" · "}{optionLabel(FILTER_TYPES[band().type])} · {FILTER_MODES[band().filterMode]}
        </span>
      </div>
      <div class="band-detail__ctrls">
        <Select
          label="Tipo"
          options={FILTER_TYPES}
          value={band().type}
          onChange={(v) => setEqBandType(dsp.activeBand, v)}
        />
        <Select
          label="Modo"
          title="Família matemática do filtro (nomes do LSP). Padrão: APO (DR)."
          options={FILTER_MODES}
          value={band().filterMode}
          onChange={(v) => setEqBandMode(dsp.activeBand, v)}
        />
        <Select
          label="Inclinação"
          options={SLOPES}
          value={band().slope}
          onChange={(v) => setEqBandSlope(dsp.activeBand, v)}
        />
        <label class="band-detail__q">
          Q:
          <input
            class="band-detail__q-input"
            type="number"
            min={0.1}
            max={36}
            step={0.1}
            value={band().q}
            onChange={onQInput}
            onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
            title="Fator de qualidade (largura do filtro). 0.1 = bem largo, 36 = quase ressonante."
          />
        </label>
      </div>
      <div class="band-detail__toggles">
        {/* "S"/"M" sozinhos não dizem nada ao leitor de tela nem o estado:
            aria-pressed diz ligado/desligado e o rótulo diz o quê. */}
        <button
          type="button"
          class="sm-toggle"
          data-kind="solo"
          data-on={band().solo ? "true" : undefined}
          aria-pressed={band().solo ? "true" : "false"}
          aria-label={`Solo da banda ${dsp.activeBand + 1}`}
          onClick={() => setEqBandSolo(dsp.activeBand, !band().solo)}
          title="Solo (ouvir só esta banda)"
        >
          S
        </button>
        <button
          type="button"
          class="sm-toggle"
          data-kind="mute"
          data-on={band().mute ? "true" : undefined}
          aria-pressed={band().mute ? "true" : "false"}
          aria-label={`Mudo da banda ${dsp.activeBand + 1}`}
          onClick={() => setEqBandMute(dsp.activeBand, !band().mute)}
          title="Mudo (desligar esta banda)"
        >
          M
        </button>
      </div>
    </div>
  );
}
