import { Obstacle } from "./Obstacle";
import { isReady, sharedImage } from "../sprites";
import { PALETTE } from "../theme";

type BirdHeight = "low" | "high";

/** Dron de reparto: obstáculo volador (saltar o pasar por debajo). */
export class BirdObstacle extends Obstacle {
  private image = sharedImage("/team-runner/obstacles/drone.png");

  constructor(x: number, groundY: number, height: BirdHeight) {
    const h = 28;
    const gap = height === "low" ? 12 : 62;
    super(x, groundY - gap - h, 58, h);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    if (isReady(this.image)) {
      ctx.drawImage(this.image, Math.round(x), Math.round(y), w, h);
      return;
    }
    ctx.fillStyle = PALETTE.rivalAlt;
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}
