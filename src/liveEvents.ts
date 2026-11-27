// Messages inside a live "train together" session. Anything else is dropped.
export const CHEERS = ["🔥", "💪", "👏", "😅", "⏱️"];

export type LiveEvent =
  | { type: "set"; exercise: string; set: number; weightKg: number; reps: number }
  | { type: "unset"; exercise: string; set: number }
  | { type: "rest"; seconds: number }
  | { type: "finish"; sets: number; volumeKg: number }
  | { type: "cheer"; emoji: string };

const s = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const n = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null);

export function cleanEvent(raw: unknown): LiveEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  switch (o.type) {
    case "set": {
      const exercise = s(o.exercise, 60), set = n(o.set, 1, 50), weightKg = n(o.weightKg, 0, 1000), reps = n(o.reps, 0, 300);
      return exercise && set !== null && weightKg !== null && reps !== null
        ? { type: "set", exercise, set: Math.round(set), weightKg: Math.round(weightKg * 100) / 100, reps: Math.round(reps) }
        : null;
    }
    case "unset": {
      const exercise = s(o.exercise, 60), set = n(o.set, 1, 50);
      return exercise && set !== null ? { type: "unset", exercise, set: Math.round(set) } : null;
    }
    case "rest": {
      const seconds = n(o.seconds, 0, 900);
      return seconds !== null ? { type: "rest", seconds: Math.round(seconds) } : null;
    }
    case "finish": {
      const sets = n(o.sets, 0, 500), volumeKg = n(o.volumeKg, 0, 1e6);
      return sets !== null && volumeKg !== null ? { type: "finish", sets: Math.round(sets), volumeKg: Math.round(volumeKg) } : null;
    }
    case "cheer":
      return typeof o.emoji === "string" && CHEERS.includes(o.emoji) ? { type: "cheer", emoji: o.emoji } : null;
  }
  return null;
}
