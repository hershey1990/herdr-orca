// hibernate: stop project agents and keep a mod-only tab so the space survives; resume saved sessions on wake.
// or core loss. Docked in a 0px block; as an overlay (props.view) it draws its dialogs.

import { View, div } from "gpui-kit";
import { spaces, panes, machines, shared, setShared, notify, openOverlay, closeOverlay, appHome, props, focused, nextCommand, exec, run, readTextFile, writeTextFile, checking } from "herdr";
import * as fs from "fs/promises";
import { get, list, describe, describeTerminal, idleShell, start, stop, commandLine, machineOf } from "./core.js";
import { SleepDialog, ResumeDialog, AsleepView } from "./ui.js";
import { loadSettings } from "./settings.js";

const DIR = () => `${appHome()}/data/hibernate`;
const FILE = () => `${DIR()}/state.json`;
const LOST_GRACE = 15 * 60 * 1000;
const local = (address) => !String(address).includes("/");
// mod.json `settings` (Mod settings, mod.schema.json): when sleeping spaces wake, and what a restart does.
const DEFAULTS = { wake: "open", after_restart: "ask" };
const offline = (id) => machines().find((m) => m.name === machineOf(id))?.layout !== "ready";
const busy = (e) => e.running || (e.kind !== "shell" && !["idle", "done"].includes(e.status));

export default class Hibernate extends View {
  init(p, cx) {
    this.view = p?.view ?? props()?.view;
    if (this.view === "sleep") return SleepDialog.init(this, cx);
    if (this.view === "resume") return ResumeDialog.init(this, cx);
    if (this.view === "asleep") return;
    if (checking()) return;
    this.state = { sleeping: {}, rolling: { at: 0, items: {} }, pending: [] };
    this.settings = DEFAULTS;
    this.lastSpace = focused()?.space ?? null;
    this.queue = [];
    this.running = false;
    this.offered = new Set();
    this.toWake = new Set();
    // Requests already in shared.json were handled by an earlier run.
    this.seen = shared("hibernate.request")?.nonce ?? null;
    this.seenAnswer = shared("hibernate.answer")?.nonce ?? null;
    this.enqueue(cx, async (cx) => {
      await this.load();
      const { settings, problems } = await loadSettings("hibernate", DEFAULTS);
      this.settings = settings;
      for (const problem of problems) console.warn(`hibernate mod.json settings: ${problem}`);
      await this.reconcileSleeping();
      this.publish();
      await this.noteLaunch();
      await this.pass(cx);
    });
    cx.timer.every(500, (cx) => this.poll(cx));
    cx.timer.every(30000, (cx) => this.enqueue(cx, (cx) => this.pass(cx)));
    // keys.json: "hibernate.sleep" / "hibernate.wake" (focused space), "hibernate.sleep:<space id>",
    // or "hibernate.resume" (everything waiting after a restart).
    cx.spawn(async (cx) => {
      for (;;) {
        const [action, id, confirmation] = String(await nextCommand()).split(":");
        const space = id || focused()?.space;
        if (action === "resume") this.enqueue(cx, () => this.answer({ resume: this.state.pending.map((p) => p.address) }));
        else if (space && (action === "sleep" || action === "wake")) this.enqueue(cx, (cx) => (action === "sleep" ? this.sleep(cx, space, confirmation === "confirmed") : this.wake(space)));
      }
    });
  }

  async close() {
    if (this.view === "resume") ResumeDialog.close(this);
  }

  // One job at a time, so a sleep never races a snapshot.
  enqueue(cx, job) {
    this.queue.push(job);
    if (this.running) return;
    this.running = true;
    cx.spawn(async (cx) => {
      try {
        while (this.queue.length) {
          const next = this.queue.shift();
          try {
            await next(cx);
          } catch (e) {
            console.log(`hibernate: ${e?.stack ?? e}`);
          }
        }
      } finally {
        this.running = false;
      }
    });
  }

  poll(cx) {
    // "wake": "open": a sleeping space wakes when you go to it.
    const cur = focused()?.space ?? null;
    if (cur !== this.lastSpace) {
      this.lastSpace = cur;
      if (this.settings.wake === "open" && cur && this.state.sleeping[cur]?.complete === true) this.enqueue(cx, () => this.wake(cur));
    }
    // "wake": "start": each space once its machine is loaded after Herdr starts.
    for (const id of this.toWake) {
      if (this.state.sleeping[id]?.complete !== true) { this.toWake.delete(id); continue; }
      if (!spaces().some((s) => s.id === id) || offline(id)) continue;
      this.toWake.delete(id);
      const at = this.state.sleeping[id]?.at;
      // Its machine may drop before the job runs: then it waits for the next reconnect.
      this.enqueue(cx, () => (this.state.sleeping[id]?.at !== at ? null : offline(id) ? this.toWake.add(id) : this.wake(id)));
    }
    const r = shared("hibernate.request");
    if (r && r.nonce !== this.seen) {
      this.seen = r.nonce;
      if (r.action === "sleep") this.enqueue(cx, (cx) => this.sleep(cx, r.space, !!r.confirmed));
      else if (r.action === "wake") this.enqueue(cx, () => this.wake(r.space));
      else if (r.action === "sleep-group") this.enqueue(cx, (cx) => this.sleepMany(cx, r.spaces, !!r.confirmed, r.name));
      else if (r.action === "wake-group") this.enqueue(cx, () => this.wakeMany(r.spaces, r.name));
    }
    const a = shared("hibernate.answer");
    if (a && a.nonce !== this.seenAnswer) {
      this.seenAnswer = a.nonce;
      this.enqueue(cx, () => this.answer(a));
    }
  }

  // Herdr's own start time marks a new launch, so a reload of this mod isn't one.
  async noteLaunch() {
    const r = await exec("ps", ["-axo", "lstart=,comm="]).catch(() => null);
    const line = (r?.stdout ?? "").split("\n").map((l) => l.trim()).find((l) => /\/Herdr\.app\/Contents\/MacOS\/Herdr$/.test(l));
    const launch = line ? line.replace(/\s+\/.*$/, "") : null;
    if (!launch || launch === this.state.launch) return;
    this.state.launch = launch;
    await this.save();
    const sleeping = Object.entries(this.state.sleeping).filter(([, s]) => s.complete === true).map(([id]) => id);
    if (this.settings.wake === "start" && sleeping.length) this.toWake = new Set(sleeping);
  }

  // Changes one setting in mod.json; Herdr then reloads this mod with it.
  async setSetting(key, value) {
    const path = `${appHome()}/mods/hibernate/mod.json`;
    const raw = await readTextFile(path);
    const manifest = JSON.parse(raw ?? "{}");
    manifest.settings = { ...(manifest.settings ?? {}), [key]: value };
    await writeTextFile(path, JSON.stringify(manifest, null, 2) + "\n", raw);
  }

  async load() {
    const text = await fs.readFile(FILE(), "utf8").catch(() => null);
    try {
      if (text) this.state = { ...this.state, ...JSON.parse(text) };
      delete this.state.autoResume; // now the after_restart setting
    } catch (e) {
      console.log(`hibernate: unreadable state.json (${e})`);
    }
  }

  async save() {
    await fs.mkdir(DIR(), { recursive: true }).catch(() => {});
    await fs.writeFile(FILE(), JSON.stringify(this.state, null, 1));
  }

  publish() {
    const v = {};
    for (const [id, s] of Object.entries(this.state.sleeping)) if (s.complete === true) v[id] = { at: s.at, count: (s.items ?? []).filter((e) => !e.parent).length };
    if (JSON.stringify(v) !== JSON.stringify(shared("hibernate.sleeping") ?? {})) setShared("hibernate.sleeping", v);
  }
  sleepTab(id) {
    const space = spaces().find((s) => s.id === id);
    return space?.tabs.find((t) => panes().some((p) => p.tab === t.id && p.mod === "hibernate"))?.id ?? null;
  }

  async createSleepTab(cx, plan) {
    const existing = this.sleepTab(plan.id);
    if (existing) return existing;
    const before = new Set(spaces().find((s) => s.id === plan.id)?.tabs.map((t) => t.id) ?? []);
    run("tab.new", { name: "Hibernated", space: plan.id, mod: "hibernate", props: { view: "asleep", space: plan.id, name: plan.space.name }, focus: false });
    for (let left = 40; left > 0; left--) {
      const tab = spaces().find((s) => s.id === plan.id)?.tabs.find((t) => !before.has(t.id) && panes().some((p) => p.tab === t.id && p.mod === "hibernate"));
      if (tab) return tab.id;
      await cx.sleep(50);
    }
    return null;
  }


  async hibernated(id, placeholder) {
    const space = spaces().find((s) => s.id === id);
    const tab = placeholder ?? this.sleepTab(id);
    if (!space || !tab || !space.tabs.some((t) => t.id === tab) || !panes().some((p) => p.tab === tab && p.mod === "hibernate")) return false;
    try { return !(await this.spaceTerminals(space)).some((terminal) => terminal.state === "live"); } catch { return false; }
  }

  async reconcileSleeping() {
    let dirty = false;
    for (const [id, s] of Object.entries(this.state.sleeping)) {
      if (offline(id)) continue;
      const placeholder = s.placeholder ?? this.sleepTab(id);
      const complete = await this.hibernated(id, placeholder);
      if (placeholder && s.placeholder !== placeholder) s.placeholder = placeholder, (dirty = true);
      if (s.complete === complete) continue;
      if (s.complete === true && !complete) notify({ title: `${s.name} is no longer asleep`, body: "A project terminal is still running or its hibernation tab is missing.", level: "warning" });
      s.complete = complete;
      dirty = true;
    }
    if (dirty) await this.save();
  }



  // Every terminal belonging to a space, with sub-agents of those.
  async spaceTerminals(space) {
    const tabs = new Set(space.tabs.map((t) => t.id));
    const all = (await Promise.all((await list()).filter((t) => machineOf(t.address) === (space.machine ?? null)).map((t) => get(t.address)))).filter(Boolean);
    // Labels hold their machine's own ids; spaces() prefixes a remote one with the machine.
    const q = (g, id) => (machineOf(g.address) && id ? `${machineOf(g.address)}/${id}` : id);
    const mine = new Set(all.filter((g) => q(g, g.labels?.["herdr.space"]) === space.id || tabs.has(q(g, g.labels?.["herdr.tab"]))).map((g) => g.address));
    for (let grew = true; grew; ) {
      grew = false;
      for (const g of all) if (g.parent && mine.has(g.parent) && !mine.has(g.address)) mine.add(g.address), (grew = true);
    }
    // A parent outside the space (an agent elsewhere started it) won't take it down: it's a program of its own here.
    return all.filter((g) => mine.has(g.address)).map((g) => (g.parent && !mine.has(g.parent) ? { ...g, parent: null } : g));
  }
  async sleep(cx, id, confirmed) {
    return this.sleepMany(cx, [id], confirmed);
  }

  async sleepMany(cx, ids, confirmed, label = null) {
    if (window()?.platform === "windows" && spaces().some((s) => ids?.includes(s.id) && !s.machine)) {
      return notify({ title: "Sleep needs ps and kill on the space's machine", body: "This Windows computer lacks them. Spaces on WSL or another machine work.", level: "warning" });
    }

    const plans = [];
    for (const id of [...new Set(ids ?? [])]) {
      const space = spaces().find((s) => s.id === id);
      if (!space) continue;
      if (offline(id)) {
        notify({ title: `${space.name}'s machine is offline`, level: "warning" });
        continue;
      }
      const previous = this.state.sleeping[id];
      // Reconcile against live terminals; a saved complete bit can be stale after a wake.
      let terminals;
      try {
        terminals = await this.spaceTerminals(space);
      } catch {
        notify({ title: `${space.name}: can't reach its machine`, level: "warning" });
        continue;
      }
      let liveItems;
      try {
        liveItems = (await Promise.all(terminals.map(describeTerminal))).filter(Boolean);
      } catch {
        notify({ title: `${space.name}: can't snapshot its terminals`, level: "warning" });
        continue;
      }
      const byAddress = new Map();
      for (const old of previous?.items ?? []) {
        if (old.session && liveItems.some((e) => e.address !== old.address && e.session === old.session && e.kind === old.kind && e.cwd === old.cwd)) continue;
        byAddress.set(old.address, old);
      }
      for (const e of liveItems) {
        const old = byAddress.get(e.address);
        if (old && old.kind !== "shell" && e.kind === "shell") continue;
        byAddress.set(e.address, e);
      }
      const items = [...byAddress.values()];
      if (items.some((e) => !e.parent)) plans.push({ id, space, items, liveItems });
    }
    if (!plans.length) return notify({ title: label ? `Nothing running in ${label}` : "Nothing running in this project", level: "info" });
    const working = plans.flatMap(({ space, liveItems }) => liveItems.filter(busy).map((e) => `${space.name}: ${e.name} is ${e.status ?? "running"}`));
    if (working.length && !confirmed) {
      openOverlay({ mod: "hibernate", kind: "dialog", modal: true, width: 440, height: 230 + 22 * working.length,
        props: { view: "sleep", spaces: plans.map((p) => p.id), space: plans.length === 1 ? plans[0].id : null,
          name: label ?? plans[0].space.name, busy: working } });
      return;
    }
    for (const plan of plans) {
      this.state.sleeping[plan.id] = { ...(this.state.sleeping[plan.id] ?? {}), at: Date.now(), name: plan.space.name, items: plan.items, complete: false };
    }
    await this.save();
    this.publish();
    notify({ title: `${label ?? plans[0].space.name} hibernating`, body: "Stopping project processes…", level: "info" });
    const issues = new Map();
    const note = (id, message) => issues.set(id, message);
    for (const plan of plans) {
      const placeholder = await this.createSleepTab(cx, plan);
      if (!placeholder) {
        note(plan.id, `${plan.space.name}: couldn't keep its space without a terminal`);
        continue;
      }
      plan.placeholder = placeholder;
      this.state.sleeping[plan.id].placeholder = placeholder;
      await this.save();
      const ordered = plan.items.filter((e) => e.parent).concat(plan.items.filter((e) => !e.parent));
      const tabsToClose = new Set();
      for (const e of ordered) {
        const machine = machineOf(e.address);
        if (e.tab) tabsToClose.add(machine ? `${machine}/${e.tab}` : e.tab);
        const before = await get(e.address);
        if (!before || before.state !== "live") continue;
        if (e.kind !== "shell") await stop(cx, e).catch(() => false);
      }
      plan.tabsToClose = [...tabsToClose];
      for (const tab of tabsToClose) run("tab.close", { id: tab, confirmed: true });
    }
    await this.finishSleepPlans(cx, plans, issues, label);
  }

  async finishSleepPlans(cx, plans, issues, label) {
    for (const plan of plans) {
      const ordered = plan.items.filter((e) => e.parent).concat(plan.items.filter((e) => !e.parent));
      for (const e of ordered) {
        let ended = false;
        for (let left = 5000; left > 0; left -= 250) {
          const current = await get(e.address);
          if (!current || current.state !== "live") { ended = true; break; }
          await cx.sleep(250);
        }
        if (!ended) issues.set(plan.id, `${plan.space.name}: ${e.name} is still running`);
      }
    }
    const failures = [];
    for (const plan of plans) {
      let current = spaces().find((s) => s.id === plan.id);
      let stillOpen = (plan.tabsToClose ?? []).filter((tab) => current?.tabs.some((t) => t.id === tab));
      for (let left = 5000; stillOpen.length && left > 0; left -= 100) {
        await cx.sleep(100);
        current = spaces().find((s) => s.id === plan.id);
        stillOpen = (plan.tabsToClose ?? []).filter((tab) => current?.tabs.some((t) => t.id === tab));
      }
      if (stillOpen.length) issues.set(plan.id, `${plan.space.name}: original terminal tabs are still open`);
      const complete = stillOpen.length === 0 && await this.hibernated(plan.id, plan.placeholder);
      const s = this.state.sleeping[plan.id];
      s.items = plan.items;
      if (plan.placeholder) s.placeholder = plan.placeholder;
      s.complete = complete;
      if (complete) s.at = Date.now();
      else failures.push(issues.get(plan.id) ?? `${plan.space.name}: terminals are still running or its hibernation tab is missing`);
    }
    await this.save();
    this.publish();
    notify(failures.length
      ? { title: `Hibernate incomplete${label ? ` · ${label}` : ""}`, body: failures.join(", "), level: "warning" }
      : { title: `${label ?? plans[0].space.name} hibernated`, body: "Project terminals stopped. Its Hibernate tab keeps the sidebar entry without a shell.", level: "success" });
  }

  async wakeMany(ids, label = "folder") {
    let woke = 0;
    const failed = [];
    for (const id of [...new Set(ids ?? [])]) {
      const name = this.state.sleeping[id]?.name ?? id;
      if (await this.wake(id, false)) woke++;
      else if (this.state.sleeping[id]) failed.push(name);
    }
    if (failed.length) notify({ title: `${label} partly awake`, body: `${woke} reopened; still asleep: ${failed.join(", ")}`, level: "warning" });
    else if (woke) notify({ title: `${label} awake`, body: `${woke} project${woke === 1 ? "" : "s"} reopened.`, level: "success" });
  }

  async wake(id, announce = true) {
    const s = this.state.sleeping[id];
    if (!s) return false;
    if (offline(id)) {
      if (announce) notify({ title: `${s.name}'s machine is offline`, level: "warning" });
      return false;
    }
    this.toWake.delete(id);
    const placeholder = s.placeholder ?? this.sleepTab(id);
    const tops = s.items.filter((e) => !e.parent);
    const ok = await Promise.all(tops.map(start));
    const skipped = tops.filter((_, i) => !ok[i]);
    if (skipped.length) {
      s.items = skipped;
      if (ok.some(Boolean) && placeholder) run("tab.close", { id: placeholder });
      s.complete = await this.hibernated(id, placeholder);
    } else {
      if (placeholder) run("tab.close", { id: placeholder });
      delete this.state.sleeping[id];
    }
    await this.save();
    this.publish();
    if (announce) notify(
      skipped.length
        ? { title: `${s.name} is still partly asleep`, body: `Not restarted (busy or gone): ${skipped.map((e) => e.name).join(", ")}`, level: "warning" }
        : { title: `${s.name} is awake`, body: `${tops.length} program${tops.length === 1 ? "" : "s"} resumed.`, level: "success" },
    );
    return skipped.length === 0;
  }

  // Rolling snapshot, and loss detection: a recovered terminal keeps its address
  // but gets a new shell pid; a program exited on purpose leaves the same shell.
  async pass(_cx) {
    const ids = new Set(spaces().map((s) => s.id));
    let pruned = false;
    for (const id of Object.keys(this.state.sleeping)) if (this.state.sleeping[id]?.complete === true && !offline(id) && !ids.has(id)) delete this.state.sleeping[id], (pruned = true);
    if (pruned) await this.save();
    await this.reconcileSleeping();
    this.publish();
    const live = (await Promise.all((await list()).filter((t) => local(t.address)).map((t) => get(t.address)))).filter(Boolean);
    const byAddress = new Map(live.map((g) => [g.address, g]));
    const next = {};
    for (const g of live) {
      if (g.parent || !g.labels?.["herdr.space"]) continue;
      const e = await describe(g);
      if (e) next[e.address] = { ...e, status: null };
    }
    const now = Date.now();
    const recovered = [];
    for (const o of Object.values(this.state.rolling.items ?? {})) {
      if (next[o.address]) continue;
      const g = byAddress.get(o.address) ?? (await get(o.address));
      if (g?.state === "live") {
        if (g.pid !== o.shellPid && idleShell(g)) recovered.push({ ...o, shellPid: g.pid, at: now });
      } else if (g && !["exited", "killed"].includes(g.reason) && now - (o.lostAt ?? now) < LOST_GRACE) {
        next[o.address] = { ...o, lostAt: o.lostAt ?? now };
      }
    }
    let dirty = false;
    if (JSON.stringify(next) !== JSON.stringify(this.state.rolling.items)) {
      this.state.rolling = { at: now, items: next };
      dirty = true;
    }
    if (recovered.length) {
      const known = new Set(this.state.pending.map((p) => p.address));
      this.state.pending.push(...recovered.filter((p) => !known.has(p.address)));
      dirty = true;
    }
    if (dirty) await this.save();
    await this.offer();
  }

  // Pending items still waiting in the same idle shell they were found in.
  async stillPending() {
    const out = [];
    for (const p of this.state.pending) {
      const g = await get(p.address);
      if (g && g.pid === p.shellPid && idleShell(g)) out.push(p);
    }
    if (out.length !== this.state.pending.length) {
      this.state.pending = out;
      await this.save();
    }
    return out;
  }

  async offer() {
    if (!this.state.pending.length) return;
    if (this.settings.after_restart === "off") {
      this.state.pending = [];
      return this.save();
    }
    const items = await this.stillPending();
    if (this.settings.after_restart === "auto") {
      if (items.length) await this.resume(items, true);
      return;
    }
    const key = items.map((p) => `${p.address}:${p.shellPid}`).sort().join(",");
    if (!items.length || this.offered.has(key)) return;
    this.offered.add(key);
    // One dialog at a time; the replaced one's answer is ignored as stale.
    if (this.state.offer?.id) closeOverlay(this.state.offer.id);
    const names = new Map(spaces().map((s) => [s.id, s.name]));
    const nonce = Date.now();
    const id = openOverlay({
      mod: "hibernate",
      kind: "dialog",
      modal: true,
      width: 560,
      height: Math.min(620, 214 + 60 * items.length),
      props: { view: "resume", offer: nonce, items: items.map((p) => ({ address: p.address, name: p.name, where: names.get(p.space) ?? p.cwd, line: commandLine(p) })) },
    });
    this.state.offer = { nonce, id };
    await this.save();
  }

  async answer(a) {
    if (a.dialog && (a.offer == null || a.offer !== this.state.offer?.nonce)) return;
    if (!a.dialog && this.state.offer?.id) closeOverlay(this.state.offer.id);
    this.state.offer = null;
    const chosen = new Set(a.resume ?? []);
    const items = (await this.stillPending()).filter((p) => chosen.has(p.address));
    this.state.pending = [];
    await this.save();
    if (items.length) await this.resume(items, false);
    // The dialog's "Resume automatically next time" is the after_restart setting.
    if (a.auto === true && this.settings.after_restart !== "auto") await this.setSetting("after_restart", "auto").catch((e) => console.log(`hibernate: ${e}`));
  }

  async resume(items, auto) {
    const ok = await Promise.all(items.map(start));
    this.state.pending = this.state.pending.filter((p) => !items.some((i) => i.address === p.address));
    await this.save();
    const n = ok.filter(Boolean).length;
    notify({ title: auto ? "Resumed after restart" : "Resumed", body: `${n} of ${items.length} program${items.length === 1 ? "" : "s"} started again.`, level: n === items.length ? "success" : "warning" });
  }

  render(cx) {
    if (this.view === "sleep") return SleepDialog.render(this, cx);
    if (this.view === "resume") return ResumeDialog.render(this, cx);
    if (this.view === "asleep") return AsleepView.render(this, cx);
    return div().id("hibernate").size_full();
  }
}
