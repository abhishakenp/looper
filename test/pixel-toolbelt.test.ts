import { test, expect } from "bun:test";
import { firstJson } from "../examples/extensions/pixel-toolbelt.js";

test("firstJson tolerates metrics footer and surrounding text", () => {
  expect(firstJson('note: lower bound\n{"a":1}\n🟩 metrics')).toEqual({ a: 1 });
  expect(firstJson("no json here")).toBeUndefined();
});
