import type { AgentRepository } from "@bigfish/contracts";
import { D1AgentRepository } from "./agent-store.js";

/**
 * Compile-time adapter conformance check. This file is included in the API
 * TypeScript test build, so signature drift fails CI before runtime.
 */
export function createConformantD1AgentRepository(db: D1Database): AgentRepository {
  return new D1AgentRepository(db);
}
