package app.tauri.rustifyaudio

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Quem abre e fecha a porta e o ciclo de vida do PROCESSO. Os avisos
 * onStop/onResume que o Tauri promete aos plugins nao chegam na 2.11.6 (o
 * observador do TauriActivity gerado nunca e registrado): a porta tem o seu.
 */
class UiGateLifecycleTest {
    private val owner = object : LifecycleOwner {
        override val lifecycle: Lifecycle
            get() = throw UnsupportedOperationException("o observador nao consulta o dono")
    }

    @After
    fun reabre() {
        UiGate.visible = true
    }

    @Test
    fun o_app_saiu_de_vista_a_porta_fecha() {
        UiGate.visible = true
        UiGateLifecycle.onStop(owner)
        assertFalse(UiGate.visible)
    }

    @Test
    fun o_app_voltou_a_porta_abre() {
        UiGate.visible = false
        UiGateLifecycle.onStart(owner)
        assertTrue(UiGate.visible)
    }

    @Test
    fun pausar_sem_sumir_nao_fecha() {
        // Dialogo do sistema por cima, multi-janela: a interface segue a vista.
        UiGate.visible = true
        UiGateLifecycle.onPause(owner)
        assertTrue(UiGate.visible)
    }
}
