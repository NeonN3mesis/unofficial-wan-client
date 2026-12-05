import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const electronCli = path.join(repoRoot, "node_modules", "electron", "cli.js");
const desktopEntry = path.join(repoRoot, "apps", "desktop", "dist", "apps", "desktop", "src", "main.js");

if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  console.error("Desktop smoke test needs a graphical session. Run it under xvfb-run on headless CI.");
  process.exit(1);
}

const userDataDir = await mkdtemp(path.join(repoRoot, "tmp", "desktop-smoke-"));
const diagnosticsPath = path.join(userDataDir, "auto-watch-diagnostics.jsonl");
const child = spawn(
  process.execPath,
  [
    electronCli,
    "--no-sandbox",
    `--user-data-dir=${userDataDir}`,
    desktopEntry,
    "--background",
    "--simulate-live-launch"
  ],
  {
    cwd: repoRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      ELECTRON_DISABLE_SANDBOX: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  }
);

child.on("error", (error) => {
  console.error(`Could not start Electron smoke test: ${error.message}`);
});
child.stdout.on("data", (chunk) => process.stdout.write(`[desktop] ${chunk}`));
child.stderr.on("data", (chunk) => process.stderr.write(`[desktop] ${chunk}`));

const deadline = Date.now() + 30_000;
let passed = false;
let latestEvents = [];

try {
  while (Date.now() < deadline) {
    try {
      const lines = (await readFile(diagnosticsPath, "utf8"))
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      const events = lines.map((line) => JSON.parse(line));
      latestEvents = events.slice(-12);
      const launchComplete = events.some(
        (entry) => entry.event === "launch-complete" && entry.details?.reason === "background_live"
      );
      const rendererAttached = events.some(
        (entry) => entry.event === "renderer-playback" && entry.details?.event === "player-created"
      );

      if (launchComplete && rendererAttached) {
        passed = true;
        break;
      }
    } catch {
      // The diagnostics file may not exist or may be between writes.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  if (!child.killed) {
    child.kill("SIGKILL");
  }
  await rm(userDataDir, { recursive: true, force: true });
}

if (!passed) {
  console.error(`Recent diagnostics: ${JSON.stringify(latestEvents, null, 2)}`);
  console.error("Desktop smoke test timed out before auto-watch launch and renderer player attachment completed.");
  process.exit(1);
}

const playbackStarted = latestEvents.some(
  (entry) => entry.event === "renderer-playback" && entry.details?.event === "playing"
);
console.log(
  `Desktop smoke test passed: auto-watch launched and the renderer attached a player${
    playbackStarted ? "; playback reached playing" : "; media playback was not asserted"
  }.`
);
