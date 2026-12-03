/**
 * Sprites del jugador para Team Runner.
 *
 * Los PNG viven en `public/team-runner/player/` (recortados con `sharp.trim`,
 * fondo transparente). La carrera usa 5 poses; salto y agachado son estados
 * independientes.
 */
export type RunSpriteKey = "run-01" | "run-02" | "run-03" | "run-04" | "run-05";
export type PlayerSpriteKey = RunSpriteKey | "jump" | "crouch";

export const RUN_FRAME_KEYS: readonly RunSpriteKey[] = [
  "run-01",
  "run-02",
  "run-03",
  "run-04",
  "run-05",
];

export const PLAYER_SPRITE_URLS: Record<PlayerSpriteKey, string> = {
  "run-01": "/team-runner/player/run-01.png",
  "run-02": "/team-runner/player/run-02.png",
  "run-03": "/team-runner/player/run-03.png",
  "run-04": "/team-runner/player/run-04.png",
  "run-05": "/team-runner/player/run-05.png",
  jump: "/team-runner/player/jump.png",
  crouch: "/team-runner/player/crouch.png",
};

function load(src: string): HTMLImageElement {
  if (typeof Image === "undefined") return null as unknown as HTMLImageElement;
  const image = new Image();
  image.src = src;
  return image;
}

export type PlayerSprites = Record<PlayerSpriteKey, HTMLImageElement>;

export function loadPlayerSprites(): PlayerSprites {
  return {
    "run-01": load(PLAYER_SPRITE_URLS["run-01"]),
    "run-02": load(PLAYER_SPRITE_URLS["run-02"]),
    "run-03": load(PLAYER_SPRITE_URLS["run-03"]),
    "run-04": load(PLAYER_SPRITE_URLS["run-04"]),
    "run-05": load(PLAYER_SPRITE_URLS["run-05"]),
    jump: load(PLAYER_SPRITE_URLS.jump),
    crouch: load(PLAYER_SPRITE_URLS.crouch),
  };
}

export const BOSS_IMAGE_URLS: string[] = [
  "/team-runner/bosses/boss-01.png",
  "/team-runner/bosses/boss-02.png",
  "/team-runner/bosses/boss-03.png",
  "/team-runner/bosses/boss-04.png",
];

export function loadBossImages(): HTMLImageElement[] {
  if (typeof Image === "undefined") return [];
  return BOSS_IMAGE_URLS.map(load);
}

export function isReady(image: HTMLImageElement): boolean {
  if (!image) return false;
  return image.complete && image.naturalWidth > 0;
}

/**
 * Cache de imágenes compartidas: una sola `HTMLImageElement` por URL para
 * todos los obstáculos de ese tipo. Antes cada obstáculo instanciaba su propia
 * Image y re-seteaba `src` (decode/GC repetido en partidas largas).
 */
const sharedImages = new Map<string, HTMLImageElement>();

export function sharedImage(src: string): HTMLImageElement {
  if (typeof Image === "undefined") return null as unknown as HTMLImageElement;
  const cached = sharedImages.get(src);
  if (cached) return cached;
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  sharedImages.set(src, image);
  return image;
}
