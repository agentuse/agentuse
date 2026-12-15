import { Cron } from "croner";
import { randomUUID } from "crypto";
import type { Schedule, ScheduleConfig } from "./types";
import { parseScheduleExpression } from "./parser";
import { logger, executionLog } from "../utils/logger";

export interface SchedulerOptions {
  /**
   * `skipped` carries the reason when the run was declined before it started
   * (e.g. a previous run of the agent still holds its claim). Nothing ran, so
   * lastRun/lastResult are left as they were.
   */
  onExecute: (schedule: Schedule) => Promise<{ success: boolean; duration: number; error?: string; sessionId?: string; suspended?: boolean; skipped?: string }>;
  scheduleJitterMs?: number;
}

/** JSON-friendly view of a Schedule, as returned by Scheduler.listSerialized(). */
export interface SerializedSchedule {
  id: string;
  projectId: string;
  agentPath: string;
  /** Friendly agent name from the file's frontmatter, when known. */
  agentName?: string;
  expression: string;
  /** Human-readable description of the cron expression. */
  human: string;
  timezone: string;
  enabled: boolean;
  jitterMs: number;
  /** ISO timestamp of the next scheduled run, or null when disabled/unknown. */
  nextRun: string | null;
  /** ISO timestamps of every firing in the next 24 hours (capped), soonest first; empty when disabled. */
  upcoming: string[];
  /** ISO timestamp of the last run, or null if it has never run. */
  lastRun: string | null;
  lastResult?: { success: boolean; duration: number; error?: string; sessionId?: string };
  createdAt: string;
}

/** Sort comparator: soonest next run first, schedules without a next run last. */
function compareByNextRun(a: Schedule, b: Schedule): number {
  if (!a.nextRun) return 1;
  if (!b.nextRun) return -1;
  return a.nextRun.getTime() - b.nextRun.getTime();
}

export const DEFAULT_SCHEDULE_JITTER_MS = 120_000;

/** How far ahead `SerializedSchedule.upcoming` looks, and how many firings it carries at most. */
const UPCOMING_WINDOW_MS = 24 * 60 * 60 * 1000;
const UPCOMING_LIMIT = 96;

function stableHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function estimateMinimumCadenceMs(expression: string): number | null {
  // Ask croner for the actual gaps between upcoming runs and take the smallest.
  // Parsing only fields[0] for `*`/`*/N` missed range/list expressions like
  // "0-59 * * * *" (every minute) — they read as "unknown cadence", so the full
  // jitter cap applied and jitter could exceed the interval, causing the next
  // tick to be dropped by the in-flight guard.
  try {
    const runs = new Cron(expression).nextRuns(6);
    if (runs.length < 2) return null;
    let min = Infinity;
    for (let i = 1; i < runs.length; i += 1) {
      const delta = runs[i].getTime() - runs[i - 1].getTime();
      if (delta > 0 && delta < min) min = delta;
    }
    return Number.isFinite(min) ? min : null;
  } catch {
    return null;
  }
}

function effectiveJitterCapMs(expression: string, maxJitterMs: number): number {
  const configuredCap = Math.max(0, Math.floor(maxJitterMs));
  const cadenceMs = estimateMinimumCadenceMs(expression);
  if (!cadenceMs) {
    return configuredCap;
  }

  return Math.min(configuredCap, Math.floor(cadenceMs / 2));
}

export function calculateScheduleJitterMs(
  projectId: string,
  agentPath: string,
  expression: string,
  maxJitterMs = DEFAULT_SCHEDULE_JITTER_MS
): number {
  const cap = effectiveJitterCapMs(expression, maxJitterMs);
  if (cap <= 0) {
    return 0;
  }

  return stableHash(`${projectId}:${agentPath}:${expression}`) % (cap + 1);
}

function formatDelay(delayMs: number): string {
  if (delayMs < 1000) {
    return `${delayMs}ms`;
  }

  return `${Math.round(delayMs / 1000)}s`;
}

/** Stable identity of one scheduled agent across schedule reloads. */
function scheduleRunKey(schedule: Pick<Schedule, "projectId" | "agentPath">): string {
  return `${schedule.projectId}\0${schedule.agentPath}`;
}

/** A cron expression in a few words for a table cell ("Daily 9am", "Weekdays
 *  8am, 2pm", "Every 6h at :10"); the expression itself when no pattern fits. */
export function cronToHuman(expression: string): string {
  const parts = expression.split(" ");
  if (parts.length !== 5) return expression;

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

  const dayNames: Record<string, string> = {
    "0": "Sun",
    "1": "Mon",
    "2": "Tue",
    "3": "Wed",
    "4": "Thu",
    "5": "Fri",
    "6": "Sat",
    "7": "Sun",
  };

  const formatTime = (h: string, m: string): string => {
    const hourNum = parseInt(h, 10);
    const minNum = parseInt(m, 10);
    const period = hourNum >= 12 ? "pm" : "am";
    const hour12 = hourNum === 0 ? 12 : hourNum > 12 ? hourNum - 12 : hourNum;
    return minNum === 0 ? `${hour12}${period}` : `${hour12}:${m.padStart(2, "0")}${period}`;
  };

  const formatDays = (dow: string): string => {
    if (dow === "*") return "";
    if (dow === "1-5" || dow === "1,2,3,4,5") return "Weekdays";
    if (dow === "0,6" || dow === "6,0" || dow === "6,7") return "Weekends";
    const days = dow.split(",").map((d) => {
      const range = d.match(/^(\d)-(\d)$/);
      return range ? `${dayNames[range[1]!]}–${dayNames[range[2]!]}` : dayNames[d] || d;
    });
    return days.join(", ");
  };

  const isNumber = (value: string): boolean => /^\d+$/.test(value);
  const isHourList = (value: string): boolean => value.split(",").every(isNumber);
  // Every hour a schedule fires at, not only the first: "8am, 12pm, 4pm".
  const formatTimes = (h: string, m: string): string => h.split(",").map((one) => formatTime(one, m)).join(", ");
  const everyDay = dayOfMonth === "*" && month === "*";

  // Every N minutes pattern: */N * * * *
  if (/^\*\/\d+$/.test(minute) && hour === "*" && everyDay && dayOfWeek === "*") {
    return `Every ${minute.slice(2)}m`;
  }

  // Every N hours off the hour: M */N * * *
  if (/^\*\/\d+$/.test(hour) && isNumber(minute) && minute !== "0" && everyDay && dayOfWeek === "*") {
    return `Every ${hour.slice(2)}h at :${minute.padStart(2, "0")}`;
  }

  // Every N hours pattern: 0 */N * * *
  if (hour.startsWith("*/") && minute === "0" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    const interval = hour.slice(2);
    return `Every ${interval}h`;
  }

  // Daily pattern: M H * * *
  if (everyDay && dayOfWeek === "*" && isHourList(hour) && isNumber(minute)) {
    return `Daily ${formatTimes(hour, minute)}`;
  }

  // Specific days pattern: M H * * D,D
  if (everyDay && dayOfWeek !== "*" && isHourList(hour) && isNumber(minute)) {
    const days = formatDays(dayOfWeek);
    return `${days} ${formatTimes(hour, minute)}`;
  }

  // Fallback to original expression
  return expression;
}

/**
 * In-memory scheduler for running agents on cron schedules
 */
export class Scheduler {
  private schedules: Map<string, Schedule> = new Map();
  private jobs: Map<string, Cron> = new Map();
  private pendingRunTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private runningSchedules: Set<string> = new Set();
  private onExecute: SchedulerOptions["onExecute"];
  private readonly scheduleJitterMs: number;

  constructor(options: SchedulerOptions) {
    this.onExecute = options.onExecute;
    this.scheduleJitterMs = options.scheduleJitterMs ?? DEFAULT_SCHEDULE_JITTER_MS;
  }

  /**
   * Add a schedule for an agent
   */
  add(projectId: string, agentPath: string, config: ScheduleConfig, agentName?: string, enabled = true): Schedule {
    const id = randomUUID();
    const expression = parseScheduleExpression(config);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const jitterMs = calculateScheduleJitterMs(projectId, agentPath, expression, this.scheduleJitterMs);

    const schedule: Schedule = {
      id,
      projectId,
      agentPath,
      ...(agentName && { agentName }),
      expression,
      timezone,
      enabled,
      source: "yaml",
      jitterMs,
      nextRun: null,
      createdAt: new Date(),
    };

    this.schedules.set(id, schedule);
    if (enabled) this.startJob(schedule);

    return schedule;
  }

  /**
   * Start a cron job for a schedule
   */
  private startJob(schedule: Schedule): void {
    const job = new Cron(
      schedule.expression,
      {
        timezone: schedule.timezone,
      },
      () => {
        this.queueScheduledRun(schedule.id);
      }
    );

    this.jobs.set(schedule.id, job);
    schedule.nextRun = job.nextRun() || null;
  }

  private queueScheduledRun(scheduleId: string): void {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule || !schedule.enabled) return;

    if (this.pendingRunTimers.has(scheduleId)) {
      logger.debug(`Scheduler: ${schedule.agentPath} is already queued; skipping duplicate due event`);
      return;
    }

    if (schedule.jitterMs <= 0) {
      void this.runSchedule(schedule.id);
      return;
    }

    logger.info(`Scheduled ${schedule.agentPath} due now; starting in ${formatDelay(schedule.jitterMs)}`);
    const timer = setTimeout(() => {
      this.pendingRunTimers.delete(scheduleId);
      void this.runSchedule(scheduleId);
    }, schedule.jitterMs);
    this.pendingRunTimers.set(scheduleId, timer);
  }

  /**
   * Execute a scheduled agent run
   */
  private async runSchedule(scheduleId: string): Promise<void> {
    const schedule = this.schedules.get(scheduleId);
    if (!schedule || !schedule.enabled) return;

    // Prevent overlapping executions of the same agent: a cron tick (or manual
    // trigger) that fires while a previous run is still in flight is skipped
    // rather than running the agent concurrently and racing on lastRun/lastResult.
    // Keyed by project + agent path, not schedule id: a hot reload replaces the
    // Schedule (new id) while the pre-edit run is still going.
    const runKey = scheduleRunKey(schedule);
    if (this.runningSchedules.has(runKey)) {
      logger.debug(`Scheduler: ${schedule.agentPath} is still running; skipping overlapping run`);
      return;
    }
    this.runningSchedules.add(runKey);

    executionLog.start(schedule.agentPath);

    const startTime = Date.now();

    try {
      const { skipped, ...result } = await this.onExecute(schedule);
      if (skipped !== undefined) {
        executionLog.skipped(schedule.agentPath, skipped);
        return;
      }

      this.recordRunResult(schedule, result);

      if (result.success) {
        if (result.suspended) {
          // The run parked on a human approval gate (its own or a delegated
          // sub-agent's). It did not fail — it is waiting for a decision, which the
          // serve worker resolves and resumes out of band. Surface it distinctly so
          // a headless schedule does not look "done" while a gate is pending.
          executionLog.suspended(schedule.agentPath, result.duration);
        } else {
          executionLog.complete(schedule.agentPath, result.duration);
        }
      } else {
        executionLog.failed(schedule.agentPath, result.duration, result.error);
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      this.recordRunResult(schedule, {
        success: false,
        duration,
        error: (error as Error).message,
      });

      executionLog.failed(schedule.agentPath, duration, (error as Error).message);
      logger.debug(`Schedule ${scheduleId} failed: ${(error as Error).message}`);
    } finally {
      this.runningSchedules.delete(runKey);
    }
  }

  /**
   * Record a finished run on the schedule currently registered for the agent.
   * A hot reload during the run replaces the Schedule object, so writing to the
   * one captured at start would leave the live entry's lastRun blank.
   */
  private recordRunResult(started: Schedule, result: NonNullable<Schedule["lastResult"]>): void {
    const current = this.getByAgentPath(started.projectId, started.agentPath) ?? started;
    current.lastRun = new Date();
    current.lastResult = result;
    current.nextRun = this.jobs.get(current.id)?.nextRun() || null;
  }

  /**
   * Trigger immediate execution of a schedule
   */
  async trigger(scheduleId: string): Promise<void> {
    // Cancel any pending jitter-delayed run for this schedule first, otherwise
    // that timer fires after this manual run and executes the agent a second
    // time (duplicate side effects).
    const pending = this.pendingRunTimers.get(scheduleId);
    if (pending) {
      clearTimeout(pending);
      this.pendingRunTimers.delete(scheduleId);
    }
    await this.runSchedule(scheduleId);
  }

  /**
   * Get a schedule by ID
   */
  get(scheduleId: string): Schedule | undefined {
    return this.schedules.get(scheduleId);
  }

  /**
   * List all schedules
   */
  list(): Schedule[] {
    return Array.from(this.schedules.values());
  }

  /**
   * List schedules as plain JSON-friendly objects, sorted by next run
   * (soonest first, disabled/null last). Includes a human-readable
   * description of the cron expression. Used by the serve `/schedules`
   * endpoint and the `serve schedules` CLI command.
   */
  listSerialized(): SerializedSchedule[] {
    return this.list()
      .sort(compareByNextRun)
      .map((s) => ({
        id: s.id,
        projectId: s.projectId,
        agentPath: s.agentPath,
        ...(s.agentName && { agentName: s.agentName }),
        expression: s.expression,
        human: this.cronToHuman(s.expression),
        timezone: s.timezone,
        enabled: s.enabled,
        jitterMs: s.jitterMs,
        nextRun: s.nextRun ? s.nextRun.toISOString() : null,
        upcoming: this.upcomingRuns(s),
        lastRun: s.lastRun ? s.lastRun.toISOString() : null,
        ...(s.lastResult && { lastResult: s.lastResult }),
        createdAt: s.createdAt.toISOString(),
      }));
  }

  /** Firings inside the next 24h, for the schedules page's load strip. */
  private upcomingRuns(schedule: Schedule): string[] {
    const job = schedule.enabled ? this.jobs.get(schedule.id) : undefined;
    if (!job) return [];
    const horizon = Date.now() + UPCOMING_WINDOW_MS;
    const runs: string[] = [];
    for (let next = job.nextRun(); next && next.getTime() <= horizon && runs.length < UPCOMING_LIMIT; next = job.nextRun(next)) {
      runs.push(next.toISOString());
    }
    return runs;
  }

  /**
   * Find a schedule by project + agent path
   */
  getByAgentPath(projectId: string, agentPath: string): Schedule | undefined {
    for (const schedule of this.schedules.values()) {
      if (schedule.projectId === projectId && schedule.agentPath === agentPath) {
        return schedule;
      }
    }
    return undefined;
  }

  setEnabled(projectId: string, agentPath: string, enabled: boolean): Schedule | undefined {
    const schedule = this.getByAgentPath(projectId, agentPath);
    if (!schedule || schedule.enabled === enabled) return schedule;
    schedule.enabled = enabled;
    if (enabled) {
      this.startJob(schedule);
    } else {
      const job = this.jobs.get(schedule.id);
      job?.stop();
      this.jobs.delete(schedule.id);
      const pending = this.pendingRunTimers.get(schedule.id);
      if (pending) clearTimeout(pending);
      this.pendingRunTimers.delete(schedule.id);
      schedule.nextRun = null;
    }
    return schedule;
  }

  /**
   * Remove a schedule by project + agent path
   * @returns true if a schedule was removed, false if not found
   */
  removeByAgentPath(projectId: string, agentPath: string): boolean {
    const schedule = this.getByAgentPath(projectId, agentPath);
    if (!schedule) {
      return false;
    }

    // Stop the cron job
    const job = this.jobs.get(schedule.id);
    if (job) {
      job.stop();
      this.jobs.delete(schedule.id);
    }

    const pendingTimer = this.pendingRunTimers.get(schedule.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.pendingRunTimers.delete(schedule.id);
    }

    // Remove the schedule
    this.schedules.delete(schedule.id);

    logger.debug(`Scheduler: Removed schedule for ${projectId}:${agentPath}`);
    return true;
  }

  /**
   * Update a schedule for an agent (removes old, adds new)
   * @returns The new schedule, or undefined if no schedule config provided
   */
  update(projectId: string, agentPath: string, config: ScheduleConfig | undefined, agentName?: string, enabled = true): Schedule | undefined {
    // Always remove existing schedule first
    this.removeByAgentPath(projectId, agentPath);

    // Add new schedule if config provided
    if (config) {
      return this.add(projectId, agentPath, config, agentName, enabled);
    }

    return undefined;
  }

  /**
   * Get count of enabled schedules
   */
  get count(): number {
    return this.schedules.size;
  }

  /**
   * Stop all jobs (for graceful shutdown)
   */
  shutdown(): void {
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
    for (const timer of this.pendingRunTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingRunTimers.clear();
    logger.debug("Scheduler: All scheduled jobs stopped");
  }

  /**
   * Convert cron expression to human-readable format
   */
  private cronToHuman(expression: string): string {
    return cronToHuman(expression);
  }

  /**
   * Format schedules for display on server startup
   */
  formatScheduleTable(): string {
    const schedules = this.list();
    if (schedules.length === 0) {
      return "";
    }

    // Sort by next run time (soonest first, null/disabled at end)
    schedules.sort(compareByNextRun);

    // Show the project prefix only when more than one project has schedules.
    const uniqueProjects = new Set(schedules.map((s) => s.projectId));
    const showProject = uniqueProjects.size > 1;

    // Pre-calculate human-readable schedules for width calculation
    const schedulesWithHuman = schedules.map((s) => ({
      schedule: s,
      humanSchedule: this.cronToHuman(s.expression),
      jitterStr: s.jitterMs > 0 ? `stagger +${formatDelay(s.jitterMs)}` : "",
      nextRunStr: s.nextRun
        ? s.nextRun.toLocaleString("en-US", {
            month: "short",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })
        : "N/A",
      agentLabel: showProject ? `${s.projectId}/${s.agentPath}` : s.agentPath,
    }));

    // Calculate column widths for alignment
    const maxNextRunWidth = Math.max(...schedulesWithHuman.map((s) => s.nextRunStr.length));
    const maxAgentWidth = Math.max(...schedulesWithHuman.map((s) => s.agentLabel.length));

    const lines: string[] = [];

    for (const { humanSchedule, jitterStr, nextRunStr, agentLabel } of schedulesWithHuman) {
      const nextRunCol = nextRunStr.padEnd(maxNextRunWidth);
      const agentCol = agentLabel.padEnd(maxAgentWidth);
      const scheduleLabel = jitterStr ? `${humanSchedule} (${jitterStr})` : humanSchedule;

      lines.push(`    ${nextRunCol}  ${agentCol}  ${scheduleLabel}`);
    }

    return lines.join("\n");
  }
}
