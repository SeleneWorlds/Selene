import { Container, Graphics } from 'pixi.js';
import type { ClientCamera } from '@/core/ClientCamera';

type ViewportRect = ReturnType<ClientCamera['getViewportRect']>;

// Clip in render coordinates so browser compositing of the WebGL canvas
// (including backdrop filters on overlays) never has to crop the world.
export class CameraLayer extends Container {
  readonly content = new Container();
  private readonly clip = new Graphics();
  private previous: ViewportRect | undefined;

  constructor() {
    super();
    this.addChild(this.content, this.clip);
  }

  updateClip(rect: ViewportRect, screen: { width: number; height: number }): void {
    const { x, y, width, height } = rect;
    if (x === 0 && y === 0 && width === screen.width && height === screen.height) {
      if (this.previous) {
        this.content.mask = null;
        this.clip.clear();
        this.previous = undefined;
      }
      return;
    }
    const last = this.previous;
    if (last && last.x === x && last.y === y && last.width === width && last.height === height) return;
    this.clip.clear().rect(x, y, width, height).fill(0xffffff);
    if (!last) this.content.mask = this.clip;
    this.previous = rect;
  }
}
