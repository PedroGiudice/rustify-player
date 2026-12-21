package app.tauri.rustifyaudio

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.ShortBuffer
import java.util.Random
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * O anel guarda o PCM como chegou (16 bit intercalado), copiado em bloco na
 * thread de audio; a mistura para mono fica para quem le (25x por segundo, na
 * thread do espectro). O que nao pode mudar e o que o espectro enxerga: os
 * ultimos N quadros, em mono, na mesma escala de antes.
 */
class PcmRingTest {

    /** Buffer direto em ordem nativa, como os do ExoPlayer. */
    private fun direct(samples: ShortArray): ShortBuffer {
        val bb = ByteBuffer.allocateDirect(samples.size * 2).order(ByteOrder.nativeOrder())
        val sb = bb.asShortBuffer()
        sb.put(samples)
        sb.flip()
        return sb
    }

    @Test
    fun mono_sai_na_escala_de_menos_um_a_um() {
        val ring = PcmRing(4)
        ring.configure(1)
        ring.write(direct(shortArrayOf(0, 16384, -16384, -32768)))
        val out = FloatArray(4)
        assertTrue(ring.readLastMono(out))
        assertArrayEquals(floatArrayOf(0f, 0.5f, -0.5f, -1f), out, 0f)
    }

    @Test
    fun estereo_vira_a_media_dos_dois_canais() {
        val ring = PcmRing(4)
        ring.configure(2)
        ring.write(
            direct(
                shortArrayOf(
                    16384, 16384, // 0,5 nos dois
                    16384, -16384, // canais opostos se anulam
                    -32768, -32768, // fundo de escala
                    32767, 0 // um canal so
                )
            )
        )
        val out = FloatArray(4)
        assertTrue(ring.readLastMono(out))
        assertArrayEquals(floatArrayOf(0.5f, 0f, -1f, 32767f / 65536f), out, 0f)
    }

    @Test
    fun sem_quadros_suficientes_nao_ha_leitura() {
        val ring = PcmRing(8)
        ring.configure(2)
        val out = FloatArray(4)
        assertFalse(ring.readLastMono(out))
        ring.write(direct(ShortArray(3 * 2) { 100 }))
        assertFalse("3 quadros nao enchem uma janela de 4", ring.readLastMono(out))
        ring.write(direct(ShortArray(1 * 2) { 100 }))
        assertTrue(ring.readLastMono(out))
    }

    @Test
    fun a_leitura_devolve_sempre_os_quadros_mais_recentes() {
        val ring = PcmRing(4)
        ring.configure(1)
        // 6 quadros num anel de 4, em dois blocos: da a volta no anel.
        ring.write(direct(shortArrayOf(1, 2, 3)))
        ring.write(direct(shortArrayOf(4, 5, 6)))
        val out = FloatArray(3)
        assertTrue(ring.readLastMono(out))
        assertArrayEquals(floatArrayOf(4 / 32768f, 5 / 32768f, 6 / 32768f), out, 0f)
    }

    @Test
    fun bloco_maior_que_o_anel_guarda_so_o_final() {
        val ring = PcmRing(4)
        ring.configure(2)
        val big = ShortArray(10 * 2) { (it / 2 + 1).toShort() } // quadro k = (k, k), k de 1 a 10
        ring.write(direct(big))
        val out = FloatArray(4)
        assertTrue(ring.readLastMono(out))
        assertArrayEquals(floatArrayOf(7 / 32768f, 8 / 32768f, 9 / 32768f, 10 / 32768f), out, 0f)
    }

    @Test
    fun limpar_esvazia_e_trocar_de_canais_recomeca() {
        val ring = PcmRing(4)
        ring.configure(1)
        ring.write(direct(shortArrayOf(1, 2, 3, 4)))
        val out = FloatArray(4)
        assertTrue(ring.readLastMono(out))

        ring.clear()
        assertFalse("depois de limpar nao sobra quadro velho", ring.readLastMono(out))
        ring.write(direct(shortArrayOf(9, 9)))
        assertFalse("so 2 quadros novos", ring.readLastMono(out))

        ring.configure(2)
        assertFalse("trocar o numero de canais recomeca do zero", ring.readLastMono(out))
        ring.write(direct(ShortArray(4 * 2) { 16384 }))
        assertTrue(ring.readLastMono(out))
        assertArrayEquals(floatArrayOf(0.5f, 0.5f, 0.5f, 0.5f), out, 0f)
    }

    @Test
    fun amostra_solta_no_fim_do_bloco_fica_para_tras() {
        // 5 amostras em estereo = 2 quadros inteiros e meia sobra.
        val ring = PcmRing(4)
        ring.configure(2)
        val src = direct(shortArrayOf(16384, 16384, -16384, -16384, 123))
        ring.write(src)
        val out = FloatArray(2)
        assertTrue(ring.readLastMono(out))
        assertArrayEquals(floatArrayOf(0.5f, -0.5f), out, 0f)
        assertEquals("a sobra nao e consumida", 1, src.remaining())
    }

    @Test
    fun blocos_de_tamanho_qualquer_batem_com_a_fila_simples() {
        // Diferencial: a referencia e uma lista que so cresce, sem anel nem
        // copia em bloco. Tamanhos de bloco de 1 quadro a 3 voltas do anel,
        // buffer direto e de heap, 1, 2 e 6 canais.
        val rnd = Random(20261220L)
        for (channels in intArrayOf(1, 2, 6)) {
            val capacity = 64
            val window = 48
            val ring = PcmRing(capacity)
            ring.configure(channels)
            val history = ArrayList<IntArray>() // um quadro por item
            val out = FloatArray(window)
            repeat(400) { round ->
                val frames = 1 + rnd.nextInt(capacity * 3)
                val block = ShortArray(frames * channels) { (rnd.nextInt(65536) - 32768).toShort() }
                for (f in 0 until frames) {
                    history.add(IntArray(channels) { c -> block[f * channels + c].toInt() })
                }
                ring.write(if (round % 2 == 0) direct(block) else ShortBuffer.wrap(block))

                val ok = ring.readLastMono(out)
                assertEquals("canais=$channels rodada=$round", history.size >= window, ok)
                if (ok) {
                    val expected = FloatArray(window) { i ->
                        val frame = history[history.size - window + i]
                        frame.sum() / (channels * 32768.0f)
                    }
                    assertArrayEquals("canais=$channels rodada=$round", expected, out, 0f)
                }
            }
        }
    }
}
