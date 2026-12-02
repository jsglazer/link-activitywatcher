import { FileSystemAdapter, Notice, Plugin, TAbstractFile, TFile, apiVersion, requestUrl } from "obsidian";
import { hostname } from "os";
import { activityState, type ActivityState } from "./core/activity";
import { AwClient, type HttpFn } from "./core/aw-client";
import {
	activityBucketId,
	compilePatterns,
	compileProjectRules,
	fileEvent,
	isExcluded,
	type EnvInfo,
	type FileEventKind,
	type FileInfo,
} from "./core/events";
import { normalizeSettings, type WatcherSettings } from "./core/settings";
import { Watcher, normalizePendingEvents, type Clock, type Connection } from "./core/watcher";
import { LinkActivityWatcherSettingTab } from "./settings-tab";

// requestUrl runs in the main process, so localhost calls are not subject to CORS.
// It has no timeout of its own; AwClient races it against REQUEST_TIMEOUT_MS.
const obsidianHttp: HttpFn = async (req) => {
	const res = await requestUrl({
		url: req.url,
		method: req.method,
		body: req.body,
		contentType: "application/json",
		throw: false,
	});
	return { status: res.status, text: res.text };
};

const windowClock: Clock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => window.setTimeout(fn, ms),
	clearTimeout: (id) => window.clearTimeout(id as number),
	setInterval: (fn, ms) => window.setInterval(fn, ms),
	clearInterval: (id) => window.clearInterval(id as number),
};

// Obsidian requires the plugin class to be the module's default export.
export default class LinkActivityWatcherPlugin extends Plugin {
	settings: WatcherSettings = normalizeSettings(null);

	private watcher: Watcher | null = null;
	private readonly host = hostname();
	private excluded: RegExp[] = [];
	private projectRules: RegExp[] = [];
	private lastInputAt = Date.now();
	private readonly docs = new Set<Document>();
	private statusEl: HTMLElement | null = null;

	get connection(): Connection {
		return this.watcher?.connection ?? "connecting";
	}

	get lastError(): string {
		return this.watcher?.lastError ?? "";
	}

	async onload(): Promise<void> {
		const data: unknown = await this.loadData();
		this.applySettings(normalizeSettings(data));
		const pending = normalizePendingEvents(data !== null && typeof data === "object" ? (data as Record<string, unknown>).pendingFileEvents : undefined);
		this.watcher = new Watcher(
			{
				clock: windowClock,
				http: obsidianHttp,
				hostname: this.host,
				state: () => this.currentState(),
				paused: () => this.settings.paused,
				activeFile: () => this.trackableFile(this.app.workspace.getActiveFile()),
				env: () => this.env(),
				changed: () => this.renderStatus(),
				savePending: () => void this.persist(),
			},
			{ serverUrl: this.settings.serverUrl, heartbeatSeconds: this.settings.heartbeatSeconds, pending },
		);
		this.addSettingTab(new LinkActivityWatcherSettingTab(this.app, this));

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("link-activitywatcher-status", "mod-clickable");
		this.registerDomEvent(this.statusEl, "click", () => {
			if (this.connection === "offline") this.reconnect();
			else void this.setPaused(!this.settings.paused);
		});

		this.addCommand({ id: "reconnect", name: "Reconnect to ActivityWatch", callback: () => this.reconnect() });
		this.addCommand({
			id: "toggle-tracking",
			name: "Pause / resume tracking",
			callback: () => void this.setPaused(!this.settings.paused),
		});

		this.watchDocument(document);
		this.registerEvent(this.app.workspace.on("window-open", (win) => this.watchDocument(win.doc)));
		this.registerEvent(this.app.workspace.on("window-close", (win) => this.docs.delete(win.doc)));
		this.registerDomEvent(window, "focus", () => this.watcher?.beat());

		this.registerEvent(this.app.workspace.on("file-open", () => this.watcher?.beat()));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onFileEvent("rename", file, oldPath)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.onFileEvent("delete", file)));
		this.app.workspace.onLayoutReady(() => {
			// The vault fires "create" for every file during startup indexing; only listen afterwards.
			this.registerEvent(this.app.vault.on("create", (file) => this.onFileEvent("create", file)));
			this.watcher?.start();
		});

		// The watcher owns the heartbeat interval and clears it in dispose().
		this.watcher.setHeartbeatSeconds(this.settings.heartbeatSeconds);
		this.renderStatus();
	}

	onunload(): void {
		this.watcher?.dispose();
		this.docs.clear();
	}

	async updateSettings(patch: Partial<WatcherSettings>): Promise<void> {
		this.applySettings(normalizeSettings({ ...this.settings, ...patch }));
		await this.persist();
		this.watcher?.setHeartbeatSeconds(this.settings.heartbeatSeconds);
		this.watcher?.setServerUrl(this.settings.serverUrl);
		this.renderStatus();
	}

	async setPaused(paused: boolean): Promise<void> {
		await this.updateSettings({ paused });
		new Notice(paused ? "ActivityWatch tracking paused" : "ActivityWatch tracking resumed");
		if (!paused) this.watcher?.beat();
	}

	reconnect(): void {
		this.watcher?.reconnect();
	}

	// Used by the settings tab's "Test connection" button; does not change state.
	async testConnection(url: string): Promise<string> {
		const info = await new AwClient(url, obsidianHttp).info();
		return `Connected: ActivityWatch ${info.version} on ${info.hostname}${info.testing ? " (testing server)" : ""}`;
	}

	currentState(): ActivityState {
		return activityState({
			now: Date.now(),
			focused: [...this.docs].some((d) => d.hasFocus()),
			lastInputAt: this.lastInputAt,
			paused: this.settings.paused,
			focusOnly: this.settings.focusOnly,
			idleMinutes: this.settings.idleMinutes,
		});
	}

	// data.json holds the settings plus the not-yet-sent file events.
	private async persist(): Promise<void> {
		await this.saveData({ ...this.settings, pendingFileEvents: this.watcher?.pendingEvents ?? [] });
	}

	private applySettings(settings: WatcherSettings): void {
		this.settings = settings;
		this.excluded = compilePatterns(settings.excludePatterns);
		this.projectRules = compileProjectRules(settings.projectRules);
	}

	private watchDocument(doc: Document): void {
		this.docs.add(doc);
		const touch = () => {
			this.lastInputAt = Date.now();
		};
		for (const type of ["keydown", "mousedown", "wheel", "mousemove", "touchstart"] as const) {
			this.registerDomEvent(doc, type, touch, { capture: true, passive: true });
		}
	}

	private env(): EnvInfo {
		const adapter = this.app.vault.adapter;
		const vaultPath = this.settings.sendVaultPath && adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
		return { vault: this.app.vault.getName(), vaultPath, editorVersion: apiVersion, projectRules: this.projectRules };
	}

	private trackableFile(file: TAbstractFile | null): FileInfo | null {
		if (!(file instanceof TFile)) return null;
		if (isExcluded(file.path, this.excluded)) return null;
		return { path: file.path, extension: file.extension };
	}

	private onFileEvent(kind: FileEventKind, file: TAbstractFile, oldPath?: string): void {
		if (!this.settings.trackFileEvents || this.settings.paused) return;
		const info = this.trackableFile(file);
		if (!info) return;
		if (oldPath !== undefined && isExcluded(oldPath, this.excluded)) return;
		this.watcher?.addFileEvent(fileEvent(kind, info, this.env(), new Date(), oldPath));
	}

	private renderStatus(): void {
		const el = this.statusEl;
		if (!el) return;
		let text: string;
		let tip: string;
		if (this.settings.paused) {
			text = "AW: paused";
			tip = "ActivityWatch tracking is paused. Click to resume.";
		} else if (this.connection === "connecting") {
			text = "AW: connecting";
			tip = `Connecting to ${this.settings.serverUrl}`;
		} else if (this.connection === "offline") {
			text = "AW: offline";
			tip = `${this.lastError || "ActivityWatch is not reachable"}\nClick to retry now.`;
		} else {
			const state = this.currentState();
			const file = this.app.workspace.getActiveFile();
			const excluded = file instanceof TFile && isExcluded(file.path, this.excluded);
			text = excluded ? "AW: excluded" : state === "active" ? "AW: tracking" : `AW: ${state}`;
			tip = excluded
				? "This note matches an exclusion pattern and is not reported."
				: `Reporting to ${this.settings.serverUrl} as ${activityBucketId(this.host)}. Click to pause.`;
			if (this.lastError) tip += `\nLast error: ${this.lastError}`;
		}
		el.setText(text);
		el.setAttr("aria-label", tip);
		el.setAttr("data-tooltip-position", "top");
		el.toggleClass("is-offline", this.connection === "offline" && !this.settings.paused);
	}
}
