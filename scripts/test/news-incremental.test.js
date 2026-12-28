const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { analyseArticles } = require("../analyze-news");
const { incrementalPlan, applyIncrementalGroups } = require("../news-incremental");
const { compactArticleID, normalizeEventNotifications, singletonClusterID } = require("../news-utils");
const { emptyHistory, upsertHistoryRecord } = require("../news-history");
const { publishableNews } = require("../news-publication");
const { validateNews } = require("../validate-news");

const id = article => compactArticleID(article.url);
const now = new Date("2026-11-19T12:00:00Z");

function fixture() {
  const row = (name, cluster, main, quality = 75, notification = 61) => ({
    title: name, url: `https://example.com/${name}`, source_name: "Watch Journal", lang: "en",
    peek_preview: `Independent reporting about ${name}`, categories: ["Watches"],
    published_at: "2026-11-19T08:00:00.000Z", score_quality: quality, score_notif: notification,
    cluster, cluster_main: main
  });
  const articles = [
    row("hidden-oldest", "established-A", false, 85),
    row("current-lead", "established-A", true, 82),
    row("hidden-member", "established-A", false, 71),
    row("other-lead", "established-B", true, 76, 48),
    row("other-member", "established-B", false, 73, 48),
    row("surviving-singleton", "historical-stable-ID", true, 80, 40),
    row("new-duplicate", "temporary-new", true, -1, -1),
    row("new-independent", "temporary-independent", true, -1, -1)
  ];
  articles[0].published_at = "2026-11-17T08:00:00.000Z";
  const history = emptyHistory();
  articles.forEach((article, index) => {
    const record = upsertHistoryRecord(history, article, now);
    Object.assign(record, { topic_reviewed: index < 6, scoring_pending: index >= 6, clustering_pending: index >= 6 });
  });
  // The original report has already left the feed. Its age must survive both
  // representative compression and replacement of the current main article.
  Object.assign(history.articles[articles[2].url], {
    event_cluster_id: "established-A", event_first_published_at: "2026-11-13T09:00:00.000Z"
  });
  return { articles, history };
}

function reply(overrides = {}) {
  return { scores: [[93, 80], [71, 62]], marketing: [], off_topic: [],
    clusters: [{ story: "Same event", lines: [3, 0] }], ...overrides };
}

async function analyse(data, raw = reply(), options = {}) {
  const requests = [];
  const analysis = await analyseArticles(data.articles, "test-model", async request => {
    requests.push(request);
    return { message: { content: JSON.stringify(raw) } };
  }, { incremental: true, history: data.history, ...options });
  return { analysis, requests };
}

function apply(data, analysis) {
  const excluded = new Set([...analysis.marketing, ...analysis.off_topic]);
  const retained = data.articles.filter(article => !excluded.has(id(article)));
  applyIncrementalGroups(retained, analysis.assignments);
  for (const article of retained) {
    const score = analysis.scores[id(article)];
    article.score_quality = score.quality;
    article.score_notif = score.notification;
  }
  return retained;
}

test("incremental input includes every pending article and one main per existing story", async () => {
  const data = fixture();
  const before = structuredClone(data);
  const plan = incrementalPlan(data.articles, data.history);
  assert.deepEqual(plan.articles.map(article => article.title), [
    "current-lead", "other-lead", "surviving-singleton", "new-duplicate", "new-independent"
  ]);
  assert.deepEqual(plan.pendingIndices, [3, 4]);
  assert.equal(plan.stories[0].firstPublished, "2026-11-13T09:00:00.000Z");
  const { requests } = await analyse(data);
  const request = requests[0];
  assert.equal(requests.length, 1);
  assert.equal(request.maxOutputTokens, undefined);
  assert.match(request.messages[1].content, /Score lines: 3, 4/);
  assert.match(request.messages[1].content, /0,2026-11-19 08:00,2026-11-13 09:00,61/);
  assert.match(request.messages[1].content, /Update using 5 CSV articles/);
  assert.doesNotMatch(request.messages[1].content, /hidden-oldest|hidden-member|other-member/);
  assert.deepEqual(request.outputSchema.properties.marketing.items.enum, [3, 4]);
  assert.deepEqual(request.outputSchema.properties.off_topic.items.enum, [3, 4]);
  assert.equal(request.outputSchema.properties.scores.minItems, 2);
  assert.match(request.messages[0].content, /Return only changed groups/);
  assert.match(request.messages[0].content, /Do not re-review or rescore existing stories/);
  assert.deepEqual(data, before, "planning and response parsing must not mutate the feed");
});

test("a new main inherits every hidden member, the stable ID and original event age", async () => {
  const data = fixture();
  const unchanged = structuredClone(data.articles.slice(3, 6));
  const { analysis } = await analyse(data);
  apply(data, analysis);
  const group = [data.articles[0], data.articles[1], data.articles[2], data.articles[6]];
  assert.deepEqual(group.map(article => article.cluster), Array(4).fill("established-A"));
  assert.deepEqual(group.map(article => article.cluster_main), [false, false, false, true]);
  assert.deepEqual(group.map(article => article.score_quality), [85, 82, 71, 93]);
  assert.deepEqual(group.map(article => article.score_notif), [61, 61, 61, 61]);
  assert.deepEqual(data.articles.slice(3, 6), unchanged);
  normalizeEventNotifications(data.articles, now, data.history);
  assert.deepEqual(group.map(article => article.score_notif), [34, 34, 34, 34]);
  assert.ok(group.every(article => data.history.articles[article.url].event_first_published_at === "2026-11-13T09:00:00.000Z"));
  assert.equal(data.articles[7].score_notif, 62, "a distinct new event stays fresh");
});

test("an empty change list retains existing groups and historical singleton IDs exactly", async () => {
  const data = fixture();
  const before = structuredClone(data.articles.slice(0, 6));
  const { analysis } = await analyse(data, reply({ clusters: [] }));
  apply(data, analysis);
  assert.deepEqual(data.articles.slice(0, 6), before);
  assert.equal(data.articles[6].cluster, singletonClusterID(data.articles[6]));
  assert.equal(data.articles[7].cluster, singletonClusterID(data.articles[7]));
  assert.equal(data.articles[6].cluster_main, true);
  assert.equal(data.articles[7].cluster_main, true);
});

test("an existing lead can stay main and two pending articles can form a separate new group", async () => {
  const retainedLead = fixture();
  const first = await analyse(retainedLead, reply({ clusters: [{ story: "Same", lines: [0, 3] }] }));
  apply(retainedLead, first.analysis);
  assert.equal(retainedLead.articles[1].cluster_main, true);
  assert.equal(retainedLead.articles[6].cluster_main, false);

  const data = fixture();
  const before = structuredClone(data.articles.slice(0, 6));
  const { analysis } = await analyse(data, reply({ clusters: [{ story: "New story", lines: [4, 3] }] }));
  apply(data, analysis);
  assert.deepEqual(data.articles.slice(0, 6), before);
  assert.equal(data.articles[6].cluster, data.articles[7].cluster);
  assert.equal(data.articles[7].cluster_main, true);
  assert.equal(data.articles[6].score_notif, 62);
  assert.equal(data.articles[6].score_quality, 93);
});

test("pending marketing and off-topic articles are excluded without damaging existing stories", async () => {
  const data = fixture();
  const before = structuredClone(data.articles.slice(0, 6));
  const { analysis } = await analyse(data, reply({ marketing: [3], off_topic: [4] }));
  const retained = apply(data, analysis);
  assert.deepEqual(retained, before);
  assert.deepEqual(analysis.marketing, [id(data.articles[6])]);
  assert.deepEqual(analysis.off_topic, [id(data.articles[7])]);
});

test("explicit ad labels still override a model that misses marketing", async () => {
  const data = fixture();
  data.articles[6].categories = ["Sponsored content"];
  const { analysis } = await analyse(data);
  const retained = apply(data, analysis);
  assert.equal(retained.length, 7);
  assert.ok(!retained.includes(data.articles[6]));
  assert.equal(data.articles[1].cluster_main, true);
});

test("existing singleton stories accept new coverage without losing their historical ID", async () => {
  const data = fixture();
  const { analysis } = await analyse(data, reply({ clusters: [{ story: "Singleton follow-up", lines: [3, 2] }] }));
  apply(data, analysis);
  assert.equal(data.articles[6].cluster, "historical-stable-ID");
  assert.equal(data.articles[5].cluster, "historical-stable-ID");
  assert.equal(data.articles[6].score_notif, 40);
});

test("new story IDs cannot collide with preserved cluster IDs", async () => {
  const data = fixture();
  const collision = singletonClusterID(data.articles[6]);
  data.articles[5].cluster = collision;
  const { analysis } = await analyse(data, reply({ clusters: [] }));
  apply(data, analysis);
  assert.equal(data.articles[5].cluster, collision);
  assert.notEqual(data.articles[6].cluster, collision);
});

for (const [name, changes, pattern] of [
  ["removing an existing representative", { off_topic: [0] }, /pending lines only/],
  ["returning an unchanged group", { clusters: [{ lines: [0, 1] }] }, /containing pending/],
  ["merging existing stories", { clusters: [{ lines: [3, 0, 1] }] }, /at most one existing/],
  ["claiming a pending article twice", { clusters: [{ lines: [3, 0] }, { lines: [3, 1] }] }, /only one changed/],
  ["claiming a representative twice", { clusters: [{ lines: [3, 0] }, { lines: [4, 0] }] }, /only one changed/],
  ["duplicating a line within a group", { clusters: [{ lines: [3, 3] }] }, /only one changed/],
  ["invalid line numbers", { clusters: [{ lines: [3, 99] }] }, /valid integer/],
  ["missing pending scores", { scores: [[80, 60]] }, /exactly 2 pending/],
  ["extra pending scores", { scores: [[80, 60], [70, 50], [60, 40]] }, /exactly 2 pending/],
  ["invalid score values", { scores: [[101, 60], [70, 50]] }, /integers from 0 to 100/]
]) {
  test(`incremental validation rejects ${name} without mutating state`, async () => {
    const data = fixture();
    const before = structuredClone(data);
    let calls = 0;
    await assert.rejects(analyseArticles(data.articles, "test-model", async () => {
      calls++;
      return { message: { content: JSON.stringify(reply(changes)) } };
    }, { incremental: true, history: data.history }), pattern);
    assert.equal(calls, 2, "correction attempts remain bounded");
    assert.deepEqual(data, before);
  });
}

test("a corrected incremental response is validated before restoring hidden members", async () => {
  const data = fixture();
  let calls = 0;
  const analysis = await analyseArticles(data.articles, "test-model", async request => {
    calls++;
    if (calls === 2) assert.match(request.messages.at(-1).content, /at most one existing-story/);
    return { message: { content: JSON.stringify(calls === 1 ? reply({ off_topic: [0] }) : reply()) } };
  }, { incremental: true, history: data.history });
  apply(data, analysis);
  assert.equal(calls, 2);
  assert.equal(data.articles[0].cluster, "established-A");
});

test("re-reviewing an old member, malformed groups and explicit old ads use full context", () => {
  for (const change of [
    data => { data.history.articles[data.articles[0].url].clustering_pending = true; },
    data => { data.articles[0].cluster_main = true; },
    data => { data.articles[1].cluster_main = false; },
    data => { data.articles[1].categories = ["Sponsored content"]; }
  ]) {
    const data = fixture();
    change(data);
    assert.equal(incrementalPlan(data.articles, data.history), null);
  }
});

test("incremental mode is opt-in and forced rescoring always retains full analysis", async () => {
  for (const options of [{ incremental: false }, { incremental: true, forceRescoring: true }]) {
    const data = fixture();
    const count = options.forceRescoring ? data.articles.length : 2;
    const { analysis, requests } = await analyse(data, reply({ scores: Array.from({ length: count }, () => [75, 60]), clusters: [] }), options);
    assert.equal(analysis.assignments, undefined);
    assert.match(requests[0].messages[1].content, /Cluster all 8 CSV articles/);
    assert.match(requests[0].messages[1].content, /hidden-oldest/);
    assert.doesNotMatch(requests[0].messages[1].content, /Existing stories/);
  }
  const data = fixture();
  assert.equal(incrementalPlan(data.articles, emptyHistory()), null, "the initial review retains every article");
});

test("invalid expanded assignments fail before changing any cluster", () => {
  const data = fixture();
  const before = structuredClone(data.articles);
  assert.throws(() => applyIncrementalGroups(data.articles, [{
    clusterID: "partial", mainArticleID: id(data.articles[0]), articleIDs: [id(data.articles[0])]
  }]), /retain every published article/);
  assert.deepEqual(data.articles, before);
});

function runFixture(t, { enabled = false, fail = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lunette-news-incremental-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.resolve(__dirname, ".."), path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "api/v1"), { recursive: true });
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  const data = fixture();
  const news = { last_updated: now.toISOString(), sources: [], items: data.articles };
  fs.writeFileSync(path.join(root, ".news-candidates.json"), JSON.stringify(news));
  fs.writeFileSync(path.join(root, "api/v1/news.json"), JSON.stringify(publishableNews(news, data.history)));
  fs.writeFileSync(path.join(root, "data/article_history.json"), JSON.stringify(data.history));
  const raw = enabled ? reply({ off_topic: [4] }) : reply({ clusters: [{ story: "Same", lines: [6, 1, 0, 2] }, { story: "Other", lines: [3, 4] }], off_topic: [7] });
  fs.writeFileSync(path.join(root, "stub.js"), `
    const fs = require('node:fs');
    require('./scripts/llm-provider').createLLMProvider = () => ({
      model: 'test-model',
      request: async request => {
        fs.writeFileSync('request.json', JSON.stringify(request));
        ${fail ? "throw new Error('provider unavailable');" : `return { message: { content: ${JSON.stringify(JSON.stringify(raw))} } };`}
      },
      totalSpend: () => ({ formatted: '$0', calls: 0, input: 0, output: 0 })
    });
  `);
  const env = { ...process.env, NEWS_FORCE_RESCORING: "false", NEWS_USAGE_PATH: path.join(root, "usage.json") };
  delete env.NEWS_INCREMENTAL_ANALYSIS;
  if (enabled) env.NEWS_INCREMENTAL_ANALYSIS = "true";
  const result = spawnSync(process.execPath, ["--require", "./stub.js", "scripts/analyze-news.js"], { cwd: root, encoding: "utf8", env });
  assert.equal(result.status, fail ? 1 : 0, result.stdout + result.stderr);
  return {
    ...data, root, env, output: result.stdout,
    request: JSON.parse(fs.readFileSync(path.join(root, "request.json"))),
    news: JSON.parse(fs.readFileSync(path.join(root, "api/v1/news.json"))),
    savedHistory: JSON.parse(fs.readFileSync(path.join(root, "data/article_history.json")))
  };
}

test("production defaults to the original full-analysis path", t => {
  const result = runFixture(t);
  assert.match(result.request.messages[1].content, /Cluster all 8 CSV articles/);
  assert.doesNotMatch(result.output, /Incremental analysis:/);
});

test("enabled production path publishes new watches, preserves old members and records exclusions", t => {
  const result = runFixture(t, { enabled: true });
  assert.doesNotThrow(() => validateNews(result.news, result.savedHistory));
  assert.equal(result.news.items.length, 7);
  const a = result.news.items.filter(article => article.cluster === "established-A");
  assert.equal(a.length, 4);
  assert.deepEqual(a.filter(article => article.cluster_main).map(article => article.title), ["new-duplicate"]);
  assert.ok(a.every(article => article.score_notif <= 34));
  assert.ok(a.every(article => result.savedHistory.articles[article.url].event_first_published_at === "2026-11-13T09:00:00.000Z"));
  assert.equal(result.savedHistory.articles[result.articles[7].url].off_topic, true);
  const detection = spawnSync(process.execPath, ["scripts/detect-new-news.js"], { cwd: result.root, encoding: "utf8", env: result.env });
  assert.equal(detection.status, 0, detection.stderr);
  assert.match(detection.stdout, /needs_inference=false/);
  const skipped = spawnSync(process.execPath, ["scripts/analyze-news.js"], {
    cwd: result.root, encoding: "utf8", env: { ...result.env, LLM_API_KEY: "", OPENAI_API_KEY: "" }
  });
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /status=skipped calls=0/);
});

test("failed incremental inference retains old clusters and withholds pending articles", t => {
  const result = runFixture(t, { enabled: true, fail: true });
  assert.deepEqual(result.news.items, result.articles.slice(0, 6));
  assert.doesNotThrow(() => validateNews(result.news, result.savedHistory));
  assert.match(result.output, /NEWS_USAGE model=test-model status=failed/);
  assert.equal(result.savedHistory.articles[result.articles[6].url].scoring_pending, true);
  assert.equal(result.savedHistory.articles[result.articles[6].url].clustering_pending, true);
  assert.equal(result.savedHistory.articles[result.articles[6].url].topic_reviewed, false);
});
