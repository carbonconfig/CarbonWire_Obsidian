import { debounce, Events, FileSystemAdapter, Notice, Plugin, TFile, type TAbstractFile, type View, type WorkspaceLeaf } from "obsidian";
import type { OAuth2Tokens } from "./core/auth/oauth2";
import type { Folder, HttpRequest, OpenCollection, SecretVariable, Variable } from "./core/model";
import type { ActionVariableScope } from "@opencollection/types/common/actions";
import type { AfterResponse } from "./core/after-response";
import { buildRequest } from "./core/request-builder";
import { environmentSecretId } from "./core/secrets";
import type { SendResult } from "./core/sender";
import { insertKey, type SortOrder } from "./core/storage/order";
import { basename, dirname, joinPath, movedPath, stem } from "./core/storage/paths";
import { Exclusions } from "./core/storage/exclude";
import { CollectionStore } from "./core/storage/store";
import { COLLECTION_FILE, compare, FOLDER_FILE, isYaml, type CollectionNode } from "./core/storage/tree";
import type { SendProgress, Transport } from "./core/transport/types";
import { describeScope, interpolate, isDynamicVariable, resolveEnvironment, withValue, type Scope, type SourceLayer, type VariableInfo } from "./core/variables";
import type { VariableFocus } from "./ui/focus-row";
import { CollectionIndex } from "./obsidian/collection-index";
import { HistoryStore, type HistoryEntry } from "./obsidian/history";
import { ItemActions } from "./obsidian/item-actions";
import { ObsidianVaultFiles } from "./obsidian/vault-files";
import { Network } from "./obsidian/network";
import type { HeaderPreset } from "./core/header-presets";
import type { SnippetLanguage } from "./core/export/snippet";
import type { ConsoleEntry } from "./ui/types";
import { ConsoleView, CookiesView, VIEW_TYPE_CONSOLE, VIEW_TYPE_COOKIES } from "./ui/tool-views";
import { CarbonWireSettingTab, DEFAULT_SETTINGS, type CarbonWireSettings, type RequestLayout } from "./settings";
import "./styles.css";
import { CollectionsView, VIEW_TYPE_COLLECTIONS } from "./ui/collections-view";
import { CARBONWIRE_ICON, registerIcon } from "./ui/icon";
import { disposeJsonWorker } from "./ui/json-format";
import { refreshTabTitle, requestTitle, RequestView, VIEW_TYPE_REQUEST, type DraftState } from "./ui/request-view";
import { SettingsView, settingsTitle, VIEW_TYPE_SETTINGS } from "./ui/settings-view";

/** The globals file in the environments folder: the outermost variable scope, not an environment. */
export const GLOBALS_FILE = "globals.yml";
const CONSOLE_SIZE = 200;
const CONSOLE_PREVIEW = 64 * 1024;

export interface EnvironmentEntry {
	path: string;
	name: string;
	color?: string;
}

/** Sets a variable's value, keeping its type or selected variant, or adds it at the end. */
function upsertVariable<T extends Variable | SecretVariable>(variables: readonly T[], name: string, value: string): (T | Variable)[] {
	const at = variables.findIndex((v) => v.name === name);
	if (at < 0) return [...variables, { name, value }];
	return variables.map((v, i) => (i === at ? withValue(v as Variable, value) : v));
}

export default class CarbonWirePlugin extends Plugin {
	override settings: CarbonWireSettings = structuredClone(DEFAULT_SETTINGS);
	store!: CollectionStore;
	actions!: ItemActions;
	index!: CollectionIndex;
	history!: HistoryStore;
	network!: Network;
	/** The last sends, newest last, for the console. */
	readonly console: ConsoleEntry[] = [];
	private consoleId = 0;
	private readonly events = new Events();
	private focusedRoot?: string;
	private activeRequestPath?: string;
	/** The tab last focused outside the sidebars. */
	private lastTab?: WorkspaceLeaf;
	private expandedSave?: number;
	private transport?: Transport;
	private oauth2?: OAuth2Tokens;
	private excludedCache?: { text: string; exclusions: Exclusions };
	/** Variables responses set with the runtime scope; kept in memory until Obsidian closes or the plugin reloads. */
	readonly runtime = new Map<string, string>();

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.store = new CollectionStore(new ObsidianVaultFiles(this.app.vault), (path) => this.index.collectionFor(path)?.root);
		this.actions = new ItemActions(this.app, this);
		this.index = new CollectionIndex(this.app, {
			sortOrder: () => this.settings.sortOrder,
			collectionOrder: () => this.settings.collectionOrder,
			environmentsFolder: () => this.environmentsFolder(),
			environments: () => this.environments(),
			excluded: (path) => this.exclusions().excludes(path),
			changed: (collections) => this.events.trigger("collections-changed", collections),
		});
		const adapter = this.app.vault.adapter;
		const vaultKey = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : this.app.vault.getName();
		this.history = new HistoryStore(`carbonwire-history:${vaultKey}`, () => this.settings.historySize, () => this.events.trigger("history-changed"));
		this.network = new Network(this.app, () => this.settings, (path) => (adapter instanceof FileSystemAdapter ? adapter.getFullPath(path) : path));

		registerIcon();
		this.registerView(VIEW_TYPE_COLLECTIONS, (leaf) => new CollectionsView(leaf, this));
		this.registerView(VIEW_TYPE_REQUEST, (leaf) => new RequestView(leaf, this));
		this.registerView(VIEW_TYPE_SETTINGS, (leaf) => new SettingsView(leaf, this));
		this.registerView(VIEW_TYPE_CONSOLE, (leaf) => new ConsoleView(leaf, this));
		this.registerView(VIEW_TYPE_COOKIES, (leaf) => new CookiesView(leaf, this));
		this.addSettingTab(new CarbonWireSettingTab(this.app, this));
		this.addRibbonIcon(CARBONWIRE_ICON, "Open CarbonWire", () => void this.activateCollectionsView());
		this.addCommand({
			id: "open-collections",
			name: "Open collections",
			callback: () => void this.activateCollectionsView(),
		});
		this.addCommand({
			id: "new-request",
			name: "New request",
			callback: () => void this.openDraft(),
		});
		this.addCommand({
			id: "go-to-request",
			name: "Go to request",
			callback: () => void import("./ui/go-to-request").then(({ GoToRequestModal }) => new GoToRequestModal(this.app, this).open()),
		});
		this.addCommand({
			id: "import",
			name: "Import collection, environment or cURL",
			callback: () => void this.openImport(),
		});
		this.addCommand({ id: "open-console", name: "Open console", callback: () => void this.openToolView(VIEW_TYPE_CONSOLE, "split") });
		this.addCommand({ id: "manage-cookies", name: "Manage cookies", callback: () => void this.openToolView(VIEW_TYPE_COOKIES, "tab") });
		this.addCommand({ id: "edit-globals", name: "Edit globals", callback: () => void this.editGlobals() });
		this.addCommand({
			id: "clear-oauth-tokens",
			name: "Clear OAuth 2.0 tokens",
			callback: () => {
				this.oauth2?.clear();
				new Notice("OAuth 2.0 tokens cleared. The next send fetches new ones.");
			},
		});
		// Ctrl/Cmd+Enter is bound inside request tabs; this lets users add their own hotkey too.
		this.addCommand({
			id: "send-request",
			name: "Send request",
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(RequestView);
				if (!view) return false;
				if (!checking) view.send();
				return true;
			},
		});

		// Obsidian emits a create event for every file while the vault loads, so listen afterwards.
		this.app.workspace.onLayoutReady(() => {
			this.restorePlaceholderTabs();
			this.registerEvent(this.app.vault.on("modify", (file) => this.fileModified(file)));
			this.registerEvent(this.app.vault.on("create", (file) => this.fileChanged(file)));
			this.registerEvent(this.app.vault.on("delete", (file) => this.fileChanged(file)));
			this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.fileRenamed(file, oldPath)));
		});
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				const view = leaf?.view;
				const { leftSplit, rightSplit } = this.app.workspace;
				if (view instanceof RequestView) this.noteRequestTab(view);
				else if (leaf && leaf.getRoot() !== leftSplit && leaf.getRoot() !== rightSplit) this.lastTab = leaf;
				if (!(view instanceof RequestView || view instanceof SettingsView) || !view.file) return;
				this.focusedRoot = this.collectionFor(view.file)?.root ?? this.focusedRoot;
			}),
		);
	}

	/**
	 * Restores tabs left as placeholders while the plugin was off: loaded ones reload as real
	 * tabs, and unloaded background tabs get their real title and icon.
	 */
	private restorePlaceholderTabs(): void {
		const views = [
			[VIEW_TYPE_REQUEST, RequestView, CARBONWIRE_ICON, (s: Record<string, unknown>) => requestTitle(s)],
			[VIEW_TYPE_SETTINGS, SettingsView, "settings-2", (s: Record<string, unknown>) => settingsTitle(typeof s.file === "string" ? s.file : undefined)],
			[VIEW_TYPE_COLLECTIONS, CollectionsView, CARBONWIRE_ICON, () => "CarbonWire"],
		] as const;
		let renamed = false;
		for (const [type, ViewClass, icon, title] of views) {
			for (const leaf of this.app.workspace.getLeavesOfType(type)) {
				if (leaf.view instanceof ViewClass) continue;
				if (!leaf.isDeferred) {
					void leaf.setViewState({ ...leaf.getViewState(), active: false });
					continue;
				}
				// Obsidian's unloaded tab keeps its title and icon in these fields, which aren't public API.
				const placeholder = leaf.view as unknown as { title?: unknown; icon?: unknown };
				if (typeof placeholder.title !== "string") continue;
				placeholder.title = title(leaf.getViewState().state ?? {});
				placeholder.icon = icon;
				refreshTabTitle(leaf);
				renamed = true;
			}
		}
		if (renamed) this.app.workspace.requestSaveLayout();
	}

	override onunload(): void {
		// Open sidebar rows not saved yet.
		if (this.expandedSave !== undefined) {
			window.clearTimeout(this.expandedSave);
			void this.saveData(this.settings);
		}
		this.index.flush();
		this.network.flush();
		this.transport?.dispose();
		this.history.close();
		disposeJsonWorker();
	}

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<CarbonWireSettings>;
		this.settings = structuredClone(DEFAULT_SETTINGS);
		// Copies only known settings, so unknown keys are dropped from data.json.
		for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof CarbonWireSettings)[]) {
			if (data[key] !== undefined) (this.settings as unknown as Record<string, unknown>)[key] = data[key];
		}
		// A layout saved before the split followed the width keeps its sizes but turns automatic.
		const old = (data as { requestLayout?: Partial<RequestLayout> }).requestLayout;
		if (data.splitLayout === undefined && typeof old?.ratio === "number") this.settings.splitLayout = { orientation: "auto", ratio: old.ratio };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		void this.history.prune();
	}

	/** Collections in the sidebar's sort order. */
	collections(): CollectionNode[] {
		return this.index.collections();
	}

	collectionFor(path: string): CollectionNode | undefined {
		return this.index.collectionFor(path);
	}

	sortOrder(): SortOrder {
		return this.settings.sortOrder;
	}

	async setSortOrder(order: SortOrder): Promise<void> {
		if (this.settings.sortOrder === order) return;
		this.settings.sortOrder = order;
		this.index.rebuild();
		await this.saveSettings();
	}

	/** Switches to manual order, with the collections in the order they are shown. */
	async useManualOrder(roots: string[]): Promise<void> {
		this.settings.collectionOrder = roots;
		this.settings.sortOrder = "manual";
		this.index.rebuild();
		await this.saveSettings();
	}

	async setCollectionOrder(roots: string[]): Promise<void> {
		this.settings.collectionOrder = roots;
		this.index.rebuild();
		await this.saveSettings();
	}

	async moveEnvironment(path: string, anchor: string, position: "before" | "after"): Promise<void> {
		this.settings.environmentOrder = insertKey(this.environments().map(stem), stem(path), stem(anchor), position);
		this.index.rebuild();
		await this.saveSettings();
	}

	collectionsFolder(): string {
		return this.settings.collectionsFolder;
	}

	/** The vault already leaves out folders whose names start with a dot. */
	private exclusions(): Exclusions {
		const text = this.settings.excludedFolders;
		if (this.excludedCache?.text !== text) this.excludedCache = { text, exclusions: new Exclusions(text.split("\n")) };
		return this.excludedCache.exclusions;
	}

	exclusionsChanged(): void {
		this.index.rebuild();
	}

	environmentsFolder(): string {
		return this.settings.environmentsFolder;
	}

	/** The globals file, whether or not it exists yet. */
	globalsPath(): string {
		return joinPath(this.environmentsFolder(), GLOBALS_FILE);
	}

	/** Opens the globals in the environment editor, creating the file when there's none. */
	async editGlobals(): Promise<void> {
		const path = this.globalsPath();
		if (!this.store.exists(path)) await this.store.saveDocument(path, { name: "globals", variables: [] });
		await this.openFile(path);
	}

	/** Environment files, shared by every collection, in the order they were dragged to. */
	environments(): string[] {
		const folder = this.app.vault.getFolderByPath(this.environmentsFolder());
		if (!folder) return [];
		const rank = new Map(this.settings.environmentOrder.map((name, i) => [name, i]));
		const globals = this.globalsPath();
		return folder.children
			.filter((f): f is TFile => f instanceof TFile && isYaml(f.path) && f.path !== globals)
			.map((f) => f.path)
			.sort((a, b) => (rank.get(stem(a)) ?? Infinity) - (rank.get(stem(b)) ?? Infinity) || compare(stem(a), stem(b)));
	}

	/** Environments with the colour from their file, once the background scan has read it. */
	environmentEntries(): EnvironmentEntry[] {
		return this.environments().map((path) => ({ path, name: stem(path), color: this.index.metaFor(path)?.color }));
	}

	activeEnvironmentEntry(): EnvironmentEntry | undefined {
		const name = this.activeEnvironment();
		return name ? this.environmentEntries().find((e) => e.name === name) : undefined;
	}

	/** Environments are identified by file name; returns "" when none is active or it no longer exists. */
	activeEnvironment(): string {
		const name = this.settings.activeEnvironment;
		return name && this.environments().some((p) => stem(p) === name) ? name : "";
	}

	async setActiveEnvironment(name: string): Promise<void> {
		if (this.settings.activeEnvironment === name) return;
		this.settings.activeEnvironment = name;
		this.events.trigger("environment-changed", name);
		await this.saveSettings();
	}

	onEnvironmentChanged(callback: (name: string) => void): () => void {
		const ref = this.events.on("environment-changed", (name) => callback(name as string));
		return () => this.events.offref(ref);
	}

	secretFor(environmentPath: string, name: string): string | null {
		return this.app.secretStorage.getSecret(environmentSecretId(environmentPath, name));
	}

	setSecretFor(environmentPath: string, name: string, value: string): void {
		this.app.secretStorage.setSecret(environmentSecretId(environmentPath, name), value);
	}

	onCollectionsChanged(callback: (collections: CollectionNode[]) => void): () => void {
		const ref = this.events.on("collections-changed", (collections) => callback(collections as CollectionNode[]));
		return () => this.events.offref(ref);
	}

	/** Highlights a request in the sidebar, e.g. right after an unsaved request is saved. */
	noteActiveRequest(path: string): void {
		this.setActiveRequest(path);
		this.focusedRoot = this.collectionFor(path)?.root ?? this.focusedRoot;
	}

	/** The file of the request tab last focused. */
	activeRequest(): string | undefined {
		return this.activeRequestPath;
	}

	/**
	 * Highlights a focused tab's request. Coming back to the same tab from the sidebar isn't a
	 * switch, so what was collapsed there stays collapsed.
	 */
	noteRequestTab(view: RequestView): void {
		if (view.leaf === this.lastTab && view.file === this.activeRequestPath) return;
		this.lastTab = view.leaf;
		this.setActiveRequest(view.file);
	}

	private setActiveRequest(path: string | undefined): void {
		this.activeRequestPath = path;
		this.events.trigger("active-request", path);
	}

	onActiveRequestChanged(callback: (path: string | undefined) => void): () => void {
		const ref = this.events.on("active-request", (path) => callback(path as string | undefined));
		return () => this.events.offref(ref);
	}

	/** The collection of the request or settings tab the user last focused. */
	focusedCollection(): string | undefined {
		return this.focusedRoot;
	}

	requestLayout(): RequestLayout {
		return this.settings.splitLayout;
	}

	async setRequestLayout(layout: RequestLayout): Promise<void> {
		this.settings.splitLayout = layout;
		this.events.trigger("layout-changed", layout);
		await this.saveSettings();
	}

	async setWrapResponseLines(wrap: boolean): Promise<void> {
		this.settings.wrapResponseLines = wrap;
		this.events.trigger("wrap-changed", wrap);
		await this.saveSettings();
	}

	/** Saved a moment after the last change, as opening and closing rows comes in bursts. */
	setSidebarExpanded(expanded: string[]): void {
		const same = expanded.length === this.settings.sidebarExpanded.length && expanded.every((id, i) => id === this.settings.sidebarExpanded[i]);
		if (same) return;
		this.settings.sidebarExpanded = expanded;
		window.clearTimeout(this.expandedSave);
		this.expandedSave = window.setTimeout(() => {
			this.expandedSave = undefined;
			void this.saveSettings();
		}, 500);
	}

	onWrapResponseLinesChanged(callback: (wrap: boolean) => void): () => void {
		const ref = this.events.on("wrap-changed", (wrap) => callback(wrap as boolean));
		return () => this.events.offref(ref);
	}

	onRequestLayoutChanged(callback: (layout: RequestLayout) => void): () => void {
		const ref = this.events.on("layout-changed", (layout) => callback(layout as RequestLayout));
		return () => this.events.offref(ref);
	}

	/** The importers are large, so they load when the dialog first opens. */
	async openImport(options: { collectionRoot?: string; environments?: boolean } = {}): Promise<void> {
		const { ImportModal } = await import("./ui/import-modal");
		new ImportModal(this.app, this, options).open();
	}

	async openRequest(path: string): Promise<void> {
		await this.openInView(VIEW_TYPE_REQUEST, path);
	}

	/** Opens an unsaved request in a new tab; `dir` is where Save suggests putting it. */
	async openDraft(draft: Partial<DraftState> = {}): Promise<void> {
		const state: DraftState = { name: "New request", request: { http: { method: "GET", url: "" } }, ...draft };
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.setViewState({ type: VIEW_TYPE_REQUEST, state: { draft: state }, active: true });
		await this.app.workspace.revealLeaf(leaf);
		if (leaf.view instanceof RequestView) leaf.view.focusUrl();
	}

	/** Reopens a send from history, with its response, as an unsaved request. */
	async openHistoryEntry(entry: HistoryEntry): Promise<void> {
		await this.openDraft({ name: entry.name, request: entry.request, dir: entry.source ? dirname(entry.source) : undefined, historyId: entry.id });
	}

	onHistoryChanged(callback: () => void): () => void {
		const ref = this.events.on("history-changed", callback);
		return () => this.events.offref(ref);
	}

	/** Opens a collection file or environment in the matching CarbonWire editor. */
	/** `focus` picks out a variable's row in a settings tab, adding it when `create` is set. */
	async openFile(path: string, focus?: VariableFocus): Promise<void> {
		const view = await this.openInView(VIEW_TYPE_SETTINGS, path);
		if (focus && view instanceof SettingsView) await view.focusVariable(focus);
	}

	/**
	 * Sends a saved request (`path`) or an unsaved one (no path, so only the active environment
	 * applies), and records it in history.
	 */
	async send(path: string | undefined, name: string, request: HttpRequest, signal: AbortSignal, onProgress?: (progress: SendProgress) => void): Promise<SendResult> {
		const time = Date.now();
		const environment = this.activeEnvironment() || undefined;
		const record = (outcome: Pick<HistoryEntry, "error"> & { response?: SendResult["response"] }) =>
			void this.history.add({ time, name, source: path, environment, request, ...outcome }).catch(() => undefined);
		let resolvedUrl = request.http?.url ?? "";
		try {
			const [{ requestScope, sendRequest }, { readBodyFile }, transport, oauth2, cookies] = await Promise.all([
				import("./core/sender"),
				import("./obsidian/body-files"),
				this.getTransport(),
				this.getOAuth2(),
				this.network.cookieHooks(),
				this.network.ready(),
			]);
			const { root, context, scope } = await this.scopeFor(path, request, requestScope);
			const resolved = buildRequest(request, context.chain, scope);
			resolvedUrl = resolved.url;
			const result = await sendRequest(resolved, {
				transport,
				oauth2,
				readFile: (file) => readBodyFile(this.app.vault, root, file),
				rejectUnauthorized: this.settings.rejectUnauthorized,
				maxBodyBytes: Math.round(this.settings.maxResponseMB * 1024 * 1024),
				signal,
				onProgress,
				cookies,
			});
			record({ response: result.response });
			this.log(time, name, path, request, result);
			const tests = await this.afterResponse(path, request, result, scope);
			return tests ? { ...result, tests } : result;
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			if (!signal.aborted) {
				record({ error: message });
				this.log(time, name, path, { ...request, http: { ...request.http, url: resolvedUrl } }, undefined, message);
			}
			throw e;
		}
	}

	/**
	 * Copies the request as cURL with variables, inherited auth and OAuth 2.0 tokens resolved,
	 * as it would be sent. Body file paths become absolute so the command runs anywhere.
	 */
	async copyCurl(path: string | undefined, request: HttpRequest): Promise<void> {
		try {
			const [{ requestScope, withOAuth2 }, { toCurl }, oauth2] = await Promise.all([import("./core/sender"), import("./core/export/curl"), this.getOAuth2()]);
			const { root, context, scope } = await this.scopeFor(path, request, requestScope);
			const resolved = await withOAuth2(buildRequest(request, context.chain, scope), oauth2, { rejectUnauthorized: this.settings.rejectUnauthorized });
			const adapter = this.app.vault.adapter;
			const base = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
			const absolute = (file: string) => (/^(\/|[A-Za-z]:[\\/])/.test(file) ? file : `${base}/${joinPath(root, file)}`);
			await navigator.clipboard.writeText(toCurl(resolved, { filePath: absolute, insecure: !this.settings.rejectUnauthorized }));
			new Notice("Copied as cURL.");
		} catch (e) {
			new Notice(`Couldn't copy as cURL: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/**
	 * The request as code, with variables and inherited auth resolved. No OAuth 2.0 token is
	 * fetched for this, so a browser sign-in never starts from the Code tab.
	 */
	async snippet(path: string | undefined, request: HttpRequest, language: SnippetLanguage): Promise<string> {
		const [{ requestScope }, { snippet }] = await Promise.all([import("./core/sender"), import("./core/export/snippet")]);
		const { root, context, scope } = await this.scopeFor(path, request, requestScope);
		const resolved = buildRequest(request, context.chain, scope);
		const adapter = this.app.vault.adapter;
		const base = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
		const absolute = (file: string) => (/^(\/|[A-Za-z]:[\\/])/.test(file) ? file : `${base}/${joinPath(root, file)}`);
		return snippet(language, resolved, { filePath: absolute, insecure: !this.settings.rejectUnauthorized || !resolved.settings.verifyTls });
	}

	/** Header presets from .carbonwire/header-presets.json at the vault root. */
	async headerPresets(): Promise<HeaderPreset[]> {
		const { HEADER_PRESETS_FILE, parsePresets } = await import("./core/header-presets");
		const text = await this.app.vault.adapter.read(HEADER_PRESETS_FILE).catch(() => undefined);
		return parsePresets(text);
	}

	async setHeaderPresets(presets: HeaderPreset[]): Promise<void> {
		const { HEADER_PRESETS_FILE, serializePresets } = await import("./core/header-presets");
		const adapter = this.app.vault.adapter;
		if (!(await adapter.exists(dirname(HEADER_PRESETS_FILE)))) await adapter.mkdir(dirname(HEADER_PRESETS_FILE));
		await adapter.write(HEADER_PRESETS_FILE, serializePresets(presets));
	}

	clearConsole(): void {
		this.console.length = 0;
		this.events.trigger("console", undefined);
	}

	/** A send was logged, or the console was cleared (undefined). */
	onConsole(callback: (entry: ConsoleEntry | undefined) => void): () => void {
		const ref = this.events.on("console", (entry) => callback(entry as ConsoleEntry | undefined));
		return () => this.events.offref(ref);
	}

	private log(time: number, name: string, source: string | undefined, request: HttpRequest, result: SendResult | undefined, error?: string): void {
		const response = result?.response;
		const type = response?.headers.find(([n]) => n.toLowerCase() === "content-type")?.[1] ?? "";
		const textual = response !== undefined && !/^(image|audio|video)\/|application\/(pdf|zip|octet-stream)/i.test(type);
		const entry: ConsoleEntry = {
			id: ++this.consoleId,
			time,
			name,
			source,
			method: result?.sent.method ?? (request.http?.method ?? "GET").toUpperCase(),
			url: result?.sent.url ?? request.http?.url ?? "",
			requestHeaders: result?.sent.headers ?? [],
			requestBody: result?.sent.bodyPreview,
			requestBytes: result?.sent.bodyBytes ?? 0,
			status: response?.status,
			statusText: response?.statusText,
			httpVersion: response?.httpVersion,
			responseHeaders: response?.headers,
			responseBody: textual ? new TextDecoder().decode(response.body.subarray(0, CONSOLE_PREVIEW)) : undefined,
			responseBytes: response?.bodyBytes,
			durationMs: response?.timings.total,
			redirects: response?.redirects,
			remoteAddress: response?.remoteAddress,
			proxy: response?.proxy,
			tls: response?.tls && { protocol: response.tls.protocol, cipher: response.tls.cipher },
			error,
		};
		this.console.push(entry);
		if (this.console.length > CONSOLE_SIZE) this.console.splice(0, this.console.length - CONSOLE_SIZE);
		this.events.trigger("console", entry);
	}

	/** Exporting is rare, so its code loads on first use. */
	async exportCollection(root: string): Promise<void> {
		const { exportCollection } = await import("./obsidian/exporter");
		await exportCollection(this, root);
	}

	async exportEnvironment(path: string): Promise<void> {
		const { exportEnvironment } = await import("./obsidian/exporter");
		await exportEnvironment(this, path);
	}

	/** Every variable the request can use with the active environment, its value and where it's set, for highlighting and hovers. */
	async variables(path: string | undefined, request: HttpRequest): Promise<VariableInfo[]> {
		const layers = await this.variableLayers(path, request).catch(() => undefined);
		return layers ? describeScope(layers) : [];
	}

	/**
	 * Where Ctrl+Click on a variable goes: the file that sets it, or for one that isn't set, the active
	 * environment, else globals, where it's added. Undefined for request and dynamic variables.
	 */
	async variableTarget(path: string | undefined, request: HttpRequest, name: string): Promise<{ file: string; create: boolean } | undefined> {
		const info = (await this.variables(path, request)).find((v) => v.name === name);
		if (info) return info.file ? { file: info.file, create: false } : undefined;
		if (isDynamicVariable(name)) return undefined;
		const environment = this.activeEnvironment();
		const file = environment ? this.environments().find((p) => stem(p) === environment) : this.globalsPath();
		if (!file) return undefined;
		if (!environment && !this.store.exists(file)) await this.store.saveDocument(file, { name: "globals", variables: [] });
		return { file, create: true };
	}

	/** The scopes {@link scopeFor} layers, with their names and files. */
	private async variableLayers(path: string | undefined, request: HttpRequest): Promise<SourceLayer[]> {
		const collection = path === undefined ? undefined : this.collectionFor(path);
		if (path !== undefined && !collection) return [];
		const root = collection?.root ?? "";
		const context = collection && path ? await this.store.loadContext(root, path) : undefined;
		const name = this.activeEnvironment();
		const environmentPath = name ? this.environments().find((p) => stem(p) === name) : undefined;
		const globalsPath = this.globalsPath();
		const layer = async (file: string | undefined): Promise<Pick<SourceLayer, "variables" | "secrets" | "file">> => {
			if (!file || !this.store.exists(file)) return {};
			const environment = await this.store.loadEnvironment(file);
			const secrets = new Set((environment.variables ?? []).flatMap((v) => ("secret" in v && v.secret && v.name ? [v.name] : [])));
			return { variables: resolveEnvironment(environment, (variable) => this.secretFor(file, variable)), secrets, file };
		};
		const [environment, globals] = await Promise.all([layer(environmentPath), layer(globalsPath)]);
		const dirs: string[] = [];
		if (path !== undefined) for (let dir = dirname(path); dir !== root && dir !== ""; dir = dirname(dir)) dirs.unshift(dir);
		return [
			{ source: "globals", ...globals },
			{ source: "collection", variables: context?.chain[0]?.variables, label: collection?.name, file: collection && joinPath(root, COLLECTION_FILE) },
			{ source: "environment", label: name, ...environment },
			...(context?.chain.slice(1) ?? []).map((defaults, i): SourceLayer => ({ source: "folder", variables: defaults?.variables, label: basename(dirs[i]!), file: joinPath(dirs[i]!, FOLDER_FILE) })),
			{ source: "request", variables: request.runtime?.variables },
			{ source: "runtime", variables: [...this.runtime].map(([name, value]) => ({ name, value })) },
		];
	}

	/** A runtime variable set by hand, such as from the JSON tree's menu; request tabs show it straight away. */
	setRuntimeVariable(name: string, value: string): void {
		this.runtime.set(name, value);
		this.events.trigger("documents-changed");
	}

	/** Runs the request's checks and keeps the variables it takes from the response. */
	private async afterResponse(path: string | undefined, request: HttpRequest, result: SendResult, scope: Scope): Promise<AfterResponse | undefined> {
		const runtime = request.runtime;
		if (!runtime?.assertions?.length && !runtime?.actions?.length) return undefined;
		const { readResponse, runActions, runChecks } = await import("./core/after-response");
		const res = readResponse(result.response);
		const checks = runChecks(res, runtime.assertions, (text) => interpolate(text, scope));
		const variables = runActions(res, runtime.actions);
		let changed = false;
		for (const v of variables) {
			if (v.value === undefined) continue;
			try {
				await this.setVariable(path, v.scope, v.name, v.value);
				changed = true;
			} catch (e) {
				v.error = e instanceof Error ? e.message : String(e);
			}
		}
		if (changed) this.events.trigger("documents-changed");
		return { checks, variables };
	}

	/**
	 * Keeps a variable a response set: in memory for the runtime scope, else in the environment's,
	 * collection's or folder's file, or secret storage for a secret. The request scope is left to its tab.
	 */
	async setVariable(path: string | undefined, scope: ActionVariableScope, name: string, value: string): Promise<void> {
		if (scope === "runtime") {
			this.runtime.set(name, value);
			return;
		}
		if (scope === "request") return;
		if (scope === "environment") {
			const environment = this.activeEnvironment();
			const file = environment ? this.environments().find((p) => stem(p) === environment) : undefined;
			if (!file) throw new Error("No environment is active, so it wasn't kept.");
			return this.writeVariable(file, name, value);
		}
		const collection = path === undefined ? undefined : this.collectionFor(path);
		if (!collection || path === undefined) throw new Error("This request isn't saved in a collection.");
		if (scope === "collection") return this.writeVariable(joinPath(collection.root, COLLECTION_FILE), name, value);
		const dir = dirname(path);
		if (dir === collection.root) throw new Error("This request isn't in a folder.");
		return this.writeVariable(joinPath(dir, FOLDER_FILE), name, value);
	}

	/** An open editor of the file saves its edits first, and shows the new value after. */
	private async writeVariable(file: string, name: string, value: string): Promise<void> {
		const views = this.app.workspace.getLeavesOfType(VIEW_TYPE_SETTINGS).map((l) => l.view).filter((v): v is SettingsView => v instanceof SettingsView && v.file === file);
		for (const view of views) await view.flush();
		if (basename(file) !== COLLECTION_FILE && basename(file) !== FOLDER_FILE) {
			const environment = await this.store.loadEnvironment(file);
			const existing = environment.variables?.find((v) => v.name === name);
			if (existing && "secret" in existing && existing.secret) this.setSecretFor(file, name, value);
			else await this.store.saveEdited(file, { ...environment, variables: upsertVariable(environment.variables ?? [], name, value) });
		} else {
			const doc = this.store.exists(file) ? await this.store.loadDocument<OpenCollection | Folder>(file) : ({ info: { name: basename(dirname(file)), type: "folder" }, request: { auth: "inherit" } } as Folder);
			const defaults = doc.request ?? {};
			await this.store.saveEdited(file, { ...doc, request: { ...defaults, variables: upsertVariable(defaults.variables ?? [], name, value) } });
		}
		for (const view of views) view.reload();
	}

	onDocumentsChanged(callback: () => void): () => void {
		const ref = this.events.on("documents-changed", callback);
		return () => this.events.offref(ref);
	}

	/** An unsaved request has no collection, so it gets no collection or folder defaults. */
	private async scopeFor(path: string | undefined, request: HttpRequest, requestScope: typeof import("./core/sender").requestScope) {
		const collection = path === undefined ? undefined : this.collectionFor(path);
		if (path !== undefined && !collection) throw new Error("This request is no longer inside a collection.");
		const root = collection?.root ?? "";
		const context = collection && path ? await this.store.loadContext(root, path) : { collectionRoot: "", collection: {}, chain: [] };
		const name = this.activeEnvironment();
		const environmentPath = name ? this.environments().find((p) => stem(p) === name) : undefined;
		const environment = environmentPath ? await this.store.loadEnvironment(environmentPath) : undefined;
		const variables = resolveEnvironment(environment, (variable) => (environmentPath ? this.secretFor(environmentPath, variable) : null));
		const globalsPath = this.globalsPath();
		const globals = this.store.exists(globalsPath) ? resolveEnvironment(await this.store.loadEnvironment(globalsPath), (variable) => this.secretFor(globalsPath, variable)) : undefined;
		return { root, context, scope: requestScope(context, request, variables, globals, this.runtime) };
	}

	/** Node's http stack loads on first send rather than at startup. */
	private async getTransport(): Promise<Transport> {
		if (!this.transport) {
			const { NodeTransport } = await import("./core/transport/node");
			this.transport = new NodeTransport(`CarbonWire/${this.manifest.version}`, {
				proxy: (url) => this.network.proxyFor(url),
				clientCertificate: (url) => this.network.certificateFor(url),
				ca: () => this.network.certificateAuthorities(),
			});
		}
		return this.transport;
	}

	private async getOAuth2(): Promise<OAuth2Tokens> {
		if (!this.oauth2) {
			const { OAuth2Tokens } = await import("./core/auth/oauth2");
			this.oauth2 = new OAuth2Tokens(await this.getTransport(), {
				// Obsidian opens web links in the system browser.
				open: async (url) => void window.open(url),
			});
		}
		return this.oauth2;
	}

	private async openInView(type: string, path: string): Promise<View> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(type).find((l) => (l.view as RequestView | SettingsView).file === path);
		const leaf = existing ?? workspace.getLeaf("tab");
		if (!existing) await leaf.setViewState({ type, state: { file: path }, active: true });
		await workspace.revealLeaf(leaf);
		if (leaf.view instanceof RequestView) leaf.view.focusUrl();
		return leaf.view;
	}

	/** The console opens below the editor; the cookie manager as a tab. */
	async openToolView(type: string, where: "split" | "tab"): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(type)[0];
		const leaf = existing ?? (where === "split" ? workspace.getLeaf("split", "horizontal") : workspace.getLeaf("tab"));
		if (!existing) await leaf.setViewState({ type, active: true });
		await workspace.revealLeaf(leaf);
	}

	private async activateCollectionsView(): Promise<void> {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE_COLLECTIONS)[0];
		const leaf = existing ?? workspace.getLeftLeaf(false);
		if (!leaf) return;
		if (!existing) await leaf.setViewState({ type: VIEW_TYPE_COLLECTIONS, active: true });
		await workspace.revealLeaf(leaf);
	}

	private readonly documentsChanged = debounce(() => this.events.trigger("documents-changed"), 300, true);

	private fileModified(file: TAbstractFile): void {
		this.store.invalidate(file.path);
		if (this.index.modified(file)) this.documentsChanged();
	}

	private fileChanged(file: TAbstractFile): void {
		const root = this.index.collectionFor(file.path)?.root;
		const deleted = this.app.vault.getAbstractFileByPath(file.path) === null;
		if (deleted && root !== undefined) void this.store.forgetSidecar({ root, path: file.path }).catch(() => undefined);
		this.store.invalidate(file.path);
		this.index.createdOrDeleted(file);
	}

	private fileRenamed(file: TAbstractFile, oldPath: string): void {
		this.followEnvironmentsFolder(oldPath, file.path);
		const fromRoot = this.index.collectionFor(oldPath)?.root;
		this.store.invalidate(oldPath);
		this.store.invalidate(file.path);
		this.index.renamed(file, oldPath);
		const toRoot = this.index.collectionFor(file.path)?.root;
		if (fromRoot !== undefined && toRoot !== undefined) void this.store.followSidecar({ root: fromRoot, path: oldPath }, { root: toRoot, path: file.path }).catch(() => undefined);
		if (isYaml(oldPath) || !(file instanceof TFile)) void this.history.moveSource(oldPath, file.path).catch(() => undefined);
		this.followEnvironmentRename(oldPath, file.path);
		for (const type of [VIEW_TYPE_REQUEST, VIEW_TYPE_SETTINGS]) {
			for (const leaf of this.app.workspace.getLeavesOfType(type)) {
				const view = leaf.view as RequestView | SettingsView;
				if (view.file === oldPath) view.renamed(file.path);
				else if (view.file?.startsWith(`${oldPath}/`)) view.renamed(file.path + view.file.slice(oldPath.length));
			}
		}
		const active = this.activeRequestPath;
		if (active === oldPath || active?.startsWith(`${oldPath}/`)) this.setActiveRequest(file.path + active.slice(oldPath.length));
	}

	/** Keeps the environments folder setting on the folder when it, or a folder above it, moves. */
	private followEnvironmentsFolder(oldPath: string, newPath: string): void {
		const moved = movedPath(this.settings.environmentsFolder, oldPath, newPath);
		if (moved === undefined) return;
		this.settings.environmentsFolder = moved;
		void this.saveSettings();
	}

	/** Keeps an environment selected, and in its place, when its file is renamed in place. */
	private followEnvironmentRename(oldPath: string, newPath: string): void {
		if (!isYaml(oldPath) || dirname(oldPath) !== this.environmentsFolder() || dirname(newPath) !== dirname(oldPath)) return;
		const order = this.settings.environmentOrder;
		const i = order.indexOf(stem(oldPath));
		if (i >= 0) {
			order[i] = stem(newPath);
			void this.saveSettings();
		}
		if (this.settings.activeEnvironment === stem(oldPath)) void this.setActiveEnvironment(stem(newPath));
	}
}
