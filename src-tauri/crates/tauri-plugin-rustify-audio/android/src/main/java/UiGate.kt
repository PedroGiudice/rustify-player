package app.tauri.rustifyaudio

/** Nome do evento das bandas do [SpectrumTap] no canal do plugin. */
internal const val EVENT_FFT = "fft"

/**
 * Porta de visibilidade da interface.
 *
 * Medido no S24 em 20/12/2026 (0.2.108), tocando com a tela apagada: o app
 * gastava 72% de um nucleo, e uma parte disso era entregar 25 espectros e 2
 * posicoes por segundo a um WebView que ninguem esta vendo (o JavaScript
 * acordava e rodava a cada um). Com a tela fora de vista, o que so serve para
 * PINTAR nao sai do nativo. O que muda o estado do player (faixa, tocando ou
 * pausado, fim da fila) e o atualizador saem sempre: sao raros e mantem o
 * espelho do WebView coerente.
 *
 * Nao ha perda ao voltar: o store do celular re-sincroniza por `get_state` no
 * `visibilitychange` e no `focus`, e o espectro volta em ate 40 ms.
 *
 * A verdade do que foi escutado nunca passou por aqui: e o [EventJournal], que
 * o [AudioService] alimenta sozinho.
 */
object UiGate {
    /**
     * A interface esta a vista? Quem escreve e o [AudioPlugin], pelos avisos
     * de ciclo de vida do Tauri (que sao do PROCESSO: `onStop` chega ~700 ms
     * depois que a ultima Activity some). Nasce `true`: errar para o lado de
     * entregar so custa bateria; errar para o outro congelaria a tela.
     */
    @Volatile
    var visible: Boolean = true

    /** O evento deve sair para o WebView agora? */
    fun shouldDeliver(event: String, uiVisible: Boolean): Boolean =
        uiVisible || (event != AudioService.EVENT_POSITION && event != EVENT_FFT)
}
