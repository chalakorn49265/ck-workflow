import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { teamScope, type TeamState } from "./state";
import { taskMailboxRoot } from "./task-runtime";

export type DispatchPause = { kind: "paused"; reason: string; pausedAt: string } | { kind: "unreadable" };

function marker(team: TeamState): string {
  return join(taskMailboxRoot(), teamScope(team), ".dispatch-pause.json");
}

export function readDispatchPause(team: TeamState): DispatchPause | undefined {
  try {
    const data = JSON.parse(readFileSync(marker(team), "utf8"));
    if (data?.version !== 1 || typeof data.reason !== "string" || !data.reason.trim() ||
        data.reason.length > 500 || typeof data.pausedAt !== "string" || !Number.isFinite(Date.parse(data.pausedAt))) {
      return { kind: "unreadable" };
    }
    return { kind: "paused", reason: data.reason, pausedAt: data.pausedAt };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { kind: "unreadable" }; // Fail closed; only explicit resume may clear a bad marker.
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Stop future reservations without interrupting or changing current work. */
export function pauseDispatch(team: TeamState, reason: string): boolean {
  const cleanReason = reason.trim();
  if (!cleanReason || cleanReason.length > 500) throw new Error("Provide a pause reason (1–500 characters).");
  const path = marker(team);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, reason: cleanReason, pausedAt: new Date().toISOString() }));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
    syncDirectory(directory);
    return true;
  } finally { unlinkSync(temporary); }
}

export function resumeDispatch(team: TeamState): boolean {
  const path = marker(team);
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  syncDirectory(dirname(path));
  return true;
}
