package app.tauri.rustifyaudio

import android.content.Context

/**
 * Caminho UNICO da curtida no aparelho: o coracao do Tocando agora
 * (`setLike` do plugin) e o coracao do widget gravam por aqui. A linha sai
 * do [EventJournal.append] com a mesma forma do play_event; outra forma
 * travaria o lote do sync com o desktop.
 */
object Likes {
    /** Devolve o `seq` gravado (-1 em falha de IO; nada muda nesse caso). */
    fun record(
        ctx: Context,
        trackId: String,
        liked: Boolean,
        positionMs: Long,
        durationMs: Long
    ): Long {
        // origin/contextId SO do proprio item; faixa fora da fila vai como
        // `manual` sem contexto (herdar o escalar da fila carimbaria o like
        // com a rodada de outra sessao).
        val meta = QueueMeta.itemMeta(trackId)
        val now = System.currentTimeMillis() / 1000L
        val seq = EventJournal.append(
            ctx.applicationContext,
            if (liked) "like" else "unlike",
            trackId,
            meta?.origin ?: "manual",
            meta?.contextId,
            now,
            now,
            positionMs.coerceAtLeast(0L),
            durationMs.coerceAtLeast(0L)
        )
        if (seq >= 0L) WidgetStore.setLiked(ctx, trackId, liked)
        return seq
    }
}
