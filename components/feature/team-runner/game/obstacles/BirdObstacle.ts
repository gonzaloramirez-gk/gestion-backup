import { SpriteObstacle } from "./SpriteObstacle";
import { PALETTE } from "../theme";

type BirdHeight = "low" | "high";

/** Dron de reparto: obstáculo volador (saltar o pasar por debajo). */
export class BirdObstacle extends SpriteObstacle {
  constructor(x: number, groundY: number, height: BirdHeight) {
    const h = 28;
    const gap = height === "low" ? 12 : 62;
    super(x, groundY - gap - h, 58, h, "drone.png");
  }

  protected drawFallback(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const { w, h } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}
