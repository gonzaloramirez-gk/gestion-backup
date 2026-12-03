/**
 * Dimensiones LÓGICAS del juego (en píxeles CSS). El canvas real puede tener
 * un backing store más grande (devicePixelRatio) para verse nítido, pero toda
 * la simulación y el layout trabajan en estas unidades.
 */
export type Viewport = { width: number; height: number };
