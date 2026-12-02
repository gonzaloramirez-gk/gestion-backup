import { Obstacle } from "./Obstacle";
import { PALETTE } from "../theme";

type BirdHeight = "low" | "high";

/** Dron de reparto: obstáculo volador (saltar o pasar por debajo). */
export class BirdObstacle extends Obstacle {
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number, height: BirdHeight) {
    const h = 28;
    const gap = height === "low" ? 12 : 62;
    super(x, groundY - gap - h, 58, h);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/drone.png";
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    if (this.ready) {
      ctx.drawImage(this.image, x, y, w, h);
      return;
    }
    ctx.fillStyle = PALETTE.rivalAlt;
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}
