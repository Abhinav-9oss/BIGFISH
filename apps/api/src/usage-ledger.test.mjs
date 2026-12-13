import assert from "node:assert/strict";
import { test } from "node:test";
import { D1UsageLedger } from "../.test-dist/usage-ledger.js";

function createFakeD1({ firstRows = [], runChanges = 1 } = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() { return firstRows.shift() ?? null; },
        async run() { return { success: true, meta: { changes: runChanges } }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  return { db, prepared, batches };
}

test("reads workspace usage totals without exposing provider-specific rows", async () => {
  const fake = createFakeD1({ firstRows: [{ spend: 1.25 }] });
  const result = await new D1UsageLedger(fake.db).getWorkspaceUsage("workspace-1");
  assert.deepEqual(result, { spendTodayUsd: 1.25 });
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
});

test("returns a normalized budget snapshot", async () => {
  const fake = createFakeD1({ firstRows: [
    { enabled: 1, daily_limit_usd: 2, per_request_limit_usd: 0.5 },
    { spent: 0.75, reserved: 0.25 },
  ] });
  const result = await new D1UsageLedger(fake.db).getBudgetSnapshot("workspace-1");
  assert.deepEqual(result, {
    enabled: true, dailyLimitUsd: 2, perRequestLimitUsd: 0.5,
    spendTodayUsd: 0.75, reservedTodayUsd: 0.25,
  });
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
  assert.deepEqual(fake.prepared[1].values, ["workspace-1", "workspace-1"]);
});

test("rejects invalid reservation amounts without touching the database", async () => {
  const fake = createFakeD1();
  const ledger = new D1UsageLedger(fake.db);
  assert.equal(await ledger.reserve("workspace-1", "reservation-1", -0.01), false);
  assert.equal(await ledger.reserve("workspace-1", "reservation-1", Number.NaN), false);
  assert.equal(fake.prepared.length, 0);
});

test("reserves only inside an enabled workspace budget", async () => {
  const fake = createFakeD1();
  const result = await new D1UsageLedger(fake.db).reserve("workspace-1", "reservation-1", 0.1);
  assert.equal(result, true);
  assert.equal(fake.prepared.length, 2);
  assert.match(fake.prepared[1].sql, /b\.enabled = 1/);
  assert.match(fake.prepared[1].sql, /b\.daily_limit_usd/);
  assert.deepEqual(fake.prepared[1].values, [
    "reservation-1", "workspace-1", 0.1, "workspace-1", 0.1,
    "workspace-1", "workspace-1", 0.1,
  ]);
});

test("settles reservation, records usage, and disables budget on overrun atomically", async () => {
  const fake = createFakeD1();
  await new D1UsageLedger(fake.db).settle(
    "workspace-1", "reservation-1",
    { providerId: "local", modelId: "model-a" },
    10, 5, 0.2,
  );
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 3);
  assert.equal(fake.batches[0][0].values[0], 0.2);
  assert.equal(fake.batches[0][0].values[2], "reservation-1");
  assert.equal(fake.batches[0][1].values[2], "local");
  assert.equal(fake.batches[0][1].values[3], "model-a");
  assert.equal(fake.batches[0][1].values[4], 10);
  assert.equal(fake.batches[0][1].values[5], 5);
  assert.equal(fake.batches[0][1].values[8], "reservation-1");
  assert.match(fake.batches[0][2].sql, /actual_cost_usd > reserved_usd/);
});

test("rejects invalid actual provider cost before writing", async () => {
  const fake = createFakeD1();
  await assert.rejects(new D1UsageLedger(fake.db).settle(
    "workspace-1", "reservation-1",
    { providerId: "local", modelId: "model-a" },
    1, 1, -0.1,
  ), /Invalid actual provider cost/);
  assert.equal(fake.batches.length, 0);
});

test("releases only the matching active reservation", async () => {
  const fake = createFakeD1();
  await new D1UsageLedger(fake.db).release("workspace-1", "reservation-1");
  assert.deepEqual(fake.prepared[0].values.slice(1), ["reservation-1", "workspace-1"]);
  assert.match(fake.prepared[0].sql, /status = 'reserved'/);
});

test("rejects negative, fractional, and unsafe token counts before writing", async () => {
  const fake = createFakeD1();
  const ledger = new D1UsageLedger(fake.db);
  for (const [inputTokens, outputTokens] of [[-1, 0], [0, -1], [1.5, 0], [0, Number.MAX_SAFE_INTEGER + 1]]) {
    await assert.rejects(ledger.settle(
      "workspace-1", "reservation-1", { providerId: "local", modelId: "model-a" },
      inputTokens, outputTokens, 0.1,
    ), /Invalid token usage/);
  }
  assert.equal(fake.batches.length, 0);
});

test("rejects empty or oversized provider identity before writing", async () => {
  const fake = createFakeD1();
  await assert.rejects(new D1UsageLedger(fake.db).settle(
    "workspace-1", "reservation-1", { providerId: "", modelId: "model-a" },
    1, 1, 0.1,
  ), /Invalid usage identity/);
  assert.equal(fake.batches.length, 0);
});
