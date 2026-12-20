package app.tauri.rustifyaudio

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi

/**
 * Liga o widget ao player. O [AudioService] chama [attach] ao criar o player
 * e [detach] antes de solta-lo; daqui pra frente o widget anda so por EVENTO
 * do player (troca de faixa, tocar/pausar, fila) e por curtida. Nao ha
 * temporizador, alarme nem trabalho proprio com a tela apagada.
 *
 * Service, plugin, provider e receiver rodam no MESMO processo: com o servico
 * de pe, os botoes do widget falam direto com o player; sem ele, [player] e
 * null e o widget cai no estado "app fechado".
 */
@UnstableApi
object WidgetBridge {
    @Volatile
    private var player: Player? = null
    private var listener: Player.Listener? = null
    private var lastSaved: WidgetState? = null
    private val main = Handler(Looper.getMainLooper())

    fun attach(ctx: Context, exo: Player) {
        val app = ctx.applicationContext
        val l = object : Player.Listener {
            override fun onEvents(p: Player, events: Player.Events) {
                if (events.containsAny(
                        Player.EVENT_MEDIA_ITEM_TRANSITION,
                        Player.EVENT_PLAY_WHEN_READY_CHANGED,
                        Player.EVENT_PLAYBACK_STATE_CHANGED,
                        Player.EVENT_MEDIA_METADATA_CHANGED,
                        Player.EVENT_TIMELINE_CHANGED
                    )
                ) {
                    refresh(app)
                }
            }
        }
        exo.addListener(l)
        listener = l
        player = exo
        refresh(app)
    }

    /** Chamar ANTES de soltar o player: grava a ultima faixa e apaga o transporte. */
    fun detach(ctx: Context) {
        val p = player
        if (p != null) {
            persist(ctx, stateOf(ctx, p))
            listener?.let { p.removeListener(it) }
        }
        listener = null
        player = null
        refresh(ctx)
    }

    /** Redesenha o widget com o estado de agora. Qualquer thread. */
    fun refresh(ctx: Context, force: Boolean = false) {
        val app = ctx.applicationContext
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { refresh(app, force) }
            return
        }
        val p = player
        val state = if (p != null) stateOf(app, p) else WidgetStore.loadLast(app)
        if (p != null) persist(app, state)
        WidgetRenderer.submit(app, state, force)
    }

    private fun persist(ctx: Context, state: WidgetState) {
        if (state.trackId == null) return
        val key = state.copy(playing = false, liked = false, sessionAlive = false, hasNext = false)
        if (key == lastSaved) return
        lastSaved = key
        WidgetStore.saveLast(ctx, state)
    }

    private fun stateOf(ctx: Context, p: Player): WidgetState {
        val item = p.currentMediaItem
        val id = item?.mediaId?.takeIf { it.isNotEmpty() }
            // fila vazia com o servico de pe: segue mostrando a ultima faixa
            ?: return WidgetStore.loadLast(ctx)
        val meta = item.mediaMetadata
        val active = p.playbackState == Player.STATE_READY || p.playbackState == Player.STATE_BUFFERING
        return WidgetState(
            trackId = id,
            title = meta.title?.toString() ?: "",
            artist = meta.artist?.toString() ?: "",
            artworkUri = meta.artworkUri?.toString(),
            // playWhenReady e nao isPlaying: isPlaying pisca a cada buffer
            playing = p.playWhenReady && active,
            liked = WidgetStore.isLiked(ctx, id),
            sessionAlive = true,
            hasNext = p.hasNextMediaItem()
        )
    }

    /**
     * Executa o toque de um botao. Main thread (onReceive). Devolve false
     * quando o toque pedia sessao e ela nao existe mais (processo recriado so
     * para entregar o broadcast): o chamador redesenha e abre o app.
     */
    fun perform(ctx: Context, tap: WidgetTap): Boolean {
        val app = ctx.applicationContext
        val p = player
        when (tap) {
            WidgetTap.TOGGLE_PLAY -> {
                p ?: return false
                val active = p.playbackState == Player.STATE_READY ||
                    p.playbackState == Player.STATE_BUFFERING
                if (p.playWhenReady && active) {
                    p.pause()
                } else {
                    if (p.playbackState == Player.STATE_IDLE) p.prepare()
                    // fim da fila: tocar recomeca a faixa corrente
                    if (p.playbackState == Player.STATE_ENDED) p.seekTo(0L)
                    p.play()
                }
            }
            WidgetTap.NEXT -> {
                p ?: return false
                if (p.hasNextMediaItem()) p.seekToNextMediaItem()
            }
            WidgetTap.PREVIOUS -> {
                p ?: return false
                // mesma regra do comando `previous` do plugin
                if (p.hasPreviousMediaItem()) p.seekToPreviousMediaItem() else p.seekTo(0L)
            }
            WidgetTap.TOGGLE_LIKE -> {
                val current = p?.currentMediaItem?.mediaId?.takeIf { it.isNotEmpty() }
                val id = current ?: WidgetStore.loadLast(app).trackId ?: return true
                val liked = !WidgetStore.isLiked(app, id)
                val pos = if (current != null) p!!.currentPosition else 0L
                val dur = if (current != null && p!!.duration != C.TIME_UNSET) {
                    p.duration
                } else {
                    QueueMeta.durationFor(id)
                }
                if (Likes.record(app, id, liked, pos, dur) >= 0L) {
                    WidgetStore.addPending(app, id, liked, System.currentTimeMillis() / 1000L)
                }
                refresh(app)
            }
            WidgetTap.OPEN_APP, WidgetTap.NONE -> Unit
        }
        return true
    }
}

/**
 * Recados do widget para a tela do app. O JS puxa (`widget_take_pending`) ao
 * abrir e ao voltar a ficar visivel; nada e empurrado para um WebView que
 * pode estar congelado.
 */
object WidgetInbox {
    const val ACTION_OPEN_NOW_PLAYING = "app.tauri.rustifyaudio.widget.OPEN_NOW_PLAYING"

    @Volatile
    var openNowPlaying: Boolean = false
}
