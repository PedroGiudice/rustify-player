/* ============================================================
   scenes/risoSkin.ts — a "pele" da Riso (pedido do CEO, 31/10/2026;
   refeita em 08/12/2026).

   O problema (31/10): tocando, a Riso condensava num blob grande. O
   grave infla as cinco manchas e recolava na hora o pedaço que acabou
   de se soltar. Medido no replay real (fft-real-2609, ajustes do CEO):
   35 % das separações voltavam a fundir em até 2 s; parado, 0 %. Ou
   seja: quem recola é a inflação, não o movimento.

   A pele de 31/10 morava no CAMPO: tirava do par a ponte de fusão com
   min·(min/max)² e riscava uma costura onde as duas manchas pesavam
   igual. Isso troca de ramo no lugar geométrico de pesos iguais, que é
   quase uma reta: o campo ganhava um vale em V (derivada quebrada) e o
   contorno da tinta e do miolo corria paralelo a ele. Resultado no app
   (print do CEO, 08/12): arestas e fendas retas dentro das manchas, e a
   costura como linha reta ou círculo atravessando o miolo.

   A pele agora mora na DINÂMICA: o campo desenhado volta a ser a soma
   pura de metaballs (suave em todo lugar), e o que segura o pedaço
   recém-solto é a escala. Cada mancha tem um teto próprio: quando ela
   sai do pedaço em que estava, o teto nasce na escala que ela tem
   naquele quadro (sem salto) e desce até o repouso em SKIN_ATTACK s;
   fica até SKIN_HOLD s e solta devagar até SKIN_LIFE s, quando ela
   volta a seguir o grave. Sem inflar, só o movimento lento dos
   centros junta as duas de novo, como parado.

   Tudo aqui é puro (sem GL): os centros são analíticos, então a CPU
   sabe o campo inteiro e acha os pedaços; o shader só recebe centros e
   raios.
   ============================================================ */

/** Número de manchas. */
export const RISO_N = 5;

/** Velocidade das manchas no relógio virtual (t = clock * FLUXO). */
export const RISO_FLUXO = 0.35;
/** Recuo de câmera (31/10, pedido do CEO: "perto demais"): a tela mostra
    2 % a mais do campo. O shader e a grade da CPU usam o mesmo valor. */
export const RISO_ZOOM = 1.02;

/** O teto desce da escala da separação até o repouso neste tempo (s), em
    curva S: cortar de uma vez encolheria a mancha num salto. */
export const SKIN_ATTACK = 2;
/** Teto valendo até este tempo depois da separação (s, tempo real)... */
export const SKIN_HOLD = 6;
/** ...e solto até aqui (s). Real, não virtual: o que recola é o grave. */
export const SKIN_LIFE = 12;
/** Grade da CPU que acha os pedaços: células no lado MAIOR da tela (o
    outro segue o aspecto, paisagem ou retrato). ~0,03 do lado menor por
    célula: pega pescoço de 2 % da tela. */
export const GRID_W = 64;
/** A cena acha os pedaços a ~20 quadros/s (0,15 ms em média no JSC), não
    a cada quadro: o grave muda a escala devagar. O teto anda todo quadro. */
export const SKIN_STEP_S = 0.05;

/**
 * Tamanho da tela nas coordenadas da cena. A unidade é o lado MENOR:
 * deitada (asp >= 1) a tela mede asp x 1; em pé, 1 x 1/asp. Até 18/12/2026
 * a unidade era sempre a altura, e no S24 (411x891) a maior mancha saía
 * com 117 % da largura: o fundo virava uma mancha só. O shader repete a
 * conta (`ext` em riso.ts); nenhum teste liga os dois, a conferência é
 * pela imagem (gl-bench com `w=411&h=891`).
 */
export const risoExtentX = (asp: number): number => (asp >= 1 ? asp : 1);
export const risoExtentY = (asp: number): number => (asp >= 1 ? 1 : 1 / asp);

/**
 * Centros e raios das 5 manchas (x, y, r) em `out` (15 floats), nas
 * coordenadas do shader: centro da tela em 0, meia tela = risoExtent/2.
 * `esc` é a escala de cada mancha (vetor de 5) ou uma só para todas.
 */
export function risoBalls(t: number, asp: number, esc: number | ArrayLike<number>, out: Float32Array): Float32Array {
  // Em pé, a composição é a de paisagem deitada: o passeio largo (0,4 do
  // lado comprido) vai para o eixo comprido, que é o y. Deitada, a conta é
  // a de sempre, na mesma ordem (o desktop não muda nem no último bit).
  const deitada = asp >= 1;
  const comprido = deitada ? asp : 1 / asp;
  for (let i = 0; i < RISO_N; i++) {
    const e = typeof esc === "number" ? esc : esc[i];
    const largo = Math.sin(t * (0.31 + 0.07 * i) + i * 2.1) * 0.4 * comprido;
    const curto = Math.cos(t * (0.23 + 0.05 * i) + i * 1.3) * 0.26;
    out[3 * i] = deitada ? largo : curto;
    out[3 * i + 1] = deitada ? curto : largo;
    out[3 * i + 2] = (0.17 + 0.05 * (i % 3)) * e;
  }
  return out;
}

/** Campo das manchas num ponto (a mesma soma do shader). */
export function risoField(balls: Float32Array, x: number, y: number): number {
  let f = 0;
  for (let i = 0; i < RISO_N; i++) {
    const dx = x - balls[3 * i], dy = y - balls[3 * i + 1], r = balls[3 * i + 2];
    f += (r * r) / Math.max(dx * dx + dy * dy, 1e-4);
  }
  return f;
}

/** Quanto o teto vale pela idade (s desde a separação): 1 até SKIN_HOLD,
    some em S até SKIN_LIFE. */
export function skinOfAge(age: number, hold = SKIN_HOLD, life = SKIN_LIFE): number {
  if (!(age < life)) return 0;
  if (age <= hold) return 1;
  const x = (age - hold) / (life - hold);
  return 1 - x * x * (3 - 2 * x);
}

/** (1 + u)·e^(-u) cai a 2 % em u = 5,7: o teto chega ao fundo em
    SKIN_ATTACK s. */
const SKIN_TAU = SKIN_ATTACK / 5.7;

/**
 * O teto pela idade (s desde a separação), partindo da escala que a
 * mancha tinha ao se separar (`base`). Desce como mola criticamente
 * amortecida, (1 + u)·e^(-u): velocidade zero no instante da separação
 * (a mancha não muda de ritmo num quadro) e a maior parte da descida no
 * primeiro meio segundo, que é quando o pescoço recém-rompido recolaria.
 * Uma curva S de 2 s deixava 0,25 refusão/min no replay; esta, 0.
 *
 * O fundo fica abaixo do repouso na mesma medida da inflação da
 * separação, 1 − (base − 1): o pedaço que se soltou recua um pouco antes
 * de voltar a seguir o grave. Parado (base 1) o fundo é o repouso, e a
 * cena fica idêntica à sem pele.
 */
export function skinCeiling(base: number, age: number): number {
  const rest = 1 - (base - 1);
  const u = age > 0 ? age / SKIN_TAU : 0;
  return rest + (base - rest) * (1 + u) * Math.exp(-u);
}

export interface RisoSkin {
  /** Idade da pele de cada mancha (s desde a última separação);
      Infinity = sem pele. */
  age: Float64Array;
  /** Escala que a mancha tinha ao se separar (ponto de partida do teto). */
  base: Float64Array;
  /** Teto atual de cada mancha (só desce enquanto a pele vale). */
  cap: Float64Array;
  /** Escala aplicada a cada mancha no último quadro (o que vai para os raios). */
  scale: Float64Array;
  /** Pedaço de cada mancha no último passo (-1 = ainda sem passo). */
  comp: Int32Array;
  /** Rascunho da grade (tinta, rótulo, pilha) e dos pedaços do passo. */
  ink: Uint8Array;
  lab: Int32Array;
  stack: Int32Array;
  compNow: Int32Array;
}

const MAX_CELLS = GRID_W * GRID_W;

export function createRisoSkin(): RisoSkin {
  return {
    age: new Float64Array(RISO_N).fill(Infinity),
    base: new Float64Array(RISO_N).fill(1),
    cap: new Float64Array(RISO_N).fill(Infinity),
    scale: new Float64Array(RISO_N).fill(1),
    comp: new Int32Array(RISO_N).fill(-1),
    ink: new Uint8Array(MAX_CELLS),
    lab: new Int32Array(MAX_CELLS),
    stack: new Int32Array(MAX_CELLS),
    compNow: new Int32Array(RISO_N),
  };
}

/**
 * Um quadro: envelhece a pele e grava em `st.scale` a escala de cada
 * mancha para a escala do grave `global`. Com pele, a mancha fica no
 * menor entre o grave e o teto, misturado pela força da pele: tudo
 * contínuo no tempo, nada salta. `dt` em segundos reais. Não aloca.
 */
export function ageRisoSkin(st: RisoSkin, global: number, dt: number, hold = SKIN_HOLD, life = SKIN_LIFE): void {
  for (let i = 0; i < RISO_N; i++) {
    st.age[i] += dt;
    const w = skinOfAge(st.age[i], hold, life);
    if (w <= 0) {
      st.scale[i] = global;
      continue;
    }
    // Catraca: o teto só desce (segue a curva e o próprio grave). Se o
    // grave cai depois da separação e volta, a mancha não reinfla.
    st.cap[i] = Math.min(st.cap[i], skinCeiling(st.base[i], st.age[i]), global);
    st.scale[i] = global - w * Math.max(0, global - st.cap[i]);
  }
}

/**
 * Rotula os pedaços de tinta numa grade, como o shader desenha (célula
 * com tinta = campo acima de 1) e grava em `out` o rótulo do pedaço de
 * cada mancha (o da célula do seu centro; 0 = centro sem tinta). Devolve
 * quantos pedaços há. Não aloca.
 */
export function labelPieces(st: RisoSkin, balls: Float32Array, asp: number, out: Int32Array): number {
  const gw = asp >= 1 ? GRID_W : Math.max(1, Math.round(GRID_W * asp));
  const gh = asp >= 1 ? Math.max(1, Math.round(GRID_W / asp)) : GRID_W;
  const n = gw * gh;
  // Multiplica na ordem de sempre (fração, lado, zoom): deitada, ex = asp e
  // ey = 1, e cada célula cai no mesmo ponto de antes até o último bit.
  const ex = risoExtentX(asp), ey = risoExtentY(asp);
  const { ink, lab, stack } = st;
  for (let j = 0; j < gh; j++)
    for (let i = 0; i < gw; i++)
      ink[j * gw + i] = risoField(balls, ((i + 0.5) / gw - 0.5) * ex * RISO_ZOOM, ((j + 0.5) / gh - 0.5) * ey * RISO_ZOOM) > 1 ? 1 : 0;
  lab.fill(0, 0, n);
  let pieces = 0;
  for (let c0 = 0; c0 < n; c0++) {
    if (!ink[c0] || lab[c0]) continue;
    lab[c0] = ++pieces;
    let sp = 0;
    stack[sp++] = c0;
    while (sp) {
      const c = stack[--sp];
      const ci = c % gw;
      for (let d = 0; d < 4; d++) {
        let q: number;
        if (d === 0) { if (ci + 1 >= gw) continue; q = c + 1; }
        else if (d === 1) { if (ci === 0) continue; q = c - 1; }
        else if (d === 2) { q = c + gw; if (q >= n) continue; }
        else { q = c - gw; if (q < 0) continue; }
        if (!ink[q] || lab[q]) continue;
        lab[q] = pieces;
        stack[sp++] = q;
      }
    }
  }
  for (let b = 0; b < RISO_N; b++) {
    const ci = Math.min(gw - 1, Math.max(0, Math.floor((balls[3 * b] / (ex * RISO_ZOOM) + 0.5) * gw)));
    const cj = Math.min(gh - 1, Math.max(0, Math.floor((balls[3 * b + 1] / (ey * RISO_ZOOM) + 0.5) * gh)));
    out[b] = lab[cj * gw + ci];
  }
  return pieces;
}

/**
 * Acha os pedaços (com os raios como estão desenhados) e dá pele às
 * manchas que estavam no mesmo pedaço de outra e deixaram de estar: as
 * DUAS pontas do par, porque o grave inflando qualquer uma delas recola.
 * O teto nasce na escala atual da mancha. Não aloca.
 */
export function findRisoSplits(st: RisoSkin, balls: Float32Array, asp: number): void {
  const now = st.compNow;
  labelPieces(st, balls, asp, now);
  for (let i = 0; i < RISO_N; i++)
    for (let j = i + 1; j < RISO_N; j++) {
      const was = st.comp[i] > 0 && st.comp[i] === st.comp[j];
      if (!was || now[i] === now[j]) continue;
      st.base[i] = st.cap[i] = st.scale[i];
      st.age[i] = 0;
      st.base[j] = st.cap[j] = st.scale[j];
      st.age[j] = 0;
    }
  st.comp.set(now);
}
