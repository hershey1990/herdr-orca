// AI commit-message drafts for the commit box. The choices live in ai.json
// beside mod.json: provider, model, language, style and limits are all edited
// there, not baked into this file. One runner serves the three supported
// providers — the installed OpenCode CLI, with its connected credentials.
import { exec, readTextFile, writeTextFile, appHome, checking, run } from "herdr";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie).
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

const AI_FALLBACK = {
  provider: "opencode-go",
  model: "", // empty: let OpenCode pick the provider's own default
  language: "English",
  style: "conventional",
  max_diff_chars: 16000, // a Windows argv is capped near 32767 characters
  max_output_tokens: 1024,
  timeout_ms: 180000,
};

// The only model providers offered in the picker. `prefix` is how OpenCode
// names their models; `target` is the id `opencode auth login` takes.
export const AI_PROVIDERS = [
  { id: "opencode-go", label: "OpenCode Go", target: "opencode-go", prefix: "opencode-go/" },
  { id: "github-copilot", label: "GitHub Copilot", target: "github-copilot", prefix: "github-copilot/" },
  { id: "cline-pass", label: "ClinePass", target: "cline-pass", prefix: "cline-pass/" },
];

const stripAnsi = (text) => text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
const clip = (text, max) => (text.length > max ? text.slice(0, max) + "\n… (truncated)" : text);

// Models like to wrap the answer in fences, quotes or a preamble.
function cleanMessage(text) {
  let s = text.trim();
  const fence = /```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```/.exec(s);
  if (fence && fence[1].trim()) s = fence[1].trim();
  s = s.replace(/^commit message:\s*/i, "");
  if (/^(here('?s| is)|sure[,!])/i.test(s)) {
    const end = s.indexOf("\n");
    if (end > 0) s = s.slice(end + 1).trim();
  }
  s = s.replace(/^["'`]+|["'`]+$/g, "").trim();
  return s
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildPrompt(cfg, { root, branch, log, status, diff, untracked }) {
  const style = cfg.style === "plain"
    ? "Write a plain, descriptive commit message: a short summary line, then an optional body."
    : "Use Conventional Commits: <type>(<optional scope>): <subject>, then an optional body.";
  return [
    "You write git commit messages. Reply with only the commit message: no code fences, no quotes, no explanation.",
    "",
    "Rules:",
    `- ${style}`,
    "- Subject in the imperative mood, lowercase, no trailing period, at most 72 characters.",
    "- Add a body only when it helps explain why the change was made; wrap it at 72 columns.",
    `- Write in ${cfg.language}.`,
    "- Describe what actually changed in the diff below.",
    "",
    `Repository: ${root}`,
    `Branch: ${branch || "(detached)"}`,
    log ? `Recent commit subjects (match their style):\n${log}` : "",
    `Changed files:\n${status}`,
    untracked.length ? `Untracked files (content excerpts):\n\n${untracked}` : "",
    `Diff:\n${diff || "(no tracked changes)"}`,
  ].filter(Boolean).join("\n");
}

export const aiMethods = {
  // Outside the mod folder on purpose: a file written under `mods/` reloads
  // every copy of the mod (and its init re-renders every mod), which flashed
  // the whole window on each picker choice. `data/` is this mod's own state
  // folder and is written without a reload.
  configPath() {
    return `${appHome()}/data/better-changes/ai.json`;
  },

  // The one file to edit. A missing or broken file falls back to the defaults,
  // so the panel still works while someone fixes their JSON.
  async aiConfig() {
    let raw = null;
    try { raw = await readTextFile(this.configPath()); } catch { raw = null; }
    let custom = {};
    try { custom = raw ? JSON.parse(raw) : {}; } catch { custom = {}; }
    const cfg = { ...AI_FALLBACK, ...custom };
    if (!AI_PROVIDERS.some((p) => p.id === cfg.provider)) cfg.provider = AI_PROVIDERS[0].id;
    return cfg;
  },

  // Writes the whole config back. `expected` keeps a concurrent hand edit from
  // being overwritten: reread just before writing, and retry once on a stale
  // snapshot only when the field we set is still the same.
  async aiSetConfig(patch, cx) {
    let raw = null;
    try { raw = await readTextFile(this.configPath()); } catch { raw = null; }
    let current = {};
    try { current = raw ? JSON.parse(raw) : {}; } catch { current = {}; }
    const next = { ...AI_FALLBACK, ...current, ...patch };
    const text = `${JSON.stringify(next, null, 2)}\n`;
    try {
      await writeTextFile(this.configPath(), text, raw);
      this.aiCfg = next;
    } catch (e) {
      this.aiNote = `AI settings not saved: ${String(e).slice(0, 200)}`;
    }
    cx?.notify();
  },

  // Auth and model names come from OpenCode itself, not from this mod. Cached
  // per copy; refreshed when the provider menu opens.
  async aiLoadProviders(cx) {
    if (checking()) return;
    const [auth, models] = await Promise.all([
      exec("opencode", ["auth", "list", "--format", "json"], { timeout: 15000 }).catch(() => ({ code: 1, stdout: "[]" })),
      exec("opencode", ["models"], { timeout: 15000 }).catch(() => ({ code: 1, stdout: "" })),
    ]);
    let connected = [];
    try { connected = (JSON.parse(auth.stdout) ?? []).map((p) => p.id); } catch { /* no auth */ }
    const names = models.stdout.replace(/\r/g, "").split("\n").map((s) => s.trim()).filter(Boolean);
    this.aiConnected = new Set(connected);
    this.aiModels = Object.fromEntries(AI_PROVIDERS.map((p) => [p.id,
      names.filter((n) => n.startsWith(p.prefix)).map((n) => n.slice(p.prefix.length)),
    ]));
    this.aiProvidersRead = Date.now();
    cx?.notify();
  },

  // Opening the picker (click or `better-changes.ai-menu`) re-reads ai.json and
  // OpenCode's lists, so a hand edit shows without reloading the mod.
  aiMenu(cx, open) {
    this.aiMenuOpen = open;
    if (open)
      cx.spawn(async (cx) => {
        this.aiCfg = await this.aiConfig();
        await this.aiLoadProviders(cx);
      });
    cx?.notify();
  },

  // The picker's choices. Picking a provider keeps the model only when it
  // belongs to that provider, so a stray id never silently runs elsewhere.
  async aiSelectProvider(p, cx) {
    const cfg = await this.aiConfig();
    const keep = `${cfg.model ?? ""}`.startsWith(p.prefix) ? cfg.model : "";
    this.aiMenuOpen = false;
    await this.aiSetConfig({ provider: p.id, model: keep }, cx);
  },

  async aiSelectModel(full, cx) {
    this.aiMenuOpen = false;
    await this.aiSetConfig({ model: full }, cx);
  },

  aiConnect(provider, cx) {
    // An interactive login needs a terminal, not a background exec.
    run("tab.new", { name: `Connect ${provider.label}`, argv: ["opencode", "auth", "login", provider.target] });
    this.aiMenuOpen = false;
    cx?.notify();
  },

  async aiProvider(cfg) {
    const p = AI_PROVIDERS.find((x) => x.id === cfg.provider) ?? AI_PROVIDERS[0];
    const model = `${cfg.model ?? ""}`.trim();
    return {
      kind: "cli",
      name: "opencode",
      label: p.label,
      args: (prompt) => ["run", ...(model ? ["--model", model] : []), prompt],
    };
  },

  // One AI draft. Only fills the message field: staging and committing stay
  // with the panel's own Commit button, and a draft the person has typed is
  // never replaced.
  aiGenerate(cx) {
    if (!this.root || !this.allFiles?.length || this.busy || this.loading || this.generating) return;
    if (this.mode !== "sidebar") return;
    const { root, on } = this;
    const context = this.contextKey();
    const files = this.allFiles;
    const before = this.input.value();
    const run = (this.aiRun = (this.aiRun || 0) + 1);
    this.generating = true;
    this.aiNote = null;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const cfg = await this.aiConfig();
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on, timeout: 30000 });
        const [branch, log] = await Promise.all([
          git(["rev-parse", "--abbrev-ref", "HEAD"]),
          git(["log", "-n", "12", "--format=%s"]),
        ]);
        const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color"];
        let diff = "";
        if (this.hasHead) {
          const r = await git(["diff", "HEAD", ...DIFF]);
          if (r.code === 0) diff = r.stdout;
        } else {
          const [cached, unstaged] = await Promise.all([git(["diff", "--cached", ...DIFF]), git(["diff", ...DIFF])]);
          diff = (cached.stdout || "") + (unstaged.stdout || "");
        }
        // Untracked files have no diff: read short excerpts so the model sees them.
        const untracked = [];
        for (const file of files.filter((f) => f.fresh).slice(0, 6)) {
          try {
            const text = await readTextFile(`${root}/${file.path}`, { on });
            if (text !== null && !text.includes("\0")) untracked.push(`--- ${file.path} ---\n${clip(text, 3000)}`);
          } catch { /* unreadable, skip */ }
        }
        const prompt = clip(buildPrompt(cfg, {
          root,
          branch: branch.code === 0 ? branch.stdout.trim() : "",
          log: log.code === 0 ? log.stdout.trim() : "",
          status: files.map((f) => `${f.status} ${f.path}`).join("\n"),
          diff: clip(diff, Math.max(4000, Number(cfg.max_diff_chars) || AI_FALLBACK.max_diff_chars)),
          untracked: clip(untracked.join("\n\n"), 4000),
        }), 28000);
        const provider = await this.aiProvider(cfg);
        const timeout = Math.min(Math.max(Number(cfg.timeout_ms) || AI_FALLBACK.timeout_ms, 15000), 600000);
        const result = await exec(provider.name, provider.args(prompt), { cwd: root, on, timeout });
        if (result.code !== 0) {
          const why = stripAnsi(result.stderr || result.stdout).trim();
          throw new Error((why || `${provider.name} exited with ${result.code}`).slice(0, 500));
        }
        const message = cleanMessage(stripAnsi(result.stdout));
        if (!message) throw new Error(`${provider.name} returned an empty message`);
        if (run === this.aiRun && this.isCurrent(context) && this.input.value() === before) {
          this.message = message;
          this.input.set_value(message);
        }
      } catch (e) {
        if (run === this.aiRun && this.isCurrent(context)) this.aiNote = `AI failed: ${String(e).slice(0, 400)}`;
      } finally {
        if (run === this.aiRun) this.generating = false;
        cx.notify();
      }
    });
  },

  aiNoteLine() {
    return this.aiNote ?? null;
  },
};
