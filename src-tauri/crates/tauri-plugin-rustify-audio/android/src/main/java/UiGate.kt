package app.tauri.rustifyaudio

import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import java.util.concurrent.atomic.AtomicBoolean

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
     * A interface esta a vista? Quem escreve e o [UiGateLifecycle]. Nasce
     * `true`: errar para o lado de entregar so custa bateria; errar para o
     * outro congelaria a tela.
     */
    @Volatile
    var visible: Boolean = true

    /** O evento deve sair para o WebView agora? */
    fun shouldDeliver(event: String, uiVisible: Boolean): Boolean =
        uiVisible || (event != AudioService.EVENT_POSITION && event != EVENT_FFT)
}

/**
 * Abre e fecha a [UiGate] pelo ciclo de vida do PROCESSO.
 *
 * Por que observador proprio: os avisos `onStop`/`onResume` de
 * `app.tauri.plugin.Plugin` nao chegam no Tauri 2.11.6. O `TauriActivity`
 * gerado define o `TauriLifecycleObserver` que os repassaria, mas ninguem o
 * registra (so o `onRestart`, que vem da Activity, e entregue). Achado na
 * revisao de 20/12/2026, antes de qualquer APK: sem isto a porta nunca fecharia.
 *
 * Por que do processo e nao da Activity: nao depende de qual instancia da
 * Activity esta viva e so para quando NENHUMA esta a vista, ~700 ms depois da
 * ultima sumir. Pausa sem sumir (dialogo do sistema por cima,
 * multi-janela) nao fecha.
 */
object UiGateLifecycle : DefaultLifecycleObserver {
    private val installed = AtomicBoolean(false)

    override fun onStart(owner: LifecycleOwner) {
        UiGate.visible = true
    }

    override fun onStop(owner: LifecycleOwner) {
        UiGate.visible = false
    }

    /**
     * Registra uma vez por processo. Chamar da thread principal (o registro de
     * observador exige). O estado atual e lido antes: o reenvio de eventos do
     * `addObserver` so abre a porta, e um processo que ja esta parado precisa
     * nascer com ela fechada.
     */
    fun install() {
        if (!installed.compareAndSet(false, true)) return
        val lifecycle = ProcessLifecycleOwner.get().lifecycle
        UiGate.visible = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
        lifecycle.addObserver(this)
    }
}
