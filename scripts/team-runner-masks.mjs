import { readdir, writeFile } from "node:fs/promises";
import sharp from "sharp";

// Run from the repo root after replacing a runner obstacle sprite.
// One 32-bit word per row; bit 0 is the leftmost pixel.
const folder = "public/team-runner/obstacles";
const masks = {};
for (const file of (await readdir(folder)).sort()) {
  if (!/\.(webp|png)$/.test(file)) continue;
  const alpha = await sharp(folder + "/" + file)
    .resize(32, 32, { fit: "fill" }).extractChannel("alpha").raw().toBuffer();
  masks[file] = Array.from({ length: 32 }, (_, y) => {
    let bits = 0;
    for (let x = 0; x < 32; x++) {
      if (alpha[y * 32 + x] >= 128) bits |= 1 << x;
    }
    return bits >>> 0;
  });
}
await writeFile("components/feature/team-runner/game/obstacles/masks.json",
  "{\n" + Object.entries(masks).map(([name, rows]) =>
    "  " + JSON.stringify(name) + ": " + JSON.stringify(rows)).join(",\n") + "\n}\n");
