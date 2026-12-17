import { isReady, sharedImage } from "../sprites";
import { HITBOX_SHRINK, type Bounds } from "../utils";
import masks from "./masks.json";
import { Obstacle } from "./Obstacle";

export type ObstacleSprite = keyof typeof masks;

// Máscaras de alfa generadas por scripts/team-runner-masks.mjs. Nunca se lee
// el canvas ni se depende del tiempo de descarga para decidir una colisión.
export abstract class SpriteObstacle extends Obstacle {
  private readonly image: HTMLImageElement;
  private readonly rows: number[];

  constructor(x: number, y: number, w: number, h: number, sprite: ObstacleSprite) {
    super(x, y, w, h);
    this.image = sharedImage(`/team-runner/obstacles/${sprite}`);
    this.rows = masks[sprite];
  }

  hits(player: Bounds, groundTravel = 0): boolean {
    // En piso la altura es constante. Barré también el trayecto entre ticks:
    // a 36 px/tick el pie del dron puede cruzar toda la cabeza sin solaparse.
    if (this.x >= player.x + player.w || this.x + this.w + groundTravel <= player.x) return false;
    if (!super.hits(player, groundTravel)) return false;
    // El mismo margen horizontal de hitsRunner; no descontar altura: en
    // los aéreos solo hay 2 px de diferencia entre parado y pasar por abajo.
    const padding = 2 * HITBOX_SHRINK;
    const left = Math.max(0, Math.floor((player.x + padding - this.x - groundTravel) * 32 / this.w));
    const right = Math.min(32, Math.ceil((player.x + player.w - padding - this.x) * 32 / this.w));
    const columns = (-1 << left) & (-1 >>> (32 - right));
    const top = Math.max(0, Math.floor((player.y - this.y) * 32 / this.h));
    const bottom = Math.min(32, Math.ceil((player.y + player.h - this.y) * 32 / this.h));
    for (let row = top; row < bottom; row++) {
      if (this.rows[row] & columns) return true;
    }
    return false;
  }

  draw(ctx: CanvasRenderingContext2D, ahead = 0): void {
    const x = Math.round(this.x - ahead);
    const y = Math.round(this.y);
    if (isReady(this.image)) {
      ctx.drawImage(this.image, x, y, this.w, this.h);
    } else {
      this.drawFallback(ctx, x, y);
    }
  }

  protected abstract drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void;
}
