import { SpriteObstacle, type ObstacleSprite } from "./SpriteObstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Paquete pequeño: obstáculo de piso (saltar). */
export class SmallCactus extends SpriteObstacle {
  constructor(x: number, groundY: number) {
    super(x, groundY - 48, 89, 48, "package.png");
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x + 8, y + 12, w - 16, h - 12, 4);
    ctx.fill();
  }
}

/** Pila de paquetes: obstáculo de piso alto (saltar). */
export class LargeCactus extends SpriteObstacle {
  constructor(x: number, groundY: number, sprite: ObstacleSprite = "stack.png") {
    super(x, groundY - 72, 52, 72, sprite);
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 6, y + 4, w - 12, h - 4, 5);
    ctx.fill();
  }
}
