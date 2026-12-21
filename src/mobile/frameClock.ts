/* ============================================================
   frameClock.ts — o relógio de quadros do celular.

   Por que existe (medido no S24 em 20/12/2026, relatório em
   docs/contexto/20122026-bateria-s24.md): a tela roda a 120 Hz e o
   WebView entrega um requestAnimationFrame por vsync. Produzir quadro
   a cada vsync custa ~1,7 núcleo de CPU e ~40 % da placa de vídeo,
   QUALQUER que seja o conteúdo: o fundo WebGL sozinho, ou só as quatro
   barras do medidor do mini com uma transição CSS. O custo é do
   caminho do quadro no WebView (renderer, compositor, Viz, RenderThread),
   não da cena.

   Duas regras saem daí:
     1. tudo que anima em laço no celular pede quadro AQUI, não no rAF
        cru: fundo WebGL (gl/host.ts recebe `raf`/`caf`), fundo 2D
        (bg/spectrum.ts) e medidor do mini (components/Dock.tsx). Assim
        os três andam no mesmo quadro e um não cria quadro para o outro;
     2. o relógio entrega no máximo `fps` quadros por segundo e não
        deixa rAF pendurado quando ninguém espera quadro.

   Animação contínua por CSS (transition/animation reescrita em laço)
   fura as duas regras: o compositor a anima a 120 Hz por conta própria.
   Foi o defeito do medidor; não reintroduzir.

   O teto é o do desktop: 60 quadros por segundo, o critério de aceite
   das cenas (DESIGN.md). Baixar para 30 fora do Now Playing ou parar o
   fundo com a música pausada economiza mais (números no relatório), mas
   muda o que se vê: é decisão do CEO, e cabe em `fps`.
   ============================================================ */

/** Teto de quadros por segundo do fundo e do medidor no celular. */
export const MOBILE_FPS = 60;

/** Folga sobre o intervalo alvo. O rAF chega em múltiplos do vsync; com
    0,9 o limiar cai ENTRE dois vsyncs em telas de 60 e 120 Hz para os
    tetos de 30 e 60 (com 0,75 o de 30 a 120 Hz caía em cima do terceiro
    vsync e a conta em ponto flutuante decidia). Tela de 90 Hz não divide
    por 60: ali o teto de 60 entrega 45 (um quadro a cada dois vsyncs). */
const SLACK = 0.9;

type FrameCallback = (nowMs: number) => void;

export interface FrameClock {
  /** Como o requestAnimationFrame: chama `cb` uma vez, no próximo quadro
      que o teto permitir. Devolve o id para `cancel`. */
  request(cb: FrameCallback): number;
  cancel(id: number): void;
}

export interface FrameClockOptions {
  /** Teto de quadros por segundo, lido a cada quadro. Valor inválido
      (0, negativo, NaN) = sem teto: segue a tela. */
  fps: () => number;
  raf?: (cb: FrameRequestCallback) => number;
  caf?: (id: number) => void;
  /** Destino do erro de um callback. Padrão: relançar fora do quadro,
      como o navegador faz com um callback de rAF que estoura. */
  report?: (error: unknown) => void;
}

export function createFrameClock(o: FrameClockOptions): FrameClock {
  const raf = o.raf ?? ((cb: FrameRequestCallback) => requestAnimationFrame(cb));
  const caf = o.caf ?? ((id: number) => cancelAnimationFrame(id));
  const report =
    o.report ??
    ((error: unknown) =>
      queueMicrotask(() => {
        throw error;
      }));
  let waiting = new Map<number, FrameCallback>();
  /** O lote do quadro em curso: `cancel` também tira daqui. */
  let running: Map<number, FrameCallback> | null = null;
  let nextId = 1;
  let handle = 0;
  let last = Number.NEGATIVE_INFINITY;

  const pump = (nowMs: number) => {
    handle = 0;
    if (waiting.size === 0) return;
    const fps = o.fps();
    const interval = fps > 0 && Number.isFinite(fps) ? 1000 / fps : 0;
    if (nowMs - last >= interval * SLACK) {
      last = nowMs;
      running = waiting;
      waiting = new Map();
      // Um callback isolado do outro: o fundo que estoura não pode calar o
      // medidor (nem o contrário). Entrada cancelada durante o quadro sai do
      // Map e a iteração a pula.
      for (const cb of running.values()) {
        try {
          cb(nowMs);
        } catch (error) {
          report(error);
        }
      }
      running = null;
    }
    // Quem pediu o próximo quadro de dentro do próprio já rearmou o rAF.
    if (waiting.size > 0 && handle === 0) handle = raf(pump);
  };

  return {
    request(cb) {
      const id = nextId++;
      waiting.set(id, cb);
      if (handle === 0) handle = raf(pump);
      return id;
    },
    cancel(id) {
      waiting.delete(id);
      running?.delete(id);
      if (waiting.size === 0 && handle !== 0) {
        caf(handle);
        handle = 0;
      }
    },
  };
}

/** O relógio único do app de celular. */
export const frames: FrameClock = createFrameClock({ fps: () => MOBILE_FPS });
