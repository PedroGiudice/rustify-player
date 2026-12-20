package app.tauri.rustifyaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetAccentTest {
    private fun rgb(r: Int, g: Int, b: Int) = (0xFF shl 24) or (r shl 16) or (g shl 8) or b

    private fun lum(c: Int): Double {
        fun ch(v: Int): Double {
            val s = v / 255.0
            return if (s <= 0.04045) s / 12.92 else Math.pow((s + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * ch((c shr 16) and 0xFF) + 0.7152 * ch((c shr 8) and 0xFF) + 0.0722 * ch(c and 0xFF)
    }

    private fun contrast(a: Int, b: Int): Double {
        val la = lum(a); val lb = lum(b)
        return (maxOf(la, lb) + 0.05) / (minOf(la, lb) + 0.05)
    }

    private val fundo = rgb(0x11, 0x11, 0x11)

    @Test
    fun capa_sem_cor_fica_com_o_acento_do_tema() {
        val cinza = IntArray(64) { rgb(90 + it % 3, 90, 90) }
        assertEquals(WIDGET_THEME_ACCENT, widgetAccent(cinza))
        assertEquals(WIDGET_THEME_ACCENT, widgetAccent(IntArray(0)))
        assertEquals(WIDGET_THEME_ACCENT, widgetAccent(IntArray(64) { rgb(0, 0, 0) }))
    }

    @Test
    fun capa_colorida_da_acento_legivel_sobre_o_fundo_do_widget() {
        val capas = listOf(
            rgb(200, 20, 30), rgb(20, 40, 200), rgb(250, 240, 30), rgb(10, 60, 20), rgb(132, 89, 99)
        )
        for (c in capas) {
            val acc = widgetAccent(IntArray(64) { c })
            assertTrue("contraste ${contrast(acc, fundo)} de ${Integer.toHexString(acc)}", contrast(acc, fundo) >= 4.5)
        }
    }

    @Test
    fun o_matiz_vem_da_capa() {
        val vermelho = widgetAccent(IntArray(64) { rgb(200, 20, 30) })
        val azul = widgetAccent(IntArray(64) { rgb(20, 40, 200) })
        assertTrue("vermelho: R domina", ((vermelho shr 16) and 0xFF) > (vermelho and 0xFF))
        assertTrue("azul: B domina", (azul and 0xFF) > ((azul shr 16) and 0xFF))
    }

    /** Minoria colorida numa capa quase toda cinza ainda decide o matiz. */
    @Test
    fun pixels_cinza_nao_diluem_o_matiz() {
        val px = IntArray(100) { if (it < 30) rgb(210, 30, 40) else rgb(40, 40, 40) }
        val acc = widgetAccent(px)
        assertTrue(((acc shr 16) and 0xFF) > (acc and 0xFF) + 20)
    }
}
