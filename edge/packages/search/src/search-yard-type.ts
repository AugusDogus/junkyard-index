import { Schema } from "effect";

export const YardType = Schema.Literals(["self_service", "full_service"]);

export type YardType = typeof YardType.Type;
