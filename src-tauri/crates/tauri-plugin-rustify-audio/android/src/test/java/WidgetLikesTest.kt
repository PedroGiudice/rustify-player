package app.tauri.rustifyaudio

import org.junit.Assert.assertEquals
import org.junit.Test

class WidgetLikesTest {
    @Test
    fun pendentes_guardam_so_o_ultimo_gesto_por_faixa() {
        var raw = ""
        raw = pendingLikesPut(raw, "7", true, 100L)
        raw = pendingLikesPut(raw, "9", true, 101L)
        raw = pendingLikesPut(raw, "7", false, 102L)
        val out = pendingLikesParse(raw).sortedBy { it.trackId }
        assertEquals(
            listOf(PendingLike("7", false, 102L), PendingLike("9", true, 101L)),
            out
        )
    }

    @Test
    fun lixo_gravado_vira_lista_vazia() {
        assertEquals(emptyList<PendingLike>(), pendingLikesParse("{nao e json"))
        assertEquals(emptyList<PendingLike>(), pendingLikesParse(""))
    }

    /** So some o que a tela confirmou; gesto mais novo que o ack fica. */
    @Test
    fun ack_apaga_so_ate_o_carimbo_confirmado() {
        var raw = pendingLikesPut("", "7", true, 100L)
        raw = pendingLikesPut(raw, "9", false, 105L)
        assertEquals(listOf(PendingLike("9", false, 105L)), pendingLikesParse(pendingLikesDrop(raw, 100L)))
        assertEquals("", pendingLikesDrop(raw, 105L))
        assertEquals(2, pendingLikesParse(pendingLikesDrop(raw, 99L)).size)
    }

    /** id u64 acima de 2^53 atravessa como string, sem arredondar. */
    @Test
    fun id_grande_nao_perde_digitos() {
        val raw = pendingLikesPut("", "18446744073709551615", true, 5L)
        assertEquals("18446744073709551615", pendingLikesParse(raw).single().trackId)
    }
}
