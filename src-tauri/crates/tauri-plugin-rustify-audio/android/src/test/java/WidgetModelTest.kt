package app.tauri.rustifyaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetModelTest {
    private val tocando = WidgetState(
        trackId = "18446744073709551000",
        title = "Deixa Se Envolver (Spring Love) [Dj GBR Remix]",
        artist = "MC Kevin o Chris",
        artworkUri = "file:///sdcard/Music/.rustify/covers/a.jpg",
        playing = true,
        liked = true,
        sessionAlive = true,
        hasNext = true
    )

    @Test
    fun sessao_viva_tocando_mostra_pausa_e_comanda_a_sessao() {
        val c = widgetContent(tocando)
        assertEquals("Deixa Se Envolver (Spring Love) [Dj GBR Remix]", c.title)
        assertEquals("MC Kevin o Chris", c.subtitle)
        assertTrue(c.showPause)
        assertEquals(WidgetTap.TOGGLE_PLAY, c.playTap)
        assertEquals(WidgetTap.PREVIOUS, c.prevTap)
        assertEquals(WidgetTap.NEXT, c.nextTap)
        assertEquals(WidgetTap.TOGGLE_LIKE, c.likeTap)
        assertEquals(WidgetTap.OPEN_APP, c.coverTap)
        assertTrue(c.liked)
    }

    @Test
    fun sessao_viva_pausada_mostra_tocar() {
        val c = widgetContent(tocando.copy(playing = false))
        assertFalse(c.showPause)
        assertEquals(WidgetTap.TOGGLE_PLAY, c.playTap)
    }

    @Test
    fun ultima_da_fila_apaga_o_proxima_mas_nao_o_voltar() {
        val c = widgetContent(tocando.copy(hasNext = false))
        assertEquals(WidgetTap.NONE, c.nextTap)
        assertEquals(WidgetTap.PREVIOUS, c.prevTap)
    }

    /** Servico morto: nenhum botao fica "vivo" sem fazer nada. */
    @Test
    fun app_fechado_mostra_a_ultima_faixa_e_tocar_abre_o_app() {
        val c = widgetContent(tocando.copy(sessionAlive = false, playing = true))
        assertEquals("Deixa Se Envolver (Spring Love) [Dj GBR Remix]", c.title)
        assertEquals(WIDGET_OPEN_HINT, c.subtitle)
        assertFalse("serviço morto nunca mostra pausa", c.showPause)
        assertEquals(WidgetTap.OPEN_APP, c.playTap)
        assertEquals(WidgetTap.NONE, c.prevTap)
        assertEquals(WidgetTap.NONE, c.nextTap)
        // curtir so grava uma linha no journal: vale sem servico
        assertEquals(WidgetTap.TOGGLE_LIKE, c.likeTap)
        assertTrue(c.liked)
    }

    @Test
    fun sem_faixa_nenhuma_so_abre_o_app() {
        val c = widgetContent(WidgetState())
        assertEquals(WIDGET_EMPTY_TITLE, c.title)
        assertEquals(WIDGET_OPEN_HINT, c.subtitle)
        assertEquals(WidgetTap.OPEN_APP, c.playTap)
        assertEquals(WidgetTap.NONE, c.prevTap)
        assertEquals(WidgetTap.NONE, c.nextTap)
        assertEquals(WidgetTap.NONE, c.likeTap)
        assertFalse(c.liked)
        assertFalse(c.showPause)
    }

    @Test
    fun titulo_vazio_cai_no_rotulo_e_artista_vazio_nao_inventa_texto() {
        val c = widgetContent(tocando.copy(title = "  ", artist = ""))
        assertEquals(WIDGET_UNTITLED, c.title)
        assertEquals("", c.subtitle)
    }

    @Test
    fun fila_que_acabou_volta_a_mostrar_tocar() {
        // STATE_ENDED com a sessao viva: playing=false, tocar recomeca
        val c = widgetContent(tocando.copy(playing = false, hasNext = false))
        assertFalse(c.showPause)
        assertEquals(WidgetTap.TOGGLE_PLAY, c.playTap)
    }
}
