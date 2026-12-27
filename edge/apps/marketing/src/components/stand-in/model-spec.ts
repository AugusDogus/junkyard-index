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
 * A make's drawings by name, such as "f150-1997". Proportions follow the published length, wheelbase
 * and height. No badges, no lettering, and nothing traced.
 */
export type MakeSpecs = Readonly<Record<string, ModelSpec>>;
