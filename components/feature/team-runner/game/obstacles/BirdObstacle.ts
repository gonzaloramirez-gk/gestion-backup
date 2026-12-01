import { Obstacle } from "./Obstacle";
import { randomInRange } from "../utils";
import { PALETTE } from "../theme";

type BirdHeight = "low" | "mid" | "high";

/** Rival volador: dron abstracto, sin cara. Mantiene el flap animado. */
export class BirdObstacle extends Obstacle {
  private frame = 0;
  private wingUp = true;

  constructor(x: number, groundY: number) {
    const heights: BirdHeight[] = ["low", "mid", "high"];
    const height = heights[Math.floor(randomInRange(0, 3))];
    const yOffset = height === "low" ? groundY - 40 : height === "mid" ? groundY - 90 : groundY - 140;
    super(x, yOffset, 52, 28);
  }

  update(speed: number): void {
    super.update(speed);
    this.frame++;
    if (this.frame % 12 === 0) this.wingUp = !this.wingUp;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w } = this;
    const cx = x + w / 2;
    const cy = y + 14;

    ctx.fillStyle = PALETTE.rivalAlt;
    const wingY = this.wingUp ? cy - 12 : cy + 10;
    ctx.beginPath();
    ctx.moveTo(cx - 4, cy);
    ctx.quadraticCurveTo(cx - 18, wingY, cx - 26, wingY + 6);
    ctx.quadraticCurveTo(cx - 16, cy + 2, cx - 4, cy + 3);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(cx + 4, cy);
    ctx.quadraticCurveTo(cx + 18, wingY, cx + 26, wingY + 6);
    ctx.quadraticCurveTo(cx + 16, cy + 2, cx + 4, cy + 3);
    ctx.fill();

    ctx.fillStyle = PALETTE.rival;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 2, 14, 10, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx + 12, cy - 2, 8, 0, Math.PI * 2);
    ctx.fill();

    // Baliza de acento (sin ojos)
    ctx.fillStyle = PALETTE.accent;
    ctx.beginPath();
    ctx.arc(cx + 14, cy - 4, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}
