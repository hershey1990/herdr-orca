// The mod's Git state: following the repository, changing the index, history,
// commit and amend. The reads themselves are in git-reads.js.
import { spaces, panes, focused, exec, watchFolder, shared, setShared } from "herdr";
import {
  readStatus,
  readBranchAndRepo,
  readCommitted,
  readRemoteHead,
  readBehind,
  readLog,
  readCommitFiles,
} from "./reads.js";

// Reads must not take optional index locks or start fsmonitor helpers.
const READ_ONLY = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.autoRefreshIndex=false",
];
const BULK_PATHS = 200; // Per command, to stay under the system's argument limit.

// Case-insensitive path containment, tolerant of / and \ and trailing slashes.
const norm = (p) => `${p}`.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
const inside = (p, base) => {
  const a = norm(p), b = norm(base);
  return a === b || a.startsWith(`${b}/`);
};

// The panel's location: anchored on the space's repository, not on whichever
// pane has the keyboard. A mod pane has no cwd of its own (focused() then
// reports the app's folder), and an agent in C:\ must not flip the panel to
// "Not a Git repository" or break its render mid-frame.
//
// Rules:
//  - only terminal panes of the active tab may lead the location, and only
//    when they sit inside the space's folder;
//  - a space whose folder is the bare home is not anchored at all (nothing
//    sane can be listed there);
//  - otherwise the space's folder stands — the panel describes the space you
//    are in, and cd-ing to another repo inside it still follows.
function activeLocation() {
  const space = spaces().find((s) => s.active);
  const tab = space?.tabs?.find((t) => t.active)?.id;
  const candidates = panes().filter((p) => p.tab === tab && p.cwd && p.terminal);
  if (!candidates.length && panes().some((p) => p.tab === tab && p.mod === "better-changes")) {
    const source = (shared("better-changes.diff-tabs") ?? {})[space?.id]?.source;
    if (source) return source;
  }
  const folder = space?.folder || null;
  const bareHome = folder && /^[a-z]:[\\/](users[\\/][^\\/]+)?[\\/]?$/i.test(folder.replaceAll("\\", "/").replace(/\/+$/, ""));
  if (folder && !bareHome) {
    const inSpace = candidates.find((p) => inside(p.cwd, folder));
    if (inSpace) return { cwd: inSpace.cwd, on: space?.machine ?? null };
  }
  return {
    cwd: bareHome
      ? (candidates.find((p) => p.focused)?.cwd ?? candidates[0]?.cwd ?? focused()?.cwd ?? null)
      : (folder ?? candidates[0]?.cwd ?? focused()?.cwd ?? null),
    on: space?.machine ?? null,
  };
}

export const gitMethods = {
  // ── Repository ────────────────────────────────────────────────────────────

  location() {
    if (this.mode === "diff") {
      return (
        (shared("better-changes.diff-tabs") ?? {})[this.diffSpace]?.source ??
        this.source ??
        activeLocation()
      );
    }
    return activeLocation();
  },

  // Both folder and machine: the same path on two machines is two repositories.
  contextKey() {
    return JSON.stringify(this.location());
  },

  git(args, root = this.root, on = this.on) {
    return exec("git", [...READ_ONLY, ...args], { cwd: root, on });
  },

  // A slow read may finish after the person moved to another repository.
  isCurrent(context) {
    return context === this.contextKey();
  },

  refresh(cx) {
    if (this.loading || this.busy) return;
    const { cwd, on } = this.location();
    const context = this.contextKey();
    if (context !== this.context) this.startNewContext(context);
    if (!cwd) return;

    this.loading = true;
    const before = this.stateSig();
    cx.spawn(async (cx) => {
      try {
        await this.readRepository(cwd, on, context, cx);
      } catch (error) {
        // A transient read failure (an agent holds .git files on Windows) must
        // not wipe a panel that already shows the repository: keep the list
        // and say it under the box. The full banner stays for "no repository".
        if (this.indexPending?.size) this.indexPending.clear();
        if (this.isCurrent(context)) {
          if (this.root) this.readError = `Changes read failed: ${error.message}`.slice(0, 300);
          else this.error = error.message;
        }
      } finally {
        const changed = this.stateSig() !== before;
        this.loading = false;
        // The watcher re-reads in bursts while an agent works; a refresh that
        // changed nothing visible must not cost a frame.
        if (changed) cx.notify();
      }
    });
  },

  // Everything a render shows. Two reads with the same signature look
  // identical, so the second one skips its repaint.
  stateSig() {
    return JSON.stringify([
      this.error,
      this.readError,
      this.root,
      this.total,
      this.stagedCount,
      this.conflicts,
      this.branch ?? null,
      this.behind,
      this.committed?.total ?? null,
      this.files.map((f) => `${f.path}:${f.status}:${f.staged ? 1 : 0}:${f.add}:${f.del}`).join("\n"),
    ]);
  },

  // Forget everything about the last repository, including diffs still loading.
  startNewContext(context) {
    this.context = context;
    this.root = null;
    this.files = [];
    this.aiRun = (this.aiRun || 0) + 1;
    this.generating = false;
    this.aiNote = null;
    this.committed = null;
    this.path = null;
    this.rows = [];
    this.closed = new Set();
    this.diffToken++;
    this.selection = null;
    this.error = null;
    this.readError = null;
    this.note = null;
    this.watched = null;
    this.shownRows = {};
    this.resetCommits();
    if (this.input) {
      this.message = "";
      this.input.set_value("");
      this.commitMode = "commit";
      this.commitMenuOpen = false;
      this.amendToken++;
      this.amendLoading = false;
      this.amendHead = null;
    }
  },

  async readRepository(cwd, on, context, cx) {
    const top = await this.git(["rev-parse", "--show-toplevel"], cwd, on);
    if (!this.isCurrent(context)) return;
    if (top.code !== 0) {
      // Only "not a repository" is a real answer; any other failure while a
      // repository is on screen is transient (a lock, a file held on Windows)
      // and goes through catch, which keeps the list.
      const notRepo = /not a git repository/i.test(top.stderr || "");
      if (this.root && !notRepo) throw Error((top.stderr || "Cannot read repository").trim());
      this.root = null;
      this.files = [];
      this.error = "Not a Git repository";
      return;
    }

    const root = top.stdout.trim();
    const git = (args) => this.git(args, root, on);
    const fastStatus = this.fastStatusRoot === root;
    if (fastStatus) this.fastStatusRoot = null;
    const status = await readStatus(git, !fastStatus);
    if (!this.isCurrent(context)) return;
    this.storeStatus(root, on, status);
    if (fastStatus) this.indexPending?.clear();
    if (fastStatus) {
      const revision = this.statusRevision;
      cx.spawn(async (cx) => {
        try {
          const detailed = await readStatus(git, true, status.statusText, status.hasHead);
          if (!this.isCurrent(context) || this.statusRevision !== revision) return;
          const before = this.stateSig();
          this.storeStatus(root, on, detailed);
          if (this.stateSig() !== before) cx.notify();
        } catch (error) {
          if (this.isCurrent(context) && this.statusRevision === revision) {
            this.readError = `Changes read failed: ${error.message}`.slice(0, 300);
            cx.notify();
          }
        }
      });
    }
    this.watch(root, cx);

    if (this.mode === "sidebar") {
      await this.readSidebarState(git, context, cx);
    } else {
      this.syncSelection(cx);
      if (this.path && !this.diffLoading) this.loadDiff(cx);
    }
  },

  storeStatus(root, on, { files, hasHead }) {
    this.root = root;
    this.on = on;
    this.hasHead = hasHead;
    this.total = files.length;
    this.allFiles = files;
    this.files = files.slice(0, this.settings.limits.files);
    this.stagedCount = files.filter((f) => f.staged).length;
    this.conflictPaths = files.filter((f) => f.conflict).map((f) => f.path);
    this.conflicts = this.conflictPaths.length > 0;
    this.error = null;
    this.readError = null;
    this.statusRevision = (this.statusRevision ?? 0) + 1;
  },

  async readSidebarState(git, context, cx) {
    const committed = await readCommitted(git, this.committed, this.settings.limits.files);
    const { branch, repo } = await readBranchAndRepo(git);
    if (!this.isCurrent(context)) return;
    this.committed = committed;
    this.branch = branch;
    this.repo = repo;
    if (this.tab === "commit") this.loadCommits(cx);
  },

  // Remote repositories rely on the poll: watchFolder is local only.
  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    let last = 0;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched !== root) break;
          // A test run writes hundreds of files in a burst: one git status
          // per burst instead of one per event batch. The read runs after the
          // quiet, so it sees everything; the 10s poll catches the rest.
          const wait = last + 800 - Date.now();
          if (wait > 0) await new Promise((done) => cx.timer.after(wait, done));
          if (this.watched !== root) break;
          last = Date.now();
          this.refresh(cx);
        }
      } catch {
        if (this.watched === root) this.watched = null;
      }
    });
  },

  // ── Stage and unstage ─────────────────────────────────────────────────────

  // Never touches working files. Before the first commit there is no HEAD to
  // reset to. Literal pathspecs keep names such as [a].txt from being patterns.
  // With no path, it acts on the whole repository, including files past the list
  // limit, but never on a conflict: staging one would mark it resolved with its
  // markers still in, and unstaging would throw away Git's record of the conflict.
  indexArgs(action, path) {
    const literal = ["--literal-pathspecs"];
    if (action === "stage") return [...literal, "add", "--", path];
    if (this.hasHead) return [...literal, "reset", "-q", "HEAD", "--", path];
    return [...literal, "rm", "--cached", "-r", "-f", "--", path];
  },

  // The commands for Stage all or Unstage all. Git's exclude pathspecs don't stop
  // `add -A` from resolving a conflict, so during a merge they name each file.
  bulkIndexCommands(action) {
    const stage = action === "stage";
    if (!this.conflicts) {
      if (stage) return [["add", "-A"]];
      if (this.hasHead) return [["--literal-pathspecs", "reset", "-q", "HEAD", "--", "."]];
      return [["--literal-pathspecs", "rm", "--cached", "-r", "-f", "--", "."]];
    }
    const wanted = this.allFiles.filter((f) => !f.conflict && (stage ? f.unstaged : f.staged));
    const commands = [];
    for (let i = 0; i < wanted.length; i += BULK_PATHS) {
      const paths = wanted.slice(i, i + BULK_PATHS).map((f) => f.path);
      commands.push(
        stage
          ? ["--literal-pathspecs", "add", "--", ...paths]
          : ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...paths],
      );
    }
    return commands;
  },

  indexAction(action, path, cx) {
    if (!this.root || (this.busy && !this.indexRunning) || this.contextKey() !== this.context) return;
    const commands = path ? [this.indexArgs(action, path)] : this.bulkIndexCommands(action);
    const root = this.root;
    const on = this.on;
    this.indexPending ??= new Map();
    const affected = path
      ? [path]
      : this.allFiles
          .filter((file) => !file.conflict && (action === "stage" ? file.unstaged : file.staged))
          .map((file) => file.path);
    for (const file of affected) this.indexPending.set(file, action === "stage");
    this.indexQueue ??= [];
    this.indexQueue.push({ action, commands, root, on });
    this.busy = true;
    this.note = null;
    cx.notify();
    if (this.indexRunning) return;
    this.indexRunning = true;
    cx.spawn(async (cx) => {
      try {
        while (this.indexQueue.length) {
          const job = this.indexQueue.shift();
          for (const args of job.commands) {
            const result = await this.git(args, job.root, job.on);
            if (result.code !== 0) throw Error((result.stderr || result.stdout).trim());
          }
          this.reload = Date.now();
          setShared("better-changes.reload", { root: job.root, on: job.on ?? null, at: this.reload });
        }
      } catch (error) {
        this.note = `Stage or unstage failed: ${error.message}`;
        this.indexQueue.length = 0;
      } finally {
        this.indexRunning = false;
        this.busy = false;
        this.fastStatusRoot = root;
        this.refresh(cx);
        cx.notify();
      }
    });
  },


  // Push without committing. The panel's own Push option in the commit menu.
  push(cx) {
    if (!this.root || this.busy || this.loading || this.conflicts || this.contextKey() !== this.context) return;
    const { root, on, context } = this;
    const amend = false;
    this.busy = true;
    this.operation = "push";
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const upstream = await this.git(
          ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
          root,
          on,
        );
        const ref = upstream.code === 0 ? upstream.stdout.trim() : null;
        const pushArgs = ref ? ["push"] : ["push", "-u", "origin", "HEAD"];
        const attempt = await this.git(pushArgs, root, on);
        if (attempt.code !== 0)
          throw Error((attempt.stderr || attempt.stdout).trim().slice(0, 300));
        this.reload = Date.now();
        setShared("better-changes.reload", { root, on: on ?? null, at: this.reload });
      } catch (error) {
        if (this.isCurrent(context)) this.note = `Push failed: ${error.message}`;
      } finally {
        this.busy = false;
        this.operation = null;
        this.refresh(cx);
        cx.notify();
      }
    });
  },

  // ── History ───────────────────────────────────────────────────────────────

  resetCommits() {
    this.commits = [];
    this.remoteHead = null;
    this.behind = 0;
    this.commitsDone = false;
    this.commitsLoading = false;
    this.commitsError = null;
    this.selectedCommit = null;
    this.commitFiles = [];
    this.commitFilesLoading = false;
    this.commitFilesError = null;
    this.commitsToken = (this.commitsToken ?? 0) + 1;
    this.commitToken = (this.commitToken ?? 0) + 1;
  },

  // `more` appends the next page; otherwise this reloads the pages already shown.
  loadCommits(cx, more = false) {
    if (this.commitsLoading || !this.root) return;
    if (!this.hasHead) {
      this.commitsDone = true;
      return;
    }
    const context = this.context;
    const token = ++this.commitsToken;
    const isStale = () => token !== this.commitsToken || !this.isCurrent(context);
    const pageSize = this.settings.limits.commits_per_page;
    const count = more ? pageSize : Math.max(pageSize, this.commits.length);
    const skip = more ? this.commits.length : 0;
    const git = (args) => this.git(args);

    this.commitsLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const page = await readLog(git, count, skip);
        if (isStale()) return;
        if (!more) {
          const behind = await readBehind(git, this.committed);
          const remoteHead = await readRemoteHead(git, this.committed);
          if (isStale()) return;
          this.behind = behind;
          this.remoteHead = remoteHead;
        }
        this.commits = more ? [...this.commits, ...page] : page;
        this.commitsDone = page.length < count;
        this.commitsError = null;
      } catch (error) {
        if (token === this.commitsToken) this.commitsError = error.message;
      } finally {
        if (token === this.commitsToken) {
          this.commitsLoading = false;
          cx.notify();
        }
      }
    });
  },

  // ── Commit and amend ──────────────────────────────────────────────────────

  setCommitMode(mode, cx) {
    if (
      !this.input ||
      !this.root ||
      this.busy ||
      this.contextKey() !== this.context ||
      (mode === "amend" && !this.hasHead)
    )
      return;
    // Leaving Amend takes back the message it loaded, unless it was edited.
    if (mode === "commit" && this.amendLoaded && this.message === this.amendLoaded) {
      this.message = "";
      this.input.set_value("");
    }
    this.amendLoaded = null;
    this.commitMode = mode;
    this.commitMenuOpen = false;
    this.note = null;
    this.amendHead = null;
    const token = ++this.amendToken;
    this.amendLoading = mode === "amend";
    cx.notify();
    if (mode !== "amend") return;
    const { context, root, on } = this;
    const revision = this.messageRevision;
    cx.spawn(async (cx) => {
      try {
        const result = await this.git(["log", "-1", "--format=%H%x00%B"], root, on);
        if (token !== this.amendToken || !this.isCurrent(context)) return;
        if (result.code !== 0) throw Error((result.stderr || result.stdout).trim());
        const separator = result.stdout.indexOf("\0");
        const head = result.stdout.slice(0, separator);
        if (separator < 0 || !/^[0-9a-f]{40,64}$/i.test(head))
          throw Error("Cannot read the latest commit.");
        this.amendHead = head;
        // Never replace a draft, or one edited while this read was running.
        if (!this.message.trim() && this.messageRevision === revision) {
          this.message = result.stdout.slice(separator + 1).trimEnd();
          this.input.set_value(this.message);
          this.amendLoaded = this.message;
        }
      } catch (error) {
        if (token === this.amendToken && this.isCurrent(context))
          this.note = `Cannot prepare amend: ${error.message}`;
      } finally {
        if (token === this.amendToken) {
          this.amendLoading = false;
          cx.notify();
        }
      }
    });
  },

  canCommit() {
    if (
      !this.input ||
      !this.message.trim() ||
      !this.root ||
      this.busy ||
      this.loading ||
      this.conflicts ||
      this.contextKey() !== this.context
    )
      return false;
    // A message-only amend is valid; a new commit needs something staged.
    return Boolean(
      this.commitMode === "amend"
        ? this.hasHead && this.amendHead && !this.amendLoading
        : this.stagedCount,
    );
  },

  // Both use the index as it is, never `-a`. A failure keeps the draft, and a
  // success keeps anything typed while it ran. With `{ push: true }` a successful
  // commit is pushed right away; a failed push keeps the commit and says so.
  commit(cx, opts = {}) {
    if (!this.canCommit()) return;
    const push = Boolean(opts.push);
    const { root, on, context } = this;
    const draft = this.message;
    const amend = this.commitMode === "amend";
    const expected = this.amendHead;
    this.busy = true;
    this.operation = amend ? "amend" : push ? "commit-push" : "commit";
    this.commitMenuOpen = false;
    this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (amend) {
          // Another tool may have moved HEAD since Amend was chosen.
          const head = await this.git(["rev-parse", "--verify", "HEAD"], root, on);
          if (head.code !== 0 || head.stdout.trim() !== expected)
            throw Error("The latest commit changed. Choose Amend again before retrying.");
        }
        const result = await this.git(
          ["commit", ...(amend ? ["--amend"] : []), "-m", draft.trim()],
          root,
          on,
        );
        if (result.code !== 0) throw Error((result.stderr || result.stdout).trim());
        let pushed = null;
        if (push) {
          const upstream = await this.git(
            ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
            root,
            on,
          );
          const ref = upstream.code === 0 ? upstream.stdout.trim() : null;
          const pushArgs = ref ? ["push"] : ["push", "-u", "origin", "HEAD"];
          const attempt = await this.git(pushArgs, root, on);
          if (attempt.code !== 0) pushed = (attempt.stderr || attempt.stdout).trim().slice(0, 300);
        }
        this.reload = Date.now();
        setShared("better-changes.reload", { root, on: on ?? null, at: this.reload });
        if (this.isCurrent(context)) {
          if (this.message === draft) {
            this.message = "";
            this.input.set_value("");
          }
          this.commitMode = "commit";
          this.amendHead = null;
          if (pushed) this.note = `Committed, but the push failed: ${pushed}`;
        }
      } catch (error) {
        if (this.isCurrent(context))
          this.note = `${push ? "Commit & Push" : amend ? "Amend" : "Commit"} failed: ${error.message}`;
      } finally {
        this.busy = false;
        this.operation = null;
        this.refresh(cx);
        cx.notify();
      }
    });
  },

  openCommit(commit, cx) {
    const context = this.context;
    const token = ++this.commitToken;
    this.selectedCommit = commit;
    this.commitFiles = [];
    this.commitFilesError = null;
    this.commitFilesLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const files = await readCommitFiles((args) => this.git(args), commit.hash);
        if (token !== this.commitToken || !this.isCurrent(context)) return;
        this.commitFiles = files;
      } catch (error) {
        if (token === this.commitToken) this.commitFilesError = error.message;
      } finally {
        if (token === this.commitToken) {
          this.commitFilesLoading = false;
          cx.notify();
        }
      }
    });
  },
};
