const test = require("node:test");
const assert = require("node:assert/strict");

const {
  INSTRUCTIONS,
  analyseArticles,
  analysisPrompt,
  applyClusterGroups,
  normalizeAnalysis,
  resolveClusters,
  resolveMarketing,
  withoutArticles
} = require("../analyze-news");
const { resolveLLMConfig } = require("../llm-provider");
const {
  compactArticleID,
  normalizeEventNotifications,
  singletonClusterID
} = require("../news-utils");

function article({
  title,
  url,
  source = "Example Watches",
  lang = "en",
  published = "2026-08-02T10:00:00.000Z",
  preview = "",
  cluster
}) {
  return {
    title,
    url,
    source_name: source,
    lang,
    published_at: published,
    peek_preview: preview,
    cluster
  };
}

function historyFor(articles) {
  return {
    articles: Object.fromEntries(articles.map((item) => [item.url, {}]))
  };
}

test("CSV input retains short previews, titles, sources and languages without article URLs", () => {
  const articles = [article({
    title: "  A precise\nwatch headline  ",
    url: "https://example.com/never-send-this-url",
    source: "Trusted Watch Source",
    lang: "IT",
    preview: "First-hand photos and specifications. https://example.com/tracking"
  })];

  const prompt = analysisPrompt(articles, new Date("2026-08-02T12:34:00.000Z"));

  assert.match(prompt, /Sources: \{"0":"Trusted Watch Source"\}/);
  assert.match(prompt, /^id,published_utc,source_id,language,categories,title,preview$/m);
  assert.match(prompt, /^0,2026-08-02 10:00,0,it,none,A precise watch headline,First-hand photos and specifications\. \[link\]$/m);
  assert.doesNotMatch(prompt, /never-send-this-url/);
  assert.doesNotMatch(prompt, /example\.com\/tracking/);
});

test("CSV escapes punctuation, preserves topic evidence and reuses source IDs", () => {
  const first = {
    ...article({
      title: 'New "Diver", Édition',
      url: "https://example.com/first",
      source: 'Watch, "Journal"',
      lang: "FR",
      published: "2026-08-02T12:30:45+02:00",
      preview: 'A "first-hand" report, with photos.\nMovement specs.'
    }),
    categories: ["Sponsored content", "Dive watches, reviews"]
  };
  const second = article({
    title: "Another watch story",
    url: "https://example.com/second",
    source: first.source_name,
    lang: "DE",
    published: "invalid"
  });
  const third = article({
    title: "Independent interview",
    url: "https://example.com/third",
    source: "  ",
    lang: ""
  });
  const prompt = analysisPrompt([first, second, third], new Date("2026-08-02T12:34:00Z"), [1]);

  const dictionary = JSON.parse(prompt.split("\n").find(line => line.startsWith("Sources: ")).slice(9));
  assert.deepEqual(dictionary, { 0: 'Watch, "Journal"', 1: "unknown" });
  assert.ok(prompt.includes('0,2026-08-02 10:30,0,fr,"Sponsored content, Dive watches, reviews","New ""Diver"", Édition","A ""first-hand"" report, with photos. Movement specs."'));
  assert.ok(prompt.includes("1,unknown,0,de,none,Another watch story,none"));
  assert.ok(prompt.includes("2,2026-08-02 10:00,1,unknown,none,Independent interview,none"));
  assert.match(prompt, /Score lines: 1\./);
});

test("the prompt ranks fresh stories without a minimum notification score", () => {
  assert.match(INSTRUCTIONS, /at most one notification per hour/);
  assert.match(INSTRUCTIONS, /ordering signal, not a pass\/fail judgment/);
  assert.match(INSTRUCTIONS, /specific new watch release or other timely, substantive watch news/);
  assert.match(INSTRUCTIONS, /same\s+notification score/);
  assert.match(INSTRUCTIONS, /first element of lines/);
  assert.match(INSTRUCTIONS, /shortened brand name/);
  assert.match(INSTRUCTIONS, /Moser's Repeater is Cosmic/);
});

test("production title analysis defaults to gpt-5.4 with medium reasoning", () => {
  const config = resolveLLMConfig({ LLM_API_KEY: "test-key" });
  assert.equal(config.model, "gpt-5.4");
  assert.equal(config.reasoningEffort, "medium");
});

test("empty workflow price variables do not override gpt-5.4 pricing with zero", () => {
  const config = resolveLLMConfig({
    LLM_API_KEY: "test-key",
    LLM_PRICE_INPUT: "",
    LLM_PRICE_OUTPUT: "  ",
    LLM_PRICE_CACHED_INPUT: ""
  });

  assert.deepEqual(config.prices, {
    input: 2.5,
    output: 15,
    cachedInput: 0.25
  });
});

test("one analysis call scores, clusters, and chooses the main title without inflating quality", async () => {
  const articles = [
    article({
      title: "Coming Soon: Acme Diver",
      url: "https://general.example/acme-teaser",
      source: "General News"
    }),
    article({
      title: "Introducing the Acme Diver Ref. 123 with full specifications",
      url: "https://specialist.example/acme-diver-123",
      source: "Specialist Watches"
    }),
    article({
      title: "A history of marine chronometers",
      url: "https://history.example/marine-chronometers",
      source: "Horology Review"
    })
  ];
  const requests = [];
  const request = async (payload) => {
    requests.push(payload);
    return {
      message: {
        content: JSON.stringify({
          scores: [[90, 70], [80, 65], [75, 20]],
          marketing: [], off_topic: [],
          clusters: [{ story: "Acme Diver Ref. 123", lines: [1, 0] }]
        })
      }
    };
  };

  const result = await analyseArticles(articles, "test-model", request);
  const teaserID = compactArticleID(articles[0].url);
  const mainID = compactArticleID(articles[1].url);

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].outputSchema.properties.clusters.items.properties.main_line,
    undefined
  );
  assert.equal(
    requests[0].outputSchema.properties.clusters.items.properties.cluster_main,
    undefined
  );
  assert.match(requests[0].messages[1].content, /"1":"Specialist Watches"/);
  assert.doesNotMatch(requests[0].messages[1].content, /specialist\.example/);
  assert.equal(result.clusters[0].mainArticleID, mainID);
  assert.deepEqual(result.clusters[0].articleIDs, [mainID, teaserID]);
  assert.equal(result.scores[teaserID].notification, 65);
  assert.equal(result.scores[mainID].notification, 65);
  assert.equal(result.scores[mainID].quality, 80);
  assert.equal(result.scores[teaserID].quality, 90);
});

test("a clustering-only run retains scores and accepts an empty score response", async () => {
  const articles = [
    {
      ...article({ title: "Moser Cosmic Rain", url: "https://one.example/moser" }),
      score_quality: 70,
      score_notif: 44
    },
    {
      ...article({ title: "Moser's Repeater is Cosmic", url: "https://two.example/moser" }),
      score_quality: 80,
      score_notif: 46
    }
  ];
  const requests = [];
  const result = await analyseArticles(articles, "test-model", async (payload) => {
    requests.push(payload);
    return {
      message: {
        content: JSON.stringify({
          scores: [],
          marketing: [], off_topic: [],
          clusters: [{ story: "Moser Cosmic Rain", lines: [1, 0] }]
        })
      }
    };
  });
  const firstID = compactArticleID(articles[0].url);
  const mainID = compactArticleID(articles[1].url);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].outputSchema.properties.scores.maxItems, 0);
  assert.match(requests[0].messages[1].content, /Score lines: none/);
  assert.equal(result.scores[firstID].notification, 46);
  assert.equal(result.scores[mainID].notification, 46);
  assert.equal(result.scores[mainID].quality, 80);
});

test("an incremental run requests and maps scores only for unscored lines", async () => {
  const articles = [
    {
      ...article({ title: "Already scored", url: "https://one.example/scored" }),
      score_quality: 72,
      score_notif: 35
    },
    {
      ...article({ title: "New article", url: "https://two.example/new" }),
      score_quality: -1,
      score_notif: -1
    }
  ];
  const requests = [];
  const result = await analyseArticles(articles, "test-model", async (payload) => {
    requests.push(payload);
    return {
      message: {
        content: JSON.stringify({ scores: [[81, 62]], marketing: [], off_topic: [], clusters: [] })
      }
    };
  });

  assert.equal(requests[0].outputSchema.properties.scores.maxItems, 1);
  assert.match(requests[0].messages[1].content, /Score lines: 1/);
  assert.deepEqual(result.scores[compactArticleID(articles[0].url)], {
    quality: 72,
    notification: 35
  });
  assert.deepEqual(result.scores[compactArticleID(articles[1].url)], {
    quality: 81,
    notification: 62
  });
});

test("forced rescoring replaces retained scores for every article", async () => {
  const articles = [
    {
      ...article({ title: "First release", url: "https://example.com/first" }),
      score_quality: 70,
      score_notif: 18
    },
    {
      ...article({ title: "Second release", url: "https://example.com/second" }),
      score_quality: 72,
      score_notif: 22
    }
  ];
  const requests = [];
  const result = await analyseArticles(articles, "test-model", async (payload) => {
    requests.push(payload);
    return {
      message: {
        content: JSON.stringify({ scores: [[70, 64], [72, 68]], marketing: [], off_topic: [], clusters: [] })
      }
    };
  }, { forceRescoring: true });

  assert.equal(requests[0].outputSchema.properties.scores.maxItems, 2);
  assert.match(requests[0].messages[1].content, /Score lines: 0, 1/);
  assert.equal(result.scores[compactArticleID(articles[0].url)].notification, 64);
  assert.equal(result.scores[compactArticleID(articles[1].url)].notification, 68);
});

test("forced rescoring retries an incomplete response instead of retaining old scores", async () => {
  const articles = [0, 1].map(index => ({
    ...article({ title: `Release ${index}`, url: `https://example.com/${index}` }),
    score_quality: 50,
    score_notif: 20
  }));
  const before = structuredClone(articles);
  const requests = [];
  const result = await analyseArticles(articles, "test-model", async request => {
    requests.push(request);
    return { message: { content: JSON.stringify({
      scores: requests.length === 1 ? [[80, 60]] : [[80, 60], [90, 70]],
      marketing: [], off_topic: [], clusters: []
    }) } };
  }, { forceRescoring: true });

  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /exactly 2/);
  assert.deepEqual(articles.map(item => result.scores[compactArticleID(item.url)]), [
    { quality: 80, notification: 60 }, { quality: 90, notification: 70 }
  ]);
  assert.deepEqual(articles, before);
});

test("full analysis rejects malformed scores before retained scores or clusters can mask them", () => {
  const articles = [0, 1].map(index => ({
    url: `https://example.com/${index}`, score_quality: 50, score_notif: 20
  }));
  const ids = articles.map(item => compactArticleID(item.url));
  for (const scores of [
    null, [], [[80, 60]], [[80, 60], [90, 70], [50, 40]],
    [[80, 60, 10], [90, 70]], [{ quality: 80, notification: 60 }, [90, 70]],
    [[80, 60], [90, "70"]], [[80, 60], [90, 70.5]],
    [[80, 60], [90, -1]], [[80, 60], [90, 101]]
  ]) {
    assert.throws(() => normalizeAnalysis({
      scores, marketing: [], off_topic: [], clusters: [{ lines: [0, 1] }]
    }, ids, articles), /exactly 2 score pairs of integers from 0 to 100/, JSON.stringify(scores));
  }
});

test("the same call names the marketing lines it wants removed", async () => {
  const articles = [
    article({
      title: "Introducing the Acme Diver Ref. 123",
      url: "https://specialist.example/acme-diver-123"
    }),
    article({
      title: "Win an Acme Diver - Enter Our Reader Giveaway",
      url: "https://general.example/acme-giveaway"
    })
  ];

  const result = await analyseArticles(articles, "test-model", async () => ({
    message: {
      content: JSON.stringify({
        scores: [[75, 55], [10, 5]],
        marketing: [1], off_topic: [],
        clusters: []
      })
    }
  }));

  assert.deepEqual(result.marketing, [compactArticleID(articles[1].url)]);
});

test("a cluster loses a marketing member and keeps the next line as its main", () => {
  const groups = withoutArticles([
    { story: "Advert first", mainArticleID: "a", articleIDs: ["a", "b", "c"] },
    { story: "Pair", mainArticleID: "d", articleIDs: ["d", "e"] }
  ], new Set(["a", "e"]));

  assert.deepEqual(groups, [
    { story: "Advert first", mainArticleID: "b", articleIDs: ["b", "c"] }
  ]);
});

test("marketing lines outside the list are rejected", () => {
  assert.throws(() => resolveMarketing([2], ["a", "b"]), /valid line number/);
  assert.deepEqual(resolveMarketing([1, 1], ["a", "b"]), ["b"]);
});

test("the prompt tells the model to judge purpose rather than tone", () => {
  assert.match(INSTRUCTIONS, /MARKETING/);
  assert.match(INSTRUCTIONS, /Judge purpose, not tone/);
  assert.match(INSTRUCTIONS, /removed from the feed entirely/);
});

test("the first cluster element is the main title", () => {
  const [group] = resolveClusters(
    [{ story: "Acme Diver", lines: [2, 0, 1] }],
    ["a", "b", "c"]
  );

  assert.equal(group.mainArticleID, "c");
  assert.deepEqual(group.articleIDs, ["c", "a", "b"]);
});

test("a line claimed by two clusters stays in the first", () => {
  const groups = resolveClusters([
    { story: "First", lines: [0, 1] },
    { story: "Second", lines: [2, 1, 3] }
  ], ["a", "b", "c", "d"]);

  assert.deepEqual(groups, [
    { story: "First", mainArticleID: "a", articleIDs: ["a", "b"] },
    { story: "Second", mainArticleID: "c", articleIDs: ["c", "d"] }
  ]);
});

test("an established cluster id survives when a new duplicate is added", () => {
  const articles = [
    article({
      title: "Acme Diver announcement",
      url: "https://one.example/acme",
      published: "2026-08-01T10:00:00.000Z",
      cluster: "stable-story-id"
    }),
    article({
      title: "Acme Diver hands-on",
      url: "https://two.example/acme",
      published: "2026-08-01T11:00:00.000Z",
      cluster: "stable-story-id"
    }),
    article({
      title: "Acme Diver specifications",
      url: "https://three.example/acme",
      published: "2026-08-02T09:00:00.000Z"
    })
  ];
  articles[2].cluster = singletonClusterID(articles[2]);
  const ids = articles.map((item) => compactArticleID(item.url));

  applyClusterGroups(articles, [{
    story: "Acme Diver",
    mainArticleID: ids[1],
    articleIDs: [ids[1], ids[0], ids[2]]
  }]);

  assert.deepEqual(articles.map((item) => item.cluster), [
    "stable-story-id",
    "stable-story-id",
    "stable-story-id"
  ]);
  assert.deepEqual(articles.map((item) => item.cluster_main), [false, true, false]);
});

test("one surviving old member keeps the event id and prevents a late release alert", () => {
  const earlier = article({
    title: "Panerai Luminor 42mm launch",
    url: "https://old.example/panerai",
    published: "2026-09-22T13:00:00.000Z",
    cluster: "original-panerai-event"
  });
  earlier.score_quality = 99;
  earlier.score_notif = 54;
  const later = article({
    title: "New: Panerai Luminor 42mm PAM01710",
    url: "https://new.example/panerai",
    published: "2026-09-26T13:30:00.000Z"
  });
  later.cluster = singletonClusterID(later);
  later.score_quality = 65;
  later.score_notif = 63;
  const articles = [earlier, later];
  const history = historyFor(articles);
  history.articles[earlier.url] = {
    event_cluster_id: "original-panerai-event",
    event_first_published_at: "2026-09-22T13:00:00.000Z"
  };
  const ids = articles.map((item) => compactArticleID(item.url));

  applyClusterGroups(articles, [{
    story: "Panerai Luminor 42mm",
    mainArticleID: ids[1],
    articleIDs: [ids[1], ids[0]]
  }]);
  normalizeEventNotifications(articles, new Date("2026-09-26T15:00:00.000Z"), history);

  assert.deepEqual(articles.map((item) => item.cluster), [
    "original-panerai-event", "original-panerai-event"
  ]);
  assert.deepEqual(articles.map((item) => history.articles[item.url].event_first_published_at), [
    "2026-09-22T13:00:00.000Z", "2026-09-22T13:00:00.000Z"
  ]);
  assert.equal(Object.hasOwn(later, "event_first_published_at"), false);
  assert.equal(later.score_notif, 34);
  assert.equal(later.score_quality, 65);
});

test("a genuinely new event keeps its fresh notification score", () => {
  const articleItem = article({
    title: "A new Panerai development",
    url: "https://new.example/development",
    published: "2026-09-26T13:30:00.000Z"
  });
  articleItem.score_notif = 72;
  const history = historyFor([articleItem]);
  applyClusterGroups([articleItem], []);
  normalizeEventNotifications([articleItem], new Date("2026-09-26T15:00:00.000Z"), history);

  assert.equal(articleItem.score_notif, 72);
  assert.equal(history.articles[articleItem.url].event_first_published_at, "2026-09-26T13:30:00.000Z");
});

test("splitting an incorrect old cluster gives a distinct story its own date", () => {
  const articleItem = article({
    title: "A separate announcement",
    url: "https://new.example/separate",
    published: "2026-09-26T13:30:00.000Z",
    cluster: "incorrect-old-cluster"
  });
  articleItem.score_notif = 72;
  const history = historyFor([articleItem]);
  history.articles[articleItem.url] = {
    event_cluster_id: "incorrect-old-cluster",
    event_first_published_at: "2026-09-22T13:00:00.000Z"
  };
  // Two surviving members being split is evidence of a corrected grouping.
  // A lone survivor instead needs to keep the event's established identity.
  const other = article({ title: "The original announcement", url: "https://old.example/original",
    published: "2026-09-22T13:00:00.000Z", cluster: "incorrect-old-cluster" });
  applyClusterGroups([articleItem, other], []);
  normalizeEventNotifications([articleItem], new Date("2026-09-26T15:00:00.000Z"), history);

  assert.equal(articleItem.score_notif, 72);
  assert.equal(history.articles[articleItem.url].event_first_published_at, "2026-09-26T13:30:00.000Z");
});

test("a historical cluster reduced to one member preserves its id and original event age", () => {
  const survivor = article({ title: "Later report", url: "https://example.com/survivor",
    published: "2026-09-26T13:00:00.000Z", cluster: "established-event" });
  survivor.score_notif = 75;
  const history = historyFor([survivor]);
  history.articles[survivor.url] = { event_cluster_id: "established-event",
    event_first_published_at: "2026-09-22T13:00:00.000Z" };

  applyClusterGroups([survivor], []);
  normalizeEventNotifications([survivor], new Date("2026-09-26T15:00:00.000Z"), history);

  assert.equal(survivor.cluster, "established-event");
  assert.equal(survivor.cluster_main, true);
  assert.equal(survivor.score_notif, 34);
  assert.equal(history.articles[survivor.url].event_first_published_at, "2026-09-22T13:00:00.000Z");
  // A new report arriving on a later run must still join this event identity.
  const followup = article({ title: "Another report", url: "https://example.com/followup" });
  const ids = [survivor, followup].map(item => compactArticleID(item.url));
  applyClusterGroups([survivor, followup], [{ articleIDs: ids }]);
  assert.deepEqual([survivor.cluster, followup.cluster], ["established-event", "established-event"]);
});

test("a member dropped from an inherited cluster does not become a second main", () => {
  const seed = article({
    title: "Seed report",
    url: "https://seed.example/story",
    published: "2026-08-13T04:00:00.000Z"
  });
  const clusterID = singletonClusterID(seed);
  const articles = [
    { ...seed, cluster: clusterID },
    article({
      title: "Follow-up report",
      url: "https://two.example/story",
      published: "2026-08-14T13:00:00.000Z",
      cluster: clusterID
    }),
    article({
      title: "Third report",
      url: "https://three.example/story",
      published: "2026-08-17T08:00:00.000Z",
      cluster: clusterID
    })
  ];
  const ids = articles.map((item) => compactArticleID(item.url));

  // The model regroups only the two later reports, leaving the seed out.
  applyClusterGroups(articles, [{
    story: "Follow-up",
    mainArticleID: ids[1],
    articleIDs: [ids[1], ids[2]]
  }]);

  assert.equal(articles[1].cluster, clusterID);
  assert.equal(articles[2].cluster, clusterID);
  assert.notEqual(articles[0].cluster, clusterID);
  assert.deepEqual(articles.map((item) => item.cluster_main), [true, true, false]);
  const perCluster = new Map();
  for (const item of articles) {
    const mains = perCluster.get(item.cluster) ?? 0;
    perCluster.set(item.cluster, mains + (item.cluster_main ? 1 : 0));
  }
  for (const mains of perCluster.values()) assert.equal(mains, 1);
});

test("JavaScript marks singleton stories as their own cluster main", () => {
  const articles = [article({
    title: "A standalone watch story",
    url: "https://one.example/standalone"
  })];

  applyClusterGroups(articles, []);

  assert.equal(articles[0].cluster_main, true);
});
