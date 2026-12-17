/**
 * Dimensiones LÓGICAS del juego (en píxeles CSS). El canvas real puede tener
 * un backing store más grande (devicePixelRatio) para verse nítido, pero toda
 * la simulación y el layout trabajan en estas unidades.
 */
export type Viewport = { width: number; height: number; scaleY?: number };

/** Limitá el supersampling a unos 2 MP, nunca por debajo de un píxel por px CSS. */
export function canvasPixelScale(width: number, height: number, deviceScale: number): number {
  const pixelBudgetScale = Math.sqrt((1920 * 1080) / (width * height));
  return Math.max(1, Math.min(2, deviceScale, pixelBudgetScale));
}
