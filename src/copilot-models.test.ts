import assert from "node:assert/strict";
import test from "node:test";

import { fallbackReasoningEffort } from "./copilot-models.js";

const geminiNeon = { supported: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" };

test("keeps the saved reasoning effort when the model supports it", () => {
  assert.equal(fallbackReasoningEffort(geminiNeon, "high"), undefined);
});

test("starts a model with its advertised default when it lacks the saved effort", () => {
  assert.equal(fallbackReasoningEffort(geminiNeon, "max"), "medium");
});

test("starts with the first supported effort when no default is advertised", () => {
  assert.equal(fallbackReasoningEffort({ supported: ["high", "low"] }, "max"), "high");
});
