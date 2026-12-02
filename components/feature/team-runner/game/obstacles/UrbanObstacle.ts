import { Obstacle } from "./Obstacle";
import { drawRoundRect } from "../utils";
import { PALETTE } from "../theme";

/** Carrito volcado: obstáculo de piso (saltar). */
export class CarObstacle extends Obstacle {
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    super(x, groundY - 44, 76, 44);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/cart.png";
  }

  update(speed: number): void {
    super.update(speed);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.ready) {
      ctx.drawImage(this.image, this.x, this.y, this.w, this.h);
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
  private image: HTMLImageElement;
  private ready = false;

  constructor(x: number, groundY: number) {
    super(x, groundY - 70, 49, 70);
    this.image = (typeof Image === "undefined" ? (null as unknown as HTMLImageElement) : new Image());
    if (this.image) this.image.onload = () => {
      this.ready = true;
    };
    if (this.image) this.image.src = "/team-runner/obstacles/banned.png";
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.ready) {
      ctx.drawImage(this.image, this.x, this.y, this.w, this.h);
      return;
    }
    const { x, y, w } = this;
    ctx.fillStyle = PALETTE.rivalAlt;
    drawRoundRect(ctx, x + 2, y, w - 4, 40, 6);
    ctx.fill();
  }
}
