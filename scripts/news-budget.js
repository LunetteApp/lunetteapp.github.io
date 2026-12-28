const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

const DAILY_LIMIT = 250_000;
const FILE = "data/news-token-usage.json";
const BRANCH = "news-token-usage";

function updateBudget(days, { step, day, mode, run, attempt, usage }) {
  const entry = days[day] ?? { tokens: 0 };
  const key = `${run}.${attempt}`;
  if (!Number.isSafeInteger(entry.tokens) || entry.tokens < 0
      || !Number.isSafeInteger(entry.resetAt ?? 0) || (entry.resetAt ?? 0) < 0 || (entry.resetAt ?? 0) > entry.tokens) {
    throw new Error(`Invalid news token usage for ${day}`);
  }
  let alert;
  if (step === "finish") {
    if (entry.pending !== key) throw new Error("Missing reservation for this news run");
    delete entry.pending;
    for (const count of [usage?.input, usage?.output]) {
      if (count != null && (!Number.isSafeInteger(count) || count < 0)) throw new Error("Invalid reported token count");
      entry.tokens += count ?? 0;
    }
    if (usage?.input == null || usage?.output == null || usage.usageUnknown
        || !["success", "skipped", "failed"].includes(usage.status) || (usage.status === "failed" && !usage.calls)) {
      entry.incomplete = true;
      if (!entry.paused) alert = "OpenAI did not report complete usage";
    }
  } else if (entry.pending && entry.pending !== key) {
    // Workflow concurrency guarantees the previous runner has already stopped.
    // Its API call might have completed after the runner lost its response.
    delete entry.pending;
    entry.incomplete = true;
    if (!entry.paused) alert = "A previous news run stopped before saving its token usage";
  }
  if (!entry.paused && entry.tokens - (entry.resetAt ?? 0) >= DAILY_LIMIT) {
    alert = "Daily news token allowance reached";
  }
  if (alert) entry.paused = true;
  if (mode === "run_once") alert = undefined;
  if (step !== "finish" && mode === "reset_daily_count" && entry.resetRun !== run) {
    entry.resetAt = entry.tokens;
    entry.resetRun = run;
    delete entry.paused;
    alert = undefined;
  }
  const allowed = !entry.paused || mode === "run_once";
  if (step === "reserve" && allowed && !alert) entry.pending = key;
  if (days[day] || Object.keys(entry).length > 1 || entry.tokens) days[day] = entry;
  const month = Object.entries(days).filter(([date]) => date.startsWith(day.slice(0, 7)));
  return {
    allowed, alert, tokens: entry.tokens, incomplete: !!entry.incomplete,
    remaining: entry.paused ? 0 : DAILY_LIMIT - entry.tokens + (entry.resetAt ?? 0),
    monthTokens: month.reduce((sum, [, record]) => sum + record.tokens, 0),
    monthIncomplete: month.some(([date, record]) => record.incomplete || (date !== day && record.pending))
  };
}

function main(step, env = process.env) {
  const mode = env.NEWS_BUDGET_ACTION || "respect_limit";
  if (!["check", "reserve", "finish"].includes(step)
      || !["respect_limit", "run_once", "reset_daily_count"].includes(mode)) throw new Error("Unknown news budget action");
  const day = step === "finish" ? env.NEWS_USAGE_DAY : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Missing UTC usage day");
  const api = `repos/${env.GITHUB_REPOSITORY}/contents/${FILE}`;
  const file = JSON.parse(execFileSync("gh", ["api", `${api}?ref=${BRANCH}`], { encoding: "utf8" }));
  const days = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  const before = JSON.stringify(days);
  const usage = step === "finish" && env.NEWS_USAGE_PATH && fs.existsSync(env.NEWS_USAGE_PATH)
    ? JSON.parse(fs.readFileSync(env.NEWS_USAGE_PATH, "utf8")) : undefined;
  const result = updateBudget(days, { step, day, mode, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, usage });
  if (JSON.stringify(days) !== before) {
    // Update the latest ledger independently of feed publication, including on
    // failed runs. The contents API checks the previous file SHA on write.
    execFileSync("gh", ["api", "--method", "PUT", api, "--input", "-", "--silent"], {
      input: JSON.stringify({ message: `chore(news): record token budget for ${day}`, branch: BRANCH, sha: file.sha,
        content: Buffer.from(JSON.stringify(days, null, 2) + "\n").toString("base64") })
    });
  }
  const message = `News API tokens for ${day} UTC: ${result.incomplete ? "at least " : ""}${result.tokens} today; ${result.monthIncomplete ? "at least " : ""}${result.monthTokens} in ${day.slice(0, 7)}. `
    + (result.allowed ? (mode === "run_once" ? "One paid run authorized." : `${result.remaining} tokens left in this window.`) : "Paused until 00:00 UTC.");
  console.log(message);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, message + "\n");
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `allowed=${result.allowed}\nday=${day}\nremaining=${mode === "run_once" ? "" : result.remaining}\n`);
  if (result.alert) throw new Error(`${result.alert}. ${message}`);
}

if (require.main === module) main(process.argv[2]);
module.exports = { DAILY_LIMIT, updateBudget };
