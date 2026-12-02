import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityState } from "../src/core/activity";
import type { HttpRequest, HttpResponse } from "../src/core/aw-client";
import { fileEvent, type AwEvent, type FileInfo } from "../src/core/events";
import { FLUSH_DELAY_MS, MAX_PENDING_FILE_EVENTS, PERSIST_DELAY_MS, Watcher, normalizePendingEvents, type Clock } from "../src/core/watcher";

const env = { vault: "V", vaultPath: null, editorVersion: "1", projectRules: [] };
const A: FileInfo = { path: "A.md", extension: "md" };
const B: FileInfo = { path: "B.md", extension: "md" };

type Responder = (req: HttpRequest) => Promise<HttpResponse>;
const ok: Responder = async () => ({ status: 200, text: "{}" });
const never: Responder = () => new Promise<HttpResponse>(() => undefined);

// Lets every pending promise continuation run (the queue is a promise chain).
async function settle(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => (resolve = r));
	return { promise, resolve };
}

function setup(opts: { pending?: AwEvent[]; timeoutMs?: number } = {}) {
	const calls: HttpRequest[] = [];
	const responders: Responder[] = []; // one-shot overrides, consumed in order
	let fallback: Responder = ok;
	const liveIntervals = new Set<unknown>();
	const clock: Clock = {
		now: () => Date.now(),
		setTimeout: (fn, ms) => setTimeout(fn, ms),
		clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
		setInterval: (fn, ms) => {
			const id = setInterval(fn, ms);
			liveIntervals.add(id);
			return id;
		},
		clearInterval: (id) => {
			liveIntervals.delete(id);
			clearInterval(id as ReturnType<typeof setInterval>);
		},
	};
	const ctx = {
		state: "active" as ActivityState,
		paused: false,
		file: A as FileInfo | null,
		saved: [] as AwEvent[][],
	};
	const watcher = new Watcher(
		{
			clock,
			http: (req) => {
				calls.push(req);
				return (responders.shift() ?? fallback)(req);
			},
			hostname: "h",
			state: () => (ctx.paused ? "paused" : ctx.state),
			paused: () => ctx.paused,
			activeFile: () => ctx.file,
			env: () => env,
			changed: () => undefined,
			savePending: (events) => void ctx.saved.push([...events]),
		},
		{ serverUrl: "http://127.0.0.1:5600", heartbeatSeconds: 10, pending: opts.pending, timeoutMs: opts.timeoutMs ?? 0 },
	);
	const heartbeats = () => calls.filter((c) => c.url.includes("/heartbeat")).map((c) => JSON.parse(c.body ?? "") as AwEvent);
	const inserts = () => calls.filter((c) => c.url.endsWith("/events")).map((c) => JSON.parse(c.body ?? "") as AwEvent[]);
	return {
		watcher,
		ctx,
		calls,
		heartbeats,
		inserts,
		liveIntervals,
		respondOnce: (r: Responder) => responders.push(r),
		setFallback: (r: Responder) => (fallback = r),
	};
}

async function online(t: ReturnType<typeof setup>): Promise<void> {
	t.watcher.start();
	await settle();
	expect(t.watcher.connection).toBe("online");
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
});
afterEach(() => {
	vi.useRealTimers();
});

describe("Watcher: request timeout (Medium)", () => {
	it("goes offline when the server accepts but never answers", async () => {
		const t = setup({ timeoutMs: 10_000 });
		t.setFallback(never);
		t.watcher.start();
		await settle();
		expect(t.watcher.connection).toBe("connecting");
		await vi.advanceTimersByTimeAsync(10_000);
		await settle();
		expect(t.watcher.connection).toBe("offline");
		expect(t.watcher.lastError).toMatch(/no reply after 10 s/);
	});

	it("a hung heartbeat sends the watcher offline instead of stalling the queue", async () => {
		const t = setup({ timeoutMs: 10_000 });
		await online(t);
		t.setFallback(never);
		t.watcher.beat();
		await vi.advanceTimersByTimeAsync(10_000);
		await settle();
		expect(t.watcher.connection).toBe("offline");
	});

	it("Reconnect bypasses a queue stuck behind a request that never settles", async () => {
		const t = setup({ timeoutMs: 0 }); // no timeout: only reconnect can recover
		t.respondOnce(never);
		t.watcher.start();
		await settle();
		expect(t.watcher.connection).toBe("connecting");
		t.watcher.reconnect();
		await settle();
		expect(t.watcher.connection).toBe("online");
	});
});

describe("Watcher: pause and unload re-checked in queued tasks", () => {
	it("does not send a heartbeat queued before the user paused", async () => {
		const t = setup();
		await online(t);
		const gate = deferred();
		t.respondOnce(async () => {
			await gate.promise;
			return { status: 200, text: "{}" };
		});
		t.watcher.beat(); // in flight, blocked on gate
		vi.advanceTimersByTime(1);
		t.watcher.beat(); // queued behind it
		t.ctx.paused = true;
		gate.resolve();
		await settle();
		expect(t.heartbeats()).toHaveLength(1);
	});

	it("does not send queued work after dispose()", async () => {
		const t = setup();
		await online(t);
		const gate = deferred();
		t.respondOnce(async () => {
			await gate.promise;
			return { status: 200, text: "{}" };
		});
		t.watcher.beat();
		vi.advanceTimersByTime(1);
		t.watcher.beat();
		t.watcher.dispose();
		gate.resolve();
		await settle();
		expect(t.heartbeats()).toHaveLength(1);
	});

	it("holds buffered file events while paused and sends them after resume", async () => {
		const t = setup({ pending: [fileEvent("create", A, env, new Date())] });
		t.ctx.paused = true;
		await online(t);
		await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS * 2);
		expect(t.inserts()).toHaveLength(0);
		t.ctx.paused = false;
		t.watcher.beat();
		await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
		await settle();
		expect(t.inserts()).toHaveLength(1);
	});
});

describe("Watcher: closing beat", () => {
	it("closes the previous note on a direct switch", async () => {
		const t = setup();
		await online(t);
		// going online already beat A
		vi.advanceTimersByTime(3_000);
		t.ctx.file = B;
		t.watcher.beat();
		await settle();
		expect(t.heartbeats().map((e) => e.data.file)).toEqual(["/A.md", "/A.md", "/B.md"]);
	});

	it("does not credit time on an excluded note to the previous note", async () => {
		const t = setup();
		await online(t);
		// going online already beat A
		vi.advanceTimersByTime(3_000);
		t.ctx.file = null; // excluded / untrackable note
		t.watcher.beat();
		vi.advanceTimersByTime(3_000);
		t.ctx.file = B;
		t.watcher.beat();
		await settle();
		expect(t.heartbeats().map((e) => e.data.file)).toEqual(["/A.md", "/B.md"]);
	});

	it("does not credit time away from Obsidian to the previous note", async () => {
		const t = setup();
		await online(t);
		// going online already beat A
		vi.advanceTimersByTime(3_000);
		t.ctx.state = "unfocused";
		t.watcher.beat();
		vi.advanceTimersByTime(3_000);
		t.ctx.state = "active";
		t.ctx.file = B;
		t.watcher.beat();
		await settle();
		expect(t.heartbeats().map((e) => e.data.file)).toEqual(["/A.md", "/B.md"]);
	});
});

describe("Watcher: heartbeat interval", () => {
	it("keeps exactly one interval across restarts and none after dispose", () => {
		const t = setup();
		t.watcher.setHeartbeatSeconds(10);
		t.watcher.setHeartbeatSeconds(15);
		t.watcher.setHeartbeatSeconds(15);
		t.watcher.setHeartbeatSeconds(20);
		expect(t.liveIntervals.size).toBe(1);
		t.watcher.dispose();
		expect(t.liveIntervals.size).toBe(0);
	});

	it("uses the configured interval for pulsetime before the timer is started", async () => {
		const t = setup();
		await online(t);
		expect(t.calls.find((c) => c.url.includes("/heartbeat"))?.url).toMatch(/pulsetime=15$/);
	});

	it("beats on the interval", async () => {
		const t = setup();
		await online(t);
		const before = t.heartbeats().length;
		t.watcher.setHeartbeatSeconds(10);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(t.heartbeats().length - before).toBe(3);
	});
});

describe("Watcher: file events", () => {
	it("batches file events that arrive together into one insert", async () => {
		const t = setup();
		await online(t);
		for (const p of ["a.md", "b.md", "c.md"]) t.watcher.addFileEvent(fileEvent("delete", { path: p, extension: "md" }, env, new Date()));
		await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
		await settle();
		expect(t.inserts()).toHaveLength(1);
		expect(t.inserts()[0]).toHaveLength(3);
	});

	it("persists the offline buffer (debounced) and sends restored events on connect", async () => {
		const t = setup();
		t.setFallback(async () => {
			throw new Error("ECONNREFUSED");
		});
		t.watcher.start();
		await settle();
		expect(t.watcher.connection).toBe("offline");
		t.watcher.addFileEvent(fileEvent("create", A, env, new Date()));
		t.watcher.addFileEvent(fileEvent("create", B, env, new Date()));
		await vi.advanceTimersByTimeAsync(PERSIST_DELAY_MS);
		expect(t.ctx.saved).toHaveLength(1);
		expect(t.ctx.saved[0]).toHaveLength(2);

		// Next session: the saved buffer is restored and inserted once online.
		const restored = normalizePendingEvents(JSON.parse(JSON.stringify(t.ctx.saved[0])));
		const t2 = setup({ pending: restored });
		await online(t2);
		expect(t2.inserts()).toEqual([restored]);
	});

	it("writes a pending buffer still waiting to be saved on dispose", () => {
		const t = setup();
		t.watcher.addFileEvent(fileEvent("create", A, env, new Date()));
		t.watcher.dispose();
		expect(t.ctx.saved).toHaveLength(1);
	});
});

describe("normalizePendingEvents", () => {
	it("keeps valid events, drops junk, and caps the length", () => {
		const good = fileEvent("create", A, env, new Date());
		expect(normalizePendingEvents(null)).toEqual([]);
		expect(normalizePendingEvents([good, 3, { timestamp: "x", duration: 0, data: {} }, { ...good, data: { a: 1 } }])).toEqual([good]);
		expect(normalizePendingEvents(Array(MAX_PENDING_FILE_EVENTS + 5).fill(good))).toHaveLength(MAX_PENDING_FILE_EVENTS);
	});
});
