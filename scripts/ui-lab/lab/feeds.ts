/* ============================================================
   ui-lab/lab/feeds.ts — os dois fluxos de evento que o backend empurra.

   - `audio-fft`: o sinal REAL gravado no app (src/gl/__fixtures__/
     fft-real-2609.json, decodificado por src/gl/fftReplay.ts), a ~62
     eventos/s com o dt gravado. A gravação só tem as três bandas; os 512
     bins (`magnitudes`, u8 = -80..0 dB) e os `level_{l,r}_{rms,peak}` do
     medidor são sintetizados a partir delas, com a forma de espectro rosa.
   - `player-state`: posição andando a cada 100 ms enquanto toca (como o
     engine), com o `track_id` da faixa.
   Pausado = nenhum dos dois emite (o monitor do sink fica mudo).
   ============================================================ */

import { decodeFixture, type FftFixture, type FftReplay } from "../../../src/gl/fftReplay";
import fixture from "../../../src/gl/__fixtures__/fft-real-2609.json";
import { emit } from "./bus";

let replay: FftReplay | null = null;
let fftIdx = 0;
let fftTimer: number | null = null;
let posTimer: number | null = null;
let posMs = 0;
let posAt = 0;
let current: { id: string; sampleRate: number } | null = null;

export function fftReplay(): FftReplay {
  if (!replay) replay = decodeFixture(fixture as unknown as FftFixture);
  return replay;
}

/** Ponto de partida do replay, em segundos de gravação. */
export function seekFft(seconds: number) {
  const r = fftReplay();
  let t = 0;
  let i = 0;
  while (i < r.n && t < seconds) t += r.dt[i++];
  fftIdx = i % r.n;
}

const BINS = 512;

function fftPayload(low: number, mid: number, high: number, sr: number) {
  const mags = new Array<number>(BINS);
  const nyq = sr / 2;
  for (let i = 0; i < BINS; i++) {
    const f = Math.max(20, ((i + 0.5) / BINS) * nyq);
    // rosa: -3 dB por oitava acima de 100 Hz, com as bandas medidas por cima
    const band = f < 200 ? low : f < 2000 ? mid : f < 12000 ? high : high * 0.4;
    const db = -18 - 3 * Math.log2(f / 100) - 30 * (1 - band) + Math.sin(i * 1.7) * 2;
    mags[i] = Math.max(0, Math.min(255, Math.round(((db + 80) / 80) * 255)));
  }
  const rms = Math.min(1, 0.08 + 0.55 * (0.5 * low + 0.35 * mid + 0.15 * high));
  const wob = (k: number) => 1 + 0.06 * Math.sin(fftIdx * 0.13 + k);
  return {
    stream_time_ms: Math.round(performance.now()),
    magnitudes: mags,
    low_band_mag: low,
    mid_band_mag: mid,
    high_band_mag: high,
    rms_energy: rms * 0.8,
    sample_rate: sr,
    level_l_rms: rms * wob(0),
    level_r_rms: rms * wob(2),
    level_l_peak: Math.min(1, rms * 1.55 * wob(1)),
    level_r_peak: Math.min(1, rms * 1.5 * wob(3)),
  };
}

function stepFft() {
  const r = fftReplay();
  const i = fftIdx;
  emit("audio-fft", fftPayload(r.v[3 * i], r.v[3 * i + 1], r.v[3 * i + 2], current?.sampleRate ?? 48000));
  fftIdx = (i + 1) % r.n;
  fftTimer = window.setTimeout(stepFft, Math.max(4, r.dt[fftIdx] * 1000));
}

function positionNow(): number {
  return posMs + (posAt ? performance.now() - posAt : 0);
}

function stepPos() {
  if (!current) return;
  const ms = positionNow();
  emit("player-state", {
    Position: { samples_played: Math.round((ms / 1000) * current.sampleRate), sample_rate: current.sampleRate },
    track_id: current.id,
  });
}

export function setFeedTrack(id: string, sampleRate: number, positionMs: number) {
  current = { id, sampleRate };
  posMs = positionMs;
  posAt = posTimer !== null ? performance.now() : 0;
}

export function feedPosition(): number {
  return positionNow();
}

export function seekFeed(ms: number) {
  posMs = ms;
  if (posAt) posAt = performance.now();
  stepPos();
}

export function startFeeds() {
  if (posTimer === null) {
    posAt = performance.now();
    posTimer = window.setInterval(stepPos, 100);
  }
  if (fftTimer === null) stepFft();
}

export function stopFeeds() {
  if (posTimer !== null) {
    posMs = positionNow();
    posAt = 0;
    window.clearInterval(posTimer);
    posTimer = null;
  }
  if (fftTimer !== null) {
    window.clearTimeout(fftTimer);
    fftTimer = null;
  }
}
