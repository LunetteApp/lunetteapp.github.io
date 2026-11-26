const assert = require("node:assert/strict");
const test = require("node:test");
const { attachArticleMetadata } = require("../build-news");
const { emptyHistory, upsertHistoryRecord, validateArticleHistory } = require("../news-history");

const now = new Date("2026-11-26T12:00:00Z");
const imagePage = '<html><meta property="og:image" content="/watch.jpg"></html>';
const fixture = () => ({ title: "A watch", url: "https://example.com/watch", lang: "en" });

for (const failure of ["unreachable", "timeout"]) {
  test(`${failure} is retried after one hour, including legacy permanent skip flags`, async () => {
    const item = fixture();
    const history = emptyHistory();
    const record = upsertHistoryRecord(history, item, now);
    record.skip_image_lookup = true;
    let calls = 0;
    const fetchPage = async () => {
      calls++;
      if (calls > 1) return imagePage;
      if (failure === "timeout") throw new Error("timeout");
      return null;
    };
    const run = at => attachArticleMetadata([item], null, history, at, 10, { fetchPage });
    await run(now);
    assert.equal(calls, 1);
    assert.notEqual(history.articles[item.url].skip_image_lookup, true);
    assert.equal(history.articles[item.url].image_lookup_retry_after, "2026-11-26T13:00:00.000Z");
    assert.doesNotThrow(() => validateArticleHistory(history));
    await run(new Date(now.getTime() + 30 * 60_000));
    assert.equal(calls, 1);
    await run(new Date(now.getTime() + 3600_000));
    assert.equal(calls, 2);
    assert.equal(item.image, "https://example.com/watch.jpg");
    assert.equal(history.articles[item.url].image_lookup_retry_after, undefined);
    assert.equal(history.articles[item.url].skip_image_lookup, undefined);
  });
}

test("a reachable page without an image is checked again after 24 hours", async () => {
  const item = fixture();
  const history = emptyHistory();
  let calls = 0;
  const fetchPage = async () => ++calls === 1 ? "<html>No social image</html>" : imagePage;
  const run = at => attachArticleMetadata([item], null, history, at, 10, { fetchPage });
  await run(now);
  assert.equal(history.articles[item.url].skip_image_lookup, true);
  await run(new Date(now.getTime() + 23 * 3600_000));
  assert.equal(calls, 1);
  await run(new Date(now.getTime() + 24 * 3600_000));
  assert.equal(calls, 2);
  assert.equal(item.image, "https://example.com/watch.jpg");
});

test("feed and cached images never trigger an article-page lookup", async () => {
  const item = fixture();
  const cached = { items: [{ ...item, image: "https://example.com/cached.jpg" }] };
  await attachArticleMetadata([item], cached, emptyHistory(), now, 10, {
    fetchPage: () => { throw new Error("Unexpected network request"); }
  });
  assert.equal(item.image, cached.items[0].image);
});
