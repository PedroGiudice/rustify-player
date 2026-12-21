package app.tauri.rustifyaudio

import android.content.Context
import android.content.SharedPreferences

/**
 * O que o widget precisa lembrar com o app fechado: a ultima faixa (para
 * mostrar com o servico morto), o conjunto de faixas curtidas (a verdade do
 * coracao vive no JS; ele empurra o conjunto para ca) e os gestos de curtir
 * feitos no widget que a tela do app ainda nao viu.
 */
object WidgetStore {
    private const val PREFS = "rustify_widget"
    private const val K_ID = "last_track_id"
    private const val K_TITLE = "last_title"
    private const val K_ARTIST = "last_artist"
    private const val K_ART = "last_artwork"
    private const val K_LIKED = "liked_ids"
    private const val K_PENDING = "pending_likes"

    private val lock = Any()

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun saveLast(ctx: Context, state: WidgetState) {
        prefs(ctx).edit()
            .putString(K_ID, state.trackId)
            .putString(K_TITLE, state.title)
            .putString(K_ARTIST, state.artist)
            .putString(K_ART, state.artworkUri)
            .apply()
    }

    /** Ultima faixa conhecida, como o widget a mostra sem sessao viva. */
    fun loadLast(ctx: Context): WidgetState {
        val p = prefs(ctx)
        val id = p.getString(K_ID, null)?.takeIf { it.isNotEmpty() } ?: return WidgetState()
        return WidgetState(
            trackId = id,
            title = p.getString(K_TITLE, "") ?: "",
            artist = p.getString(K_ARTIST, "") ?: "",
            artworkUri = p.getString(K_ART, null),
            playing = false,
            liked = isLiked(ctx, id),
            sessionAlive = false,
            hasNext = false
        )
    }

    fun isLiked(ctx: Context, trackId: String): Boolean =
        prefs(ctx).getStringSet(K_LIKED, emptySet())?.contains(trackId) == true

    fun setLiked(ctx: Context, trackId: String, liked: Boolean) {
        synchronized(lock) {
            // copia: o Set devolvido pelo SharedPreferences nao pode ser mutado
            val next = HashSet(prefs(ctx).getStringSet(K_LIKED, emptySet()) ?: emptySet())
            if (liked) next.add(trackId) else next.remove(trackId)
            prefs(ctx).edit().putStringSet(K_LIKED, next).apply()
        }
    }

    /**
     * O JS manda o conjunto inteiro (manifest + gestos locais ja resolvidos).
     * Gesto do widget ainda nao confirmado pela tela vence o conjunto dela.
     */
    fun replaceLiked(ctx: Context, ids: Collection<String>) {
        synchronized(lock) {
            val next = HashSet(ids)
            for (p in pendingLikesParse(prefs(ctx).getString(K_PENDING, "") ?: "")) {
                if (p.liked) next.add(p.trackId) else next.remove(p.trackId)
            }
            prefs(ctx).edit().putStringSet(K_LIKED, next).apply()
        }
    }

    fun addPending(ctx: Context, trackId: String, liked: Boolean, at: Long) {
        synchronized(lock) {
            val raw = prefs(ctx).getString(K_PENDING, "") ?: ""
            // commit: o processo pode morrer logo depois do toque no widget
            prefs(ctx).edit().putString(K_PENDING, pendingLikesPut(raw, trackId, liked, at)).commit()
        }
    }

    fun pending(ctx: Context): List<PendingLike> =
        pendingLikesParse(prefs(ctx).getString(K_PENDING, "") ?: "")

    /** A tela confirmou o que viu: esquece as pendentes ate `upToAt`. */
    fun ackPending(ctx: Context, upToAt: Long) {
        if (upToAt <= 0L) return
        synchronized(lock) {
            val raw = prefs(ctx).getString(K_PENDING, "") ?: ""
            if (raw.isEmpty()) return
            prefs(ctx).edit().putString(K_PENDING, pendingLikesDrop(raw, upToAt)).commit()
        }
    }
}
