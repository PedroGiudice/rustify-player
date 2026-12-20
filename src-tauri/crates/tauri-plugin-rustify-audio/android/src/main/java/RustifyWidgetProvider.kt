package app.tauri.rustifyaudio

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.util.Log
import androidx.media3.common.util.UnstableApi

/**
 * Widget da tela inicial. `updatePeriodMillis` e 0: o sistema so chama
 * `onUpdate` quando o widget e colocado ou o aparelho liga; o resto vem do
 * [WidgetBridge], por evento do player.
 */
@UnstableApi
class RustifyWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        WidgetBridge.refresh(context, force = true)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        manager: AppWidgetManager,
        id: Int,
        options: Bundle
    ) {
        // redimensionado: abaixo do Android 12 o layout e escolhido por nos
        WidgetBridge.refresh(context, force = true)
    }
}

/** Toques dos botoes do widget. Nao exportado: so PendingIntent do proprio app. */
@UnstableApi
class WidgetActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val name = intent.action?.removePrefix(ACTION_PREFIX) ?: return
        val tap = WidgetTap.values().firstOrNull { it.name == name } ?: return
        if (WidgetBridge.perform(context, tap)) return
        // O widget ainda mostrava transporte, mas o processo morreu sem
        // avisar (sem onDestroy do servico): redesenha como "app fechado" e
        // tenta abrir o app. Limite conhecido: abrir Activity a partir de um
        // receiver em segundo plano nao esta nas excecoes do Android 12+, e
        // o sistema tende a negar; ai este toque so corrige o desenho e o
        // seguinte abre o app (o desenho novo abre direto, sem passar aqui).
        WidgetBridge.refresh(context, force = true)
        try {
            context.startActivity(WidgetRenderer.openAppIntent(context))
        } catch (e: Exception) {
            Log.w("RustifyWidget", "abertura do app negada a partir do widget", e)
        }
    }

    companion object {
        const val ACTION_PREFIX = "app.tauri.rustifyaudio.widget.TAP_"
    }
}
