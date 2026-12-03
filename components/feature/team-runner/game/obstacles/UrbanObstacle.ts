import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { isReady, sharedImage } from "../sprites";
import { PALETTE } from "../theme";

/** Carrito volcado: obstáculo de piso (saltar). */
export class CarObstacle extends Obstacle {
  private image = sharedImage("/team-runner/obstacles/cart.png");

  constructor(x: number, groundY: number) {
    super(x, groundY - 44, 76, 44);
  }

  update(speed: number): void {
    super.update(speed);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (isReady(this.image)) {
      ctx.drawImage(this.image, Math.round(this.x), Math.round(this.y), this.w, this.h);
      return;
    }
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y + 18, w, h - 18, 6);
    ctx.fill();
  }
}

/** Cartel de rival: obstáculo de piso (saltar). */
export class RoadSignObstacle extends Obstacle {
  private image = sharedImage("/team-runner/obstacles/banned.png");

  constructor(x: number, groundY: number) {
    super(x, groundY - 70, 49, 70);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (isReady(this.image)) {
      ctx.drawImage(this.image, Math.round(this.x), Math.round(this.y), this.w, this.h);
      return;
    }
    const { x, y, w } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 2, y, w - 4, 40, 6);
    ctx.fill();
  }
}
