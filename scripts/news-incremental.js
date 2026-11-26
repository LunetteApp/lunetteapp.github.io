const { historyRecord } = require("./news-history");
const { compactArticleID, marketingReason, singletonClusterID } = require("./news-utils");

const evaluated = value => Number.isInteger(value) && value >= 0 && value <= 100;
const articleID = article => compactArticleID(article.url);

// Return null before making a request when the feed needs a full review. In
// particular, a pending member of an old group may need to be split out of it.
function incrementalPlan(articles, history, pendingIDs) {
  const pending = new Set(pendingIDs ?? articles.filter(article => {
    const record = history && historyRecord(history, article.url);
    return !evaluated(article.score_quality) || !evaluated(article.score_notif)
      || record?.topic_reviewed !== true || record?.scoring_pending === true
      || record?.clustering_pending === true;
  }).map(articleID));
  const allIDs = articles.map(articleID);
  if (new Set(allIDs).size !== allIDs.length) throw new Error("Article ID collision in analysis request");
  if (!pending.size || pending.size === articles.length) return null;
  if ([...pending].some(id => !allIDs.includes(id))) throw new Error("Unknown pending article ID");

  const groups = new Map();
  for (const article of articles) {
    const key = article.cluster || articleID(article);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(article);
  }
  const stories = [];
  for (const members of groups.values()) {
    if (members.some(article => pending.has(articleID(article)))) {
      if (members.length > 1) return null;
      continue;
    }
    const mains = members.filter(article => article.cluster_main === true);
    if (mains.length !== 1 || members.some(article =>
      typeof article.cluster !== "string" || !article.cluster.trim()
      || !evaluated(article.score_quality) || !evaluated(article.score_notif)
      || marketingReason(article))) return null;
    const main = mains[0];
    const timestamps = members.flatMap(article => {
      const record = history && historyRecord(history, article.url);
      return [Date.parse(article.published_at || ""),
        record?.event_cluster_id === article.cluster
          ? Date.parse(record.event_first_published_at || "") : NaN];
    }).filter(Number.isFinite);
    stories.push({
      clusterID: main.cluster,
      mainArticleID: articleID(main),
      articleIDs: [articleID(main), ...members.filter(article => article !== main).map(articleID)],
      firstPublished: timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : null,
      notification: main.score_notif
    });
  }
  const representatives = new Set(stories.map(story => story.mainArticleID));
  const selected = articles.filter(article => pending.has(articleID(article)) || representatives.has(articleID(article)));
  const ids = selected.map(articleID);
  return {
    original: articles, articles: selected, ids, pending,
    pendingIndices: ids.flatMap((id, index) => pending.has(id) ? [index] : []),
    stories
  };
}

// Check raw indices before the full-analysis normalizer can deduplicate them.
// An ambiguous update must be corrected, never silently lose a new article.
function validateIncrementalResponse(result, plan) {
  const pendingLines = new Set(plan.pendingIndices);
  const lineNumber = value => {
    if (!Number.isInteger(value) || value < 0 || value >= plan.ids.length) {
      throw new Error("Every incremental line must be a valid integer index");
    }
    return value;
  };
  if (!Array.isArray(result?.scores) || result.scores.length !== pendingLines.size
      || result.scores.some(pair => !Array.isArray(pair) || pair.length !== 2 || !pair.every(evaluated))) {
    throw new Error(`Expected exactly ${pendingLines.size} pending score pairs of integers from 0 to 100`);
  }
  for (const field of ["marketing", "off_topic"]) {
    if (!Array.isArray(result[field])) throw new Error(`${field} must be an array`);
    for (const line of result[field]) {
      if (!pendingLines.has(lineNumber(line))) throw new Error(`${field} may name pending lines only`);
    }
  }
  if (!Array.isArray(result.clusters)) throw new Error("clusters must be an array");
  const claimed = new Set();
  for (const group of result.clusters) {
    if (!Array.isArray(group?.lines) || group.lines.length < 2) throw new Error("Every changed cluster needs at least two lines");
    const lines = group.lines.map(lineNumber);
    if (lines.some(line => claimed.has(line)) || new Set(lines).size !== lines.length) {
      throw new Error("Each line may appear in only one changed cluster");
    }
    if (!lines.some(line => pendingLines.has(line))) throw new Error("Return only clusters containing pending articles");
    if (lines.filter(line => !pendingLines.has(line)).length > 1) {
      throw new Error("A changed cluster may reference at most one existing story");
    }
    for (const line of lines) claimed.add(line);
  }
}

// Restore hidden members locally, including unchanged groups and singletons.
// Existing IDs and story notification scores survive a new lead selection.
function expandIncrementalAnalysis(analysis, plan) {
  const scores = Object.fromEntries(plan.original.map(article => [articleID(article), {
    quality: article.score_quality, notification: article.score_notif
  }]));
  for (const id of plan.pending) scores[id] = { ...analysis.scores[id] };
  const byID = new Map(plan.original.map(article => [articleID(article), article]));
  const stories = new Map(plan.stories.map(story => [story.mainArticleID, story]));
  const assignments = new Map(plan.stories.map(story => [story.clusterID, {
    clusterID: story.clusterID, mainArticleID: story.mainArticleID, articleIDs: [...story.articleIDs]
  }]));
  const usedClusters = new Set(assignments.keys());
  const freshClusterID = ids => {
    const earliest = [...ids].sort((left, right) => {
      const a = Date.parse(byID.get(left).published_at || "");
      const b = Date.parse(byID.get(right).published_at || "");
      return (Number.isFinite(a) ? a : Infinity) - (Number.isFinite(b) ? b : Infinity)
        || left.localeCompare(right);
    })[0];
    const base = singletonClusterID(byID.get(earliest));
    let cluster = base;
    for (let suffix = 2; usedClusters.has(cluster); suffix += 1) cluster = `${base}-${suffix}`;
    usedClusters.add(cluster);
    return cluster;
  };
  const grouped = new Set();
  const changed = [];
  for (const group of analysis.clusters) {
    const story = group.articleIDs.map(id => stories.get(id)).find(Boolean);
    const articleIDs = [...new Set([group.mainArticleID, ...(story?.articleIDs ?? []), ...group.articleIDs])];
    const clusterID = story?.clusterID ?? freshClusterID(articleIDs);
    const notification = story?.notification ?? scores[group.mainArticleID].notification;
    for (const id of articleIDs) {
      scores[id].notification = notification;
      grouped.add(id);
    }
    const expanded = { ...group, articleIDs, clusterID };
    assignments.set(clusterID, expanded);
    changed.push(expanded);
  }
  const excluded = new Set([...analysis.marketing, ...analysis.off_topic]);
  for (const id of plan.pending) {
    if (grouped.has(id) || excluded.has(id)) continue;
    const clusterID = freshClusterID([id]);
    assignments.set(clusterID, { clusterID, mainArticleID: id, articleIDs: [id] });
  }
  return { ...analysis, scores, clusters: changed, assignments: [...assignments.values()] };
}

function applyIncrementalGroups(articles, assignments) {
  const ids = new Set(articles.map(articleID));
  const updates = new Map();
  const clusters = new Set();
  for (const group of assignments) {
    if (typeof group.clusterID !== "string" || !group.clusterID.trim()
        || clusters.has(group.clusterID) || !group.articleIDs.includes(group.mainArticleID)) {
      throw new Error("Invalid incremental cluster assignment");
    }
    clusters.add(group.clusterID);
    for (const id of group.articleIDs) {
      if (!ids.has(id) || updates.has(id)) throw new Error("Invalid or duplicate incremental cluster member");
      updates.set(id, { cluster: group.clusterID, cluster_main: id === group.mainArticleID });
    }
  }
  if (updates.size !== ids.size) throw new Error("Incremental assignments must retain every published article");
  // Validate the entire update before changing any article.
  for (const article of articles) Object.assign(article, updates.get(articleID(article)));
}

module.exports = { incrementalPlan, validateIncrementalResponse, expandIncrementalAnalysis, applyIncrementalGroups };
