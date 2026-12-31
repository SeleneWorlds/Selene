import type { TimelinePlaybackOptions } from '@/api/TimelinesApi';
import { Application, Container } from 'pixi.js';
import type { ClientEntitySnapshot } from '@/api/EntitiesApi';
import type { DebugState, RendererDebugOptions } from '@/core/DebugState';
import type { ClientAssetManifest } from '@/core/services/ClientAssetManifest';
import type { ClientRegistrySnapshots } from '@/data/ClientRegistryLoader';
import type { ClientCamera } from '@/core/ClientCamera';
import type { GameRenderer } from '@/core/GameRenderer';
import { InteriorFadeController, isInsideInterior } from '@/renderer/InteriorFadeController';
import { PixiTileGrid } from '@/renderer/PixiTileGrid';
import { CameraLayer } from './CameraLayer';
import { PixiScene } from '@/renderer/PixiScene';
import { RenderPipeline } from '@/renderer/RenderPipeline';
import { PixiViewport, RENDER_RESOLUTION } from '@/renderer/PixiViewport';
import { ContentTextureLoader } from '@/renderer/entities/ContentTextureLoader';
import { EntityVisualResolver } from '@/renderer/entities/EntityVisualResolver';
import { PixiEntityLayer } from '@/renderer/entities/PixiEntityLayer';
import { PixiTilemapLayer } from '@/renderer/tiles/PixiTilemapLayer';
import type { ClientMapTile } from '@/core/ClientMap';
import { TileVisualResolver } from '@/renderer/tiles/TileVisualResolver';
import type { Coordinate, GamePacket } from '@/networking/GameProtocol';
import type { NameIdMappings } from '@/networking/NameIdMappings';
import type { ClientGrid } from '@/core/ClientGrid';
import { projectCoordinate as projectWorldCoordinate } from '@/core/WorldProjection';
import { LightingEnvironment } from './LightingEnvironment';
import type { LightColor, TileLight } from '@/api/EnvironmentApi';
import { WorldLoadGate } from './WorldLoadGate';
import { TimelinePlayer } from '@/renderer/timeline/TimelinePlayer';

export interface PixiGameRendererOptions {
  host: HTMLElement;
  uiHost: HTMLElement;
  camera: ClientCamera;
  debugState: DebugState;
  registries: ClientRegistrySnapshots;
  assetManifest: ClientAssetManifest;
  serverApiUrl: string;
  authToken: string;
  nameIdMappings: NameIdMappings;
  grid: ClientGrid;
}

export class PixiGameRenderer implements GameRenderer {
  private readonly app = new Application();
  private readonly debugState: DebugState;
  private readonly host: HTMLElement;
  private readonly camera: ClientCamera;
  private readonly textureLoader: ContentTextureLoader;
  private readonly tilemapLayer: PixiTilemapLayer;
  private readonly entityLayer: PixiEntityLayer;
  private readonly scene: PixiScene;
  private readonly tileGrid: PixiTileGrid;
  private readonly viewport: PixiViewport;
  private readonly pipeline: RenderPipeline;
  private readonly lighting = new LightingEnvironment();
  private readonly timelinePlayer: TimelinePlayer;
  private readonly cameraLayer = new CameraLayer();
  private readonly screenEffects = new Container();
  private readonly worldLoadGate = new WorldLoadGate();
  private readonly loadingCover = document.createElement('div');

  private rendererOptions: RendererDebugOptions;

  constructor(options: PixiGameRendererOptions) {
    this.host = options.host;
    this.camera = options.camera;
    this.debugState = options.debugState;
    this.rendererOptions = { ...options.debugState.snapshot.value.rendererOptions };
    this.textureLoader = new ContentTextureLoader(
      options.assetManifest,
      options.serverApiUrl,
      options.authToken,
    );
    this.scene = new PixiScene(this.camera);
    this.tilemapLayer = new PixiTilemapLayer(
      new TileVisualResolver(options.registries, options.nameIdMappings),
      this.textureLoader,
      this.scene.depthSortedContainer,
      this.lighting,
    );
    this.tileGrid = new PixiTileGrid(
      this.scene.depthSortedContainer, coordinate => this.tilemapLayer.getGroundRenderOrder(coordinate),
    );
    this.timelinePlayer = new TimelinePlayer(
      options.registries,
      this.textureLoader,
      this.scene.depthSortedContainer,
      this.screenEffects,
      coordinate => this.tilemapLayer.getSurface(coordinate),
      () => this.camera.getViewportRect(),
      () => isInsideInterior(this.tilemapLayer, this.scene.getFocus(this.entityLayer).coordinate),
    );
    this.entityLayer = new PixiEntityLayer(
      new EntityVisualResolver(options.registries, options.nameIdMappings),
      this.textureLoader,
      options.grid,
      this.scene.depthSortedContainer,
      coordinate => this.tilemapLayer.getSurface(coordinate),
      this.lighting,
    );
    this.viewport = new PixiViewport(
      this.app, options.host, options.uiHost, this.camera, this.debugState, () => this.drawCameraScene(),
    );
    this.pipeline = new RenderPipeline(
      this.app, this.debugState, this.scene, this.entityLayer, this.tilemapLayer,
      new InteriorFadeController(this.tilemapLayer, this.entityLayer),
      this.lighting,
      this.tileGrid, () => this.updateLoadingCover(),
    );
  }

  async initialize(): Promise<void> {
    this.debugState.update({ rendererStatus: 'initializing' });

    await this.app.init({
      antialias: false,
      autoDensity: true,
      backgroundAlpha: 0,
      resolution: RENDER_RESOLUTION,
      culler: {
        updateTransform: false,
      },
    });
    this.app.ticker.stop();
    this.host.appendChild(this.app.canvas);
    this.cameraLayer.content.addChild(this.scene.container, this.screenEffects);
    this.app.stage.addChild(this.cameraLayer);
    this.loadingCover.className = 'world-loading-cover';
    this.loadingCover.setAttribute('aria-hidden', 'true');
    this.host.appendChild(this.loadingCover);
    this.updateLoadingCover();
    this.viewport.initialize();
    this.debugState.update({ rendererStatus: 'ready' });
  }

  private updateLoadingCover(): void {
    const hidden = this.worldLoadGate.update(this.tilemapLayer.hasPendingIncomingWork());
    this.loadingCover.hidden = !hidden;
  }

  setTimelineSoundPlayer(player: (sound: string, volume: number, pitch: number) => void): void {
    this.timelinePlayer.setSoundPlayer(player);
  }

  playTimelineAt(
    coordinate: Coordinate,
    timeline: string,
    parameters: Readonly<Record<string, unknown>> = {},
    options: TimelinePlaybackOptions = {},
  ): void {
    this.timelinePlayer.play({
      type: 'playTimeline',
      instanceId: options.instanceId ?? crypto.randomUUID(),
      timeline,
      parameters: { ...parameters, position: coordinate },
      tags: [],
      transition: options.transition ?? 0,
    });
  }

  setTileOcclusionEnabled(enabled: boolean): void { this.pipeline.setTileOcclusionEnabled(enabled); }

  update(deltaMs: number, elapsedMs: number): void {
    this.timelinePlayer.update(deltaMs, this.rendererOptions.particles);
    this.pipeline.update(deltaMs, this.rendererOptions, elapsedMs);
  }

  setDebugOption(option: keyof RendererDebugOptions, enabled: boolean): void {
    this.rendererOptions = { ...this.rendererOptions, [option]: enabled };
    if (option === 'culling') {
      this.tilemapLayer.setCullingEnabled(enabled);
    }
    if (option === 'lighting') {
      this.tilemapLayer.setLightingEnabled(enabled);
      this.entityLayer.setLightingEnabled(enabled);
    }
    this.debugState.update({ rendererOptions: this.rendererOptions });
  }

  handlePacket(packet: GamePacket): void {
    switch (packet.type) {
      case 'mapSyncState':
        this.worldLoadGate.setTransferState(packet.complete, packet.hideWorld);
        break;
      case 'setCameraPosition':
        this.camera.setCoordinate(packet.coordinate);
        this.drawCameraScene();
        break;
      case 'setCameraFollowEntity':
        this.camera.followEntity(packet.networkId);
        this.drawCameraScene();
        break;
      case 'mapChunk':
        this.tilemapLayer.setMapChunk(packet);
        break;
      case 'removeMapChunk':
        this.tilemapLayer.removeMapChunk(packet);
        break;
      case 'updateMapTiles':
        this.tilemapLayer.updateMapTiles(packet);
        break;
      case 'entity':
        this.entityLayer.upsertServerEntity(packet);
        this.drawCameraScene();
        break;
      case 'moveEntity':
        this.entityLayer.moveServerEntity(packet);
        this.drawCameraScene();
        break;
      case 'turnEntity':
        this.entityLayer.turnServerEntity(packet.networkId, packet.facing);
        this.drawCameraScene();
        break;
      case 'removeEntity':
        this.entityLayer.removeServerEntity(packet.networkId);
        this.drawCameraScene();
        break;
      case 'setEnvironmentLight':
        this.lighting.setAmbientLight(packet.name, packet);
        break;
      case 'playTimeline':
        this.timelinePlayer.play(packet);
        break;
      case 'stopTimeline':
        this.timelinePlayer.stop(packet);
        break;
      default:
        break;
    }
  }

  hasTileAt(coordinate: Coordinate): boolean {
    return this.tilemapLayer.hasTileAt(coordinate);
  }

  setTileGridVisible(visible: boolean): void {
    this.tileGrid.setVisible(visible);
  }

  drawCameraScene(): void {
    this.scene.updateCamera(this.entityLayer);
    if (this.app.renderer) {
      this.cameraLayer.updateClip(this.camera.getViewportRect(), this.app.renderer.screen);
    }
  }

  upsertClientEntity(snapshot: ClientEntitySnapshot): void {
    this.entityLayer.upsertClientEntity(snapshot);
    this.drawCameraScene();
  }

  setClientEntityAlpha(id: number, alpha: number): void {
    this.entityLayer.setClientEntityAlpha(id, alpha);
  }

  setClientEntityTransform(id: number, coordinate: Coordinate, facing: number): void {
    this.entityLayer.setClientEntityTransform(id, coordinate, facing);
    this.drawCameraScene();
  }

  attachClientEntityTo(id: number, networkId: number | null): void {
    this.entityLayer.attachClientEntityTo(id, networkId);
  }

  removeClientEntity(id: number): void {
    this.entityLayer.removeClientEntity(id);
    this.drawCameraScene();
  }

  setWindowAspectRatio(width: number, height: number): void {
    this.viewport.setAspectRatio(width, height);
  }

  clearWindowAspectRatio(): void {
    this.viewport.clearAspectRatio();
  }

  setOffscreenRendering(width: number, height: number): void {
    this.viewport.setLogicalRenderSize(width, height);
  }

  setNativeRendering(): void {
    this.viewport.clearLogicalRenderSize();
  }

  setFitToScreen(enabled: boolean): void {
    this.viewport.setFitToScreen(enabled);
  }

  logicalToScreen(point: { x: number; y: number }): { x: number; y: number } {
    return this.viewport.logicalToScreen(point);
  }

  screenToLogical(screenX: number, screenY: number): { x: number; y: number } {
    return this.viewport.screenToLogical(screenX, screenY);
  }

  projectCoordinate(coordinate: Coordinate): { x: number; y: number } {
    const projected = projectWorldCoordinate(coordinate);
    return {
      x: this.scene.container.x + projected.x * this.camera.getZoom(),
      y: this.scene.container.y + projected.y * this.camera.getZoom(),
    };
  }

  projectEntity(networkId: number): { x: number; y: number } | null {
    return this.entityLayer.projectEntity(networkId);
  }

  getMapTiles(coordinate?: Coordinate, width?: number, height?: number): ClientMapTile[] {
    return this.tilemapLayer.getMapTiles(coordinate, width, height);
  }

  addMapChangedListener(listener: (coordinate: Coordinate, width: number, height: number) => void): () => void {
    return this.tilemapLayer.addMapChangedListener(listener);
  }

  setLightingEnabled(enabled: boolean): void { this.setDebugOption('lighting', enabled); }
  isLightingEnabled(): boolean { return this.rendererOptions.lighting; }
  setAmbientLight(name: string, color: LightColor): void { this.lighting.setAmbientLight(name, color); }
  getAmbientLight(name: string): LightColor { return this.lighting.getAmbientLight(name); }
  setTileLight(coordinate: Coordinate, light: TileLight | null): void { this.lighting.setTileLight(coordinate, light); }
  clearTileLights(): void { this.lighting.clearTileLights(); }

}
