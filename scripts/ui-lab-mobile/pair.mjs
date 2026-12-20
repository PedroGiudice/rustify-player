/* Duas fotos lado a lado, cada uma na metade do tamanho, com um rótulo em
   cima. Usado pelo capture.mjs (fonte 1 x fonte 1,5) e pelo compare.mjs
   (antes x depois). Um dos lados pode faltar (cena com menos páginas). */

import sharp from "sharp";

const GAP = 24;
const HEAD = 30;

export async function pairImage(left, right, labels, out) {
  const half = async (file) => {
    if (!file) return null;
    const img = sharp(file);
    const meta = await img.metadata();
    const width = Math.round(meta.width / 2);
    return { buf: await img.resize({ width }).png().toBuffer(), width, height: Math.round((meta.height * width) / meta.width) };
  };
  const [a, b] = [await half(left), await half(right)];
  const ref = a ?? b;
  const label = (text) =>
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${ref.width}" height="${HEAD}"><text x="8" y="21" font-family="sans-serif" font-size="16" fill="#d8d8d8">${text}</text></svg>`);
  const layers = [
    { input: label(labels[0]), left: 0, top: 0 },
    { input: label(labels[1]), left: ref.width + GAP, top: 0 },
  ];
  if (a) layers.push({ input: a.buf, left: 0, top: HEAD });
  if (b) layers.push({ input: b.buf, left: ref.width + GAP, top: HEAD });
  const size = { width: ref.width * 2 + GAP, height: Math.max(a?.height ?? 0, b?.height ?? 0) + HEAD };
  await sharp({ create: { ...size, channels: 3, background: "#2a2a2a" } }).composite(layers).png().toFile(out);
}
