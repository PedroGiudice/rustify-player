package app.tauri.rustifyaudio

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.os.Build
import android.util.Log
import android.util.SizeF
import android.view.View
import android.widget.RemoteViews
import java.util.concurrent.Executors

/**
 * Traduz um [WidgetState] em RemoteViews e entrega ao launcher. Roda numa
 * thread propria e em fila (a capa e decodificada aqui, fora da main). Sem
 * widget na tela inicial, nao faz nada alem de uma consulta ao
 * AppWidgetManager.
 */
object WidgetRenderer {
    private const val TAG = "RustifyWidget"

    /** Lado do bitmap da capa: 118 dp de layout x 0,8333 (reducao do One UI)
     *  x 2,625 = 258 px na tela do S24. 256 px = 262 KB por atualizacao,
     *  longe do teto de 1 MB do Binder. */
    private const val COVER_PX = 256
    /** 12 dp de raio sobre 118 dp de lado, na escala do bitmap. */
    private const val COVER_RADIUS = COVER_PX * 12f / 118f
    private const val INK_QUIET = 0xFFB8B8B8.toInt()
    private const val ALPHA_OFF = 77

    private val exec = Executors.newSingleThreadExecutor { r ->
        Thread(r, "rustify-widget").apply { isDaemon = true }
    }

    // So a thread do executor toca nestes campos.
    private var last: WidgetState? = null
    private var coverKey: String? = null
    private var coverBitmap: Bitmap? = null
    private var coverAccent: Int = WIDGET_THEME_ACCENT

    fun submit(ctx: Context, state: WidgetState, force: Boolean = false) {
        val app = ctx.applicationContext
        exec.execute {
            try {
                render(app, state, force)
            } catch (t: Throwable) {
                // Throwable: um OutOfMemoryError na capa derrubaria o
                // processo, e com ele o som.
                Log.e(TAG, "falha desenhando o widget", t)
            }
        }
    }

    private fun render(ctx: Context, state: WidgetState, force: Boolean) {
        val manager = AppWidgetManager.getInstance(ctx) ?: return
        val ids = manager.getAppWidgetIds(ComponentName(ctx, RustifyWidgetProvider::class.java))
        if (ids.isEmpty()) {
            last = null
            return
        }
        if (!force && state == last) return
        last = state

        val content = widgetContent(state)
        loadCover(state.artworkUri)
        val large = build(ctx, R.layout.rustify_widget_large, content)
        val small = build(ctx, R.layout.rustify_widget_small, content)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // O launcher escolhe pelo tamanho real: 1 linha = estreito.
            val views = RemoteViews(
                mapOf(
                    SizeF(180f, 40f) to small,
                    // 4x1 medido no S24: ate 103 dp; 4x2: 194 a 233 dp
                    SizeF(180f, 130f) to large
                )
            )
            manager.updateAppWidget(ids, views)
        } else {
            for (id in ids) {
                val h = manager.getAppWidgetOptions(id)
                    .getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0)
                manager.updateAppWidget(id, if (h in 1..129) small else large)
            }
        }
    }

    private fun build(ctx: Context, layout: Int, c: WidgetContent): RemoteViews {
        val v = RemoteViews(ctx.packageName, layout)
        v.setTextViewText(R.id.rustify_widget_title, c.title)
        v.setTextViewText(R.id.rustify_widget_subtitle, c.subtitle)
        v.setViewVisibility(
            R.id.rustify_widget_subtitle,
            if (c.subtitle.isEmpty()) View.GONE else View.VISIBLE
        )

        val cover = coverBitmap
        if (cover != null) {
            v.setImageViewBitmap(R.id.rustify_widget_cover, cover)
        } else {
            v.setImageViewResource(R.id.rustify_widget_cover, R.drawable.rustify_widget_cover_empty)
        }
        bind(ctx, v, R.id.rustify_widget_cover, c.coverTap, "Abrir o Rustify")
        bind(ctx, v, R.id.rustify_widget_info, c.coverTap, null)

        v.setImageViewResource(
            R.id.rustify_widget_play,
            if (c.showPause) R.drawable.rustify_widget_ic_pause else R.drawable.rustify_widget_ic_play
        )
        bind(
            ctx, v, R.id.rustify_widget_play, c.playTap,
            when {
                c.playTap == WidgetTap.OPEN_APP -> "Abrir o Rustify"
                c.showPause -> "Pausar"
                else -> "Tocar"
            }
        )
        bind(ctx, v, R.id.rustify_widget_next, c.nextTap, "Próxima faixa")

        if (layout == R.layout.rustify_widget_large) {
            bind(ctx, v, R.id.rustify_widget_prev, c.prevTap, "Faixa anterior")
            v.setImageViewResource(
                R.id.rustify_widget_like,
                if (c.liked) R.drawable.rustify_widget_ic_heart_filled else R.drawable.rustify_widget_ic_heart
            )
            // um acento so: o coracao curtido, no matiz da capa
            v.setInt(
                R.id.rustify_widget_like, "setColorFilter",
                if (c.liked) coverAccent else INK_QUIET
            )
            bind(
                ctx, v, R.id.rustify_widget_like, c.likeTap,
                if (c.liked) "Remover curtida" else "Curtir"
            )
        }
        return v
    }

    /**
     * Sempre regrava o toque e o estado do botao: o launcher REAPLICA o
     * RemoteViews sobre as views que ja existem, entao um clique nao
     * redefinido ficaria com o destino do desenho anterior.
     */
    private fun bind(ctx: Context, v: RemoteViews, id: Int, tap: WidgetTap, label: String?) {
        val enabled = tap != WidgetTap.NONE
        v.setBoolean(id, "setEnabled", enabled)
        if (id != R.id.rustify_widget_info && id != R.id.rustify_widget_cover) {
            v.setInt(id, "setImageAlpha", if (enabled) 255 else ALPHA_OFF)
        }
        if (label != null) v.setContentDescription(id, label)
        v.setOnClickPendingIntent(id, intentFor(ctx, tap))
    }

    private fun intentFor(ctx: Context, tap: WidgetTap): PendingIntent {
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        if (tap == WidgetTap.OPEN_APP) {
            return PendingIntent.getActivity(ctx, 100, openAppIntent(ctx), flags)
        }
        val intent = Intent(ctx, WidgetActionReceiver::class.java)
            .setAction(WidgetActionReceiver.ACTION_PREFIX + tap.name)
        return PendingIntent.getBroadcast(ctx, tap.ordinal, intent, flags)
    }

    /**
     * Abre o app NO Tocando agora. Acao propria (nao o MAIN/LAUNCHER): com a
     * Activity singleTask ja aberta, o intent de launcher so traz a tarefa
     * para a frente e nao chega ao `onNewIntent` do plugin.
     */
    fun openAppIntent(ctx: Context): Intent {
        val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
        val intent = Intent(WidgetInbox.ACTION_OPEN_NOW_PLAYING)
        launch?.component?.let { intent.component = it }
        intent.setPackage(ctx.packageName)
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return intent
    }

    // ------------------------------------------------------------------ capa

    private fun loadCover(artworkUri: String?) {
        if (artworkUri == coverKey) return
        coverKey = artworkUri
        coverBitmap = null
        coverAccent = WIDGET_THEME_ACCENT
        // removePrefix e nao Uri.parse().path: o JS monta "file://" + caminho
        // sem codificar, e uma pasta com `#` ou `%` sairia cortada.
        val path = artworkUri?.removePrefix("file://")?.takeIf { it.isNotEmpty() } ?: return
        try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(path, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return
            var sample = 1
            while (minOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= COVER_PX) sample *= 2
            val raw = BitmapFactory.decodeFile(
                path, BitmapFactory.Options().apply { inSampleSize = sample }
            ) ?: return
            coverBitmap = roundedSquare(raw)
            val tiny = Bitmap.createScaledBitmap(raw, 16, 16, true)
            val pixels = IntArray(256)
            tiny.getPixels(pixels, 0, 16, 0, 0, 16, 16)
            coverAccent = widgetAccent(pixels)
            if (tiny !== raw) tiny.recycle()
            raw.recycle()
        } catch (t: Throwable) {
            Log.w(TAG, "capa ilegivel: $path", t)
            coverBitmap = null
        }
    }

    /** Corte central quadrado, cantos redondos e contorno fino (capa escura
     *  nao some no fundo). O RemoteViews nao tem recorte confiavel em XML. */
    private fun roundedSquare(src: Bitmap): Bitmap {
        val out = Bitmap.createBitmap(COVER_PX, COVER_PX, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val side = minOf(src.width, src.height).toFloat()
        val scale = COVER_PX / side
        val matrix = Matrix().apply {
            setTranslate(-(src.width - side) / 2f, -(src.height - side) / 2f)
            postScale(scale, scale)
        }
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        paint.shader = BitmapShader(src, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
            setLocalMatrix(matrix)
        }
        val rect = RectF(0f, 0f, COVER_PX.toFloat(), COVER_PX.toFloat())
        canvas.drawRoundRect(rect, COVER_RADIUS, COVER_RADIUS, paint)
        val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 2f
            color = 0x14FFFFFF
        }
        rect.inset(1f, 1f)
        canvas.drawRoundRect(rect, COVER_RADIUS, COVER_RADIUS, stroke)
        return out
    }
}
