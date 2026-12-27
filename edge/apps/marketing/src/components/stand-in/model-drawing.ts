import type { BodyType } from "@junkyard-index/inventory/search-card";
import type { BodySpec } from "./bodies.ts";

/** What makes one model recognizable, on top of the shared body. */
export interface ModelSpec extends BodySpec {
  readonly arch?: "round" | "square";
  readonly mirror: string;
  readonly amber?: string;
  /** Side moldings and sculpted lines, heavier than door cuts. */
  readonly molding?: string;
  /** Bright bumpers. */
  readonly chrome?: string;
  readonly rim?: "five" | "multi";
}

/**
 * One model, generation and body. Proportions follow the published length, wheelbase and height.
 * No badges, no lettering, and nothing traced.
 */
interface ModelDrawing {
  /** Matched against the lowercase model name. */
  readonly model: RegExp;
  /** First and last model year. */
  readonly years: readonly [number, number];
  readonly body: BodyType;
  readonly spec: ModelSpec;
}

/** A make's drawings by name, such as "f150-1997". */
export type MakeDrawings = Readonly<Record<string, ModelDrawing>>;
