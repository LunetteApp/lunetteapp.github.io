const test = require("node:test");
const assert = require("node:assert/strict");
const { updateBudget, DAILY_LIMIT } = require("../news-budget");

const day = "2026-12-11";
const apply = (days, step, options = {}) => updateBudget(days, {
  day, run: "31", attempt: "1", mode: "respect_limit", step, ...options
});
const usage = (input, output) => ({ status: "success", calls: 1, input, output });

test("the crossing run records all tokens and alerts once, including at the exact limit", () => {
  for (const extra of [0, 40]) {
    const days = { [day]: { tokens: DAILY_LIMIT - 100 } };
    assert.equal(apply(days, "check").remaining, 100);
    apply(days, "reserve");
    const result = apply(days, "finish", { usage: usage(80, 20 + extra) });
    assert.ok(result.alert);
    assert.equal(result.tokens, DAILY_LIMIT + extra);
    for (const run of ["31", "32"]) {
      const later = apply(days, "check", { run });
      assert.equal(later.allowed, false);
      assert.equal(later.alert, undefined);
    }
    const next = apply(days, "check", { day: "2026-12-12" });
    assert.equal(next.allowed, true);
    assert.equal(next.remaining, DAILY_LIMIT);
    assert.equal(next.monthTokens, result.tokens);
    assert.equal(apply(days, "check", { day: "2027-01-01" }).monthTokens, 0);
  }
});

test("one paid run leaves the pause in place and resetting preserves totals across reruns", () => {
  const days = { [day]: { tokens: 260000, paused: true } };
  const once = { mode: "run_once" };
  assert.equal(apply(days, "check", once).allowed, true);
  apply(days, "reserve", once);
  assert.equal(apply(days, "finish", { ...once, usage: usage(3000, 500) }).alert, undefined);
  assert.equal(apply(days, "check").allowed, false);
  const reset = { mode: "reset_daily_count", run: "32" };
  assert.equal(apply(days, "check", reset).remaining, DAILY_LIMIT);
  apply(days, "reserve", reset);
  apply(days, "finish", { ...reset, usage: usage(8000, 2000) });
  assert.equal(apply(days, "check", { ...reset, attempt: "2" }).remaining, DAILY_LIMIT - 10000);
  assert.equal(apply(days, "check").monthTokens, 273500);
  apply(days, "reserve", { run: "33" });
  assert.ok(apply(days, "finish", { run: "33", usage: usage(200000, 40000) }).alert);
  assert.equal(apply(days, "check").allowed, false);
});

test("missing and partial usage pause once and preserve the known monthly total", () => {
  for (const record of [undefined, { status: "running", input: 3, output: 1 },
    { ...usage(3, 1), status: "failed", usageUnknown: true }]) {
    const days = {};
    apply(days, "reserve");
    assert.ok(apply(days, "finish", { usage: record }).alert);
    const check = apply(days, "check");
    assert.equal(check.allowed, false);
    assert.equal(check.monthTokens, record ? 4 : 0);
    assert.equal(check.monthIncomplete, true);
    assert.equal(check.alert, undefined);
  }
});

test("a lost runner or a backfilled over-budget day produces only one alert", () => {
  for (const entry of [{ tokens: 40, pending: "30.1" }, { tokens: 250002 }]) {
    const days = { [day]: entry };
    assert.ok(apply(days, "check").alert);
    assert.equal(apply(days, "check").alert, undefined);
    assert.equal(apply(days, "check").allowed, false);
  }
});

test("a requested paid run can cross the limit successfully and pauses subsequent hourly runs", () => {
  const days = { [day]: { tokens: DAILY_LIMIT - 1 } };
  const once = { mode: "run_once" };
  apply(days, "reserve", once);
  assert.equal(apply(days, "finish", { ...once, usage: usage(3, 1) }).alert, undefined);
  assert.equal(apply(days, "check").allowed, false);
});
