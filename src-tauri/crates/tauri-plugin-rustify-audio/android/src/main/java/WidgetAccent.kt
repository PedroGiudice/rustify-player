package app.tauri.rustifyaudio

import kotlin.math.atan2
import kotlin.math.cbrt
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/** `--accent` do tema do celular (tokens.css): capa sem cor cai aqui. */
const val WIDGET_THEME_ACCENT: Int = 0xFF997081.toInt()

// Mesma doutrina do acento adaptativo do app (DESIGN.md): a capa decide o
// MATIZ, nunca o brilho. Claridade fixa em OKLCH (L 0,72: >= 4,5:1 sobre o
// #111 do widget em qualquer matiz), croma limitada, capa acromatica = tema.
private const val ACCENT_L = 0.72
private const val CHROMA_MIN = 0.07
private const val CHROMA_MAX = 0.12
private const val ACHROMATIC = 0.02
/** Abaixo disto o pixel nao vota no matiz (cinza, preto, branco). */
private const val VOTE_MIN_CHROMA = 0.04

private fun srgbToLinear(v: Int): Double {
    val s = v / 255.0
    return if (s <= 0.04045) s / 12.92 else ((s + 0.055) / 1.055).pow(2.4)
}

private fun linearToSrgb(v: Double): Int {
    val c = v.coerceIn(0.0, 1.0)
    val s = if (c <= 0.0031308) c * 12.92 else 1.055 * c.pow(1.0 / 2.4) - 0.055
    return (s * 255.0).roundToInt().coerceIn(0, 255)
}

/** sRGB (ARGB int) -> OKLab [L, a, b]. */
private fun toOklab(argb: Int): DoubleArray {
    val r = srgbToLinear((argb shr 16) and 0xFF)
    val g = srgbToLinear((argb shr 8) and 0xFF)
    val b = srgbToLinear(argb and 0xFF)
    val l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    val m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    val s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    return doubleArrayOf(
        0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
        1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
        0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    )
}

private fun oklabInGamut(lab: DoubleArray): DoubleArray {
    val l = (lab[0] + 0.3963377774 * lab[1] + 0.2158037573 * lab[2]).pow(3.0)
    val m = (lab[0] - 0.1055613458 * lab[1] - 0.0638541728 * lab[2]).pow(3.0)
    val s = (lab[0] - 0.0894841775 * lab[1] - 1.2914855480 * lab[2]).pow(3.0)
    return doubleArrayOf(
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    )
}

/**
 * Cor do coracao curtido a partir dos pixels da capa (ARGB). Puro: o
 * [WidgetRenderer] entrega uma amostra pequena do bitmap ja decodificado.
 */
fun widgetAccent(pixels: IntArray): Int {
    var sumA = 0.0
    var sumB = 0.0
    var weight = 0.0
    var voters = 0
    for (p in pixels) {
        val lab = toOklab(p)
        val chroma = sqrt(lab[1] * lab[1] + lab[2] * lab[2])
        if (chroma < VOTE_MIN_CHROMA) continue
        // voto ponderado pela croma: a cor viva da capa pesa mais que o lavado
        sumA += lab[1]
        sumB += lab[2]
        weight += chroma
        voters++
    }
    if (weight <= 0.0) return WIDGET_THEME_ACCENT
    val meanChroma = sqrt(sumA * sumA + sumB * sumB) / pixels.size
    if (meanChroma < ACHROMATIC) return WIDGET_THEME_ACCENT
    val hue = atan2(sumB, sumA)
    // croma media dos pixels que votaram, contida na faixa do acento
    var chroma = (weight / voters * 0.9).coerceIn(CHROMA_MIN, CHROMA_MAX)
    // reduz a croma ate caber no sRGB (azul e roxo estouram primeiro)
    var rgb = oklabInGamut(doubleArrayOf(ACCENT_L, chroma * cos(hue), chroma * sin(hue)))
    var guard = 0
    while (rgb.any { it < -0.0005 || it > 1.0005 } && guard < 20) {
        chroma *= 0.92
        rgb = oklabInGamut(doubleArrayOf(ACCENT_L, chroma * cos(hue), chroma * sin(hue)))
        guard++
    }
    return (0xFF shl 24) or (linearToSrgb(rgb[0]) shl 16) or (linearToSrgb(rgb[1]) shl 8) or linearToSrgb(rgb[2])
}
