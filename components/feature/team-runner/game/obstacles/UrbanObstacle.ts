import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Rival terrestre: vehículo neutro con ruedas animadas. */
export class CarObstacle extends Obstacle {
  private wheelFrame = 0;

  constructor(x: number, groundY: number) {
    super(x, groundY - 44, 68, 44);
  }

  update(speed: number): void {
    super.update(speed);
    this.wheelFrame++;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rival;
    drawRoundRect(ctx, x, y + 18, w, h - 18, 6);
    ctx.fill();
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 10, y, w - 20, 28, 8);
    ctx.fill();

    ctx.fillStyle = PALETTE.skyTop;
    drawRoundRect(ctx, x + 14, y + 4, 16, 16, 3);
    ctx.fill();
    drawRoundRect(ctx, x + 34, y + 4, 16, 16, 3);
    ctx.fill();

    const wr = 10;
    const spin = (this.wheelFrame * 0.25) % (Math.PI * 2);
    [x + 14, x + w - 14].forEach((wx) => {
      const wy = y + h - wr;
      ctx.fillStyle = "#111827";
      ctx.beginPath();
      ctx.arc(wx, wy, wr, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = PALETTE.rivalEdge;
      ctx.beginPath();
      ctx.arc(wx, wy, wr * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#111827";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(wx + Math.cos(spin) * wr * 0.5, wy + Math.sin(spin) * wr * 0.5);
      ctx.lineTo(wx - Math.cos(spin) * wr * 0.5, wy - Math.sin(spin) * wr * 0.5);
      ctx.stroke();
    });

    ctx.fillStyle = PALETTE.accent;
    ctx.fillRect(x + 6, y + 26, 10, 4);
    ctx.fillRect(x + w - 16, y + 26, 10, 4);
  }
}

/** Cartel de rival: texto neutro, sin ojos. */
export class RoadSignObstacle extends Obstacle {
  private text: string;

  constructor(x: number, groundY: number) {
    super(x, groundY - 70, 44, 70);
    const signs = ["STOP", "GO", "AVOID", "BLOCK"];
    this.text = signs[Math.floor(Math.random() * signs.length)];
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { x, y, w } = this;
    const cx = x + w / 2;

    ctx.fillStyle = PALETTE.rivalEdge;
    ctx.fillRect(cx - 3, y + 36, 6, 34);

    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 2, y, w - 4, 40, 6);
    ctx.fill();
    ctx.strokeStyle = PALETTE.accent;
    ctx.lineWidth = 2;
    drawRoundRect(ctx, x + 2, y, w - 4, 40, 6);
    ctx.stroke();

    ctx.fillStyle = PALETTE.text;
    ctx.font = "bold 12px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(this.text, cx, y + 20);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }
}
