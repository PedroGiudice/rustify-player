package app.tauri.rustifyaudio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Quando o espectro trabalha (bateria, 20/12/2026). Antes: a thread acordava
 * 25x por segundo para sempre, mesmo com a musica pausada, e a thread de audio
 * copiava toda amostra mesmo com a tela apagada. Agora so ha trabalho com
 * alguem para ver E audio chegando; quem religa e o proprio audio.
 */
class SpectrumDutyTest {
    private val stale = 150L

    private fun captures(step: Int) = step and SpectrumDuty.CAPTURE != 0
    private fun resets(step: Int) = step and SpectrumDuty.RESET != 0
    private fun arms(step: Int) = step and SpectrumDuty.ARM != 0

    @Test
    fun o_primeiro_bloco_de_audio_liga_o_tique_uma_vez_so() {
        val duty = SpectrumDuty(stale)
        val first = duty.onAudio(nowMs = 1_000, wanted = true)
        assertTrue(captures(first))
        assertTrue("o primeiro bloco arma o tique", arms(first))

        val second = duty.onAudio(nowMs = 1_010, wanted = true)
        assertTrue(captures(second))
        assertFalse("um tique so: o segundo bloco nao arma outro", arms(second))
        assertFalse("audio continuo nao zera o anel", resets(second))
    }

    @Test
    fun com_audio_chegando_o_tique_segue() {
        val duty = SpectrumDuty(stale)
        duty.onAudio(1_000, true)
        assertTrue(duty.onTick(1_040, true))
        duty.onAudio(1_050, true)
        assertTrue(duty.onTick(1_080, true))
    }

    @Test
    fun pausou_o_tique_para_e_so_o_audio_religa() {
        val duty = SpectrumDuty(stale)
        duty.onAudio(1_000, true)
        assertTrue(duty.onTick(1_040, true))
        // Pausa: nao chega mais audio. Passado o prazo, o tique para.
        assertFalse("sem audio fresco o tique para", duty.onTick(1_000 + stale + 1, true))

        // Play de novo, meio minuto depois: religa e zera o anel (o que estava
        // la e de antes da pausa).
        val back = duty.onAudio(31_000, true)
        assertTrue(captures(back))
        assertTrue("o audio religa o tique", arms(back))
        assertTrue("lacuna: o anel recomeca", resets(back))
        assertTrue(duty.onTick(31_040, true))
    }

    @Test
    fun com_a_tela_fora_de_vista_nao_copia_nem_arma() {
        val duty = SpectrumDuty(stale)
        assertEquals("nada a fazer", 0, duty.onAudio(1_000, wanted = false))
        assertEquals(0, duty.onAudio(1_010, wanted = false))
    }

    @Test
    fun a_tela_sumiu_com_o_tique_rodando_ele_para() {
        val duty = SpectrumDuty(stale)
        duty.onAudio(1_000, true)
        assertTrue(duty.onTick(1_040, true))
        // A musica segue (audio fresco), mas ninguem ve.
        assertEquals(0, duty.onAudio(1_050, wanted = false))
        assertFalse(duty.onTick(1_080, wanted = false))
    }

    @Test
    fun a_tela_voltou_o_proximo_bloco_religa_e_zera_o_anel() {
        val duty = SpectrumDuty(stale)
        duty.onAudio(1_000, true)
        duty.onTick(1_040, false) // tela apagou: parou
        // Um minuto tocando no escuro, sem copiar nada.
        var t = 1_050L
        while (t < 61_000L) {
            assertEquals(0, duty.onAudio(t, wanted = false))
            t += 10
        }
        val back = duty.onAudio(61_000, wanted = true)
        assertTrue(captures(back))
        assertTrue(arms(back))
        assertTrue("o anel tinha audio de um minuto atras", resets(back))
    }

    @Test
    fun desarmar_devolve_a_vez_ao_proximo_bloco() {
        // O tap pode nao ter worker ainda (reconfiguracao): o agendamento
        // falhou e o proximo bloco precisa poder armar de novo.
        val duty = SpectrumDuty(stale)
        assertTrue(arms(duty.onAudio(1_000, true)))
        duty.disarm()
        assertTrue(arms(duty.onAudio(1_010, true)))
    }
}
