import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { isReady, sharedImage } from "../sprites";
import { PALETTE } from "../theme";

/** Paquete pequeño: obstáculo de piso (saltar). */
export class SmallCactus extends Obstacle {
  private image = sharedImage("/team-runner/obstacles/package.png");

  constructor(x: number, groundY: number) {
    super(x, groundY - 48, 89, 48);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (isReady(this.image)) {
      ctx.drawImage(this.image, Math.round(this.x), Math.round(this.y), this.w, this.h);
      return;
    }
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x + 8, y + 12, w - 16, h - 12, 4);
    ctx.fill();
  }
}

/** Pila de paquetes: obstáculo de piso alto (saltar). */
export class LargeCactus extends Obstacle {
  constructor(x: number, groundY: number, private readonly image = sharedImage("/team-runner/obstacles/stack.png")) {
    super(x, groundY - 72, 52, 72);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (isReady(this.image)) {
      ctx.drawImage(this.image, Math.round(this.x), Math.round(this.y), this.w, this.h);
      return;
    }
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 6, y + 4, w - 12, h - 4, 5);
    ctx.fill();
  }
}
