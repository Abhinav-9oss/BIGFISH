import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowedBrowserRequestMethod } from "./request-policy.mjs";

test("browser network policy permits only safe read methods", () => {
  for (const method of ["GET", "get", "HEAD", "head"]) {
    assert.equal(isAllowedBrowserRequestMethod(method), true, method);
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", "", null, undefined]) {
    assert.equal(isAllowedBrowserRequestMethod(method), false, String(method));
  }
});
