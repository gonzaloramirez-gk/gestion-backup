import { SpriteObstacle, type ObstacleSprite } from "./SpriteObstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Carrito volcado: obstáculo de piso (saltar). */
export class CarObstacle extends SpriteObstacle {
  constructor(x: number, groundY: number, sprite: ObstacleSprite = "cart.png") {
    super(x, groundY - 44, 76, 44, sprite);
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y, w, h, 6);
    ctx.fill();
  }
}

/** Cartel de rival: obstáculo de piso (saltar). */
export class RoadSignObstacle extends SpriteObstacle {
  constructor(x: number, groundY: number) {
    super(x, groundY - 70, 49, 70, "banned.png");
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 2, y, w - 4, h, 6);
    ctx.fill();
  }
}
