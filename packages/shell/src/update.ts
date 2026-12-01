// In-app update flow. The Tauri updater plugin downloads the signed update
// artifact from the latest GitHub release and installs it in place — no
// manual reinstall, ever. If the plugin can't service this install (dev
// builds, Linux deb/rpm) or the check fails, no update UI is shown at all.
import { create } from "zustand";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { AUTO_UPDATE_BACKGROUND } from "./version";

/** Automatic checks run at most this often (manual checks are separate). */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LAST_CHECK_KEY = "telos:lastUpdateCheck";

/** When an update check last got an answer (epoch ms); 0 if never/unknown. */
function lastCheckAt(): number {
  try {
    return Number(localStorage.getItem(LAST_CHECK_KEY)) || 0;
  } catch {
    return 0;
  }
}

function markChecked(): void {
  try {
    localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
  } catch {
    /* storage unavailable — we'll simply check again next time */
  }
}

// The Update instance is not serialisable — kept outside the store.
let pending: Update | null = null;

/**
 * How long a "you're on the latest version" answer suppresses another manual
 * check. Deliberately in memory only: relaunching the app clears it, which is
 * also the moment the boot flow checks again anyway.
 */
export const UP_TO_DATE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

interface UpdateState {
  /** Version string of the newer release, or null when up to date. */
  available: string | null;
  /** "ready" = downloaded + installed, waiting for a restart to apply. */
  phase: "idle" | "downloading" | "ready" | "restarting";
  /** Download progress 0–1 (0 until the size is known). */
  progress: number;
  /** A manual check is in flight (drives the About button's label). */
  checking: boolean;
  /** When a check last answered "up to date" (epoch ms) — starts the cooldown. */
  upToDateAt: number | null;
  /** Last manual check couldn't reach the updater (offline, dev build, deb/rpm). */
  checkFailed: boolean;
  /** User-initiated check from Settings → About. Honours the cooldown. */
  checkNow: () => Promise<void>;
  /** Automatic check: at most once a day, in the background, never
   *  blocking the UI; a found update downloads itself (AUTO_UPDATE_BACKGROUND). */
  dailyCheck: () => Promise<void>;
  /** Download + install without restarting; the boot flow retries this. */
  stageUpdate: (onProgress?: (frac: number) => void) => Promise<boolean>;
  installUpdate: () => Promise<void>;
}

export const useUpdate = create<UpdateState>()((set, get) => ({
  available: null,
  phase: "idle",
  progress: 0,
  checking: false,
  upToDateAt: null,
  checkFailed: false,
  checkNow: async () => {
    const { checking, upToDateAt } = get();
    if (checking) return;
    if (upToDateAt !== null && Date.now() - upToDateAt < UP_TO_DATE_COOLDOWN_MS) return;
    set({ checking: true, checkFailed: false });
    try {
      const u = await check();
      markChecked();
      if (u) {
        pending = u;
        // A real update clears the cooldown — the user must be able to act.
        set({ available: u.version, upToDateAt: null });
      } else {
        set({ available: null, upToDateAt: Date.now() });
      }
    } catch {
      // Unlike the silent boot check, a click deserves an answer — but the
      // cooldown stays clear so retrying is immediate.
      set({ checkFailed: true });
    } finally {
      set({ checking: false });
    }
  },
  dailyCheck: async () => {
    const { checking, phase, available } = get();
    if (checking || phase !== "idle" || available) return;
    if (Date.now() - lastCheckAt() < UPDATE_CHECK_INTERVAL_MS) return;
    let u: Update | null;
    try {
      u = await check();
    } catch {
      return; // offline, dev build, deb/rpm — try again later
    }
    markChecked();
    if (!u) return;
    pending = u;
    set({ available: u.version });
    if (!AUTO_UPDATE_BACKGROUND) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await get().stageUpdate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  },
  stageUpdate: async (onProgress) => {
    if (get().phase !== "idle" || !pending) return get().phase === "ready";
    set({ phase: "downloading", progress: 0 });
    try {
      let total = 0;
      let got = 0;
      await pending.downloadAndInstall((ev) => {
        if (ev.event === "Started") total = ev.data.contentLength ?? 0;
        else if (ev.event === "Progress") {
          got += ev.data.chunkLength;
          if (total > 0) {
            const frac = got / total;
            set({ progress: frac });
            onProgress?.(frac);
          }
        }
      });
      set({ phase: "ready", progress: 1 });
      return true;
    } catch {
      set({ phase: "idle", progress: 0 });
      return false;
    }
  },
  installUpdate: async () => {
    const { phase, stageUpdate } = get();
    if (phase === "ready") {
      set({ phase: "restarting" });
      await relaunch();
      return;
    }
    if (phase !== "idle" || !pending) return;
    if (await stageUpdate()) {
      set({ phase: "restarting" });
      await relaunch();
    }
  },
}));
