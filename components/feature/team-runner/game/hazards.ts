import type { ObstacleSprite } from "./obstacles/SpriteObstacle";
import type { Dodge } from "./lane";
import { BirdObstacle } from "./obstacles/BirdObstacle";
import { LargeCactus, SmallCactus } from "./obstacles/CactusObstacle";
import { HangingBarrierObstacle, LaserGateObstacle } from "./obstacles/CrouchObstacle";
import type { Obstacle } from "./obstacles/Obstacle";
import { CarObstacle, RoadSignObstacle } from "./obstacles/UrbanObstacle";

interface HazardDefinition {
  dodge: Dodge;
  create: (x: number, groundY: number) => Obstacle;
}

export const HAZARDS = {
  package: { dodge: "jump", create: (x, y) => new SmallCactus(x, y) },
  stack: { dodge: "jump", create: (x, y, sprite?: ObstacleSprite) => new LargeCactus(x, y, sprite) },
  cart: { dodge: "jump", create: (x, y, sprite?: ObstacleSprite) => new CarObstacle(x, y, sprite) },
  "ground-sign": { dodge: "jump", create: (x, y) => new RoadSignObstacle(x, y) },
  "drone-low": { dodge: "jump", create: (x, y) => new BirdObstacle(x, y, "low") },
  "drone-high": { dodge: "duck", create: (x, y) => new BirdObstacle(x, y, "high") },
  arm: { dodge: "duck", create: (x, y) => new HangingBarrierObstacle(x, y) },
  banned: { dodge: "duck", create: (x, y) => new LaserGateObstacle(x, y) },
} satisfies Record<string, HazardDefinition>;

export type ObstacleKind = keyof typeof HAZARDS;
