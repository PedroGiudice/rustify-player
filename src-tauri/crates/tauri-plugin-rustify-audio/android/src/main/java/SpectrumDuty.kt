package app.tauri.rustifyaudio

import java.util.concurrent.atomic.AtomicBoolean

/**
 * Liga e desliga do [SpectrumTap]: so ha trabalho com alguem para ver E audio
 * chegando.
 *
 * Medido no S24 em 20/12/2026 (0.2.108): o tique de 40 ms rodava para sempre
 * (25 despertares por segundo com a musica pausada) e a thread de audio copiava
 * toda amostra mesmo com a tela apagada. Aqui o tique PARA quando o audio seca
 * ou a tela some, e quem religa e o proprio audio, no bloco seguinte.
 *
 * Duas threads: [onAudio] na de audio, [onTick] na do espectro. Sem lock; a
 * corrida possivel (o tique decide parar no mesmo instante em que chega um
 * bloco) custa no maximo um tique perdido, religado ~10 ms depois.
 */
internal class SpectrumDuty(private val staleMs: Long) {
    private val ticking = AtomicBoolean(false)

    @Volatile
    private var lastSampleAtMs = NEVER

    /**
     * Um bloco de audio chegou. Devolve o que fazer com ele, em bits:
     * [CAPTURE] copiar para o anel, [RESET] esvaziar o anel antes (ha uma
     * lacuna: o que esta la e de antes da pausa ou do periodo sem tela) e
     * [ARM] agendar o tique. Zero = so repassar o audio.
     */
    fun onAudio(nowMs: Long, wanted: Boolean): Int {
        if (!wanted) return 0
        var step = CAPTURE
        if (nowMs - lastSampleAtMs > staleMs) step = step or RESET
        lastSampleAtMs = nowMs
        if (ticking.compareAndSet(false, true)) step = step or ARM
        return step
    }

    /** O tique disparou. `true`: analisar e reagendar. `false`: parar. */
    fun onTick(nowMs: Long, wanted: Boolean): Boolean {
        if (wanted && nowMs - lastSampleAtMs <= staleMs) return true
        ticking.set(false)
        return false
    }

    /** O tique nao pode ser agendado (ou foi cancelado): o proximo bloco arma. */
    fun disarm() {
        ticking.set(false)
    }

    companion object {
        const val CAPTURE = 1
        const val RESET = 2
        const val ARM = 4

        /** Longe o bastante para o primeiro bloco contar como lacuna, sem estourar a subtracao. */
        private const val NEVER = Long.MIN_VALUE / 2
    }
}
