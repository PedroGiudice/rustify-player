package app.tauri.rustifyaudio

import org.json.JSONObject

/**
 * O que o widget da tela inicial mostra, decidido por funcao PURA (sem
 * Android): estado da sessao -> textos e o que cada toque faz. O desenho
 * (RemoteViews) fica no [WidgetRenderer], que so traduz este resultado.
 *
 * Regra que nao pode quebrar: nenhum botao parece vivo sem fazer nada. Com o
 * servico morto nao existe sessao para comandar, entao tocar ABRE O APP e
 * voltar/proxima saem apagados ([WidgetTap.NONE]).
 */
data class WidgetState(
    val trackId: String? = null,
    val title: String = "",
    val artist: String = "",
    val artworkUri: String? = null,
    val playing: Boolean = false,
    val liked: Boolean = false,
    /** Ha um player vivo neste processo (o AudioService esta de pe). */
    val sessionAlive: Boolean = false,
    val hasNext: Boolean = false
)

enum class WidgetTap { TOGGLE_PLAY, PREVIOUS, NEXT, TOGGLE_LIKE, OPEN_APP, NONE }

data class WidgetContent(
    val title: String,
    val subtitle: String,
    /** Glifo do botao principal: pausa (true) ou tocar (false). */
    val showPause: Boolean,
    val playTap: WidgetTap,
    val prevTap: WidgetTap,
    val nextTap: WidgetTap,
    val likeTap: WidgetTap,
    val coverTap: WidgetTap,
    val liked: Boolean
)

const val WIDGET_EMPTY_TITLE = "Rustify"
const val WIDGET_UNTITLED = "Faixa sem título"
const val WIDGET_OPEN_HINT = "Abrir o Rustify"

fun widgetContent(state: WidgetState): WidgetContent {
    if (state.trackId.isNullOrEmpty()) {
        return WidgetContent(
            title = WIDGET_EMPTY_TITLE,
            subtitle = WIDGET_OPEN_HINT,
            showPause = false,
            playTap = WidgetTap.OPEN_APP,
            prevTap = WidgetTap.NONE,
            nextTap = WidgetTap.NONE,
            likeTap = WidgetTap.NONE,
            coverTap = WidgetTap.OPEN_APP,
            liked = false
        )
    }
    val title = state.title.trim().ifEmpty { WIDGET_UNTITLED }
    if (!state.sessionAlive) {
        return WidgetContent(
            title = title,
            subtitle = WIDGET_OPEN_HINT,
            showPause = false,
            playTap = WidgetTap.OPEN_APP,
            prevTap = WidgetTap.NONE,
            nextTap = WidgetTap.NONE,
            // curtir so grava uma linha no journal: nao precisa de sessao
            likeTap = WidgetTap.TOGGLE_LIKE,
            coverTap = WidgetTap.OPEN_APP,
            liked = state.liked
        )
    }
    return WidgetContent(
        title = title,
        subtitle = state.artist.trim(),
        showPause = state.playing,
        playTap = WidgetTap.TOGGLE_PLAY,
        prevTap = WidgetTap.PREVIOUS,
        nextTap = if (state.hasNext) WidgetTap.NEXT else WidgetTap.NONE,
        likeTap = WidgetTap.TOGGLE_LIKE,
        coverTap = WidgetTap.OPEN_APP,
        liked = state.liked
    )
}

// ------------------------------------------------- curtidas feitas no widget

/**
 * Curtida dada pelo widget que a tela do app ainda nao viu. O journal ja tem
 * a linha (e o que vai ao desktop); isto aqui e so para o coracao do app
 * refletir o gesto quando o WebView voltar. `at` em segundos, como o
 * `kv-mobile-likes` do JS.
 */
data class PendingLike(val trackId: String, val liked: Boolean, val at: Long)

/** Acrescenta (ou substitui) o gesto da faixa no JSON guardado. Puro. */
fun pendingLikesPut(raw: String, trackId: String, liked: Boolean, at: Long): String {
    val obj = try {
        if (raw.isBlank()) JSONObject() else JSONObject(raw)
    } catch (e: Exception) {
        JSONObject()
    }
    val entry = JSONObject()
    entry.put("liked", liked)
    entry.put("at", at)
    // chave = track_id como STRING: id u64 do acervo estoura 2^53
    obj.put(trackId, entry)
    return obj.toString()
}

/** Tira as pendentes com `at` ate `upToAt` (as que a tela ja aplicou). Puro. */
fun pendingLikesDrop(raw: String, upToAt: Long): String {
    val keep = JSONObject()
    for (p in pendingLikesParse(raw)) {
        if (p.at <= upToAt) continue
        val entry = JSONObject()
        entry.put("liked", p.liked)
        entry.put("at", p.at)
        keep.put(p.trackId, entry)
    }
    return if (keep.length() == 0) "" else keep.toString()
}

fun pendingLikesParse(raw: String): List<PendingLike> {
    if (raw.isBlank()) return emptyList()
    return try {
        val obj = JSONObject(raw)
        val out = ArrayList<PendingLike>()
        val keys = obj.keys()
        while (keys.hasNext()) {
            val id = keys.next()
            val entry = obj.optJSONObject(id) ?: continue
            out.add(PendingLike(id, entry.optBoolean("liked", false), entry.optLong("at", 0L)))
        }
        out
    } catch (e: Exception) {
        emptyList()
    }
}
