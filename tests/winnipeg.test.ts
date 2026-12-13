import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parseWinnipeg, scrapeWinnipeg, WINNIPEG_PAGE, WINNIPEG_REGISTRATION, WinnipegPublishedDatesError, WinnipegReleaseNoticeError } from "../scripts/scrapers/winnipeg";
import { formatSlotNotification } from "../src/lib/discord";

const observed = readFileSync(new URL("./fixtures/winnipeg-next-sessions.html", import.meta.url), "utf8");
const publishedDates = readFileSync(new URL("./fixtures/winnipeg-published-dates-2026-10-10.html", import.meta.url), "utf8");
const paragraphDates = readFileSync(new URL("./fixtures/winnipeg-paragraph-dates-2026-10-11.html", import.meta.url), "utf8");
const countedParagraphs = readFileSync(new URL("./fixtures/winnipeg-counted-paragraphs-2026-10-17.html", import.meta.url), "utf8");
const announcementOnly = readFileSync(new URL("./fixtures/winnipeg-announcement-only-2026-10-20.html", import.meta.url), "utf8");
const publishedSchedule = readFileSync(new URL("./fixtures/winnipeg-published-schedule-2026-10-24.html", import.meta.url), "utf8");
const soldOutNotice = readFileSync(new URL("./fixtures/winnipeg-sold-out-2026-11-08.html", import.meta.url), "utf8");
const soldOutSameDay = readFileSync(new URL("./fixtures/winnipeg-sold-out-2026-11-09.html", import.meta.url), "utf8");
const page = (sessions: string, options: { context?: string; registration?: string; boundary?: string } = {}) =>
  `<h2>${options.context ?? "TCF CANADA"}</h2><section><h2>Next sessions</h2>${sessions}`
  + `<h2>${options.boundary ?? "Next dates will be announced on"}</h2><h2>October 09, 2026 at 5 PM</h2>`
  + `<a href="${options.registration ?? WINNIPEG_REGISTRATION}">Registration</a></section>`;
const session = (value: string) => `<h3>${value}</h3>`;
const htmlResponse = (html: string, status = 200) => new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });

test("Winnipeg reads all three observed published sessions without inventing a sitting year", () => {
  const slots = parseWinnipeg(observed);
  assert.deepEqual(slots.map(slot => [slot.date, slot.availableSeats]), [["November 3", 1], ["November 4", 2], ["November 10", 1]]);
  assert.ok(slots.every(slot => slot.examType === "TCF Canada" && slot.bookingUrl === WINNIPEG_REGISTRATION));
  assert.equal(new Set(slots.map(slot => slot.id)).size, 3);
  assert.ok(slots.every(slot => !slot.date.includes("2026") && !slot.date.includes("October")));
});

test("Winnipeg reads the October 10 positive availability list without inventing years or seat counts", () => {
  const slots = parseWinnipeg(publishedDates);
  assert.deepEqual(slots.map(slot => slot.date), ["November 19", "November 23", "November 24", "November 25", "November 27", "December 1", "December 2", "December 4"]);
  assert.ok(slots.every(slot => slot.examType === "TCF Canada" && slot.bookingUrl === WINNIPEG_REGISTRATION));
  assert.ok(slots.every(slot => !Object.hasOwn(slot, "availableSeats") && !/20\d\d/.test(slot.date)));
  assert.equal(new Set(slots.map(slot => slot.id)).size, 8);
  const message = formatSlotNotification("Winnipeg · 温尼伯", "TCF Canada", slots, {
    kind: "published-availability", sourceUrl: WINNIPEG_PAGE,
    caveat: "未注明年份的场次，请在报名时向考点确认。需提交报名表、付款并由考点确认，非即时锁位。",
  });
  assert.match(message, /官网公布场次（余位未披露，请向考点确认）/);
  assert.match(message, /November 19/);
  assert.match(message, /December 4/);
  assert.doesNotMatch(message, /个名额|undefined|2026/);
});

test("Winnipeg's uncounted date list requires positive availability and exact bounded context", () => {
  const changed = [
    publishedDates.replace("spots available!", "No spots available!"),
    publishedDates.replace("spots available!", "spots available soon!"),
    publishedDates.replace("New dates:", "Future dates:"),
    publishedDates.replace("No</span>\n                    refund", "No</span>\n                    changes or refund"),
    publishedDates.replace("Cancellations for climatic or personal reasons are not possible.", ""),
    publishedDates.replace("Cancellations for climatic or personal reasons are not possible.", "Cancellations for climatic or personal reasons are not possible.<br>No refund or deferment is possible. Cancellations for climatic or personal reasons are not possible."),
    publishedDates.replace("Nov.19", "Nov.19<br>Waitlist only"),
    publishedDates.replace("<p></p>", "<p>Another unpublished date exists</p>"),
    publishedDates.replace("<p></p>", "<h3>Jan.01</h3>"),
    publishedDates.replace(WINNIPEG_REGISTRATION, "https://other.example/register"),
  ];
  for (const html of changed) {
    assert.notEqual(html, publishedDates, "negative fixture mutation must take effect");
    assert.throws(() => parseWinnipeg(html), /Winnipeg:/);
  }
  // The old counted-date branch must not start accepting unexplained bare dates.
  assert.throws(() => parseWinnipeg(page(session("Nov. 19"))), /Winnipeg:/);
});

test("Winnipeg's uncounted date list rejects impossible or duplicate dates and has no implicit empty result", () => {
  assert.throws(() => parseWinnipeg(publishedDates.replace("Nov.19", "Nov.31")), /invalid session date/);
  assert.throws(() => parseWinnipeg(publishedDates.replace("Nov.23", "November 19")), /duplicate/);
  assert.throws(() => parseWinnipeg(publishedDates.replace("Dec.04", "Dec.04 (waitlist)")), /unrecognized session date/);
  const noDates = publishedDates.replace(/Nov\.19[\s\S]*?Dec\.04/, "");
  assert.throws(() => parseWinnipeg(noDates), /boundary changed/);
  const outside = "<h3>January 1 (99 spots available)</h3>";
  assert.deepEqual(parseWinnipeg(outside + publishedDates + outside), parseWinnipeg(publishedDates));
});

test("Winnipeg's bounded public scraper accepts the captured changed layout", async () => {
  const slots = await scrapeWinnipeg({ fetchImpl: async () => htmlResponse(publishedDates) });
  assert.equal(slots.length, 8);
});

test("Winnipeg reads the October 11 paragraph layout and preserves the prior eight date identities", async () => {
  const slots = await scrapeWinnipeg({ fetchImpl: async () => htmlResponse(paragraphDates) });
  assert.deepEqual(slots.map(slot => slot.date), ["October 20", "November 19", "November 23", "November 24", "November 25", "November 27", "December 1", "December 2", "December 4"]);
  assert.deepEqual(slots.slice(1), parseWinnipeg(publishedDates));
  assert.ok(slots.every(slot => !Object.hasOwn(slot, "availableSeats") && !/20\d\d/.test(slot.date)));
});

test("Winnipeg date-only availability is independent of block formatting and source whitespace", () => {
  const expected = parseWinnipeg(paragraphDates);
  for (const html of [
    paragraphDates.replace(/<p>/g, "<h4>").replace(/<\/p>/g, "</h4>"),
    paragraphDates.replace(/<p>/g, "<div>").replace(/<\/p>/g, "</div>"),
    paragraphDates.replace(/<p>/g, "<li>").replace(/<\/p>/g, "</li>"),
    paragraphDates.replace(/<p>|<\/p>/g, "<br>"),
    paragraphDates.replace(/\s+/g, " "),
    paragraphDates.replace("Oct.20", "<em>Oct.</em>\n<strong>20</strong>")
      .replace("<strong>New dates:</strong><br />", "<strong>New dates:</strong>"),
  ]) assert.deepEqual(parseWinnipeg(html), expected);
});

test("Winnipeg paragraph layout still rejects unknown, contradictory, hidden and incomplete evidence", () => {
  const variants = [
    paragraphDates.replace("spots available!", "No spots available!"),
    paragraphDates.replace("spots available!", "spots available soon!"),
    paragraphDates.replace("Oct.20", "Oct.20 (waitlist)"),
    paragraphDates.replace("Oct.20", "Oct.20<br>Waitlist only"),
    paragraphDates.replace("Oct.20", "Nov.19"),
    paragraphDates.replace("Oct.20", "Oct.32"),
    paragraphDates.replace('<span style="color: #6f205d;">Oct.20', '<span hidden style="color: #6f205d;">Oct.20'),
    paragraphDates.replace("<p></p>", "<p>Another unpublished date exists</p>"),
    paragraphDates.replace("Cancellations for climatic or personal reasons are not possible.", ""),
    paragraphDates.replace("<a class=", '<a aria-disabled="true" class='),
    paragraphDates.replace(WINNIPEG_REGISTRATION, "https://other.example/register"),
    paragraphDates.replace(/<p><strong><span[^>]*>[\s\S]*?<\/p>/g, ""),
  ];
  for (const html of variants) {
    assert.notEqual(html, paragraphDates, "negative fixture mutation must take effect");
    assert.throws(() => parseWinnipeg(html), /Winnipeg:/);
  }
});

test("Winnipeg preserves state for explicitly hidden sections, banners, dates, or registration links", () => {
  const targets = [
    (html: string, attribute: string) => html.replace("<section ", `<section ${attribute} `),
    (html: string, attribute: string) => html.replace("<h3>", `<h3 ${attribute}>`),
    (html: string, attribute: string) => html.replace(/(<h3>[\s\S]*?<\/h3>[\s\S]*?)<h3>/, `$1<h3 ${attribute}>`),
    (html: string, attribute: string) => html.replace("<a class=", `<a ${attribute} class=`),
  ];
  for (const attribute of ["hidden", 'aria-hidden="true"', 'style="display: none !important;"', "style='visibility:hidden'"]) {
    for (const mutate of targets) {
      const hidden = mutate(publishedDates, attribute);
      assert.notEqual(hidden, publishedDates, "hidden target mutation must take effect");
      assert.throws(() => parseWinnipeg(hidden), /explicitly hidden.*state must be preserved/);
    }
  }
  assert.throws(() => parseWinnipeg(observed.replace("<section ", "<section hidden ")), /explicitly hidden/);
});

test("Winnipeg's observed counted paragraphs exclude sold-out dates and retain published counts", async () => {
  const slots = await scrapeWinnipeg({fetchImpl: async () => htmlResponse(countedParagraphs)});
  assert.deepEqual(slots.map(slot => [slot.date,slot.availableSeats]), [["November 24",1],["November 25",4]]);
  const previous = parseWinnipeg(paragraphDates);
  for (const slot of slots) {
    assert.equal(slot.id, previous.find(old => old.date === slot.date)!.id);
    assert.equal(slot.bookingUrl, WINNIPEG_REGISTRATION);
    assert.ok(!/20\d\d/.test(slot.date), "missing years remain absent");
  }
});

test("Winnipeg's observed complete next-release-only card has no published exam sessions", async () => {
  assert.deepEqual(await scrapeWinnipeg({fetchImpl: async () => htmlResponse(announcementOnly)}), []);
  assert.deepEqual(parseWinnipeg(announcementOnly.replace(/\s+/g, " ")), []);
  assert.deepEqual(parseWinnipeg(announcementOnly.replace("Friday, October 23rd at 5:00pm", "Monday, November 2nd at 10:30 am")), []);
});

test("Winnipeg recognizes the complete November sold-out notice without inventing dates or reminders", async () => {
  assert.deepEqual(await scrapeWinnipeg({fetchImpl: async () => htmlResponse(soldOutNotice)}), []);
  assert.deepEqual(parseWinnipeg(soldOutNotice.replace(/\s+/g, " ")), []);
  assert.deepEqual(parseWinnipeg(soldOutNotice.replace("November and December 2026", "January and February 2027")), []);
  // Inline emphasis and paragraph formatting do not change the notice meaning.
  assert.deepEqual(parseWinnipeg(soldOutNotice.replace(/<h3>\s*<span style="color: #f66c3d;">/, '<p><span style="color: #f66c3d;">')
    .replace(/<\/h3>\s*<h3><strong><span style="color: #6f205d;">New dates/, '</p><h3><strong><span style="color: #6f205d;">New dates')), []);
});

test("Winnipeg sold-out notice rejects incomplete, contradictory or ambiguous closure evidence", () => {
  for (const [from, to] of [
    ["All the sessions offered", "Some of the sessions offered"],
    ["are <span", "are not <span"],
    ["November and December 2026", "November and November 2026"],
    ["November and December 2026", "December and November 2026"],
    ["November and December 2026", "November and Unknown 2026"],
    ["November and December 2026", "November and December"],
    ["New dates will be announced soon!", "New dates may be announced soon!"],
    ["New dates will be announced soon!", "December 12 (1 spot available)"],
    ["Thank you for your patience!", "Thank you for your patience! December 12 (1 spot available)"],
    ["Thank you for your patience!", "Thank you for your patience! Extra sessions on request"],
    ["Cancellations for climatic or personal reasons are not possible.", ""],
    ["Important Information After Completing Your Registration and Payment", "Other sessions"],
    ["Exam Location:", "December 12, 2026 (1 spot available)"],
    ["Equipment:", "Equipment: Extra sessions on request"],
    ["</section>", '<div class="s8-templates-card"><h3>January 16, 2027 (5 spots available)</h3></div></section>'],
  ]) {
    const changed = soldOutNotice.replace(from, to);
    assert.notEqual(changed, soldOutNotice, "negative mutation must take effect");
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
  const title = "Important Information After Completing Your Registration and Payment";
  assert.throws(() => parseWinnipeg(soldOutNotice.replace(title, `${title}</span></strong></h3><h3>${title}`)), /Winnipeg:/);
});

test("Winnipeg recognizes the observed sold-out card with the exact same-day exam advice", async () => {
  assert.deepEqual(await scrapeWinnipeg({fetchImpl: async () => htmlResponse(soldOutSameDay)}), []);
  assert.deepEqual(parseWinnipeg(soldOutSameDay.replace(/\s+/g, " ")), []);
  assert.deepEqual(parseWinnipeg(soldOutSameDay.replace(/<u>|<\/u>/g, "")), []);
  assert.deepEqual(parseWinnipeg(soldOutSameDay), parseWinnipeg(soldOutNotice));
});

test("Winnipeg same-day advice cannot hide changed availability, unknown text or invalid source context", () => {
  const sameDay = "All the 4 skills will be done in the same day of the exam.";
  for (const [from, to] of [
    [sameDay, "All the 4 skills may be done in the same day of the exam."],
    [sameDay, `${sameDay} ${sameDay}`],
    [sameDay, `${sameDay} December 12 (1 spot available)`],
    [sameDay, `${sameDay} Extra sessions on request`],
    [sameDay, `<span hidden>${sameDay}</span>`],
    ["All the sessions offered", "Some of the sessions offered"],
    ["are <span", "are not <span"],
    ["November and December 2026", "December and November 2026"],
    ["New dates will be announced soon!", "December 12 (1 spot available)"],
    ["Cancellations for climatic or personal reasons are not possible.", ""],
    ["<h2>TCF Canada</h2>", "<h2>TCF Quebec</h2>"],
    ["<h2>Next sessions</h2>", "<h2>Previous sessions</h2>"],
    ["<section ", "<section hidden "],
    [WINNIPEG_REGISTRATION, "https://other.example/register"],
    ['<a class="s8-templates-button-linkOverlay"', '<a aria-disabled="true" class="s8-templates-button-linkOverlay"'],
    ["</section>", '<div><h3>January 16, 2027 (5 spots available)</h3></div></section>'],
  ]) {
    const changed = soldOutSameDay.replace(from, to);
    assert.notEqual(changed, soldOutSameDay, "negative mutation must take effect");
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
  const relocated = soldOutSameDay.replace(sameDay, "").replace("Equipment:", `${sameDay} Equipment:`);
  assert.throws(() => parseWinnipeg(relocated), /Winnipeg:/);
});

test("Winnipeg sold-out recovery retains visibility, page and registration-link safeguards", () => {
  for (const [from, to] of [
    ["<h2>TCF Canada</h2>", "<h2>TCF Quebec</h2>"],
    ["<h2>Next sessions</h2>", "<h2>Previous sessions</h2>"],
    ["<section ", "<section hidden "],
    ["All the sessions offered", '<span aria-hidden="true">All the sessions offered</span>'],
    [WINNIPEG_REGISTRATION, "https://other.example/register"],
    ['<a class="s8-templates-button-linkOverlay"', '<a aria-disabled="true" class="s8-templates-button-linkOverlay"'],
  ]) {
    const changed = soldOutNotice.replace(from, to);
    assert.notEqual(changed, soldOutNotice, "negative mutation must take effect");
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
  const link = soldOutNotice.match(/<a\b[^>]*>Registration<\/a>/)![0];
  // The valid link must be in the notice, not merely in the advice card.
  const movedLink = soldOutNotice.replace(link, "Registration").replace("Exam Location:", `Exam Location: ${link}`);
  assert.throws(() => parseWinnipeg(movedLink), /Winnipeg:/);
  assert.throws(() => parseWinnipeg(soldOutNotice.replace(link, link + link)), /Winnipeg:/);
});

test("Winnipeg's captured new schedule yields three published dates and a validated window, without inventing seats or years", async () => {
  const slots = await scrapeWinnipeg({fetchImpl: async () => htmlResponse(publishedSchedule)});
  assert.deepEqual(slots.map(slot => [slot.id, slot.date, slot.startTime, slot.endTime]), [
    ["winnipeg-december-9", "December 9", "09:50", "18:00"],
    ["winnipeg-december-11", "December 11", "09:50", "18:00"],
    ["winnipeg-december-14", "December 14", "09:50", "18:00"],
  ]);
  assert.ok(slots.every(slot => slot.availableSeats === undefined && !/20\d\d/.test(slot.date)));
  assert.deepEqual(parseWinnipeg(publishedSchedule.replace(/\s+/g, " ")), slots);
  const changedTags = publishedSchedule.replace(/<h3>/g, "<p>").replace(/<\/h3>/g, "</p>");
  assert.deepEqual(parseWinnipeg(changedTags), slots);
});

test("Winnipeg's schedule card rejects bad times, contradictory content, hidden markup and unknown or duplicate dates", () => {
  for (const [from, to] of [
    ["9:50am", "25:50am"], ["9:50am", "9:99am"], ["9:50am", "0:50am"],
    ["6:00pm", "8:00am"], ["6:00pm", "9:50am"],
    ["The EXAM is scheduled from", "The EXAM may be scheduled from"],
    ["Dec. 09th", "No spots available!<br>Dec. 09th"],
    ["Dec. 09th", "Dec. 09th (waitlist)"], ["Dec. 09th", "Dec. 32nd"],
    ["Dec. 11th", "December 9"], ["<section ", "<section hidden "],
    ["Cancellations for climatic or personal reasons are not possible.", ""],
    [WINNIPEG_REGISTRATION, "https://other.example/register"],
  ]) {
    const changed = publishedSchedule.replace(from, to);
    assert.notEqual(changed, publishedSchedule, "negative mutation must take effect");
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
  const empty = publishedSchedule.replace(/Dec\. 09th[\s\S]*?Dec\. 14th/, "");
  assert.throws(() => parseWinnipeg(empty), /Winnipeg:/);
  // A plain New dates list is still unknown without either recognized context.
  const noSchedule = publishedSchedule.replace(/<h3>\s*<span style="background-color: #75d777;">[\s\S]*?<\/h3>/, "");
  assert.notEqual(noSchedule, publishedSchedule);
  assert.throws(() => parseWinnipeg(noSchedule), /Winnipeg:/);
});

test("Winnipeg next-release-only state rejects incomplete, conflicting and unknown content", () => {
  for (const [from, to] of [
    ["Friday, October 23rd at 5:00pm", "Friday, October 32nd at 5:00pm"],
    ["Friday, October 23rd at 5:00pm", "Friday, Bogus 23rd at 5:00pm"],
    ["Friday, October 23rd at 5:00pm", "Friday, October 23rd at 25:00pm"],
    ["Friday, October 23rd at 5:00pm", "Friday, October 23rd at 5:60pm"],
    ["Friday, October 23rd at 5:00pm", "soon"],
    ["New dates will be announced on", "Dates may be announced on"],
    ["New dates:", "New dates: spots available!"],
    ["New dates:", "New dates: Nov.24 (1 spot available)"],
    ["New dates:", "New dates: All sessions are full"],
    ["New dates:", "New dates: Unpublished sessions exist"],
    ["Cancellations for climatic or personal reasons are not possible.", ""],
    ["<section ", "<section hidden "],
    [WINNIPEG_REGISTRATION, "https://other.example/register"],
  ]) {
    const changed = announcementOnly.replace(from, to);
    assert.notEqual(changed, announcementOnly, "negative mutation must take effect");
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
  assert.throws(() => parseWinnipeg(announcementOnly.replace(/<h3><span[^>]*><strong>New dates will be announced on[\s\S]*?<\/h3>/, "")), /Winnipeg:/);
});

test("Winnipeg supports mixed published dates and explicit counts while checking closed-date duplicates", () => {
  const mixed = countedParagraphs.replace("(1 spot available)", "");
  assert.deepEqual(parseWinnipeg(mixed).map(slot => [slot.date,slot.availableSeats]), [["November 24",undefined],["November 25",4]]);
  const closed = countedParagraphs.replace("(1 spot available)", "(Sold Out)").replace("(4 spots available)", "(0 spots available)");
  assert.deepEqual(parseWinnipeg(closed), []);
  for (const label of ["(Full)","(Closed)"]) {
    assert.equal(parseWinnipeg(countedParagraphs.replaceAll("(Sold Out)", label)).length, 2);
  }
  assert.throws(() => parseWinnipeg(countedParagraphs.replace("Nov.19", "Nov.24")), /duplicate/);
});

test("Winnipeg counted paragraphs retain unknown, hidden and bounded-context rejection", () => {
  for (const status of ["(available)","(1 spot available soon)","(-1 spots available)","(1.5 spots available)","(Waitlist)"]) {
    assert.throws(() => parseWinnipeg(countedParagraphs.replace("(1 spot available)",status)), /Winnipeg:/);
  }
  for (const html of [
    countedParagraphs.replace("spots available!", "No spots available!"),
    countedParagraphs.replace("Cancellations for climatic or personal reasons are not possible.", ""),
    countedParagraphs.replace("Nov.24", "Nov.31"),
    countedParagraphs.replace("(1 spot available)", '<span hidden>(1 spot available)</span>'),
    countedParagraphs.replace(WINNIPEG_REGISTRATION, "https://other.example/register"),
  ]) assert.throws(() => parseWinnipeg(html), /Winnipeg:/);
});

test("Winnipeg hidden-markup guard is scoped to the selected section and actual attributes", () => {
  const unrelated = '<section hidden><h3>Not a session listing</h3></section>';
  const annotation = publishedDates.replace("<section ", '<section aria-hidden="false" title="display:none hidden text" ');
  assert.equal(parseWinnipeg(unrelated + annotation).length, 8);
});

test("Winnipeg requires explicit positive seats and recognizes dated full, closed, sold-out and zero states", () => {
  const slots = parseWinnipeg(page([
    "Nov. 03 (0 spots available)", "Nov. 4 (FULL)", "Nov. 10 (sold out)",
    "Nov. 11 (closed)", "November 12, 2026 (2 spots available)",
  ].map(session).join("")));
  assert.deepEqual(slots.map(slot => [slot.date, slot.availableSeats]), [["November 12, 2026", 2]]);
  assert.deepEqual(parseWinnipeg(page(session("Nov. 03 (0 spots available)"))), []);
  assert.deepEqual(parseWinnipeg(page(session("Nov. 03 (FULL)"))), []);
});

test("Winnipeg accepts explicit empty notices only inside a valid, linked Next sessions section", () => {
  for (const notice of ["No sessions currently available.", "No upcoming sessions available", "All sessions are full", "All sessions sold out", "No spots available"]) {
    assert.deepEqual(parseWinnipeg(page(`<p>${notice}</p>`)), []);
    assert.deepEqual(parseWinnipeg(page(session(notice))), []);
  }
  assert.throws(() => parseWinnipeg(page("")), /missing or conflicting/);
  assert.throws(() => parseWinnipeg(page("<p>New dates:</p>")), /missing or conflicting/);
  assert.throws(() => parseWinnipeg(page(session("Nov. 3 (1 spot available)") + "<p>All sessions are full</p>")), /conflicting/);
});

test("Winnipeg excludes next-announcement dates and unrelated dates outside the section", () => {
  const body = page(session("Dec. 31 (1 spot available)"));
  const outside = '<h3>Jan. 1, 2027 (99 spots available)</h3>';
  assert.deepEqual(parseWinnipeg(outside + body + outside).map(slot => slot.date), ["December 31"]);
  const afterBoundary = body.replace("<h2>October 09, 2026 at 5 PM</h2>", '<h3>Jan. 1, 2027 (99 spots available)</h3>');
  assert.deepEqual(parseWinnipeg(afterBoundary).map(slot => slot.date), ["December 31"]);
  assert.deepEqual(parseWinnipeg(page(session("Jan. 01 (1 spot available)"), { boundary: "Important Information" })).map(slot => slot.date), ["January 1"]);
});

test("Winnipeg rejects invalid dates, unknown availability, duplicated dates and malformed session markup", () => {
  for (const value of ["Nov. 31 (1 spot available)", "Feb. 29, 2027 (1 spot available)", "Nov. 0 (1 spot available)", "Bogus 3 (1 spot available)", "Nov. 3", "Nov. 3 (available)", "Nov. 3 (-1 spots available)", "Nov. 3 (1 spot available) or waitlist", "Nov. 3 and 4 (2 spots available)"]) {
    assert.throws(() => parseWinnipeg(page(session(value))), /Winnipeg:/);
  }
  assert.throws(() => parseWinnipeg(page(session("Nov. 3 (1 spot available)").repeat(2))), /duplicate/);
  assert.throws(() => parseWinnipeg(page("<h3>Nov. 3 (1 spot available)")), /Winnipeg:/);
  assert.throws(() => parseWinnipeg(page(session("Nov. 3 (1 spot available)") + "<p>New unpublished format</p>")), /unrecognized content/);
  assert.deepEqual(parseWinnipeg(page(session("Feb. 29 (1 spot available)"))).map(slot => slot.date), ["February 29"]);
});

test("Winnipeg fails missing or changed context, section, boundary, or registration links", () => {
  const good = page(session("Nov. 3 (1 spot available)"));
  for (const html of [
    page(session("Nov. 3 (1 spot available)"), { context: "TEF CANADA" }),
    good.replace("Next sessions", "Next classes"),
    good.replace("Next dates will be announced on", "Upcoming information"),
    good.replace("</section>", ""),
    good + good,
    good.replace(`href="${WINNIPEG_REGISTRATION}"`, 'href="https://other.example/register-tcf-canada/"'),
    good.replace(`href="${WINNIPEG_REGISTRATION}"`, 'href="/en/exams/tef/"'),
    good.replace(`href="${WINNIPEG_REGISTRATION}"`, 'href="#"'),
    good.replace('<a href=', '<a aria-disabled="true" href='),
  ]) assert.throws(() => parseWinnipeg(html), /Winnipeg:/);
  assert.equal(parseWinnipeg(good.replace(WINNIPEG_REGISTRATION, "/en/exams/tcf/register-tcf-canada/")).length, 1);
  assert.throws(() => parseWinnipeg('<script>' + good + '</script><h1>Challenge</h1>'), /context missing/);
  assert.throws(() => parseWinnipeg(good.replace(/<a href=.*?<\/a>/, "") + `<a href="${WINNIPEG_REGISTRATION}">Registration</a>`), /registration form missing/);
});

test("Winnipeg performs one bounded official GET with honest identification and no redirects", async () => {
  const requests: { url: unknown; options: RequestInit | undefined }[] = [];
  const slots = await scrapeWinnipeg({ fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return htmlResponse(observed);
  } });
  assert.equal(slots.length, 3);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, WINNIPEG_PAGE);
  assert.ok(requests[0].options?.signal instanceof AbortSignal);
  assert.equal(requests[0].options?.method ?? "GET", "GET");
  assert.equal(requests[0].options?.redirect, "error");
  assert.match(new Headers(requests[0].options?.headers).get("User-Agent")!, /TCF-Slot-Monitor.*github\.com\/Hengag999\/tcf-slot-monitor/);
});

test("Winnipeg source errors never become an empty snapshot and do not leak raw network diagnostics", async () => {
  await assert.rejects(scrapeWinnipeg({ fetchImpl: async () => { throw new Error("private diagnostic"); } }), { message: "Winnipeg: public listing request failed or timed out" });
  for (const response of [htmlResponse("server error", 503), new Response("{}", { headers: { "content-type": "application/json" } }), htmlResponse("<h1>Access challenge</h1>"), htmlResponse("x".repeat(2_000_001))]) {
    await assert.rejects(scrapeWinnipeg({ fetchImpl: async () => response }), /Winnipeg:/);
  }
  const failedBody = htmlResponse(observed);
  failedBody.text = async () => { throw new Error("private body diagnostic"); };
  await assert.rejects(scrapeWinnipeg({ fetchImpl: async () => failedBody }), { message: "Winnipeg: public listing body failed or timed out" });
});

test("Winnipeg recognizes dated January listings beside the old sold-out notice, with no assumed seats", () => {
  const html = readFileSync(new URL("./fixtures/winnipeg-new-dates-2026-11-21.html", import.meta.url), "utf8");
  const slots = parseWinnipeg(html);
  assert.deepEqual(slots.map(slot => slot.date), ["January 22, 2027", "January 29, 2027"]);
  assert.ok(slots.every(slot => !Object.hasOwn(slot, "availableSeats") && slot.bookingUrl === WINNIPEG_REGISTRATION));
  const notification = formatSlotNotification("Winnipeg", "TCF Canada", slots, { kind: "published-availability", sourceUrl: WINNIPEG_PAGE, caveat: "" });
  assert.match(notification, /余位未披露/);
  for (const changed of [
    html.replace("New dates are:", "New dates to be announced:"),
    html.replace("Jan. 29, 2027", "Jan. 22, 2027"),
    html.replace("Jan. 29, 2027", "Jan. 29"),
    html.replace("Jan. 29, 2027", "Dec. 29, 2026"),
    html.replace("Jan. 29, 2027", "Jan. 32, 2027"),
    html.replace("Jan. 29, 2027", "Jan. 29, 2027 (waitlist only)"),
    html.replace("Thank you for your patience!", "Waitlist only"),
    html.replace("You must bring your passport", "No dates are available. You must bring your passport"),
    html.replace("<p><strong><span style=\"background-color: #f6dfdf;\">", "<p hidden><strong><span style=\"background-color: #f6dfdf;\">"),
    html.replace(WINNIPEG_REGISTRATION, "https://unrelated.example/"),
  ]) {
    assert.notEqual(changed, html);
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
});

test("Winnipeg accepts the captured dated sold-out card and detects an explicit reopening", async () => {
  const html = readFileSync(new URL("./fixtures/winnipeg-dated-sold-out-2026-11-23.html", import.meta.url), "utf8");
  assert.deepEqual(await scrapeWinnipeg({fetchImpl: async () => htmlResponse(html)}), []);
  const reopened = html.replace(/(Jan\. 29, 2027[^\n]*?)\(Sold\s+out\)/, "$1(2 spots available)");
  assert.notEqual(reopened, html);
  assert.deepEqual(parseWinnipeg(reopened).map(slot => [slot.id, slot.date, slot.availableSeats]), [
    ["winnipeg-january-29-2027", "January 29, 2027", 2],
  ]);

  for (const changed of [
    html.replace(/(Jan\. 29, 2027[^\n]*?)\(Sold\s+out\)/, "$1(waitlist only)"),
    reopened.replace("Jan. 27, 2027", "Jan. 29, 2027"),
    html.replace("Jan. 29, 2027", "Dec. 29, 2026"),
    html.replace("Cancellations for climatic or personal reasons are not possible.", "Unknown status"),
    html.replace("All the 4 skills will be done in the same day of the exam.", "Additional dates available"),
  ]) {
    assert.notEqual(changed, html);
    assert.throws(() => parseWinnipeg(changed), /Winnipeg:/);
  }
});

test("Winnipeg reports the observed yearless January rollover as published, not bookable", async () => {
  const html = readFileSync(new URL("./fixtures/winnipeg-yearless-rollover-2026-11-28.html", import.meta.url), "utf8");
  const published = (err: unknown) => {
    assert.ok(err instanceof WinnipegPublishedDatesError);
    assert.deepEqual(err.dates, ["January 20", "January 25", "January 26"]);
    return true;
  };
  assert.throws(() => parseWinnipeg(html), published);
  await assert.rejects(scrapeWinnipeg({fetchImpl: async () => htmlResponse(html)}), published);
  assert.throws(() => parseWinnipeg(html.replace("Jan. 26</span></strong>th", "Jan. 26 </span></strong>th")), published);

  for (const [from, to] of [
    ["Jan.20th", "Jan.32nd"], ["Jan.20th", "Jan.25th"], ["Jan.20th", "December 20"],
    ["Jan.20th", "Jan.20th (1 spot available)"], ["Jan.20th", "Jan.20th (Waitlist)"],
    ["Jan.20th", '<span hidden>Jan.20th</span>'], ["Jan.20th", "Jan.20th<br>extra text"],
    ["Jan.20th", "Jan.20th, 2027"], ["New dates are:", "New dates might be:"],
    [WINNIPEG_REGISTRATION, "https://other.example/register"],
  ]) {
    const changed = html.replace(from, to);
    assert.notEqual(changed, html);
    assert.throws(() => parseWinnipeg(changed), (err: unknown) =>
      err instanceof Error && /Winnipeg:/.test(err.message) && !(err instanceof WinnipegPublishedDatesError));
  }
});

test("Winnipeg accepts the observed all-sold-out January rollover card without inferring a year", () => {
  const html = readFileSync(new URL("./fixtures/winnipeg-closed-january-2026-11-29.html", import.meta.url), "utf8");
  assert.deepEqual(parseWinnipeg(html), []);
  assert.throws(() => parseWinnipeg(html.replace("(sold out)", "")), /state must be preserved/);
  assert.throws(() => parseWinnipeg(html.replace("(sold out)", "(2 spots available)")), /state must be preserved/);
  assert.throws(() => parseWinnipeg(html.replace(/\(sold\s+out\)/g, "")), WinnipegPublishedDatesError);
});

test("Winnipeg recognizes the December announcement without inventing an exam date or clearing availability", async () => {
  const html = readFileSync(new URL("./fixtures/winnipeg-release-announcement-2026-12-12.html", import.meta.url), "utf8");
  await assert.rejects(scrapeWinnipeg({fetchImpl: async () => htmlResponse(html)}), error =>
    error instanceof WinnipegReleaseNoticeError && error.announcedRelease === "Friday, December 18 at 5:00pm");
  for (const [before, after] of [
    ["Thank you for your patience!", "January 17 (2 spots available)"],
    ["Thank you for your patience!", "Thank you for your patience!</h3><h3>January 17 (2 spots available)"],
    ["We will provide you with headphones", "January 17 (2 spots available). We will provide you with headphones"],
    ["Friday, December 18", "Friday, December 32"],
    ["<u>Friday", "<s>Friday"],
  ]) {
    const changed = html.replace(before, after);
    assert.notEqual(changed, html);
    assert.throws(() => parseWinnipeg(changed), error => error instanceof Error
      && /Winnipeg:/.test(error.message) && !(error instanceof WinnipegReleaseNoticeError));
  }
});
