// The connection / request-queue state machine behind the plugin. Pure: no
// Obsidian import. The shell injects a clock (timers), HTTP, and callbacks for
// the current activity state and active note, so this runs headless in tests.

import { backoffMs, type ActivityState } from "./activity";
import { AwClient, AwError, REQUEST_TIMEOUT_MS, type HttpFn } from "./aw-client";
import {
	ACTIVITY_BUCKET_TYPE,
	FILE_EVENT_BUCKET_TYPE,
	WATCHER_NAME,
	activityBucketId,
	activityEvent,
	closingEvent,
	fileEventBucketId,
	pulsetimeFor,
	type AwEvent,
	type EnvInfo,
	type FileInfo,
} from "./events";

export type Connection = "connecting" | "online" | "offline";

// File events that happen while the server is down are kept (up to this many),
// persisted across restarts, and inserted once it is back. Heartbeats are not
// kept: they describe "now".
export const MAX_PENDING_FILE_EVENTS = 200;
// File events while online are batched: a folder rename fires one event per file.
export const FLUSH_DELAY_MS = 1_000;
// Writes of the pending buffer to disk are debounced for the same reason.
export const PERSIST_DELAY_MS = 2_000;

export interface Clock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(id: unknown): void;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(id: unknown): void;
}

export interface WatcherHost {
	clock: Clock;
	http: HttpFn;
	hostname: string;
	/** Whether a heartbeat should go out right now. */
	state(): ActivityState;
	/** Tracking switched off by the user. */
	paused(): boolean;
	/** The active note if it may be reported (a file, not excluded), else null. */
	activeFile(): FileInfo | null;
	env(): EnvInfo;
	/** Connection, error or activity changed: redraw the status bar. */
	changed(): void;
	/** Persist the pending file-event buffer (called debounced, and on dispose). */
	savePending(events: readonly AwEvent[]): void;
}

export interface WatcherOptions {
	serverUrl: string;
	heartbeatSeconds: number;
	pending?: AwEvent[];
	timeoutMs?: number;
}

type Task = (gen: number) => Promise<void>;

export class Watcher {
	connection: Connection = "connecting";
	lastError = "";

	private client: AwClient;
	private serverUrl: string;
	private readonly timeoutMs: number;
	private heartbeatSeconds = 0;
	private heartbeatTimer: unknown = null;
	private retryTimer: unknown = null;
	private flushTimer: unknown = null;
	private persistTimer: unknown = null;
	private retryAttempt = 0;
	private pending: AwEvent[];
	/** The last activity beat sent, so a note switch can close the note being left. */
	private lastBeat: AwEvent | null = null;
	// Requests are chained so heartbeats reach the server in timestamp order.
	private queue: Promise<void> = Promise.resolve();
	// Bumped by reconnect/dispose: tasks of an older generation are skipped and
	// their results ignored, so a stuck request cannot hold up a reconnect.
	private generation = 0;
	private disposed = false;

	constructor(
		private readonly host: WatcherHost,
		opts: WatcherOptions,
	) {
		this.serverUrl = opts.serverUrl;
		this.heartbeatSeconds = opts.heartbeatSeconds; // pulsetime depends on it before the timer starts
		this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
		this.client = new AwClient(this.serverUrl, host.http, this.timeoutMs);
		this.pending = (opts.pending ?? []).slice(-MAX_PENDING_FILE_EVENTS);
	}

	get pendingEvents(): readonly AwEvent[] {
		return this.pending;
	}

	/** First connection, once the workspace is ready. */
	start(): void {
		this.connect();
	}

	/** User-requested or URL-change reconnect: resets backoff and abandons the current queue. */
	reconnect(): void {
		if (this.disposed) return;
		this.retryAttempt = 0;
		this.generation++;
		this.queue = Promise.resolve();
		this.connect();
	}

	setServerUrl(url: string): void {
		if (url === this.serverUrl) return;
		this.serverUrl = url;
		this.client = new AwClient(url, this.host.http, this.timeoutMs);
		this.reconnect();
	}

	/** (Re)starts the heartbeat timer; a no-op when the interval is unchanged. */
	setHeartbeatSeconds(seconds: number): void {
		if (this.disposed || (seconds === this.heartbeatSeconds && this.heartbeatTimer !== null)) return;
		this.heartbeatSeconds = seconds;
		if (this.heartbeatTimer !== null) this.host.clock.clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = this.host.clock.setInterval(() => this.beat(), seconds * 1000);
	}

	beat(): void {
		if (this.disposed) return;
		this.host.changed();
		const online = this.connection === "online";
		if (online && !this.host.paused() && this.pending.length > 0) this.scheduleFlush();
		const file = online && this.host.state() === "active" ? this.host.activeFile() : null;
		if (!file) {
			// Not reporting now: the next note's beat must not stretch the last one over the gap.
			this.lastBeat = null;
			return;
		}
		const event = activityEvent(file, this.host.env(), new Date(this.host.clock.now()));
		const pulsetime = pulsetimeFor(this.heartbeatSeconds);
		const closing = closingEvent(this.lastBeat, event, pulsetime);
		this.lastBeat = event;
		const client = this.client;
		const bucket = activityBucketId(this.host.hostname);
		this.enqueue(async (gen) => {
			if (!this.canSend(gen)) return;
			try {
				if (closing) await client.heartbeat(bucket, pulsetime, closing);
				if (!this.canSend(gen)) return;
				await client.heartbeat(bucket, pulsetime, event);
			} catch (e) {
				if (this.live(gen)) this.onSendError(e);
			}
		});
	}

	addFileEvent(event: AwEvent): void {
		if (this.disposed) return;
		this.pending.push(event);
		if (this.pending.length > MAX_PENDING_FILE_EVENTS) this.pending.splice(0, this.pending.length - MAX_PENDING_FILE_EVENTS);
		this.schedulePersist();
		if (this.connection === "online") this.scheduleFlush();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.generation++;
		const clock = this.host.clock;
		if (this.heartbeatTimer !== null) clock.clearInterval(this.heartbeatTimer);
		if (this.retryTimer !== null) clock.clearTimeout(this.retryTimer);
		if (this.flushTimer !== null) clock.clearTimeout(this.flushTimer);
		if (this.persistTimer !== null) {
			clock.clearTimeout(this.persistTimer);
			this.host.savePending(this.pending);
		}
		this.heartbeatTimer = this.retryTimer = this.flushTimer = this.persistTimer = null;
	}

	private connect(): void {
		if (this.disposed) return;
		this.clearRetry();
		this.connection = "connecting";
		this.host.changed();
		const client = this.client;
		const hostname = this.host.hostname;
		this.enqueue(async (gen) => {
			try {
				await client.ensureBucket(activityBucketId(hostname), ACTIVITY_BUCKET_TYPE, WATCHER_NAME, hostname);
				await client.ensureBucket(fileEventBucketId(hostname), FILE_EVENT_BUCKET_TYPE, WATCHER_NAME, hostname);
				if (!this.live(gen)) return; // reconnected meanwhile; that connect wins
				this.connection = "online";
				this.retryAttempt = 0;
				this.lastError = "";
				this.host.changed();
				await this.flush(gen);
				this.beat();
			} catch (e) {
				if (this.live(gen)) this.goOffline(e);
			}
		});
	}

	private goOffline(e: unknown): void {
		this.connection = "offline";
		this.lastError = e instanceof Error ? e.message : String(e);
		this.lastBeat = null;
		this.host.changed();
		this.clearRetry();
		if (this.disposed) return;
		const delay = backoffMs(this.retryAttempt++);
		this.retryTimer = this.host.clock.setTimeout(() => {
			this.retryTimer = null;
			this.connect();
		}, delay);
	}

	private clearRetry(): void {
		if (this.retryTimer !== null) this.host.clock.clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	private live(gen: number): boolean {
		return gen === this.generation && !this.disposed;
	}

	/** Checked when a queued task actually runs, not when it was queued: pause and unload take effect at once. */
	private canSend(gen: number): boolean {
		return this.live(gen) && this.connection === "online" && !this.host.paused();
	}

	private enqueue(task: Task): void {
		const gen = this.generation;
		this.queue = this.queue.then(
			() => (this.live(gen) ? task(gen) : undefined),
			() => undefined,
		);
	}

	private scheduleFlush(): void {
		if (this.flushTimer !== null || this.disposed) return;
		this.flushTimer = this.host.clock.setTimeout(() => {
			this.flushTimer = null;
			this.enqueue((gen) => this.flush(gen));
		}, FLUSH_DELAY_MS);
	}

	private schedulePersist(): void {
		if (this.persistTimer !== null || this.disposed) return;
		this.persistTimer = this.host.clock.setTimeout(() => {
			this.persistTimer = null;
			this.host.savePending(this.pending);
		}, PERSIST_DELAY_MS);
	}

	private async flush(gen: number): Promise<void> {
		if (!this.canSend(gen) || this.pending.length === 0) return;
		const batch = this.pending;
		this.pending = [];
		try {
			await this.client.insert(fileEventBucketId(this.host.hostname), batch);
			this.schedulePersist();
		} catch (e) {
			this.pending = [...batch, ...this.pending].slice(-MAX_PENDING_FILE_EVENTS);
			if (this.live(gen)) this.onSendError(e);
		}
	}

	private onSendError(e: unknown): void {
		// Unreachable server (incl. timeout), or a bucket deleted from the web UI (404): reconnect recreates it.
		if (e instanceof AwError && (e.status === null || e.status === 404)) {
			if (this.connection === "online") this.goOffline(e);
			return;
		}
		this.lastError = e instanceof Error ? e.message : String(e);
		this.host.changed();
	}
}

// Validates the pending buffer read back from data.json (hand edits, older versions).
export function normalizePendingEvents(raw: unknown): AwEvent[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter(isAwEvent).slice(-MAX_PENDING_FILE_EVENTS);
}

function isAwEvent(v: unknown): v is AwEvent {
	if (v === null || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	if (typeof o.timestamp !== "string" || !Number.isFinite(Date.parse(o.timestamp))) return false;
	if (typeof o.duration !== "number" || !Number.isFinite(o.duration)) return false;
	const data = o.data;
	if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
	return Object.values(data as Record<string, unknown>).every((x) => typeof x === "string");
}
