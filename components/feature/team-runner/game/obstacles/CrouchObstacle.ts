import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/**
 * Obstáculos de agacharse: cuelgan desde arriba y dejan un hueco abajo.
 * Si el jugador está parado o salta, choca; solo pasa agachado.
 */

const GAP = 62;

export class HangingBarrierObstacle extends Obstacle {
  constructor(x: number, groundY: number) {
    super(x, groundY - 160, 28, 160 - GAP);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y, w, h, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 4, y + 8, w - 8, 4);
    ctx.fillRect(x + 4, y + h - 16, w - 8, 4);
    // Chevron hacia abajo: pista visual de "agachate"
    ctx.strokeStyle = PALETTE.text;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x + 7, y + h - 34);
    ctx.lineTo(x + w / 2, y + h - 26);
    ctx.lineTo(x + w - 7, y + h - 34);
    ctx.stroke();
  }
}

export class LaserGateObstacle extends Obstacle {
  constructor(x: number, groundY: number) {
    super(x, groundY - 150, 14, 150 - GAP);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    ctx.fillStyle = "rgba(248,113,113,0.25)";
    drawRoundRect(ctx, x - 4, y, w + 8, h, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.danger;
    ctx.fillRect(x + 2, y, w - 4, h);
    ctx.fillStyle = "#fecaca";
    ctx.fillRect(x + w / 2 - 1, y + 4, 2, h - 8);
    ctx.fillStyle = PALETTE.danger;
    ctx.beginPath();
    ctx.arc(x + w / 2, y + h - 10, 4, 0, Math.PI * 2);
    ctx.fill();
  }
}
