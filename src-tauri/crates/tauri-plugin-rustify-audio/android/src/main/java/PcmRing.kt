package app.tauri.rustifyaudio

import java.nio.ShortBuffer

/**
 * Anel dos ultimos quadros de PCM 16 bit, guardados INTERCALADOS como chegam.
 *
 * Por que existe (bateria, 20/12/2026): o [SpectrumTap] misturava para mono
 * amostra por amostra DENTRO da thread de audio (`ByteBuffer.getShort` 96 mil
 * vezes por segundo, sob lock). Aqui a thread de audio so faz copia em bloco
 * ([write]); a mistura acontece em [readLastMono], na thread do espectro, e so
 * sobre a janela que a FFT vai usar.
 *
 * Um escritor (thread de audio) e um leitor (thread do espectro). O lock cobre
 * so copias em bloco, nunca a mistura.
 */
internal class PcmRing(private val capacityFrames: Int) {
    private var channels = 1
    private var data = ShortArray(capacityFrames)

    /** Proxima posicao de escrita, em amostras. */
    private var pos = 0
    private var filledFrames = 0

    /** Janela copiada para fora do lock. So o leitor toca. */
    private var scratch = ShortArray(0)

    /** Define o numero de canais e esvazia o anel. */
    @Synchronized
    fun configure(channelCount: Int) {
        val ch = channelCount.coerceAtLeast(1)
        if (ch != channels) {
            channels = ch
            data = ShortArray(capacityFrames * ch)
        }
        pos = 0
        filledFrames = 0
    }

    /** Esvazia: a proxima leitura so sai depois de uma janela inteira nova. */
    @Synchronized
    fun clear() {
        pos = 0
        filledFrames = 0
    }

    /**
     * Copia em bloco os quadros inteiros de [src]. Bloco maior que o anel:
     * fica so o final. Amostra solta no fim (quadro incompleto) nao e consumida.
     */
    @Synchronized
    fun write(src: ShortBuffer) {
        val ch = channels
        val frames = src.remaining() / ch
        if (frames == 0) return
        val size = data.size
        var n = frames * ch
        if (n > size) {
            src.position(src.position() + (n - size))
            n = size
        }
        val first = minOf(n, size - pos)
        src.get(data, pos, first)
        if (n > first) src.get(data, 0, n - first)
        pos = (pos + n) % size
        filledFrames = minOf(filledFrames + frames, capacityFrames)
    }

    /**
     * Os ultimos `out.size` quadros em mono, de -1 a 1 (media dos canais).
     * `false` se ainda nao ha quadros suficientes; [out] fica como estava.
     */
    fun readLastMono(out: FloatArray): Boolean {
        val ch: Int
        val n: Int
        synchronized(this) {
            if (filledFrames < out.size) return false
            ch = channels
            n = out.size * ch
            if (scratch.size != n) scratch = ShortArray(n)
            var start = pos - n
            if (start < 0) start += data.size
            val first = minOf(n, data.size - start)
            System.arraycopy(data, start, scratch, 0, first)
            if (n > first) System.arraycopy(data, 0, scratch, first, n - first)
        }
        val window = scratch
        val div = ch * 32768.0f
        var j = 0
        for (i in out.indices) {
            var acc = 0
            for (c in 0 until ch) acc += window[j++].toInt()
            out[i] = acc / div
        }
        return true
    }
}
