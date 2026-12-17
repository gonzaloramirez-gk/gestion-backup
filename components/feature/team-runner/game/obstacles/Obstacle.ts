import { hitsRunner } from "../lane";
import type { Bounds } from "../utils";

export abstract class Obstacle {
  x: number;
  y: number;
  w: number;
  h: number;
  active = true;

  constructor(x: number, y: number, w: number, h: number) {
    this.x = x;
    this.y = y;
    this.w = w;
    this.h = h;
  }

  getBounds(): Bounds {
    return { x: this.x, y: this.y, w: this.w, h: this.h };
  }

  update(speed: number): void {
    this.x -= speed;
    if (this.x + this.w < -50) this.active = false;
  }

  hits(player: Bounds, groundTravel = 0): boolean {
    return hitsRunner(player, groundTravel ? { ...this.getBounds(), w: this.w + groundTravel } : this);
  }

  abstract draw(ctx: CanvasRenderingContext2D, ahead?: number): void;
}
