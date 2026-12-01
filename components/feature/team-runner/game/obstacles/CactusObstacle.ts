import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Rival pequeño: bloque neutro con franja de acento. */
export class SmallCactus extends Obstacle {
  constructor(x: number, groundY: number) {
    super(x, groundY - 48, 28, 48);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x + 4, y + 6, w - 8, h - 6, 4);
    ctx.fill();
    ctx.fillStyle = PALETTE.rivalEdge;
    drawRoundRect(ctx, x, y + 14, 8, 18, 3);
    ctx.fill();
    drawRoundRect(ctx, x + w - 8, y + 18, 8, 16, 3);
    ctx.fill();
    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 8, y + 12, w - 16, 3);
  }
}

/** Rival grande: mismo bloque, más alto. */
export class LargeCactus extends Obstacle {
  constructor(x: number, groundY: number) {
    super(x, groundY - 72, 36, 72);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 6, y + 4, w - 12, h - 4, 5);
    ctx.fill();
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y + 14, 10, 26, 4);
    ctx.fill();
    drawRoundRect(ctx, x + w - 10, y + 20, 10, 24, 4);
    ctx.fill();
    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 10, y + 10, w - 20, 4);
  }
}
