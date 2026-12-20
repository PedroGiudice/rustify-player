/* ============================================================
   scenes/lavaModel.ts — a geometria da Lava, na CPU, sem GL.

   A cena (scenes/lava.ts) desenha cera de lava lamp em tela inteira a
   partir de elipses que este módulo calcula a cada quadro. Nasceu de um
   vídeo de lava lamp que o CEO apontou (dez/2026); o caminho até aqui
   está em docs/contexto/20122026-cena-lava.md.

   O CICLO, por emissor (o que o vídeo mostra):
     a haste sobe do monte com a cabeça em bulbo, o pescoço afina, a cabeça
     se solta e sobe até o monte do outro lado, onde encosta e é absorvida
     (o monte cresce para cima); no rompimento sobram uma ou duas gotinhas;
     a haste que ficou recolhe até um bulbo pequeno e volta ao monte.
   Duas camadas que nunca se somam: A (frente) é o que sobe da base, B
   (trás) o que desce do topo, espelhado em y. Mais corpos soltos por
   camada, que brotam de um monte e flutuam até o outro lado.

   Tudo é função FECHADA do relógio da cena (`tau`, em segundos de vídeo,
   integrado na CPU pela cena): cada emissor tem período próprio e os
   parâmetros de cada ciclo saem de um hash do índice do ciclo. Exceção
   deliberada: o REGULADOR de cobertura (abaixo) tem estado, porque reage
   ao que está na tela.

   Regulador (dez/2026): sem ele, a cera caía a 26 % e uma coluna da tela
   ficava com 4 % por ~14 s seguidos (os emissores daquela faixa em
   repouso ao mesmo tempo). Agora, a cada quadro, a CPU varre algumas
   linhas de uma grade grossa com o próprio campo (o mesmo do shader, sem
   a deformação fina) e mede a cera em 4 colunas iguais; um fator de
   tamanho por coluna, lento, puxa cada uma para ~40 %; e cada corpo solto,
   ao começar um ciclo, brota do monte da coluna mais vazia (e sobe quase
   reto, ficando nela). Os montes só mudam de ALTURA (e só encolhem na
   largura): são eles que guardam as bordas livres.

   Unidade: o lado MENOR da tela (como a Riso desde a 0.2.106). x a partir
   do centro (-ex/2..ex/2), y da base (0) ao topo (ey). Em pé a composição
   é a mesma da paisagem, só com menos emissores (não é a transposta: a
   lâmpada é vertical nas duas). Cada elipse vai ao shader como (cx, cy,
   1/rx, 1/ry) e tem um vec4 de harmônicos do raio (2θ e 3θ).

   Puro e sem alocação por quadro (escreve em arrays do modelo).
   ============================================================ */

/* ---------- núcleo e hash (o shader repete as mesmas contas) ---------- */

/** Suporte do núcleo, em s = (d/r)²: (1 - s/S)³ vale zero a 1,58 raio do
    centro. Compacto de propósito: só formas próximas se unem e o pescoço
    rompe de verdade quando afina. */
export const LAVA_S = 2.5;
/** Valor do núcleo na borda de uma elipse isolada (s = 1): o campo é
    normalizado por ele, e a superfície da cera é campo = 1. */
export const LAVA_T = Math.pow(1 - 1 / LAVA_S, 3);

/** Hash inteiro (sem seno) -> [0, 1). Determinístico em qualquer motor JS. */
export function lavaHash(a: number, b: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul((b | 0) + 0x9e3779b9, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/* ---------- leiaute das elipses ---------- */

/** Emissores por camada, no máximo (orçamento de uniforms do passe do campo). */
export const LAVA_MAX_EM = 4;
/** Elipses por emissor: 2 lóbulos do monte, haste x3 (a 3ª é o pescoço,
    que vira gotinha), cabeça, segunda gotinha. */
export const LAVA_PER_EM = 7;
/** Corpos soltos por camada: com 2 a tela ficava em ~22 % de cera, com 4 em
    ~29 %; com 6 o regulador saturava e a cera caía a 31 % por ~8 s. O custo
    de 8 cabe desde que o campo é refeito a cada 2 quadros. */
export const LAVA_LOOSE = 8;
/** Elipses por camada. */
export const LAVA_ELLS = LAVA_MAX_EM * LAVA_PER_EM + LAVA_LOOSE;
export const E_LOBE = 0; // 0 e 1
export const E_STALK = 2; // 2, 3, 4
export const E_HEAD = 5;
export const E_DROP = 6;

/** Elipses que o shader deforma (lóbulos, cabeça, corpos soltos). */
export function lavaDeformed(i: number): boolean {
  if (i >= LAVA_MAX_EM * LAVA_PER_EM) return true;
  const k = i % LAVA_PER_EM;
  return k === E_LOBE || k === E_LOBE + 1 || k === E_HEAD;
}

/** Elipses que o regulador escala (tudo menos os lóbulos dos montes). */
function isBody(i: number): boolean {
  if (i >= LAVA_MAX_EM * LAVA_PER_EM) return true;
  const k = i % LAVA_PER_EM;
  return k !== E_LOBE && k !== E_LOBE + 1;
}

/** Emissores por camada para a largura `ex` (em lados menores): 4 em
    1857x1048, 2 em 411x891. */
export function lavaEmitterCount(ex: number): number {
  const n = Math.round(ex * 2.3);
  return n < 1 ? 1 : n > LAVA_MAX_EM ? LAVA_MAX_EM : n;
}

/* ---------- o ciclo, em segundos de VÍDEO e lados menores ---------- */

/** Raiz da haste, dentro do monte. */
const Y0 = 0.04;
/** A cabeça sobe ~7 % da altura por segundo no vídeo. */
export const HEAD_V = 0.07;
/** O pescoço afina por ~1,5 s no vídeo; a cabeça anda a metade. */
export const NECK_S = 1.5;
const NECK_V = 0.5;
/** Folga entre o centro da cabeça que chega e a borda oposta (0,2 deixava os
    corpos maiores encostarem na borda de cima). */
const CONTACT_GAP = 0.24;
/** Absorção pelo monte do outro lado (s), e o tempo de "digestão". */
export const ABSORB_S = 3.2;
const DIGEST_S = 2.2;
/** A haste que ficou recolhe em (s); a cabeça e a haste brotam em (s). */
const RECEDE_S = 3.5;
const BUD_S = 2.5;
/** Raios da haste (base, meio, pescoço) antes do calombo sorteado. */
const STALK_RX0 = 0.068;
const STALK_RX1 = 0.052;
const STALK_RX2 = 0.042;
/** Posição de cada elipse da haste entre a raiz e a cabeça. */
const STALK_F0 = 0.22;
const STALK_F1 = 0.5;
const STALK_F2 = 0.8;
/** Períodos mínimos (s): a parte ativa mais longa dura ~16 s; o resto é
    repouso, que cobre a digestão (nada salta na virada do ciclo). */
const MIN_PERIOD = 22;
const LOOSE_MIN_PERIOD = 28;
const LOOSE_V = 0.04;
const LOOSE_EMERGE_S = 4;
const LOOSE_FREE_Y = 0.24;

/** Escala dos corpos em relação aos montes, pelo aspecto (medida ao longo de
    16 s de vídeo): em pé 1,24; deitada 1,3. O regulador ajusta em cima. */
const BODY_SCALE_PORTRAIT = 1.24;
const BODY_SCALE_WIDE = 1.3;

/** Raio mínimo desenhado (lados menores): abaixo de ~2 px a 1048 linhas o
    AA só desenharia o aro, como um risco. */
const MIN_R = 0.002;
/** Elipse vazia: longe da tela e com 1/r enorme (núcleo zero em todo pixel). */
const DEAD_Y = -50;
const DEAD_INV = 100;

/* ---------- regulador de cobertura ---------- */

/** Colunas iguais em que a cobertura é medida e regulada. */
export const REG_COLS = 4;
/** Cera alvo por coluna (a meta do CEO é 35-45 % da tela). */
export const REG_TARGET = 0.4;
/** Ganho do regulador (fator por unidade de erro por s de vídeo), teto da
    velocidade do fator (por s de vídeo; ~0,4 por s de relógio) e os limites:
    corpos de 0,72x a 1,5x. Mais que isso o corpo vira outra coisa (gota
    minúscula ou bolha que ocupa a coluna). Simulação de 5 min na CPU (grade
    96, amostra a cada 2 s), amostras fora de 35-45 % ou com coluna < 12 %:
    ganho 0,9 e teto 0,25: 21-40 de 150; ganho 6 e teto 0,6: 4-10 de 150;
    ganho 10 e teto 1: 1-4 deitada, mas 20-26 em pé e os corpos "respiram".
    A meta "toda amostra" NÃO fecha; ver o README do gl-bench. */
const REG_GAIN = 6;
const REG_RATE = 0.6;
const REG_MIN = 0.72;
const REG_MAX = 1.5;
/** Perto das bordas de cima e de baixo o fator não age (a borda livre é dos
    montes): nada até REG_EDGE do lado menor, inteiro a partir de
    REG_EDGE + REG_EDGE_RAMP. A cabeça que chega encosta a 0,24 da borda. */
const REG_EDGE = 0.2;
const REG_EDGE_RAMP = 0.25;
/** O corpo solto anda só esta fração do caminho até o monte de chegada: sobe
    quase reto e fica na coluna de onde saiu (indo até o monte mais próximo,
    em pé, ele deixava uma coluna com 5 % de cera por ~8 s). */
const LOOSE_DRIFT = 0.35;
/** Grade da varredura no lado MAIOR da tela; linhas varridas por quadro
    (a grade inteira em ~8 quadros, ~0,1-0,2 s; custo ~40 µs por quadro). */
const REG_GRID = 48;
const REG_ROWS_PER_STEP = 4;

const clamp01 = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0);
const sm = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export interface LavaModel {
  /** false até o primeiro configureLava (o modelo nasce sem emissores). */
  ready: boolean;
  /** Tela em lados menores. */
  ex: number;
  ey: number;
  /** Emissores por camada. */
  n: number;
  /** Escala dos corpos pelo aspecto. */
  bodyScale: number;
  /** x de cada emissor: [0..MAX) sobe (base), [MAX..2MAX) desce (topo). */
  ex0: Float64Array;
  /** Escala de cada monte (sorteada). */
  moundSize: Float64Array;
  /** Saída: 2 camadas x LAVA_ELLS x vec4 (A e depois B). */
  out: Float32Array;
  /** Harmônicos, mesmo leiaute. */
  def: Float32Array;
  /** Rascunho: absorção e extrusão de cada monte no quadro. */
  absorb: Float64Array;
  extr: Float64Array;
  /** Rompimentos de pescoço vistos (subida e descida) e a fase anterior. */
  breaks: number;
  breaksDown: number;
  prevTc: Float64Array;
  /** Regulador: fator e cobertura medida por coluna. */
  colFactor: Float64Array;
  colCov: Float64Array;
  /** Varredura em curso: linha atual e acumuladores por coluna. */
  scanRow: number;
  scanSum: Float64Array;
  scanCount: Float64Array;
  gridX: number;
  gridY: number;
  /** tau do quadro anterior (para o passo do regulador). */
  lastTau: number;
  /** Corpo solto: ciclo em curso e x onde brotou. */
  looseK: Float64Array;
  looseX: Float64Array;
}

export function createLavaModel(): LavaModel {
  return {
    ready: false,
    ex: 1,
    ey: 1,
    n: 1,
    bodyScale: BODY_SCALE_PORTRAIT,
    ex0: new Float64Array(2 * LAVA_MAX_EM),
    moundSize: new Float64Array(2 * LAVA_MAX_EM),
    out: new Float32Array(2 * LAVA_ELLS * 4),
    def: new Float32Array(2 * LAVA_ELLS * 4),
    absorb: new Float64Array(2 * LAVA_MAX_EM),
    extr: new Float64Array(2 * LAVA_MAX_EM),
    breaks: 0,
    breaksDown: 0,
    prevTc: new Float64Array(2 * LAVA_MAX_EM).fill(NaN),
    colFactor: new Float64Array(REG_COLS).fill(1),
    colCov: new Float64Array(REG_COLS).fill(REG_TARGET),
    scanRow: 0,
    scanSum: new Float64Array(REG_COLS),
    scanCount: new Float64Array(REG_COLS),
    gridX: REG_GRID,
    gridY: REG_GRID,
    lastTau: NaN,
    looseK: new Float64Array(2 * LAVA_LOOSE).fill(NaN),
    looseX: new Float64Array(2 * LAVA_LOOSE),
  };
}

/**
 * Configura para uma tela de ex x ey (lados menores). Quem sobe e quem
 * desce ALTERNAM pela largura (2n trechos: subida nos pares, descida nos
 * ímpares), cada um deslocado até ±25 % do trecho: em pé, com dois
 * sorteios independentes, estalactite, monte e haste empilhavam numa coluna
 * contínua de cima a baixo. Zera o regulador.
 */
export function configureLava(m: LavaModel, ex: number, ey: number): void {
  m.ready = true;
  m.ex = ex;
  m.ey = ey;
  m.n = lavaEmitterCount(ex);
  m.bodyScale = BODY_SCALE_PORTRAIT + (BODY_SCALE_WIDE - BODY_SCALE_PORTRAIT) * clamp01((ex - 1) / 0.78);
  const n = m.n;
  const slot = ex / (2 * n);
  for (let s = 0; s < 2; s++)
    for (let i = 0; i < n; i++) {
      const j = s * LAVA_MAX_EM + i;
      m.ex0[j] = -ex / 2 + slot * (2 * i + s + 0.5 + 0.5 * (lavaHash(i, 500 + 31 * s) - 0.5));
      // tamanhos bem variados: alguns montes quase somem (ponto sem monte)
      const hz = lavaHash(i, 600 + 31 * s);
      m.moundSize[j] = hz < 0.25 ? 0.6 + 0.3 * hz : 0.8 + 0.45 * hz;
    }
  m.prevTc.fill(NaN);
  m.colFactor.fill(1);
  m.colCov.fill(REG_TARGET);
  m.scanRow = 0;
  m.scanSum.fill(0);
  m.scanCount.fill(0);
  if (ex >= ey) {
    m.gridX = REG_GRID;
    m.gridY = Math.max(8, Math.round((REG_GRID * ey) / ex));
  } else {
    m.gridY = REG_GRID;
    m.gridX = Math.max(8, Math.round((REG_GRID * ex) / ey));
  }
  m.lastTau = NaN;
  m.looseK.fill(NaN);
}

/** Tela de w x h pixels em lados menores (a unidade da cena). */
export const lavaExtentX = (w: number, h: number): number => (w >= h ? w / h : 1);
export const lavaExtentY = (w: number, h: number): number => (w >= h ? 1 : h / w);

/** Proporção até 3 % diferente ainda é "a mesma tela". Fora do Now Playing o
    motor desenha a cena direto num buffer a 1/4 com o tamanho arredondado
    para cima (ambientBufferSize, gl/ambient.ts): 1857x1048 vira 465x262 e a
    proporção muda 0,16 % (até ~1,5 % numa janela de 400 px). Comparar por
    igualdade reconfigurava o modelo a cada troca de tela: regulador zerado,
    corpos soltos ressorteados, e a cera saltava ao sair e ao voltar do Now
    Playing. Dentro da tolerância a cena desenha com a proporção que o modelo
    já tem (esticar 3 % não se vê; a janela do app não muda de proporção sem
    passar disso). */
export const LAVA_ASPECT_TOL = 0.03;

/**
 * Ajusta o modelo à tela de w x h pixels, se preciso: na primeira vez e
 * quando a proporção muda de verdade (girar a tela, redimensionar a janela).
 * Devolve true quando reconfigurou (a cena então refaz o campo).
 */
export function fitLava(m: LavaModel, w: number, h: number): boolean {
  const ex = lavaExtentX(w, h), ey = lavaExtentY(w, h);
  if (m.ready && Math.abs(ex / m.ex - 1) <= LAVA_ASPECT_TOL && Math.abs(ey / m.ey - 1) <= LAVA_ASPECT_TOL) return false;
  configureLava(m, ex, ey);
  return true;
}

/** Semente do hash do corpo solto `j` da camada `s` (a mesma no ciclo e na
    escolha de onde ele brota). */
function looseSeed(s: number, j: number): number {
  return 3000 + s * 400 + j * 71;
}

function put(out: Float32Array, o: number, e: number, x: number, y: number, rx: number, ry: number, dir: number, ey: number): void {
  const b = o + 4 * e;
  if (!(rx > MIN_R && ry > MIN_R)) {
    out[b] = 0;
    out[b + 1] = DEAD_Y;
    out[b + 2] = DEAD_INV;
    out[b + 3] = DEAD_INV;
    return;
  }
  out[b] = x;
  out[b + 1] = dir > 0 ? y : ey - y;
  out[b + 2] = 1 / rx;
  out[b + 3] = 1 / ry;
}

function deform(def: Float32Array, o: number, e: number, a2: number, p2: number, a3: number, p3: number): void {
  const b = o + 4 * e;
  def[b] = a2 * Math.cos(2 * p2);
  def[b + 1] = a2 * Math.sin(2 * p2);
  def[b + 2] = a3 * Math.cos(3 * p3);
  def[b + 3] = a3 * Math.sin(3 * p3);
}

/** Monte de chegada mais próximo de x (índice na outra camada). */
function nearest(m: LavaModel, x: number, other: number): number {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < m.n; i++) {
    const d = Math.abs(m.ex0[other * LAVA_MAX_EM + i] - x);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

/** Coluna do regulador que contém x. */
function columnOf(m: LavaModel, x: number): number {
  const c = Math.floor(((x + m.ex / 2) / m.ex) * REG_COLS);
  return c < 0 ? 0 : c >= REG_COLS ? REG_COLS - 1 : c;
}

/** x da cabeça (ou de qualquer ponto da haste) na altura y: vai do emissor
    ao monte de chegada ao longo da subida, em curva S. */
const pathX = (x0: number, xt: number, y: number, span: number) => lerp(x0, xt, sm((y - Y0) / span));

let phT = 0;
let phK = 0;
/** Fase de um emissor: tempo dentro do ciclo e índice do ciclo. */
function phase(tau: number, period: number, offset: number): void {
  const x = tau / period + offset;
  phK = Math.floor(x);
  phT = (x - phK) * period;
}

/* Saídas escalares do emissor sem alocar objeto. */
let emAbsorb = 0;
let emTarget = 0;
let emExtr = 0;

/** Um ciclo de haste: emissor `i` da camada `s` (0 sobe, 1 desce). */
function emitter(m: LavaModel, s: number, i: number, tc: number, tau: number, p: number, k: number, inf: number): void {
  const out = m.out;
  const def = m.def;
  const dir = s === 0 ? 1 : -1;
  const o = s * LAVA_ELLS * 4 + i * LAVA_PER_EM * 4;
  const seed = 2000 + s * 400 + i * 53;
  const ey = m.ey;
  const h1 = lavaHash(k, seed);
  const h2 = lavaHash(k, seed + 1);
  const h3 = lavaHash(k, seed + 2);
  const h4 = lavaHash(k, seed + 3);
  const h6 = lavaHash(k, seed + 5);
  const h7 = lavaHash(k, seed + 6);
  const thin = s === 0 ? 1 : 0.88; // a estalactite é mais fina que a haste
  const x0 = m.ex0[s * LAVA_MAX_EM + i] + 0.03 * (h6 - 0.5);
  const tgt = nearest(m, x0, 1 - s);
  const xt = m.ex0[(1 - s) * LAVA_MAX_EM + tgt];
  const yContact = ey - CONTACT_GAP;
  // coluna em S ocasional (o quadro 03 do vídeo): haste mais longa
  const coluna = h1 > 0.8;
  const span = yContact - Y0;
  const yb = Y0 + span * (coluna ? 0.62 + 0.08 * h2 : 0.42 + 0.14 * h2);
  const v = HEAD_V * (0.9 + 0.2 * h3);
  // cabeça em bulbo, tamanhos variados (corpos muito parecidos liam como
  // amendoim/pino de boliche)
  const rh = (0.085 + 0.07 * h4) * thin;
  const yStart = Y0 + 0.06;
  const tR = (yb - yStart) / v;
  const tBreak = tR + NECK_S;
  const yBreak = yb + NECK_V * v * NECK_S;
  const tArrive = tBreak + Math.max(0, (yContact - yBreak) / v);
  // calombos: cada elipse da haste com a sua largura (o vídeo é irregular)
  const c0 = 1 + 0.5 * (lavaHash(k, seed + 7) - 0.5);
  const c1 = 1 + 0.5 * (lavaHash(k, seed + 8) - 0.5);
  const c2 = 1 + 0.5 * (lavaHash(k, seed + 9) - 0.5);
  const bud = sm(tc / BUD_S);

  emAbsorb = 0;
  emExtr = 0;
  emTarget = tgt;

  // o pescoço terminou de afinar neste quadro (o teste do ciclo lê isto)
  const prev = m.prevTc[s * LAVA_MAX_EM + i];
  if (prev < tBreak && tc >= tBreak && tc - prev < 1) {
    if (s === 0) m.breaks++;
    else m.breaksDown++;
  }
  m.prevTc[s * LAVA_MAX_EM + i] = tc;

  // ---- cabeça: alongada enquanto anda, achatada perto do contato ----
  let yh: number;
  let hx: number;
  let hy: number;
  if (tc < tR) {
    yh = yStart + v * tc;
    hx = rh * 0.92 * bud;
    hy = rh * 1.12 * bud;
  } else if (tc < tBreak) {
    const u = (tc - tR) / NECK_S;
    yh = yb + NECK_V * v * (tc - tR);
    hx = rh * 0.92;
    hy = rh * (1.12 + 0.1 * u); // o bulbo estica enquanto o pescoço afina
  } else {
    yh = Math.min(yContact, yBreak + v * (tc - tBreak));
    const f = sm((yh - (yContact - 0.12)) / 0.12);
    hx = rh * lerp(0.95, 1.14, f);
    hy = rh * lerp(1.18, 0.82, f);
  }
  if (tc >= tArrive) {
    const a = clamp01((tc - tArrive) / ABSORB_S);
    yh += 0.05 * a; // entra no monte enquanto encolhe
    const keep = Math.pow(1 - a, 0.6);
    hx *= keep;
    hy *= keep;
    const after = tc - tArrive - ABSORB_S;
    emAbsorb = (after < 0 ? sm(a) : Math.exp(-after / DIGEST_S)) * sm((p - tc) / 2);
  }
  put(out, o, E_HEAD, pathX(x0, xt, yh, span), yh, hx * inf, hy * inf, dir, ey);
  // deformação mais forte nos corpos grandes
  const dz = 0.8 + 0.8 * h4;
  deform(def, o, E_HEAD, 0.05 * dz, tau * 0.21 + 6.28 * h6, 0.065 * dz, -tau * 0.17 + 6.28 * h7);

  // ---- haste ----
  const L = (tc < tR ? yh : yb) - Y0;
  if (tc < tBreak) {
    const u = tc < tR ? 0 : (tc - tR) / NECK_S;
    emExtr = tc < tR ? sm(tc / tR) : 1;
    const g = tc < tR ? bud : 1;
    const ry = Math.max(0.012, 0.2 * L) * g;
    const y0 = Y0 + STALK_F0 * L;
    const y1 = Y0 + STALK_F1 * L;
    put(out, o, E_STALK, pathX(x0, xt, y0, span), y0, STALK_RX0 * c0 * thin * g * inf, ry * inf, dir, ey);
    put(out, o, E_STALK + 1, pathX(x0, xt, y1, span), y1, STALK_RX1 * c1 * thin * g * inf, ry * inf, dir, ey);
    // pescoço: segue a meio caminho da cabeça, afina e arredonda; o campo
    // rompe sozinho quando ele deixa de alcançar a cabeça e a haste
    const yN = Y0 + STALK_F2 * L + Math.max(0, yh - yb) * 0.5;
    const nrx = lerp(STALK_RX2 * c2 * thin, 0.012, u) * g;
    const nry = lerp(Math.max(0.012, 0.2 * L), 0.011, Math.pow(u, 0.7)) * g;
    put(out, o, E_STALK + 2, pathX(x0, xt, yN, span), yN, nrx * inf, nry * inf, dir, ey);
    put(out, o, E_DROP, 0, 0, 0, 0, dir, ey);
  } else {
    const u = tc - tBreak;
    const r = sm(u / RECEDE_S);
    emExtr = 1 - r;
    const keep = 1 - r;
    const ry = Math.max(0.012, 0.2 * L) * keep;
    // a de baixo encolhe; a de cima arredonda enquanto recolhe (alta e fina,
    // ela fazia uma ponta aguda por ~1 s): fica um bulbo pequeno na ponta
    const y0 = Y0 + STALK_F0 * L;
    const y1 = Y0 + STALK_F1 * L;
    put(out, o, E_STALK, pathX(x0, xt, y0, span), lerp(y0, Y0 - 0.03, r), STALK_RX0 * c0 * thin * keep * inf, ry * inf, dir, ey);
    const rx1 = STALK_RX1 * c1 * thin * Math.sqrt(keep) * 1.15;
    put(out, o, E_STALK + 1, pathX(x0, xt, y1, span), lerp(y1, Y0 - 0.03, r), rx1 * inf, Math.max(rx1 * 1.05, ry * keep) * inf, dir, ey);
    // o pescoço vira a gotinha: sobe devagar e some
    const yN = Y0 + STALK_F2 * L + (yBreak - yb) * 0.5;
    const gk = 1 - sm((u - 1) / 4);
    const yg = yN + 0.3 * v * u;
    put(out, o, E_STALK + 2, pathX(x0, xt, yg, span), yg, 0.013 * gk * inf, 0.0115 * gk * inf, dir, ey);
    // às vezes uma segunda gotinha ao lado (o vídeo deixa uma ou duas)
    const g2 = h7 > 0.4 ? sm(u / 0.3) * (1 - sm((u - 1) / 4)) : 0;
    const side = h6 > 0.5 ? -1 : 1;
    const y2 = yN - 0.03 + 0.22 * v * u;
    put(out, o, E_DROP, pathX(x0, xt, y2, span) + side * 0.024, y2, 0.0105 * g2 * inf, 0.009 * g2 * inf, dir, ey);
  }
}

/** Corpo solto `j` da camada `s`: brota em x = `x0` e flutua devagar,
    achatado, um pouco em direção ao monte de chegada mais próximo. */
function loose(m: LavaModel, s: number, j: number, x0: number, tc: number, tau: number, p: number, k: number, inf: number): void {
  const out = m.out;
  const def = m.def;
  const dir = s === 0 ? 1 : -1;
  const o = s * LAVA_ELLS * 4;
  const e = LAVA_MAX_EM * LAVA_PER_EM + j;
  const seed = looseSeed(s, j);
  const ey = m.ey;
  const tgt = nearest(m, x0, 1 - s);
  const xt = lerp(x0, m.ex0[(1 - s) * LAVA_MAX_EM + tgt], LOOSE_DRIFT);
  const yContact = ey - CONTACT_GAP;
  const rL = 0.09 + 0.04 * lavaHash(k, seed + 2);
  emAbsorb = 0;
  emTarget = tgt;
  let y: number;
  let r = rL;
  let stretch: number; // 1 = alongado (anda), 0 = achatado (flutua)
  if (tc < LOOSE_EMERGE_S) {
    y = lerp(Y0, LOOSE_FREE_Y, sm(tc / LOOSE_EMERGE_S));
    r *= 0.4 + 0.6 * sm(tc / 2);
    stretch = 1;
  } else {
    y = Math.min(yContact, LOOSE_FREE_Y + LOOSE_V * (tc - LOOSE_EMERGE_S));
    stretch = 1 - sm((tc - LOOSE_EMERGE_S) / 2);
  }
  const tArrive = LOOSE_EMERGE_S + (yContact - LOOSE_FREE_Y) / LOOSE_V;
  if (tc >= tArrive) {
    const a = clamp01((tc - tArrive) / ABSORB_S);
    y += 0.05 * a;
    r *= Math.pow(1 - a, 0.6);
    const after = tc - tArrive - ABSORB_S;
    emAbsorb = (after < 0 ? sm(a) : Math.exp(-after / DIGEST_S)) * sm((p - tc) / 2);
  }
  const x = lerp(x0, xt, sm((y - Y0) / (yContact - Y0)));
  put(out, o, e, x, y, r * lerp(1.15, 0.9, stretch) * inf, r * lerp(0.82, 1.1, stretch) * inf, dir, ey);
  deform(def, o, e, 0.05, tau * 0.13 + seed, 0.06, -tau * 0.19 + seed * 0.7);
}

/** Onde brota um corpo solto que começa um ciclo: no monte da camada `s`
    mais perto do meio da coluna mais vazia agora (empate: o sorteio do
    ciclo). Brotando da borda fora dos montes, no meio da coluna, a borda de
    baixo em pé ficava só 24 % livre. */
function chooseSourceX(m: LavaModel, s: number, k: number, seed: number): number {
  let best = Math.min(REG_COLS - 1, Math.floor(lavaHash(k, seed) * REG_COLS));
  for (let c = 0; c < REG_COLS; c++) if (m.colCov[c] < m.colCov[best] - 1e-6) best = c;
  const xc = -m.ex / 2 + (m.ex / REG_COLS) * (best + 0.5);
  return m.ex0[s * LAVA_MAX_EM + nearest(m, xc, s)] + 0.06 * (lavaHash(k, seed + 1) - 0.5);
}

/** Fator do regulador no x dado: linear entre os centros das colunas. */
function factorAt(m: LavaModel, x: number): number {
  const u = ((x + m.ex / 2) / m.ex) * REG_COLS - 0.5;
  const i = Math.floor(u);
  const t = u - i;
  const a = m.colFactor[i < 0 ? 0 : i >= REG_COLS ? REG_COLS - 1 : i];
  const b = m.colFactor[i + 1 < 0 ? 0 : i + 1 >= REG_COLS ? REG_COLS - 1 : i + 1];
  return a + (b - a) * (i < 0 ? 0 : i + 1 >= REG_COLS ? 0 : t);
}

/** Varre algumas linhas da grade do regulador e, ao fechar a grade, publica
    a cobertura de cada coluna. */
function scan(m: LavaModel): void {
  const gx = m.gridX;
  const gy = m.gridY;
  for (let r = 0; r < REG_ROWS_PER_STEP; r++) {
    const row = m.scanRow;
    const y = ((row + 0.5) / gy) * m.ey;
    for (let c = 0; c < gx; c++) {
      const x = ((c + 0.5) / gx - 0.5) * m.ex;
      const col = Math.min(REG_COLS - 1, Math.floor(((c + 0.5) / gx) * REG_COLS));
      const wax = lavaField(m, 0, x, y) >= 1 || lavaField(m, 1, x, y) >= 1;
      m.scanSum[col] += wax ? 1 : 0;
      m.scanCount[col] += 1;
    }
    m.scanRow++;
    if (m.scanRow >= gy) {
      for (let c = 0; c < REG_COLS; c++) m.colCov[c] = m.scanCount[c] > 0 ? m.scanSum[c] / m.scanCount[c] : REG_TARGET;
      m.scanSum.fill(0);
      m.scanCount.fill(0);
      m.scanRow = 0;
    }
  }
}

/**
 * Um quadro: `tau` = relógio da cena (s de vídeo, já com o ritmo e o calor),
 * `inf` = inchaço da cera (1 = repouso). Escreve m.out e m.def, varre parte
 * da grade do regulador e anda os fatores por coluna. Não aloca.
 */
export function stepLavaModel(m: LavaModel, tau: number, inf0: number): Float32Array {
  const n = m.n;
  const inf = inf0 * m.bodyScale;
  const dtau = m.lastTau === m.lastTau && tau > m.lastTau ? Math.min(0.25, tau - m.lastTau) : 0;
  m.lastTau = tau;
  m.absorb.fill(0);
  m.extr.fill(0);
  // emissores fora do número atual: elipses vazias
  for (let s = 0; s < 2; s++)
    for (let i = n; i < LAVA_MAX_EM; i++)
      for (let e = 0; e < LAVA_PER_EM; e++) put(m.out, s * LAVA_ELLS * 4 + i * LAVA_PER_EM * 4, e, 0, 0, 0, 0, 1, m.ey);
  for (let s = 0; s < 2; s++) {
    for (let i = 0; i < n; i++) {
      const per = (MIN_PERIOD + 2.2 * s) * (1 + 0.0618 * ((i + 2 * s) % 5)) + 0.93 * Math.SQRT2 * i;
      // fases espalhadas por igual (i/n) com um pouco de sorteio; quem desce,
      // meio ciclo defasado de quem sobe
      phase(tau, per, i / n + 0.25 * lavaHash(i, 11 + 7 * s) + 0.5 * s);
      emitter(m, s, i, phT, tau, per, phK, inf);
      m.absorb[(1 - s) * LAVA_MAX_EM + emTarget] += emAbsorb;
      m.extr[s * LAVA_MAX_EM + i] = emExtr;
    }
    for (let j = 0; j < LAVA_LOOSE; j++) {
      const per = (LOOSE_MIN_PERIOD + 3.1 * (j % 4) + 1.7 * (j >> 2) + 2.3 * s) * (1 + 0.0577 * ((j + s) % 5));
      phase(tau, per, j / LAVA_LOOSE + 0.12 * lavaHash(j, 41 + 13 * s) + 0.37 * s);
      const slot = s * LAVA_LOOSE + j;
      if (m.looseK[slot] !== phK) {
        m.looseK[slot] = phK;
        m.looseX[slot] = chooseSourceX(m, s, phK, looseSeed(s, j));
      }
      loose(m, s, j, m.looseX[slot], phT, tau, per, phK, inf);
      m.absorb[(1 - s) * LAVA_MAX_EM + emTarget] += emAbsorb;
    }
  }
  // montes: dois lóbulos por emissor, tamanhos e formas sorteados
  for (let s = 0; s < 2; s++) {
    const dir = s === 0 ? 1 : -1;
    for (let i = 0; i < n; i++) {
      const j = s * LAVA_MAX_EM + i;
      const o = s * LAVA_ELLS * 4 + i * LAVA_PER_EM * 4;
      const sz = (m.moundSize[j] * (1 - 0.05 * m.extr[j])) / m.bodyScale;
      // o que o monte absorve o faz crescer para CIMA, não para os lados
      const tall = 1 + 0.2 * Math.min(1.4, m.absorb[j]);
      const hb = 700 + 31 * s;
      const x0 = m.ex0[j];
      const side = lavaHash(i, hb) > 0.5 ? 1 : -1;
      const ra = (0.12 + 0.035 * lavaHash(i, hb + 1)) * sz;
      const rb = (0.08 + 0.035 * lavaHash(i, hb + 2)) * sz;
      // aspecto sorteado por monte: de largo e baixo a alto e estreito (todos
      // iguais liam como pingentes em fileira); os de cima 18 % mais estreitos
      // (a borda de cima recebe também o que chega de baixo)
      const asp = lavaHash(i, hb + 13);
      const wx = (0.75 + 0.5 * asp) * (s === 1 ? 0.82 : 1);
      const wy = 1.5 - 0.7 * asp;
      put(m.out, o, E_LOBE, x0 + 0.015 * Math.sin(tau * 0.05 + 6.28 * lavaHash(i, hb + 3)), -0.06 + 0.012 * Math.sin(tau * 0.07 + 6.28 * lavaHash(i, hb + 4)),
        ra * wx * inf, ra * wy * (0.9 + 0.2 * lavaHash(i, hb + 5)) * tall * inf, dir, m.ey);
      put(m.out, o, E_LOBE + 1, x0 + side * (0.06 + 0.04 * lavaHash(i, hb + 6)) * wx + 0.015 * Math.sin(tau * 0.043 + 6.28 * lavaHash(i, hb + 7)),
        -0.05 + 0.04 * lavaHash(i, hb + 8),
        rb * (0.8 + 0.4 * lavaHash(i, hb + 14)) * inf, rb * (0.9 + 0.5 * lavaHash(i, hb + 15)) * tall * inf, dir, m.ey);
      deform(m.def, o, E_LOBE, 0.05, tau * 0.06 + 6.28 * lavaHash(i, hb + 9), 0.06, -tau * 0.05 + 6.28 * lavaHash(i, hb + 10));
      deform(m.def, o, E_LOBE + 1, 0.05, -tau * 0.055 + 6.28 * lavaHash(i, hb + 11), 0.06, tau * 0.045 + 6.28 * lavaHash(i, hb + 12));
    }
  }
  // regulador, pela coluna de cada elipse. Encolher é sempre seguro para a
  // borda livre; crescer não. Corpos: encolhem em qualquer lugar e crescem só
  // longe das bordas. Montes: crescem e encolhem só na ALTURA (são a maior
  // massa da tela; a largura deles na borda quase não muda com a altura, já
  // que o centro fica abaixo dela) e só encolhem na largura.
  for (let s = 0; s < 2; s++)
    for (let e = 0; e < LAVA_ELLS; e++) {
      const b = s * LAVA_ELLS * 4 + 4 * e;
      if (m.out[b + 1] < DEAD_Y + 1) continue;
      const f = factorAt(m, m.out[b]);
      if (!isBody(e)) {
        if (f < 1) m.out[b + 2] /= f;
        m.out[b + 3] /= f;
        continue;
      }
      const y = m.out[b + 1];
      const edge = clamp01(((y < m.ey - y ? y : m.ey - y) - REG_EDGE) / REG_EDGE_RAMP);
      const g = f < 1 ? f : 1 + (f - 1) * edge;
      m.out[b + 2] /= g;
      m.out[b + 3] /= g;
    }
  scan(m);
  for (let c = 0; c < REG_COLS; c++) {
    let dv = REG_GAIN * (REG_TARGET - m.colCov[c]);
    dv = dv > REG_RATE ? REG_RATE : dv < -REG_RATE ? -REG_RATE : dv;
    const v = m.colFactor[c] + dv * dtau;
    m.colFactor[c] = v < REG_MIN ? REG_MIN : v > REG_MAX ? REG_MAX : v;
  }
  return m.out;
}

/** Campo de uma camada num ponto, sem a deformação fina (a soma do shader). */
export function lavaField(m: LavaModel, layer: number, x: number, y: number): number {
  const out = m.out;
  const o = layer * LAVA_ELLS * 4;
  let f = 0;
  for (let e = 0; e < LAVA_ELLS; e++) {
    const b = o + 4 * e;
    const dx = (x - out[b]) * out[b + 2];
    const dy = (y - out[b + 1]) * out[b + 3];
    const t = 1 - (dx * dx + dy * dy) / LAVA_S;
    if (t > 0) f += t * t * t;
  }
  return f / LAVA_T;
}
