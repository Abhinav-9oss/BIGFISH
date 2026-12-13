import type { TaskRepository } from "@bigfish/contracts";
import { D1TaskStore } from "./task-store.js";

/**
 * Compile-time adapter conformance check. This file is included in the API
 * TypeScript test build, so signature drift fails CI before runtime.
 */
export function createConformantD1TaskRepository(db: D1Database): TaskRepository {
  return new D1TaskStore(db);
}
