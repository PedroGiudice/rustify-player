package app.tauri.rustifyaudio

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Porta de visibilidade (bateria, 20/12/2026): com a tela apagada o app
 * entregava 25 espectros e 2 posicoes por segundo a um WebView que ninguem
 * esta vendo. O que so serve para pintar a tela nao sai; o que muda o estado
 * do player (faixa, tocando/pausado, fim da fila) e o atualizador saem sempre.
 */
class UiGateTest {
    @Test
    fun com_a_tela_a_vista_tudo_e_entregue() {
        for (event in listOf("position", "fft", "state_changed", "track_changed", "updater_progress")) {
            assertTrue(event, UiGate.shouldDeliver(event, uiVisible = true))
        }
    }

    @Test
    fun sem_tela_posicao_e_espectro_nao_saem() {
        assertFalse(UiGate.shouldDeliver("position", uiVisible = false))
        assertFalse(UiGate.shouldDeliver("fft", uiVisible = false))
    }

    @Test
    fun sem_tela_mudanca_de_estado_e_atualizador_continuam_saindo() {
        // A fila que avanca sozinha e o fim da fila precisam chegar: e o que
        // mantem o espelho do WebView coerente quando ele acordar.
        assertTrue(UiGate.shouldDeliver("state_changed", uiVisible = false))
        assertTrue(UiGate.shouldDeliver("track_changed", uiVisible = false))
        assertTrue(UiGate.shouldDeliver("updater_progress", uiVisible = false))
    }

    @Test
    fun os_nomes_da_porta_sao_os_que_o_plugin_emite() {
        // Se alguem renomear o evento no service, a porta para de segurar em
        // silencio: os nomes saem das mesmas constantes.
        assertFalse(UiGate.shouldDeliver(AudioService.EVENT_POSITION, uiVisible = false))
        assertFalse(UiGate.shouldDeliver(EVENT_FFT, uiVisible = false))
        assertTrue(UiGate.shouldDeliver(AudioService.EVENT_STATE_CHANGED, uiVisible = false))
        assertTrue(UiGate.shouldDeliver(AudioService.EVENT_TRACK_CHANGED, uiVisible = false))
    }
}
