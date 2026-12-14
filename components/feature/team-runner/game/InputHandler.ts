export class InputHandler {
  private onAction: () => void;
  private onCrouchChange?: (crouching: boolean) => void;

  constructor(onAction: () => void, onCrouchChange?: (crouching: boolean) => void) {
    this.onAction = onAction;
    this.onCrouchChange = onCrouchChange;
    this.handleKeyDown = this.handleKeyDown.bind(this);
    this.handleKeyUp = this.handleKeyUp.bind(this);
    this.handleTouch = this.handleTouch.bind(this);
    document.addEventListener("keydown", this.handleKeyDown);
    document.addEventListener("keyup", this.handleKeyUp);
    document.addEventListener("touchstart", this.handleTouch, { passive: false });
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.code === "Space" || e.code === "ArrowUp" || e.code === "KeyW") {
      e.preventDefault();
      if (!e.repeat) this.onAction();
      return;
    }
    if (e.code === "ArrowDown" || e.code === "KeyS") {
      e.preventDefault();
      this.onCrouchChange?.(true);
    }
  }

  private handleKeyUp(e: KeyboardEvent): void {
    if (e.code === "ArrowDown" || e.code === "KeyS") {
      this.onCrouchChange?.(false);
    }
  }

  private handleTouch(e: TouchEvent): void {
    e.preventDefault();
    this.onAction();
  }

  destroy(): void {
    document.removeEventListener("keydown", this.handleKeyDown);
    document.removeEventListener("keyup", this.handleKeyUp);
    document.removeEventListener("touchstart", this.handleTouch);
  }
}
