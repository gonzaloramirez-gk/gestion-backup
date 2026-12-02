import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Paquete pequeño: obstáculo de piso (saltar). */
export class SmallCactus extends Obstacle {
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    super(x, groundY - 48, 89, 48);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/package.png";
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.ready) {
      ctx.drawImage(this.image, this.x, this.y, this.w, this.h);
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
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    super(x, groundY - 72, 52, 72);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/stack.png";
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.ready) {
      ctx.drawImage(this.image, this.x, this.y, this.w, this.h);
      return;
    }
    const { x, y, w, h } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 6, y + 4, w - 12, h - 4, 5);
    ctx.fill();
  }
}
