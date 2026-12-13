import type { TaskRepository } from "@bigfish/contracts";
import { D1TaskStore } from "./task-store.js";

/** Compile-time adapter conformance check, including the worker concurrency limit. */
export function createConformantD1TaskRepository(db: D1Database): TaskRepository {
  return new D1TaskStore(db);
}
