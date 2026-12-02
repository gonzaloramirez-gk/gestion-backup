import { Obstacle } from "./Obstacle";
import { randomInRange } from "../utils";
import { PALETTE } from "../theme";

type BirdHeight = "low" | "mid" | "high";

/** Dron de reparto: obstáculo volador (saltar o pasar por debajo). */
export class BirdObstacle extends Obstacle {
  private frame = 0;
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    const heights: BirdHeight[] = ["low", "mid", "high"];
    const height = heights[Math.floor(randomInRange(0, 3))];
    const yOffset = height === "low" ? groundY - 40 : height === "mid" ? groundY - 90 : groundY - 140;
    super(x, yOffset, 58, 28);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/drone.png";
  }

  update(speed: number): void {
    super.update(speed);
    this.frame++;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    const bob = Math.sin(this.frame * 0.08) * 3;
    if (this.ready) {
      ctx.drawImage(this.image, x, y + bob, w, h);
      return;
    }
    ctx.fillStyle = PALETTE.rivalAlt;
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2 + bob, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}
