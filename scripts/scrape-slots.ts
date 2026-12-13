import "../src/lib/env"; // load .env.local before anything reads process.env
import { scrapeTorontoComputer, scrapeTorontoPaper, TorontoPaperChallengeError, TorontoPaperTransportError } from "./scrapers/toronto";
import { scrapeCalgary } from "./scrapers/calgary";
import { scrapeHalifax } from "./scrapers/halifax";
import { scrapeOttawa } from "./scrapers/ottawa";
import { AshtonRegistrationPausedError, scrapeAshton } from "./scrapers/ashton";
import { scrapeNorthYork } from "./scrapers/northyork";
import { scrapeWinnipeg, WINNIPEG_PAGE, WinnipegPublishedDatesError, WinnipegReleaseNoticeError } from "./scrapers/winnipeg";
import { scrapeMontrealAf } from "./scrapers/montrealAf";
import { scrapeMontrealMarieVictorin } from "./scrapers/montrealMarieVictorin";
import { scrapeMontrealElc, ELC_EXAM_TYPE } from "./scrapers/montrealElc";
import { scrapeMontrealStanislas } from "./scrapers/montrealStanislas";
import { scrapeMontrealUqam } from "./scrapers/montrealUqam";
import { scrapeMontrealYvesTheriault } from "./scrapers/montrealYvesTheriault";
import { scrapeVictoria } from "./scrapers/victoria";
import { bookableEdmontonSlots, scrapeEdmontonExams } from "./scrapers/edmonton";
import { scrapeTcfListing, type ExamSelectorRow } from "../src/lib/examSelector";
import { getPrevState, upsertState } from "../src/lib/db";
import { notifyDiscord, type NotificationStyle } from "../src/lib/discord";
import { runRegistrationReminders, type RegistrationExam, type ReminderOptions } from "../src/lib/registrationReminders";
import { recordPaperChallenge, recordPaperSuccess } from "../src/lib/torontoPaperHealth";
import { AecKeyPageOriginError } from "../src/lib/aecExaminations";
import { recordAecOriginOutage, recordAecSuccess } from "../src/lib/aecOriginHealth";

// Common shape that all scrapers satisfy
export interface MonitorSlot {
  id: string;
  examType: string;
  date: string;
  bookingUrl: string;
  startTime?: string;
  endTime?: string;
  availableSeats?: number;
}

export interface CityConfig {
  key: string;
  source?: string;
  examTypes?: string[];
  reminderOptions?: ReminderOptions;
  label: string;
  scrape: () => Promise<MonitorSlot[]>;
  webhookEnv: string;
  notificationStyle?: NotificationStyle;
  // When true, notify per newly-appeared date instead of only on 0→N
  diffByDate?: boolean;
  // Stable AEC sitting IDs distinguish sessions on the same date. Compare only
  // currently bookable sessions, so an observed closure rearms a reopening.
  diffBySessionId?: boolean;
  // When true, the city runs the registration-reminder engine instead of the
  // availability diff (Vancouver, Victoria — see src/lib/registrationReminders.ts).
  reminderMode?: boolean;
  // Chinese city name used in the reminder message header (reminderMode only).
  zhLabel?: string;
  // Approved only for these configured origins' exhausted key-page HTTP 521/522.
  aecKeyPageGrace?: { origin: string };
}

const DRY_RUN = process.argv.includes("--dry-run");

export function createSources(): CityConfig[] {
  // Cache only inside one run: Edmonton's consumers share one complete listing.
  let bc: Promise<ExamSelectorRow[]> | undefined;
  let edmonton: Promise<ExamSelectorRow[]> | undefined;
  const bcRows = () => bc ??= scrapeTcfListing({ captureVancouverBookingIdentity: true });
  const edmontonRows = () => edmonton ??= scrapeEdmontonExams();
  return [
  { key: "toronto", source: "computer", label: "Toronto", scrape: scrapeTorontoComputer, examTypes: ["E-TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_TORONTO", diffBySessionId: true },
  { key: "toronto", source: "paper", label: "Toronto", scrape: scrapeTorontoPaper, examTypes: ["P-TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_TORONTO" },
  { key: "calgary", label: "Calgary", scrape: scrapeCalgary, webhookEnv: "DISCORD_WEBHOOK_CALGARY" },
  { key: "vancouver", label: "Vancouver", scrape: async () => (await bcRows()).filter((row) => !/victoria/i.test(row.location)), webhookEnv: "DISCORD_WEBHOOK_VANCOUVER", reminderMode: true, zhLabel: "温哥华", reminderOptions: { matchVancouverBookingIdentity: true } },
  { key: "halifax", label: "Halifax", scrape: scrapeHalifax, examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_HALIFAX", diffBySessionId: true, aecKeyPageGrace: { origin: "https://afhalifax.aec.app" } },
  { key: "ottawa", label: "Ottawa", scrape: scrapeOttawa, examTypes: ["TCF Canada sur ordinateur", "TCF Canada (papier)"], webhookEnv: "DISCORD_WEBHOOK_OTTAWA", diffBySessionId: true, aecKeyPageGrace: { origin: "https://afottawa.aec.app" } },
  { key: "ashton", label: "Ashton", scrape: scrapeAshton, webhookEnv: "DISCORD_WEBHOOK_ASHTON", diffByDate: true },
  { key: "northyork", label: "North York", scrape: scrapeNorthYork, webhookEnv: "DISCORD_WEBHOOK_NORTHYORK", diffByDate: true },
  { key: "victoria", label: "Victoria", scrape: scrapeVictoria, webhookEnv: "DISCORD_WEBHOOK_VICTORIA", reminderMode: true, zhLabel: "维多利亚", reminderOptions: { timeZone: "America/Vancouver", timeZoneLabel: "维多利亚时间" } },
  { key: "edmonton", source: "availability", label: "Edmonton", scrape: async () => bookableEdmontonSlots(await edmontonRows()), examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_EDMONTON", diffByDate: true },
  { key: "edmonton", source: "registration", label: "Edmonton", scrape: edmontonRows, webhookEnv: "DISCORD_WEBHOOK_EDMONTON", reminderMode: true, zhLabel: "埃德蒙顿", reminderOptions: { futureOnly: true, examType: "TCF Canada registration reminders", timeZone: "America/Edmonton", timeZoneLabel: "埃德蒙顿时间" } },
  {
    key: "winnipeg", label: "Winnipeg · 温尼伯", scrape: scrapeWinnipeg,
    examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_WINNIPEG", diffByDate: true,
    notificationStyle: {
      kind: "published-availability", sourceUrl: WINNIPEG_PAGE,
      caveat: "未注明年份的场次，请在报名时向考点确认。需提交报名表、付款并由考点确认，非即时锁位。",
    },
  },
  {
    key: "montreal-af", label: "蒙特利尔 · Alliance Française", scrape: scrapeMontrealAf,
    examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_MONTREAL_AF", diffByDate: true,
  },
  {
    key: "montreal-marie-victorin", label: "蒙特利尔 · Cégep Marie-Victorin", scrape: scrapeMontrealMarieVictorin,
    examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_MONTREAL_MARIE_VICTORIN", diffByDate: true,
  },
  {
    key: "montreal-elc", label: "蒙特利尔 · Collège ELC", scrape: scrapeMontrealElc,
    examTypes: [ELC_EXAM_TYPE], webhookEnv: "DISCORD_WEBHOOK_MONTREAL_ELC", diffByDate: true,
  },
  {
    key: "montreal-stanislas", label: "蒙特利尔 · Collège Stanislas", scrape: scrapeMontrealStanislas,
    examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_MONTREAL_STANISLAS", diffByDate: true,
  },
  {
    key: "montreal-uqam", label: "蒙特利尔 · UQAM", scrape: scrapeMontrealUqam,
    examTypes: ["TCF Canada"], webhookEnv: "DISCORD_WEBHOOK_MONTREAL_UQAM", diffByDate: true,
    notificationStyle: { kind: "registration-open", sourceUrl: "https://francisation.uqam.ca/tests-tcf/calendrier/" },
  },
  {
    key: "montreal-yves-theriault", label: "Montréal · Centre Yves-Thériault", scrape: scrapeMontrealYvesTheriault,
    webhookEnv: "DISCORD_WEBHOOK_MONTREAL_YVES_THERIAULT", reminderMode: true,
    zhLabel: "蒙特利尔 · Centre Yves-Thériault（现场报名）",
    reminderOptions: { futureOnly: true, timeZone: "America/Toronto", timeZoneLabel: "蒙特利尔时间" },
  },
  ];
}

function groupByExamType(slots: MonitorSlot[]): Record<string, MonitorSlot[]> {
  const groups: Record<string, MonitorSlot[]> = {};
  for (const slot of slots) {
    (groups[slot.examType] ??= []).push(slot);
  }
  return groups;
}

export interface MonitorDependencies {
  getPrevState: typeof getPrevState;
  upsertState: typeof upsertState;
  notifyDiscord: typeof notifyDiscord;
  runRegistrationReminders: typeof runRegistrationReminders;
}
const dependencies: MonitorDependencies = { getPrevState, upsertState, notifyDiscord, runRegistrationReminders };

export async function processCity(
  city: CityConfig,
  allSlots: MonitorSlot[],
  dryRun = DRY_RUN,
  io: MonitorDependencies = dependencies,
): Promise<void> {
  // Exam-selector cities run the registration-reminder engine, not the availability diff.
  if (city.reminderMode) {
    await io.runRegistrationReminders(
      city.key,
      city.zhLabel ?? city.label,
      allSlots as unknown as RegistrationExam[],
      process.env[city.webhookEnv],
      dryRun,
      Date.now(),
      city.reminderOptions,
    );
    return;
  }

  const resultLabel = city.notificationStyle ? "published exam date(s)" : "available slot(s)";
  console.log(`[${city.key}] ${allSlots.length} ${resultLabel}`);

  const groups = groupByExamType(allSlots);
  if (city.examTypes && allSlots.some((slot) => !city.examTypes!.includes(slot.examType))) {
    throw new Error(`Source ${city.key}/${city.source} returned an unexpected exam type`);
  }
  const prevRows = dryRun ? [] : (await io.getPrevState(city.key))
    .filter((row) => !city.examTypes || city.examTypes.includes(row.exam_type));

  // Successful scoped empty sources still get freshness; failed sources never
  // enter this function and cannot erase another source's last-known state.
  for (const examType of city.examTypes ?? []) groups[examType] ??= [];

  // Ensure exam types that existed in DB but returned 0 now get updated to []
  for (const row of prevRows) {
    if (!(row.exam_type in groups)) {
      groups[row.exam_type] = [];
    }
  }

  for (const [examType, slots] of Object.entries(groups)) {
    const prev = prevRows.find((r) => r.exam_type === examType);
    const prevSlots = prev ? (prev.slots as any[]) : [];
    const prevCount = prevSlots.length;

    // Determine which slots to notify about
    let slotsToNotify: MonitorSlot[];

    if (city.diffBySessionId) {
      // Existing snapshots already store these IDs: reuse them as the baseline,
      // without replaying unchanged availability when enabling this policy.
      const prevIds = new Set(prevSlots.map((s: MonitorSlot) => s.id));
      slotsToNotify = slots.filter((s) => !prevIds.has(s.id));
      if (slotsToNotify.length > 0) {
        console.log(`  [${examType}] ${prevCount} → ${slots.length} — ${slotsToNotify.length} newly available session(s) — NOTIFY`);
      } else {
        console.log(`  [${examType}] ${prevCount} → ${slots.length}`);
      }
    } else if (city.diffByDate) {
      // Per-date diff: notify only about dates that weren't in the previous set
      const prevDates = new Set(prevSlots.map((s: any) => s.date));
      slotsToNotify = slots.filter((s) => !prevDates.has(s.date));
      if (slotsToNotify.length > 0) {
        console.log(`  [${examType}] ${prevCount} → ${slots.length} — ${slotsToNotify.length} new date(s) — NOTIFY`);
      } else {
        console.log(`  [${examType}] ${prevCount} → ${slots.length}`);
      }
    } else {
      // Original logic: notify only on 0 → N transition
      slotsToNotify = prevCount === 0 && slots.length > 0 ? slots : [];
      if (slotsToNotify.length > 0) {
        console.log(`  [${examType}] 0 → ${slots.length} — NOTIFY`);
      } else {
        console.log(`  [${examType}] ${prevCount} → ${slots.length}`);
      }
    }

    if (slotsToNotify.length > 0) {
      if (dryRun) {
        for (const s of slotsToNotify) {
          const time = s.startTime && s.endTime ? ` — ${s.startTime} to ${s.endTime}` : "";
          const seats = s.availableSeats != null ? ` (${s.availableSeats} seats)` : "";
          console.log(`    📅 ${s.date}${time}${seats}`);
          console.log(`    ${s.bookingUrl}`);
        }
      } else {
        const webhookUrl = process.env[city.webhookEnv];
        if (webhookUrl) {
          await io.notifyDiscord(webhookUrl, city.label, examType, slotsToNotify, city.notificationStyle);
          console.log(`  [${examType}] Discord accepted ${slotsToNotify.length} slot(s)`);
        } else {
          throw new Error(`${city.webhookEnv} missing; notification state was not advanced`);
        }
        await io.upsertState(city.key, examType, slots, true);
      }
    } else {
      if (!dryRun) {
        await io.upsertState(city.key, examType, slots, false);
      }
    }
  }
}

export async function runMonitor(
  sources: CityConfig[] = createSources(),
  dryRun = DRY_RUN,
  io: MonitorDependencies = dependencies,
  now: () => number = Date.now,
): Promise<void> {
  if (dryRun) console.log("=== DRY RUN — no DB writes, no Discord notifications ===\n");
  const failures: string[] = [];
  const results: { source: string; status: string }[] = [];

  for (const city of sources) {
    const source = city.source ? `${city.key}/${city.source}` : city.key;
    let allSlots: MonitorSlot[];
    try {
      allSlots = await city.scrape();
    } catch (err) {
      if (!dryRun && city.aecKeyPageGrace && city.examTypes
        && err instanceof AecKeyPageOriginError && [521, 522].includes(err.status) && err.origin === city.aecKeyPageGrace.origin) {
        try {
          const decision = await recordAecOriginOutage(io, city.key, city.examTypes, now());
          const detail = decision.action === "alert" ? "one-hour outage — alert issued"
            : decision.action === "already-reported" ? "outage already reported — repeats suppressed"
            : "within one-hour grace period";
          console.warn(`[${source}] AEC key-page HTTP ${err.status}: ${detail}; ${decision.minutesWithoutSuccess} min without success; availability state preserved`);
          results.push({source, status: `DEGRADED — ${detail}; state preserved; AEC key-page HTTP ${err.status}`});
          if (decision.action === "alert") failures.push(`${source} (one-hour AEC key-page HTTP ${err.status} outage)`);
        } catch {
          console.error(`[${source}] AEC health-state check/persistence failed; cannot safely suppress outage`);
          failures.push(`${source} (health state)`);
          results.push({source, status: "HEALTH STATE FAILED — availability state preserved"});
        }
        continue;
      }
      if (!dryRun && source === "toronto/paper"
        && (err instanceof TorontoPaperChallengeError || err instanceof TorontoPaperTransportError)) {
        const cause = err instanceof TorontoPaperChallengeError ? "challenge" : "temporary connection failure";
        try {
          const decision = await recordPaperChallenge(io, now());
          const detail = decision.action === "alert" ? "one-hour outage — alert issued"
            : decision.action === "already-reported" ? "outage already reported — repeats suppressed"
            : "within one-hour grace period";
          console.warn(`[${source}] ${cause}: ${detail}; ${decision.minutesWithoutSuccess} min without success; availability state preserved; ${err.message}`);
          results.push({ source, status: `DEGRADED — ${detail}; state preserved; ${cause}` });
          if (decision.action === "alert") failures.push(`${source} (one-hour ${cause} outage)`);
        } catch {
          console.error(`[${source}] Health-state check/persistence failed; cannot safely suppress outage`);
          failures.push(`${source} (health state)`);
          results.push({ source, status: "HEALTH STATE FAILED — availability state preserved" });
        }
        continue;
      }
      if (source === "winnipeg" && err instanceof WinnipegReleaseNoticeError) {
        console.log(`[winnipeg] Future release announced: ${err.announcedRelease}; availability unconfirmed; availability state preserved`);
        results.push({ source, status: "ANNOUNCED — availability unconfirmed; state preserved" });
        continue;
      }
      if (source === "winnipeg" && err instanceof WinnipegPublishedDatesError) {
        console.log(`[winnipeg] Dates published, availability unconfirmed: ${err.dates.join(", ")}; availability state preserved`);
        results.push({ source, status: "PUBLISHED — availability unconfirmed; state preserved" });
        continue;
      }
      if (source === "ashton" && err instanceof AshtonRegistrationPausedError) {
        // Do not turn a temporary site-wide pause into a fresh sold-out snapshot.
        console.log("[ashton] Official registration pause; availability state preserved");
        results.push({ source, status: "PAUSED — centre paused registration; state preserved" });
        continue;
      }
      console.error(`[${source}] Scraper error, skipping:`, err);
      failures.push(`${source} (scrape)`);
      results.push({ source, status: "SCRAPE FAILED — state preserved" });
      continue;
    }
    try {
      await processCity(city, allSlots, dryRun, io);
      if (!dryRun && source === "toronto/paper") await recordPaperSuccess(io, now());
      if (!dryRun && city.aecKeyPageGrace) await recordAecSuccess(io, city.key, now());
      results.push({ source, status: "OK" });
    } catch (err) {
      console.error(`[${source}] Notify/persist error, skipping:`, err);
      failures.push(`${source} (notify/persist)`);
      results.push({ source, status: "NOTIFY/PERSIST FAILED" });
    }
  }
  console.table(results);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      "## Monitor source health\n\n| Source | Result |\n|---|---|\n"
      + results.map((r) => `| ${r.source} | ${r.status} |`).join("\n") + "\n");
  }
  if (failures.length) throw new Error(`Run completed with errors in: ${failures.join(", ")}`);
}

// Importable without executing live I/O, for focused orchestration regression tests.
if (process.argv[1]?.endsWith("scrape-slots.ts")) {
  runMonitor()
    .then(() => console.log("\nDone."))
    .catch((err) => {
      console.error("Fatal error:", err);
      process.exitCode = 1;
    });
}
