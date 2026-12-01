import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, mock, test } from "node:test";
import { scrapeToronto, scrapeTorontoComputer, scrapeTorontoPaper, TorontoPaperChallengeError, TorontoPaperTransportError } from "../scripts/scrapers/toronto";
import { createSources, runMonitor, type MonitorDependencies } from "../scripts/scrape-slots";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/toronto-child-candidates.json", import.meta.url), "utf8"));
const hierarchy = JSON.parse(readFileSync(new URL("./fixtures/toronto-ac-hierarchy.json", import.meta.url), "utf8"));
const nullChildIds = JSON.parse(readFileSync(new URL("./fixtures/toronto-null-child-ids.json", import.meta.url), "utf8"));
// Minimal public hierarchy fields captured October 17. The child endpoint
// returns both records on page 1 despite advertising two pages of one record.
const completeChildren = JSON.parse(readFileSync(new URL("./fixtures/toronto-complete-child-pages-2026-10-17.json", import.meta.url), "utf8"));
const nestedGroups = JSON.parse(readFileSync(new URL("./fixtures/toronto-nested-groups-2026-11-04.json", import.meta.url), "utf8"));
const item = (id = 123, format = "paper") => ({
  id, name: `${format === "computer" ? "E" : "P"}-TCF CANADA - 4 modules`,
  status: 0, open_spaces: 1, other_category: { id: format === "computer" ? 367 : 368 },
  start_date: "2026-10-23T00:00:00+00:00",
});
const list = (items: ReturnType<typeof item>[]) => ({ items, page: 1, totalItems: items.length, limit: "300" });
const activity = (id = 129585, status = "Full", children: number[] | null = null) => ({
  id, name: "E-TCF CANADA - 4 modules", number: "SCTCFC231026-MS",
  total_open: 14, already_enrolled: 14,
  parent_activity: children !== null, num_of_sub_activities: children?.length ?? 0,
  sub_activity_ids: children, urgent_message: { status_description: status },
});
const acList = (items: ReturnType<typeof activity>[], field = "activity_items", page = 1, pages = 1, total = items.length) => ({
  headers: { response_code: "0000", page_info: { page_number: page, total_page: pages, total_records: total } },
  body: { [field]: items },
});
const detail = (id: number, status: string, date = "2026-10-23", parent = false) => ({
  headers: { response_code: "0000" },
  body: { detail: { activity_id: id, space_status: status, first_date: date, is_parent_activity: parent } },
});
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const replaceFetch = (handler: (url: string, init?: RequestInit) => Response | Promise<Response>) =>
  mock.method(globalThis, "fetch", async (input, init) => handler(String(input), init));

const inheritedSummary = process.env.GITHUB_STEP_SUMMARY;
beforeEach(() => { delete process.env.GITHUB_STEP_SUMMARY; });
afterEach(() => {
  mock.restoreAll();
  if (inheritedSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
  else process.env.GITHUB_STEP_SUMMARY = inheritedSummary;
});

test("paper CM failure does not prevent independent computer monitoring", async () => {
  replaceFetch(url => url.includes("cm-api") ? response({}, 403) : response(acList([])));
  const [computer, paper] = await Promise.allSettled([scrapeTorontoComputer(), scrapeTorontoPaper()]);
  assert.deepEqual(computer, { status: "fulfilled", value: [] });
  assert.equal(paper.status, "rejected");
});

test("complete Toronto aggregate rejects instead of publishing a partial snapshot", async () => {
  replaceFetch(url => url.includes("cm-api") ? response({}, 403) : response(acList([])));
  await assert.rejects(scrapeToronto, /Toronto coverage is incomplete/);
});

test("computer AC failure does not prevent independent paper monitoring", async () => {
  replaceFetch(url => url.includes("cm-api") ? response(list([])) : response({}, 403));
  const [computer, paper] = await Promise.allSettled([scrapeTorontoComputer(), scrapeTorontoPaper()]);
  assert.equal(computer.status, "rejected");
  assert.deepEqual(paper, { status: "fulfilled", value: [] });
});

test("valid complete empty lists are known empty for their own exam type", async () => {
  replaceFetch(url => response(url.includes("cm-api") ? list([]) : acList([])));
  assert.deepEqual(await scrapeToronto(), []);
});

test("JSON error envelopes cannot become known-empty lists", async () => {
  replaceFetch(() => response({ error: "Access denied" }));
  await assert.rejects(scrapeTorontoComputer, /invalid response/);
  await assert.rejects(scrapeTorontoPaper, /missing items array/);
});

test("HTML challenges remain failed snapshots and log only bounded diagnostic metadata", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  const warnings = mock.method(console, "warn", () => {});
  const secret = "PRIVATE_CHALLENGE_VALUE_MUST_NOT_APPEAR";
  const fetchMock = replaceFetch(() => new Response(`<html><script>${secret}</script></html>`, {
    status: 202,
    headers: {
      "content-type": "text/html; charset=utf-8", "sg-captcha": secret,
      "set-cookie": `challenge=${secret}`, server: "nginx", "x-proxy-cache": "MISS", "retry-after": "30",
    },
  }));
  await assert.rejects(scrapeTorontoPaper, (error: Error) => {
    assert.ok(error instanceof TorontoPaperChallengeError);
    assert.match(error.message, /HTTP 202, text\/html; classification=siteground-challenge/);
    assert.match(error.message, /server=nginx, proxyCache=MISS, retryAfterSeconds=30/);
    assert.doesNotMatch(error.message, new RegExp(secret));
    return true;
  });
  assert.equal(fetchMock.mock.calls.length, 1);
  assert.equal(warnings.mock.calls.length, 0);
  for (const call of warnings.mock.calls) assert.doesNotMatch(String(call.arguments[0]), new RegExp(secret));
});

test("unrecognized HTTP 202 HTML does not become a diagnosed challenge or an empty list", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  replaceFetch(() => new Response("<html>Temporary response</html>", { status: 202, headers: { "content-type": "text/html" } }));
  await assert.rejects(scrapeTorontoPaper, (error: Error) => {
    assert.ok(!(error instanceof TorontoPaperChallengeError));
    assert.match(error.message, /HTTP 202, text\/html; classification=unclassified/);
    return true;
  });
});

test("the known paper challenge also recognizes the fixed SiteGround body path", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  replaceFetch(() => new Response('<html><script src="/.well-known/sgcaptcha/">', {
    status: 202, headers: { "content-type": "text/html" },
  }));
  await assert.rejects(scrapeTorontoPaper, TorontoPaperChallengeError);
});

test("other paper HTTP failures and HTML classifications are not the known challenge", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  const cases = [
    { status: 401, headers: { "content-type": "text/html" }, body: "Unauthorized" },
    { status: 403, headers: { "content-type": "text/html" }, body: "Forbidden" },
    { status: 200, headers: { "content-type": "text/html", "sg-captcha": "1" }, body: "Challenge" },
    { status: 202, headers: { "content-type": "text/html", "cf-mitigated": "challenge" }, body: "Challenge" },
    { status: 202, headers: { "content-type": "application/json", "sg-captcha": "1" }, body: "{invalid" },
  ];
  for (const entry of cases) {
    replaceFetch(() => new Response(entry.body, { status: entry.status, headers: entry.headers }));
    await assert.rejects(scrapeTorontoPaper, (error: Error) => {
      assert.ok(!(error instanceof TorontoPaperChallengeError));
      return true;
    });
  }
});

test("a SiteGround challenge on AC computer discovery cannot receive the paper policy type", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  replaceFetch(() => new Response("Challenge", { status: 202, headers: { "content-type": "text/html", "sg-captcha": "1" } }));
  await assert.rejects(scrapeTorontoComputer, (error: Error) => {
    assert.ok(!(error instanceof TorontoPaperChallengeError));
    assert.match(error.message, /classification=siteground-challenge/);
    return true;
  });
});

test("a SiteGround challenge on paper AC detail remains a normal incomplete snapshot", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  replaceFetch((url) => url.includes("cm-api")
    ? response(list([item(123, "paper")]))
    : new Response("Challenge", { status: 202, headers: { "content-type": "text/html", "sg-captcha": "1" } }));
  await assert.rejects(scrapeTorontoPaper, (error: Error) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.every((cause) => !(cause instanceof TorontoPaperChallengeError)));
    assert.match(error.message, /availability unknown/);
    return true;
  });
});

test("a later valid JSON retry recovers from a transient HTML response", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  let requests = 0;
  replaceFetch(() => ++requests === 1
    ? new Response("<html>Temporary response</html>", { status: 202, headers: { "content-type": "text/html" } })
    : response(list([])));
  assert.deepEqual(await scrapeTorontoPaper(), []);
  assert.equal(requests, 2);
});

const transportError = (code: string) => new TypeError("private request URL must not be logged", {
  cause: Object.assign(new Error("private address must not be logged"), { code }),
});

test("paper transport grace requires three known temporary failures with unchanged retry delays", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    delays.push(Number(delay));
    return originalSetTimeout(callback, 0, ...args);
  });
  const warnings = mock.method(console, "warn", () => {});
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
    "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]) {
    delays.length = 0;
    const calls = replaceFetch(() => { throw transportError(code); });
    await assert.rejects(scrapeTorontoPaper, (error: Error) => {
      assert.ok(error instanceof TorontoPaperTransportError);
      assert.ok(!(error instanceof TorontoPaperChallengeError));
      assert.equal(error.message, `CM API category 368: request failed (errorName=TypeError, transportCodes=${code})`);
      return true;
    });
    assert.equal(calls.mock.calls.length, 3);
    assert.deepEqual(delays, [1500, 3000]);
  }
  for (const call of warnings.mock.calls) assert.doesNotMatch(String(call.arguments[0]), /private/);
});

test("only this request's own deadline is a confirmed timeout without a native transport code", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  const deadlines = mock.method(AbortSignal, "timeout", (milliseconds) => {
    assert.equal(milliseconds, 20_000);
    return AbortSignal.abort(new DOMException("private timeout details", "TimeoutError"));
  });
  const calls = replaceFetch((_url, init) => { throw init!.signal!.reason; });
  await assert.rejects(scrapeTorontoPaper, (error: Error) => {
    assert.ok(error instanceof TorontoPaperTransportError);
    assert.match(error.message, /errorName=TimeoutError, transportCodes=unknown/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(calls.mock.calls.length, 3);
  assert.equal(deadlines.mock.calls.length, 3);
});

test("unknown, permanent and incomplete nested transport errors remain immediate failures without leaking details", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  const warnings = mock.method(console, "warn", () => {});
  const secret = "PRIVATE_URL_TOKEN_ADDRESS_MUST_NOT_APPEAR";
  const cyclic: { name: string; cause?: unknown } = { name: secret };
  cyclic.cause = cyclic;
  const unreadable = Object.assign(new Error(secret), { code: "ECONNRESET" });
  Object.defineProperty(unreadable, "cause", { get: () => { throw new Error(secret); } });
  const cases = [
    new TypeError("fetch failed"),
    ...["ENOTFOUND", "ECONNREFUSED", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "UND_ERR_ABORTED"].map(transportError),
    new DOMException(secret, "TimeoutError"),
    { name: secret, code: secret, message: secret, cause: { name: secret, code: secret, address: secret } },
    new TypeError(secret, { cause: new AggregateError([transportError("ECONNRESET"), new Error(secret)], secret) }),
    new TypeError(secret, { cause: new AggregateError([transportError("ECONNRESET"), transportError("ENOTFOUND")], secret) }),
    new AggregateError([], secret),
    new AggregateError(Array.from({ length: 9 }, () => transportError("ECONNRESET")), secret),
    cyclic,
    unreadable,
  ];
  for (const failure of cases) {
    const calls = replaceFetch(() => { throw failure; });
    await assert.rejects(scrapeTorontoPaper, (error: Error) => {
      assert.ok(!(error instanceof TorontoPaperTransportError));
      assert.ok(!(error instanceof TorontoPaperChallengeError));
      assert.match(error.message, /^CM API category 368: request failed \(errorName=(?:Error|TypeError|AggregateError|TimeoutError|unknown), transportCodes=(?:[A-Z_|]+|unknown)\)$/);
      assert.doesNotMatch(error.message, new RegExp(`${secret}|private`));
      return true;
    });
    assert.equal(calls.mock.calls.length, 3);
  }
  for (const call of warnings.mock.calls) assert.doesNotMatch(String(call.arguments[0]), new RegExp(`${secret}|private`));
});

test("all AggregateError branches must be confirmed temporary before paper transport grace", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  replaceFetch(() => { throw new TypeError("fetch failed", { cause: new AggregateError([
    transportError("ETIMEDOUT"), transportError("ECONNRESET"),
  ]) }); });
  await assert.rejects(scrapeTorontoPaper, (error: Error) => {
    assert.ok(error instanceof TorontoPaperTransportError);
    assert.match(error.message, /transportCodes=ECONNRESET\|ETIMEDOUT/);
    return true;
  });
});

test("mixed failures never promote a final temporary paper transport error", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  for (const first of [() => { throw new TypeError("fetch failed"); }, () => response({}, 503),
    () => new Response("<html>unknown response</html>", { headers: { "content-type": "text/html" } })]) {
    let attempts = 0;
    replaceFetch(() => { if (++attempts === 1) return first(); throw transportError("ECONNRESET"); });
    await assert.rejects(scrapeTorontoPaper, (error: Error) => {
      assert.ok(!(error instanceof TorontoPaperTransportError));
      assert.match(error.message, /transportCodes=ECONNRESET/);
      return true;
    });
    assert.equal(attempts, 3);
  }
});

test("temporary transport recovery returns validated JSON and other Toronto requests never gain grace", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  let attempts = 0;
  replaceFetch(() => { if (++attempts < 3) throw transportError("ECONNRESET"); return response(list([])); });
  assert.deepEqual(await scrapeTorontoPaper(), []);
  assert.equal(attempts, 3);
  replaceFetch(() => { throw transportError("ECONNRESET"); });
  await assert.rejects(scrapeTorontoComputer, (error: Error) => {
    assert.ok(!(error instanceof TorontoPaperTransportError));
    return true;
  });
  replaceFetch(url => { if (url.includes("cm-api")) return response(list([item()])); throw transportError("ECONNRESET"); });
  await assert.rejects(scrapeTorontoPaper, (error: Error) => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors.every(cause => !(cause instanceof TorontoPaperTransportError)));
    return true;
  });
});

test("configured paper transport exhaustion reports DEGRADED and preserves its availability snapshot", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  mock.method(globalThis, "setTimeout", (callback, _delay, ...args) => originalSetTimeout(callback, 0, ...args));
  mock.method(console, "warn", () => {});
  const table = mock.method(console, "table", () => {});
  const source = createSources().find(source => source.key === "toronto" && source.source === "paper")!;
  const now = Date.parse("2026-10-12T01:00:00Z");
  const previous = [{ city: "toronto", exam_type: "P-TCF Canada", slots: [{ id: "keep" }],
    checked_at: new Date(now - 5 * 60_000).toISOString() }];
  const writes: unknown[] = [];
  const io: MonitorDependencies = {
    getPrevState: async city => city === "toronto" ? previous : [],
    upsertState: async (...args) => { assert.equal(args[0], "__monitor_health__"); writes.push(args); },
    notifyDiscord: async () => assert.fail("an unknown snapshot must not notify"),
    runRegistrationReminders: async () => assert.fail("not a reminder source"),
  };
  const calls = replaceFetch(() => { throw transportError("UND_ERR_CONNECT_TIMEOUT"); });
  await runMonitor([source], false, io, () => now);
  assert.equal(calls.mock.calls.length, 3);
  assert.deepEqual(previous[0].slots, [{ id: "keep" }]);
  assert.deepEqual(writes, [["__monitor_health__", "toronto/paper", [{
    version: 1, lastSuccessAt: previous[0].checked_at,
    firstChallengeAt: new Date(now).toISOString(), failureReportedAt: null,
  }], false]]);
  assert.deepEqual(table.mock.calls[0].arguments[0], [{ source: "toronto/paper",
    status: "DEGRADED — within one-hour grace period; state preserved; temporary connection failure" }]);
});



test("paper CM totals, page and limit must establish complete discovery", async () => {
  for (const broken of [{ items: [] }, { ...list([]), totalItems: 2 }, { ...list([]), page: 2 },
    { ...list([]), limit: "20" }, { ...list([]), totalItems: -1 }, list(Array.from({ length: 300 }, (_, i) => item(i + 1)))]) {
    replaceFetch(() => response(broken));
    await assert.rejects(scrapeTorontoPaper, /incomplete or invalid pagination/);
  }
});

test("duplicate or malformed CM paper candidates cannot become a partial snapshot", async () => {
  for (const entries of [[item(), item()], [{ ...item(), id: -1 }], [{ ...item(), name: "Preparation workshop" }],
    [{ ...item(), other_category: { id: 367 } }], [{ ...item(), status: 4 }], [{ ...item(), open_spaces: 0 }]]) {
    replaceFetch(() => response({ ...list([]), items: entries, totalItems: entries.length }));
    await assert.rejects(scrapeTorontoPaper, /duplicate|malformed or unexpected/);
  }
});

test("configured computer source covers all real advertised children without CM or parent false positives", async () => {
  const childIds: number[] = [];
  const calls = replaceFetch((url, init) => {
    assert.ok(!url.includes("cm-api"), "computer must not depend on the challenged CM host");
    if (url.includes("/activities/list")) return response(hierarchy.listing);
    const parentId = new URL(url).pathname.split("/").at(-1)!;
    assert.ok(hierarchy.children[parentId]);
    const body = JSON.parse(String(init?.body));
    const ids = hierarchy.children[parentId].body.sub_activities.map((i: { id: number }) => i.id);
    assert.equal(body.sub_activity_ids, ids.join(","));
    assert.equal(body.open_spots, 0);
    childIds.push(...ids);
    return response(hierarchy.children[parentId]);
  });
  const source = createSources().find(source => source.key === "toronto" && source.source === "computer")!;
  assert.deepEqual(await source.scrape(), []);
  assert.equal(calls.mock.calls.length, 4);
  assert.deepEqual(childIds.sort(), [129585, 129587, 129702]);
  assert.ok(hierarchy.officialCmCandidates.every((id: number) => childIds.includes(id)));
});

test("observed null child IDs use public child discovery and confirm the real Oct16 child", async () => {
  const requests: string[] = [];
  replaceFetch((url, init) => {
    requests.push(url);
    if (url.includes("/activities/list")) return response(acList([nullChildIds.parent]));
    if (url.includes("/activities/subs/129464?")) {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        sub_activity_ids: "", activity_transfer_pattern: {}, open_spots: 0,
      });
      return response(nullChildIds.childrenResponse);
    }
    assert.match(url, /\/activity\/detail\/129465\?/);
    return response(nullChildIds.detailResponse);
  });
  const source = createSources().find(source => source.key === "toronto" && source.source === "computer")!;
  assert.deepEqual(await source.scrape(), [{
    id: "129465", examType: "E-TCF Canada", date: "2026-10-16", availableSeats: 1,
    bookingUrl: "https://anc.ca.apm.activecommunities.com/aftoronto/activity/search/detail/129465",
  }]);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(url => !url.includes("cm-api") && !url.includes("/detail/129464")));
});

test("null ID discovery still rejects missing, extra, duplicate, wrong-format or parent children", async () => {
  for (const children of [[], [activity(11), activity(12)], [activity(11), activity(11)],
    [{ ...activity(11), name: "P-TCF CANADA - 4 modules" }], [activity(11, "", [11])]]) {
    replaceFetch(url => response(url.includes("/activities/list") ? acList([nullChildIds.parent])
      : acList(children, "sub_activities")));
    await assert.rejects(scrapeTorontoComputer, /incomplete|duplicate|unexpected children/);
  }
  replaceFetch(() => response(acList([{ ...nullChildIds.parent, parent_activity: false }])));
  await assert.rejects(scrapeTorontoComputer, /malformed activity hierarchy/);
});

test("null ID discovery traverses every page and enforces its advertised total", async () => {
  const childPages: number[] = [];
  replaceFetch((url, init) => {
    if (url.includes("/activities/list")) return response(acList([{ ...nullChildIds.parent, num_of_sub_activities: 2 }]));
    const page = JSON.parse(new Headers(init?.headers).get("page_info")!).page_number;
    childPages.push(page);
    return response(acList([activity(10 + page)], "sub_activities", page, 2, 2));
  });
  assert.deepEqual(await scrapeTorontoComputer(), []);
  assert.deepEqual(childPages, [1, 2]);
});

test("observed complete Toronto child collection is read once despite synthetic page count", async () => {
  const calls = replaceFetch((url, init) => {
    if (url.includes("/activities/list")) return response(acList([completeChildren.parent]));
    assert.match(url, /\/activities\/subs\/129703\?/);
    assert.equal(JSON.parse(new Headers(init?.headers).get("page_info")!).page_number, 1);
    assert.equal(JSON.parse(String(init?.body)).sub_activity_ids, "129704,129705");
    return response(completeChildren.childrenResponse);
  });
  assert.deepEqual(await scrapeTorontoComputer(), []);
  assert.equal(calls.mock.calls.length, 2);
});

test("a complete child collection still requires concrete detail for an opening", async () => {
  const listing = structuredClone(completeChildren.childrenResponse);
  listing.body.sub_activities[1].urgent_message.status_description = "";
  const details: string[] = [];
  replaceFetch(url => {
    if (url.includes("/activities/list")) return response(acList([completeChildren.parent]));
    if (url.includes("/activities/subs")) return response(listing);
    details.push(url);
    assert.match(url, /\/activity\/detail\/129705\?/);
    return response(detail(129705, "2 openings", "2026-10-30"));
  });
  assert.deepEqual(await scrapeTorontoComputer(), [{
    id: "129705", examType: "E-TCF Canada", date: "2026-10-30", availableSeats: 2,
    bookingUrl: "https://anc.ca.apm.activecommunities.com/aftoronto/activity/search/detail/129705",
  }]);
  assert.equal(details.length, 1);
});

test("complete child responses cannot bypass parent count, identity or uniqueness checks", async () => {
  for (const change of [
    (data: any) => { data.body.sub_activities[1].id = 129704; },
    (data: any) => { data.body.sub_activities[1].id = 999999; },
    (data: any) => { Object.assign(data.body.sub_activities[1], { parent_activity: true, num_of_sub_activities: 1, sub_activity_ids: [] }); },
    (data: any) => { data.body.sub_activities[1].name = "P-TCF CANADA - 4 modules"; },
    (data: any) => { data.body.sub_activities.pop(); data.headers.page_info.total_records = 1; },
  ]) {
    const listing = structuredClone(completeChildren.childrenResponse);
    change(listing);
    replaceFetch(url => response(url.includes("/activities/list") ? acList([completeChildren.parent]) : listing));
    await assert.rejects(scrapeTorontoComputer, /incomplete|duplicate|unexpected|malformed/);
  }
});

test("the child endpoint exception never skips advertised top-level search pages", async () => {
  const pages: number[] = [];
  replaceFetch((_url, init) => {
    const page = JSON.parse(new Headers(init?.headers).get("page_info")!).page_number;
    pages.push(page);
    return response(acList([activity(1), activity(2)], "activity_items", page, 2, 2));
  });
  await assert.rejects(scrapeTorontoComputer, /incomplete or duplicate/);
  assert.deepEqual(pages, [1, 2]);
});

test("observed nested Toronto groups resolve to the concrete Nov6 session without notifying either parent", async () => {
  const detailIds: string[] = [];
  const calls = replaceFetch((url, init) => {
    if (url.includes("/activities/list")) return response(nestedGroups.listing);
    const id = new URL(url).pathname.split("/").at(-1)!;
    if (url.includes("/activities/subs/")) {
      assert.ok(nestedGroups.children[id]);
      assert.equal(JSON.parse(String(init?.body)).sub_activity_ids, id === "129466" ? "129467" : "");
      return response(nestedGroups.children[id]);
    }
    detailIds.push(id);
    assert.equal(id, "129591", "both navigation parents must be excluded even though their detail reports seats");
    return response(nestedGroups.details[id]);
  });
  assert.deepEqual(await scrapeTorontoComputer(), [{
    id: "129591", examType: "E-TCF Canada", date: "2026-11-06", availableSeats: 7,
    bookingUrl: "https://anc.ca.apm.activecommunities.com/aftoronto/activity/search/detail/129591",
  }]);
  assert.deepEqual(detailIds, ["129591"]);
  assert.equal(calls.mock.calls.length, 4);
});

test("nested child discovery still traverses every partial page and confirms only concrete leaves", async () => {
  const pages: number[] = [];
  replaceFetch((url, init) => {
    if (url.includes("/activities/list")) return response(acList([activity(10, "On hold", [11])]));
    if (url.includes("/subs/10?")) return response(acList([
      { ...activity(11, "", []), num_of_sub_activities: 2, sub_activity_ids: null },
    ], "sub_activities"));
    if (url.includes("/subs/11?")) {
      const page = JSON.parse(new Headers(init?.headers).get("page_info")!).page_number;
      pages.push(page);
      return response(acList([activity(11 + page, page === 1 ? "Full" : "")], "sub_activities", page, 2, 2));
    }
    assert.match(url, /\/detail\/13\?/);
    return response(detail(13, "2 openings", "2026-11-06"));
  });
  assert.deepEqual((await scrapeTorontoComputer()).map(slot => [slot.id, slot.availableSeats]), [["13", 2]]);
  assert.deepEqual(pages, [1, 2]);
});

test("nested cycles, cross-branch reuse and incomplete descendants fail the entire computer source", async () => {
  const scenarios = [
    { top: [activity(10, "", [11])], children: { 10: [activity(11, "", [10])], 11: [activity(10, "", [11])] } },
    { top: [activity(10, "", [11, 12])], children: { 10: [activity(11, "", [13]), activity(12, "", [13])], 11: [activity(13)], 12: [activity(13)] } },
    { top: [activity(10, "", [11])], children: { 10: [activity(11, "", [12])], 11: [] } },
    { top: [activity(10, "", [11])], children: { 10: [activity(11, "", [12])], 11: [activity(13)] } },
    { top: [activity(10, "", [11])], children: { 10: [activity(11, "", [12])], 11: [{ ...activity(12), name: "P-TCF CANADA" }] } },
  ];
  for (const scenario of scenarios) {
    replaceFetch(url => {
      if (url.includes("/activities/list")) return response(acList(scenario.top));
      assert.ok(url.includes("/activities/subs/"), "unknown discovery must fail before any detail or result");
      const id = Number(new URL(url).pathname.split("/").at(-1));
      return response(acList((scenario.children as Record<number, ReturnType<typeof activity>[]>)[id], "sub_activities"));
    });
    await assert.rejects(scrapeTorontoComputer, /cyclic|duplicate|incomplete|unexpected/);
  }
});

test("deep or oversized Toronto hierarchies fail within a bounded request budget", async () => {
  let requests = 0;
  replaceFetch(url => {
    requests++;
    if (url.includes("/activities/list")) return response(acList([activity(10, "", [11])]));
    const id = Number(new URL(url).pathname.split("/").at(-1));
    return response(acList([activity(id + 1, "", [id + 2])], "sub_activities"));
  });
  await assert.rejects(scrapeTorontoComputer, /bounded traversal/);
  assert.ok(requests <= 10, "an unending parent chain cannot consume unbounded requests");
  replaceFetch(() => response(acList(Array.from({ length: 501 }, (_, i) => activity(1000 + i, "", [])))));
  await assert.rejects(scrapeTorontoComputer, /bounded traversal/);
});

test("an empty nested navigation group is not availability even with positive aggregate seats", async () => {
  const calls = replaceFetch(url => response(url.includes("/activities/list")
    ? acList([activity(10, "", [11])]) : acList([activity(11, "", [])], "sub_activities")));
  assert.deepEqual(await scrapeTorontoComputer(), []);
  assert.equal(calls.mock.calls.length, 2, "navigation groups must never be sent to detail confirmation");
});

test("failed nested discovery or parent detail preserves existing state and keeps immediate failure", async () => {
  const source = createSources().find(source => source.key === "toronto" && source.source === "computer")!;
  const fail = async () => assert.fail("failed nested coverage must not read/write state or notify");
  for (const mode of ["http", "parent-detail"]) {
    replaceFetch(url => {
      if (url.includes("/activities/list")) return response(nestedGroups.listing);
      const id = new URL(url).pathname.split("/").at(-1)!;
      if (url.includes("/subs/")) {
        if (mode === "http" && id === "129467") return response({}, 403);
        return response(nestedGroups.children[id]);
      }
      return response(detail(129591, "7 openings remaining", "2026-11-06", true));
    });
    await assert.rejects(runMonitor([source], false, {
      getPrevState: fail, upsertState: fail, notifyDiscord: fail, runRegistrationReminders: fail,
    }), /computer \(scrape\)/);
  }
});

test("a parent with no children and a positive aggregate space count is never a candidate", async () => {
  const calls = replaceFetch(() => response(acList([{ ...activity(129464, "", []), total_open: 14, already_enrolled: 13 }])));
  assert.deepEqual(await scrapeTorontoComputer(), []);
  assert.equal(calls.mock.calls.length, 1);
});

test("a closed parent is traversed and its genuinely bookable child is returned", async () => {
  replaceFetch(url => response(url.includes("/activities/list") ? acList([activity(10, "On hold", [11])])
    : url.includes("/subs/") ? acList([activity(11, "")], "sub_activities") : detail(11, "3 openings", "2026-10-24")));
  assert.deepEqual(await scrapeTorontoComputer(), [{
    id: "11", examType: "E-TCF Canada", date: "2026-10-24", availableSeats: 3,
    bookingUrl: "https://anc.ca.apm.activecommunities.com/aftoronto/activity/search/detail/11",
  }]);
});

test("all top-level and child pages must be complete before returning a snapshot", async () => {
  const pages: string[] = [];
  replaceFetch((url, init) => {
    const page = JSON.parse(new Headers(init?.headers).get("page_info")!).page_number;
    const top = url.includes("/activities/list");
    pages.push(`${top ? "top" : "child"}:${page}`);
    return response(top ? acList([activity(page, "On hold", page === 1 ? [11, 12] : [])], "activity_items", page, 2, 2)
      : acList([activity(page + 10)], "sub_activities", page, 2, 2));
  });
  assert.deepEqual(await scrapeTorontoComputer(), []);
  assert.deepEqual(pages, ["top:1", "top:2", "child:1", "child:2"]);
});

test("malformed advertised child counts, IDs and hierarchy metadata fail the source", async () => {
  for (const change of [{ num_of_sub_activities: 2 }, { sub_activity_ids: [11, 11], num_of_sub_activities: 2 },
    { sub_activity_ids: undefined }, { sub_activity_ids: [] }, { parent_activity: undefined }, { parent_activity: false }, { sub_activity_ids: [-1] }]) {
    replaceFetch(() => response(acList([{ ...activity(10, "On hold", [11]), ...change } as ReturnType<typeof activity>])));
    await assert.rejects(scrapeTorontoComputer, /malformed activity hierarchy/);
  }
});

test("missing, duplicate, wrong-format or cyclic children invalidate the entire computer snapshot", async () => {
  for (const children of [[], [activity(12)], [activity(11), activity(11)],
    [{ ...activity(11), name: "P-TCF CANADA - 4 modules" }], [activity(11, "", [11])]]) {
    replaceFetch(url => response(url.includes("/activities/list") ? acList([activity(10, "On hold", [11])])
      : acList(children, "sub_activities")));
    await assert.rejects(scrapeTorontoComputer, /incomplete|duplicate|unexpected children/);
  }
});

test("failed child request cannot return a partial computer snapshot", async () => {
  replaceFetch(url => url.includes("/activities/list") ? response(acList([activity(10, "On hold", [11])])) : response({}, 403));
  await assert.rejects(scrapeTorontoComputer, /AC children of 10/);
});

test("truncated or unstable pagination cannot return a successful empty result", async () => {
  for (const bad of [acList([], "activity_items", 1, 1, 2), acList([activity(1), activity(1)]),
    { ...acList([]), headers: { response_code: "1001" } }]) {
    replaceFetch(() => response(bad));
    await assert.rejects(scrapeTorontoComputer, /incomplete|duplicate|invalid response/);
  }
});

test("invalid Toronto list envelopes expose only bounded structural diagnostics", async () => {
  const secret = "arbitrary-response-text-must-not-leak";
  for (const data of [
    { headers: { response_code: secret, page_info: { page_number: secret, total_page: -1, total_records: secret } }, body: { activity_items: secret } },
    { headers: { response_code: "0007", page_info: { page_number: 1, total_page: 1, total_records: 0 } }, body: { activity_items: [] } },
  ]) {
    const calls = replaceFetch(() => response(data));
    await assert.rejects(scrapeTorontoComputer, error => {
      const message = (error as Error).message;
      assert.match(message, /invalid response or pagination/);
      assert.ok(!message.includes(secret));
      assert.match(message, /responseCode=(?:invalid|0007), itemCount=(?:invalid|0), pageNumber=/);
      return true;
    });
    assert.equal(calls.mock.calls.length, 1, "unknown JSON envelopes must not trigger retries or become empty state");
  }
});

test("paper rows in category30 are not relabeled as computer, while unfamiliar products fail", async () => {
  replaceFetch(() => response(acList([{ ...activity(), name: "P-TCF CANADA - 4 modules" }])));
  assert.deepEqual(await scrapeTorontoComputer(), []);
  replaceFetch(() => response(acList([{ ...activity(), name: "TCF preparation" }])));
  await assert.rejects(scrapeTorontoComputer, /unrecognized TCF product/);
});

test("a detail response unexpectedly identifying a parent cannot generate an opening", async () => {
  replaceFetch(url => response(url.includes("/activities/list") ? acList([activity(129464, "")]) : fixture.parentDetail));
  await assert.rejects(scrapeTorontoComputer, (error: AggregateError) => {
    assert.match(error.errors[0].message, /parent aggregate/); return true;
  });
});

test("missing parent metadata and mismatched IDs fail rather than accepting ambiguous detail", async () => {
  for (const change of [{ is_parent_activity: undefined }, { is_parent_activity: "false" }, { activity_id: undefined }, { activity_id: 99 }]) {
    const data = detail(129585, "1 opening"); Object.assign(data.body.detail, change);
    replaceFetch(url => response(url.includes("/activities/list") ? acList([activity(129585, "")]) : data));
    await assert.rejects(scrapeTorontoComputer, /availability unknown/);
  }
});

test("one failed detail rejects the exam type including other apparently open children", async () => {
  replaceFetch(url => url.includes("/activities/list") ? response(acList([activity(1, ""), activity(2, "")]))
    : url.includes("/detail/1?") ? response(detail(1, "3 openings")) : response({}, 403));
  await assert.rejects(scrapeTorontoComputer, /detail check\(s\) failed; availability unknown/);
});

test("missing, unknown or unsuccessful detail cannot generate an opening", async () => {
  for (const data of [detail(129585, ""), detail(129585, "Ask the centre"), { headers: { response_code: "0000" }, body: {} },
    { ...detail(129585, "1 opening"), headers: { response_code: "1001" } }]) {
    replaceFetch(url => response(url.includes("/activities/list") ? acList([activity(129585, "")]) : data));
    await assert.rejects(scrapeTorontoComputer, /availability unknown/);
  }
});

test("unknown dates fail; concrete activity numbers can fill a missing detail date", async () => {
  replaceFetch(url => response(url.includes("/activities/list") ? acList([{ ...activity(129585, ""), number: "invalid" }]) : detail(129585, "3 openings", "")));
  await assert.rejects(scrapeTorontoComputer, /availability unknown/);
  replaceFetch(url => response(url.includes("/activities/list") ? acList([activity(129585, "")]) : detail(129585, "3 openings", "")));
  assert.equal((await scrapeTorontoComputer())[0].date, "2026-10-23");
});

test("paper retains its CM source, exam type and times while confirming a child detail", async () => {
  replaceFetch(url => {
    if (url.includes("cm-api")) {
      assert.equal(new URL(url).searchParams.get("othercategory"), "368");
      return response({ ...list([item()]), items: [{ ...item(), date_patterns: [{
        activity_start_date: "2026-11-20", activity_start_time: "9:00:00", activity_end_time: "12:00:00",
      }] }] });
    }
    return response(detail(123, "2 openings", "2026-11-20"));
  });
  const [slot] = await scrapeTorontoPaper();
  assert.equal(slot.examType, "P-TCF Canada"); assert.equal(slot.startTime, "09:00"); assert.equal(slot.endTime, "12:00");
});

test("configured computer child failure preserves state; verified empty hierarchy alone clears it", async () => {
  const source = createSources().find(source => source.key === "toronto" && source.source === "computer")!;
  const writes: unknown[] = [];
  const io: MonitorDependencies = {
    getPrevState: async () => [{ city: "toronto", exam_type: "E-TCF Canada", slots: [{ id: "129464" }] }],
    upsertState: async (...args) => { writes.push(args); },
    notifyDiscord: async () => assert.fail("no notification is due"),
    runRegistrationReminders: async () => assert.fail("not a reminder source"),
  };
  replaceFetch(url => url.includes("/activities/list") ? response(acList([activity(10, "On hold", [11])])) : response({}, 403));
  await assert.rejects(runMonitor([source], false, io), /computer \(scrape\)/);
  assert.deepEqual(writes, []);
  replaceFetch(() => response(acList([activity(129464, "", [])])));
  await runMonitor([source], false, io);
  assert.deepEqual(writes, [["toronto", "E-TCF Canada", [], false]]);
});

test("incomplete null ID discovery preserves the previous computer snapshot", async () => {
  const source = createSources().find(source => source.key === "toronto" && source.source === "computer")!;
  const io: MonitorDependencies = {
    getPrevState: async () => [{ city: "toronto", exam_type: "E-TCF Canada", slots: [{ id: "keep" }] }],
    upsertState: async () => assert.fail("an unknown snapshot must not be persisted"),
    notifyDiscord: async () => assert.fail("an unknown snapshot must not notify"),
    runRegistrationReminders: async () => assert.fail("not a reminder source"),
  };
  for (const childResponse of [response(acList([], "sub_activities")), response({}, 403)]) {
    replaceFetch(url => url.includes("/activities/list") ? response(acList([nullChildIds.parent])) : childResponse.clone());
    await assert.rejects(runMonitor([source], false, io), /computer \(scrape\)/);
  }
});

test("computer ignores positive capacity before enrolment opens, then returns those same child IDs", async () => {
  const group = activity(132922, "", [132923, 132924]);
  let gate = "2026-12-01 10:00:00";
  const existing = activity(132999, "");
  const child = (id: number) => ({
    ...activity(id, ""), number: "SCTCFC080127-OV",
    activity_online_start_time: gate,
    action_link: { label: gate ? "" : "Enroll Now" },
    total_open: 6,
  });
  const f = replaceFetch(url => {
    if (url.includes("/activities/list")) return response(acList([group, existing]));
    if (url.includes("/activities/subs/")) return response(acList([child(132923), child(132924)], "sub_activities"));
    const id = Number(url.match(/detail\/(\d+)/)?.[1]);
    return response(detail(id, "6 openings remaining", "2027-01-08"));
  });
  assert.deepEqual((await scrapeTorontoComputer()).map(x => x.id), ["132999"]);
  assert.equal(f.mock.calls.some(call => String(call.arguments[0]).includes("/detail/132923")), false);
  gate = "";
  assert.deepEqual((await scrapeTorontoComputer()).map(x => x.id), ["132923", "132924", "132999"]);
  gate = "unexpected provider value";
  await assert.rejects(scrapeTorontoComputer, /malformed activity hierarchy/);
});
