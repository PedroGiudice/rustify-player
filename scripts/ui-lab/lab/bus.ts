/* ============================================================
   ui-lab/lab/bus.ts — o `window.__TAURI__` falso.

   Instala as duas portas que o frontend usa para falar com o Rust:
   - `window.__TAURI__.core/.event` (o que `src/tauri.ts`,
     `store/tweaks.ts` e `components/resources.js` desestruturam);
   - `window.__TAURI_INTERNALS__` (o que `@tauri-apps/api` usa por baixo,
     isto é, `plugin-log` e `plugin-opener`).
   As duas caem no mesmo despachante (`handle`) e no mesmo emissor de
   eventos (`emit`), então um evento emitido pelo lab chega a qualquer
   ouvinte, venha ele do `listen` do tauri.ts ou do `@tauri-apps/api/event`.

   Comando que o mock não conhece REJEITA (erro claro, nunca `undefined`
   silencioso) e entra em `window.__LAB_MISSING__`, que o capture.py
   imprime: buraco no mock aparece em vez de virar tela quebrada.
   ============================================================ */

import tauriConf from "../../../src-tauri/tauri.conf.json";

/** Versão do app que o worktree vai gerar (o Settings mostra "v<versão>"). */
const APP_VERSION: string = (tauriConf as { version: string }).version;

export type Handler = (args: Record<string, any>) => unknown | Promise<unknown>;

type Listener = { id: number; event: string; cb: (e: { event: string; id: number; payload: unknown }) => void };

const listeners: Listener[] = [];
let nextListener = 1;
const callbacks = new Map<number, (payload: any) => void>();
let nextCallback = 1;

export const missing: string[] = [];
export const calls: { cmd: string; args: unknown; at: number }[] = [];

let dispatch: (cmd: string, args: Record<string, any>) => Promise<unknown> = async (cmd) => {
  throw new Error(`[lab] mock ainda não instalado (${cmd})`);
};

export function setDispatcher(fn: (cmd: string, args: Record<string, any>) => Promise<unknown>) {
  dispatch = fn;
}

export function noteMissing(cmd: string) {
  if (!missing.includes(cmd)) missing.push(cmd);
}

/** Emite um evento para todos os ouvintes daquele nome. */
export function emit(event: string, payload: unknown) {
  for (const l of listeners.slice()) {
    if (l.event !== event) continue;
    try {
      l.cb({ event, id: l.id, payload });
    } catch (e) {
      console.error(`[lab] ouvinte de "${event}" lançou:`, e);
    }
  }
}

/** Entrega `payload` a um callback registrado por `transformCallback` (o que
 *  o Tauri real faz em `runCallback`). É por aqui que o lab do celular
 *  (scripts/ui-lab-mobile) fala com um `Channel`: os eventos de plugin do
 *  Android chegam por canal, não pelo `plugin:event`. */
export function runCallback(id: number, payload: unknown) {
  callbacks.get(id)?.(payload);
}

export function listenerCount(event: string): number {
  return listeners.filter((l) => l.event === event).length;
}

function addListener(event: string, cb: Listener["cb"]): number {
  const id = nextListener++;
  listeners.push({ id, event, cb });
  return id;
}

function removeListener(id: number) {
  const i = listeners.findIndex((l) => l.id === id);
  if (i >= 0) listeners.splice(i, 1);
}

async function handle(cmd: string, args: Record<string, any> = {}): Promise<unknown> {
  calls.push({ cmd, args, at: performance.now() });
  // Plugin de eventos do Tauri (via @tauri-apps/api/event).
  if (cmd === "plugin:event|listen") {
    const cbId = args.handler as number;
    return addListener(String(args.event), (e) => callbacks.get(cbId)?.(e));
  }
  if (cmd === "plugin:event|unlisten") {
    removeListener(args.eventId as number);
    return null;
  }
  if (cmd === "plugin:event|emit" || cmd === "plugin:event|emit_to") {
    emit(String(args.event), args.payload);
    return null;
  }
  // plugin-log: o attachConsole só escuta "log://log"; gravar log não faz nada.
  if (cmd.startsWith("plugin:log|")) return null;
  if (cmd.startsWith("plugin:opener|")) return null;
  return dispatch(cmd, args);
}

export function convertFileSrc(path: string): string {
  if (!path) return path;
  if (path.startsWith("/lab/") || path.startsWith("data:") || path.startsWith("http")) return path;
  noteMissing(`convertFileSrc:${path}`);
  return `/lab/missing${path}`;
}

export function installTauri() {
  const w = window as any;
  w.__TAURI_INTERNALS__ = {
    invoke: (cmd: string, args?: Record<string, any>) => handle(cmd, args ?? {}),
    transformCallback: (cb: (p: any) => void, once = false) => {
      const id = nextCallback++;
      callbacks.set(id, (p) => {
        if (once) callbacks.delete(id);
        cb(p);
      });
      return id;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    convertFileSrc,
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    plugins: { path: { sep: "/", delimiter: ":" } },
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_e: string, id: number) => removeListener(id) };
  const fakeWindow = {
    close: async () => {},
    minimize: async () => {},
    maximize: async () => {},
    unmaximize: async () => {},
    isMaximized: async () => false,
  };
  w.__TAURI__ = {
    core: {
      invoke: (cmd: string, args?: Record<string, any>) => handle(cmd, args ?? {}),
      convertFileSrc,
    },
    event: {
      listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
        const id = addListener(event, cb as Listener["cb"]);
        return () => removeListener(id);
      },
      emit: async (event: string, payload: unknown) => emit(event, payload),
    },
    app: { getVersion: async () => APP_VERSION },
    window: { getCurrentWindow: () => fakeWindow },
  };
  w.__LAB_MISSING__ = missing;
  w.__LAB_CALLS__ = calls;
}
