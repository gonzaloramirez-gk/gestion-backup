import { PALETTE } from "./theme";

/** Suelo neutro con línea de progreso animada. Sin decoración kawaii. */
export class Ground {
  private canvas: HTMLCanvasElement;
  private offset = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  get groundY(): number {
    return this.canvas.height - 40;
  }

  update(speed: number): void {
    this.offset = (this.offset + speed) % this.canvas.width;
  }

  draw(ctx: CanvasRenderingContext2D): void {
    const { canvas } = this;
    const gy = this.groundY;

    ctx.fillStyle = PALETTE.ground;
    ctx.fillRect(0, gy, canvas.width, canvas.height - gy);

    ctx.strokeStyle = PALETTE.groundLine;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(canvas.width, gy);
    ctx.stroke();

    ctx.strokeStyle = PALETTE.groundDash;
    ctx.lineWidth = 1;
    ctx.setLineDash([8, 16]);
    ctx.lineDashOffset = -this.offset;
    ctx.beginPath();
    ctx.moveTo(0, gy + 8);
    ctx.lineTo(canvas.width, gy + 8);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  resize(): void {
    // Sin elementos relativos al ancho; se mantiene por compatibilidad con Game.
  }
}
