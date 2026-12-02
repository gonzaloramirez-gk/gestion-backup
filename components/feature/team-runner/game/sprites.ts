/**
 * Sprites del jugador para Team Runner.
 *
 * Los cuatro PNG viven en `public/team-runner/player/` (recortados con
 * `sharp.trim`, fondo transparente). Son poses sueltas, no una tira: el motor
 * alterna izquierda/derecha para correr y usa salto/agachado como estados.
 */
export type PlayerSpriteKey = "run-left" | "run-right" | "jump" | "crouch";

export const PLAYER_SPRITE_URLS: Record<PlayerSpriteKey, string> = {
  "run-left": "/team-runner/player/run-left.png",
  "run-right": "/team-runner/player/run-right.png",
  jump: "/team-runner/player/jump.png",
  crouch: "/team-runner/player/crouch.png",
};

function load(src: string): HTMLImageElement {
  const image = new Image();
  image.src = src;
  return image;
}

export type PlayerSprites = Record<PlayerSpriteKey, HTMLImageElement>;

export function loadPlayerSprites(): PlayerSprites {
  return {
    "run-left": load(PLAYER_SPRITE_URLS["run-left"]),
    "run-right": load(PLAYER_SPRITE_URLS["run-right"]),
    jump: load(PLAYER_SPRITE_URLS.jump),
    crouch: load(PLAYER_SPRITE_URLS.crouch),
  };
}

export function isReady(image: HTMLImageElement): boolean {
  return image.complete && image.naturalWidth > 0;
}
