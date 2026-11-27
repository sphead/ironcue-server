import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanEvent } from "../src/liveEvents.ts";

test("live events are validated and trimmed", () => {
  assert.deepEqual(cleanEvent({ type: "set", exercise: " Squat ", set: 2, weightKg: 60.123, reps: 8, extra: 1 }), { type: "set", exercise: "Squat", set: 2, weightKg: 60.12, reps: 8 });
  assert.equal(cleanEvent({ type: "set", exercise: "Squat", set: 0, weightKg: 60, reps: 8 }), null);
  assert.equal(cleanEvent({ type: "set", exercise: "", set: 1, weightKg: 60, reps: 8 }), null);
  assert.equal(cleanEvent({ type: "set", exercise: "Squat", set: 1, weightKg: 5000, reps: 8 }), null);
  assert.deepEqual(cleanEvent({ type: "rest", seconds: 90 }), { type: "rest", seconds: 90 });
  assert.deepEqual(cleanEvent({ type: "cheer", emoji: "🔥" }), { type: "cheer", emoji: "🔥" });
  assert.equal(cleanEvent({ type: "cheer", emoji: "<script>" }), null);
  assert.equal(cleanEvent({ type: "admin" }), null);
  assert.equal(cleanEvent("set"), null);
  assert.equal(cleanEvent(null), null);
});
