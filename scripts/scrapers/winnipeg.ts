// Alliance Française du Manitoba publishes dates and sometimes seats under
// "Next sessions". Missing counts are not proof of remaining inventory.
// Never submit the linked registration form from this monitor.
export interface Slot {
  id: string;
  examType: "TCF Canada";
  date: string;
  bookingUrl: string;
  availableSeats?: number;
  startTime?: string;
  endTime?: string;
}

/** A recognized calendar update, not a fresh availability snapshot. */
export class WinnipegPublishedDatesError extends Error {
  constructor(dates: readonly string[]) {
    super("Winnipeg: dates published; availability unconfirmed");
    this.dates = dates;
  }
  readonly dates: readonly string[];
}

/** The centre posted only a future release notice, not an availability snapshot. */
export class WinnipegReleaseNoticeError extends Error {
  constructor(readonly announcedRelease: string) {
    super("Winnipeg: future release announced; availability unconfirmed");
  }
}

export const WINNIPEG_PAGE = "https://www.afmanitoba.ca/en/exams/tcf/";
export const WINNIPEG_REGISTRATION = `${WINNIPEG_PAGE}register-tcf-canada/`;
const USER_AGENT = "TCF-Slot-Monitor/1.0 (+https://github.com/Hengag999/tcf-slot-monitor)";
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function text(html: string): string {
  return html.replace(/<[^>]*>/g, " ")
    .replace(/&#(?:x([\da-f]+)|(\d+));/gi, (_all, hex, decimal) => {
      const code = Number.parseInt(hex ?? decimal, hex ? 16 : 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�";
    })
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'")
    .replace(/\s+/g, " ").trim();
}

function isEmptyNotice(value: string): boolean {
  return /^(?:No (?:upcoming )?(?:sessions|dates|spots) (?:are )?(?:currently )?available|All sessions (?:are )?(?:full|sold out))[.!]?$/i.test(value);
}

function hasExplicitlyHiddenMarkup(html: string): boolean {
  const tags = /<[a-z][\w:-]*\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
  for (const tag of html.matchAll(tags)) {
    const attributes = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const attribute of tag[1].matchAll(attributes)) {
      const name = attribute[1].toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? attribute[4] ?? "";
      if (name === "hidden" || (name === "aria-hidden" && value.toLowerCase() === "true")
        || (name === "style" && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(value))) return true;
    }
  }
  return false;
}

function parseDate(value: string): string {
  const match = value.match(/^([a-z]+)(?:\.\s*|\s+)(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/i);
  if (!match) throw new Error("Winnipeg: unrecognized session date; state must be preserved");
  const monthName = match[1].toLowerCase();
  const month = MONTHS.findIndex(name => name.toLowerCase() === monthName
    || name.slice(0, 3).toLowerCase() === monthName
    || (name === "September" && monthName === "sept"));
  const day = Number(match[2]);
  const year = match[3] ? Number(match[3]) : undefined;
  // An absent year stays absent. In particular, the next-announcement year is
  // not evidence of the sitting year. Leap-day validation permits a yearless
  // February 29 while rejecting impossible month/day combinations.
  const maxDay = month < 0 ? 0 : new Date(Date.UTC(year ?? 2024, month + 1, 0)).getUTCDate();
  if (day < 1 || day > maxDay || (year !== undefined && year < 1000)) {
    throw new Error("Winnipeg: invalid session date; state must be preserved");
  }
  return `${MONTHS[month]} ${day}${year === undefined ? "" : `, ${year}`}`;
}

function parseSession(value: string): { date: string; seats: number } {
  const match = value.match(/^(.+?)\s*\((?:(\d+)\s+spots?\s+available|(full|sold out|closed))\)$/i);
  if (!match) throw new Error("Winnipeg: unrecognized session date or availability; state must be preserved");
  const date = parseDate(match[1].trim());
  const seats = match[2] === undefined ? 0 : Number(match[2]);
  if (!Number.isSafeInteger(seats) || seats < 0) throw new Error("Winnipeg: invalid seat count");
  return { date, seats };
}

function isAnnouncementOnly(rest: string): boolean {
  // The observed card removes both the positive banner and all sitting dates,
  // leaving one complete next-release notice. A blank list alone is unknown.
  // Match the entire card so no date, availability, or unexplained text is lost.
  const announcement = text(rest).match(/^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s+New dates:\s+New dates will be announced on\s+(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+([a-z]+)\s+(\d{1,2}(?:st|nd|rd|th)?)\s+at\s+(?:[1-9]|1[0-2]):[0-5]\d\s*(?:am|pm)\s+No refund or deferment is possible\. Cancellations for climatic or personal reasons are not possible\.\s+Registration(?: Registration)?$/i);
  if (!announcement) return false;
  parseDate(`${announcement[1]} ${announcement[2]}`);
  // This is a release notice, never an exam date, reminder epoch, or inferred year.
  return true;
}

function noticeWithValidatedAdvice(rest: string, registrationLink: string): string | null {
  // The November 8 card replaces the date list with a complete sold-out
  // notice. A separate, explicitly titled card contains registration advice,
  // not availability. Do not let partial/unknown text clear the saved state.
  const information = [...rest.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/gi)]
    .filter(heading => /^Important Information After Completing Your Registration and Payment$/i.test(text(heading[1])));
  if (information.length > 1) return null;
  if (information.length) {
    // Validate the entire advice suffix too: an extra session card or changed
    // availability after this heading must not be silently discarded.
    const advice = [
      "Important Information After Completing Your Registration and Payment",
      "You will receive an exam confirmation email containing all the necessary information a few days before your exam date.",
      "For your information, please take note of the following details:",
      "Exam Location: You must come to our centre located at 934 Corydon Avenue.",
      "Schedule: You must be present at our centre from 9:50a.m. to 6:00p.m.",
      "Identification: You must bring your passport as a form of identification.",
      "Equipment: We will provide you with headphones & computers for the exam.",
    ].join(" ");
    // November 9 adds only a same-day exam-format note after the schedule.
    // Accept that exact observed variant, not arbitrary advice or availability.
    const sameDayAdvice = advice.replace(" Identification:",
      " All the 4 skills will be done in the same day of the exam. Identification:");
    const actualAdvice = text(rest.slice(information[0].index)).replace(/\s+\./g, ".");
    if (actualAdvice !== advice && actualAdvice !== sameDayAdvice) return null;
  }
  const notice = rest.slice(0, information[0]?.index);
  return notice.includes(registrationLink) ? notice : null;
}

function announcedReleaseOnly(notice: string): string | null {
  if (/<(?:template|noscript|s|del|strike)\b/i.test(notice)) return null;
  const match = text(notice).match(/^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s+New dates will be announced\s*:\s+((?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+([a-z]+)\s+(\d{1,2}(?:st|nd|rd|th)?)\s+at\s+(?:[1-9]|1[0-2]):[0-5]\d\s*(?:am|pm))\s+Thank you for your patience!\s+No refund or deferment is possible\. Cancellations for climatic or personal reasons are not possible\.\s+Registration(?: Registration)?$/i);
  if (!match) return null;
  parseDate(`${match[2]} ${match[3]}`);
  return match[1];
}

function isSoldOutNotice(notice: string): boolean {
  const match = text(notice).match(/^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s+All the sessions offered in ([a-z]+) and ([a-z]+) (20\d{2}) are SOLD OUT\s*\.\s+New dates will be announced soon!\s+Thank you for your patience!\s+No refund or deferment is possible\. Cancellations for climatic or personal reasons are not possible\.\s+Registration(?: Registration)?$/i);
  if (!match) return false;
  const firstMonth = MONTHS.findIndex(month => month.toLowerCase() === match[1].toLowerCase());
  const lastMonth = MONTHS.findIndex(month => month.toLowerCase() === match[2].toLowerCase());
  // These are the scope of the closure, never exam dates or reminder times.
  return firstMonth >= 0 && lastMonth > firstMonth;
}

// November 21–23: the card lists later sittings, with or without explicit seat status.
function newDatesAfterSoldOut(notice: string): Slot[] | null {
  if (/<(?:template|noscript|s|del|strike)\b/i.test(notice)) return null;
  const blocks = notice.replace(/\s+/g, " ")
    .replace(/<\/?(?:h[1-6]|p|div|li|ol|ul)\b[^>]*>|<br\b[^>]*>/gi, "\n")
    .split("\n");
  const lines = blocks.map(block => ({ plain: text(block), html: block })).filter(line => line.plain);
  const soldOut = lines.slice(0, 2).map(line => line.plain).join(" ")
    .match(/^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s+All the sessions offered in ([a-z]+) and ([a-z]+) (20\d{2}) are SOLD OUT\s*\.$/i);
  if (!soldOut || lines[2]?.plain !== "New dates are:") return null;
  const firstMonth = MONTHS.findIndex(month => month.toLowerCase() === soldOut[1].toLowerCase());
  const lastMonth = MONTHS.findIndex(month => month.toLowerCase() === soldOut[2].toLowerCase());
  if (firstMonth < 0 || lastMonth <= firstMonth) return null;
  const disclaimer = "No refund or deferment is possible. Cancellations for climatic or personal reasons are not possible.";
  const footer = lines.findIndex(line => line.plain === disclaimer);
  if (footer <= 3 || !/^Registration(?: Registration)?$/.test(lines.slice(footer + 1).map(line => line.plain).join(" "))) return null;
  // The dated sold-out card drops the courtesy line, not the registration
  // boundary. Do not ignore any other text between the dates and that boundary.
  const end = footer - Number(lines[footer - 1].plain === "Thank you for your patience!");
  if (end <= 3) return null;

  // November/December rollover: the centre published January dates with no
  // year or stock claim. Validate the entire list, but never use it to clear
  // the preceding availability snapshot or to send an alert.
  const rows = lines.slice(3, end).map(line => text(line.html
    .replace(/<\/?(?:span|strong)\b[^>]*>/gi, "")));
  // The same complete January card can explicitly close every row. Do not
  // assign a year or accept mixed/non-closed yearless rows as verified empty.
  if (firstMonth === 10 && lastMonth === 11
    && rows.every(row => /^Jan(?:uary)?(?:\.\s*|\s+)\d{1,2}\s*(?:st|nd|rd|th)?\s*\(sold out\)$/i.test(row))) {
    const closed = rows.map(row => parseSession(row.replace(/(\d)\s+(st|nd|rd|th)\s*(?=\()/i, "$1$2")));
    if (new Set(closed.map(session => session.date)).size !== closed.length) {
      throw new Error("Winnipeg: duplicate session date is ambiguous");
    }
    return [];
  }

  if (firstMonth === 10 && lastMonth === 11
    && rows.every(row => /^Jan(?:uary)?\.?\s*\d{1,2}\s*(?:st|nd|rd|th)?$/i.test(row))) {
    const dates = rows.map(row => parseDate(row.replace(/(\d)\s+(st|nd|rd|th)$/i, "$1$2")));
    if (new Set(dates).size !== dates.length) {
      throw new Error("Winnipeg: duplicate session date is ambiguous");
    }
    throw new WinnipegPublishedDatesError(dates);
  }

  const seen = new Set<string>();
  return rows.flatMap(row => {
    // The first observed year was split by a formatting span (20</span>27).
    // Remove only span/strong wrappers in recognized date rows, not in banners.
    const { date, seats } = row.includes("(") ? parseSession(row) : { date: parseDate(row), seats: undefined };
    const parts = /^([a-z]+) \d{1,2}, (20\d{2})$/i.exec(date);
    if (!parts || (Number(parts[2]) * 12 + MONTHS.indexOf(parts[1])) <= (Number(soldOut[3]) * 12 + lastMonth)) {
      throw new Error("Winnipeg: new sitting does not follow the explicit sold-out period; state must be preserved");
    }
    if (seen.has(date)) throw new Error("Winnipeg: duplicate session date is ambiguous");
    seen.add(date);
    if (seats === 0) return [];
    return [{ id: `winnipeg-${date.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      examType: "TCF Canada", date, bookingUrl: WINNIPEG_REGISTRATION,
      ...(seats === undefined ? {} : { availableSeats: seats }) }];
  });
}

function publishedClock(value: string): string {
  const match = value.match(/^(0?[1-9]|1[0-2]):([0-5]\d)\s*(am|pm)$/i);
  if (!match) throw new Error("Winnipeg: invalid published exam time; state must be preserved");
  const hour = Number(match[1]) % 12 + (match[3].toLowerCase() === "pm" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${match[2]}`;
}

function publishedDateList(rest: string): Slot[] {
  // The centre formats the same positive announcement as headings with <br>
  // or individual paragraphs. Source-code whitespace is not a date boundary;
  // rendered block boundaries are. Inline emphasis must not split a date.
  const lines = rest.replace(/\s+/g, " ")
    .replace(/<\/?(?:h[1-6]|p|div|li|ol|ul)\b[^>]*>|<br\b[^>]*>/gi, "\n")
    .split("\n").map(text).filter(Boolean);
  const prefix = /^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s+New dates:\s*spots available!$/i;
  let bannerEnd = lines.findIndex((_line, index) => prefix.test(lines.slice(0, index + 1).join(" ")));
  let window: {startTime: string; endTime: string} | undefined;
  if (bannerEnd < 0) {
    // A complete published schedule is distinct from the positive seat banner.
    // Dates remain uncounted; the notifier must not claim confirmed availability.
    const scheduled = /^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s+New dates\s*:\s+The EXAM is scheduled from\s+(\d{1,2}:\d{2}\s*(?:am|pm))\s+to\s+(\d{1,2}:\d{2}\s*(?:am|pm))\s+New dates\s*:$/i;
    bannerEnd = lines.findIndex((_line, index) => scheduled.test(lines.slice(0, index + 1).join(" ")));
    if (bannerEnd >= 0) {
      const match = lines.slice(0, bannerEnd + 1).join(" ").match(scheduled)!;
      window = {startTime: publishedClock(match[1]), endTime: publishedClock(match[2])};
      if (window.endTime <= window.startTime) throw new Error("Winnipeg: invalid published exam window; state must be preserved");
    }
  }
  if (bannerEnd < 0) {
    throw new Error("Winnipeg: Next sessions boundary missing or unrecognized availability list; state must be preserved");
  }
  const disclaimer = "No refund or deferment is possible. Cancellations for climatic or personal reasons are not possible.";
  const boundaries = lines.flatMap((line, index) => line === disclaimer ? [index] : []);
  if (boundaries.length !== 1 || boundaries[0] <= bannerEnd + 1
    || !/^Registration(?: Registration)?$/.test(lines.slice(boundaries[0] + 1).join(" "))) {
    throw new Error("Winnipeg: published dates disclaimer or registration boundary changed; state must be preserved");
  }
  const sessions = lines.slice(bannerEnd + 1, boundaries[0]).map(line =>
    line.includes("(") ? parseSession(line) : { date: parseDate(line), seats: undefined });
  // Check every listed date, including closed rows, before filtering. A duplicate
  // open/closed pair is conflicting evidence, not a usable partial snapshot.
  if (new Set(sessions.map(session => session.date)).size !== sessions.length) throw new Error("Winnipeg: duplicate session date is ambiguous");
  return sessions.filter(session => session.seats === undefined || session.seats > 0).map(({date, seats}) => ({
    id: `winnipeg-${date.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    examType: "TCF Canada", date, bookingUrl: WINNIPEG_REGISTRATION,
    ...window,
    ...(seats === undefined ? {} : { availableSeats: seats }),
  }));
}

export function parseWinnipeg(html: string): Slot[] {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const headings = [...clean.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/gi)];
  if (!headings.some(heading => /^TCF Canada$/i.test(text(heading[1])))) {
    throw new Error("Winnipeg: TCF Canada page context missing");
  }
  const sections = [...clean.matchAll(/<section\b[^>]*>[\s\S]*?<\/section\s*>/gi)]
    .map(match => match[0])
    .filter(section => [...section.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/gi)]
      .some(heading => /^Next sessions$/i.test(text(heading[1]))));
  if (sections.length !== 1 || (sections[0].match(/<section\b/gi) ?? []).length !== 1) {
    throw new Error("Winnipeg: missing or ambiguous Next sessions section");
  }
  const section = sections[0];
  // Hidden availability or registration markup is not evidence of an active
  // public offer. Reject this snapshot; never turn hidden content into [] or
  // let a hidden banner/date/link establish availability for the whole card.
  if (hasExplicitlyHiddenMarkup(section)) {
    throw new Error("Winnipeg: explicitly hidden session or registration markup; state must be preserved");
  }
  const titles = [...section.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/gi)]
    .filter(heading => /^Next sessions$/i.test(text(heading[1])));
  if (titles.length !== 1) throw new Error("Winnipeg: ambiguous Next sessions heading");

  const validLinks = [...section.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)].filter(link => {
    if (!/^Registration$/i.test(text(link[2])) || /\b(?:disabled|aria-disabled\s*=\s*["']?true)\b/i.test(link[1])) return false;
    const href = link[1].match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2];
    if (!href) return false;
    try { return new URL(href, WINNIPEG_PAGE).href === WINNIPEG_REGISTRATION; } catch { return false; }
  });
  if (validLinks.length !== 1) throw new Error("Winnipeg: valid linked TCF Canada registration form missing or ambiguous");

  const start = titles[0].index! + titles[0][0].length;
  const rest = section.slice(start);
  const notice = noticeWithValidatedAdvice(rest, validLinks[0][0]);
  if (notice !== null) {
    const release = announcedReleaseOnly(notice);
    if (release !== null) throw new WinnipegReleaseNoticeError(release);
    if (isSoldOutNotice(notice)) return [];
    const newDates = newDatesAfterSoldOut(notice);
    if (newDates !== null) return newDates;
  }
  const boundary = [...rest.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/gi)]
    .find(heading => /^(?:Next dates will be announced on|Important information)$/i.test(text(heading[1])));
  if (!boundary) return isAnnouncementOnly(rest) ? [] : publishedDateList(rest);
  const listing = rest.slice(0, boundary.index);
  const slots: Slot[] = [];
  const dates = new Set<string>();
  let emptyNotice = false;
  let parsedSessions = 0;
  const remainder = listing.replace(/<h3\b[^>]*>([\s\S]*?)<\/h3\s*>/gi, (_heading, content) => {
    const value = text(content).replace(/^New dates:\s*/i, "");
    if (!value) return "";
    if (isEmptyNotice(value)) { emptyNotice = true; return ""; }
    const { date, seats } = parseSession(value);
    if (dates.has(date)) throw new Error("Winnipeg: duplicate session date is ambiguous");
    dates.add(date);
    parsedSessions++;
    if (seats > 0) slots.push({
      id: `winnipeg-${date.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      examType: "TCF Canada", date, bookingUrl: WINNIPEG_REGISTRATION, availableSeats: seats,
    });
    return "";
  });
  const remainingText = text(remainder)
    .replace(/^NO MU(?:L)?TIPLE REGISTRATIONS FOR THE SAME CANDIDATE!\s*/i, "")
    .replace(/^New dates:\s*/i, "");
  if (remainingText) {
    if (!isEmptyNotice(remainingText)) throw new Error("Winnipeg: unrecognized content in session listing");
    emptyNotice = true;
  }
  if ((!parsedSessions && !emptyNotice) || (slots.length && emptyNotice)) {
    throw new Error("Winnipeg: missing or conflicting availability evidence");
  }
  return slots;
}

export async function scrapeWinnipeg(options: { fetchImpl?: typeof fetch } = {}): Promise<Slot[]> {
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(WINNIPEG_PAGE, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
  } catch {
    throw new Error("Winnipeg: public listing request failed or timed out");
  }
  if (!response.ok) throw new Error(`Winnipeg: public listing returned HTTP ${response.status}`);
  if (!/\btext\/html\b/i.test(response.headers.get("content-type") ?? "")) {
    throw new Error("Winnipeg: public listing did not return HTML");
  }
  let html: string;
  try { html = await response.text(); }
  catch { throw new Error("Winnipeg: public listing body failed or timed out"); }
  if (html.length > 2_000_000) throw new Error("Winnipeg: public listing exceeded expected size");
  return parseWinnipeg(html);
}

if (process.argv[1]?.endsWith("winnipeg.ts")) {
  scrapeWinnipeg().then(slots => console.log(JSON.stringify(slots, null, 2)))
    .catch(error => {
      if (error instanceof WinnipegPublishedDatesError) {
        console.log(JSON.stringify({ status: "published_availability_unconfirmed", dates: error.dates }, null, 2));
        return;
      }
      if (error instanceof WinnipegReleaseNoticeError) {
        console.log(JSON.stringify({ status: "release_announced_availability_unconfirmed", announcedRelease: error.announcedRelease }, null, 2));
        return;
      }
      console.error(error);
      process.exitCode = 1;
    });
}
