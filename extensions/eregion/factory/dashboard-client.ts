type Connection = "Live" | "Reconnecting" | "Session expired";
interface AppliedFrame {
	animate: boolean;
}
interface DashboardPoll {
	(): Promise<void>;
	resync(): void;
}
interface PollOptions {
	cursor: number;
	nextRefreshAt: number;
	now(): number;
	path(): string;
	fetch(path: string): Promise<Response>;
	readPage(response: Response): Promise<{
		cursor: number;
		nextRefreshAt: number;
		apply(frame: AppliedFrame): void;
	}>;
	connection(state: Connection): void;
}

export function createDashboardPoll(options: PollOptions): DashboardPoll {
	let { cursor, nextRefreshAt } = options;
	let appliedPath = options.path();
	let failures = 0;
	let expired = false;
	let polling = false;
	let refresh = false;
	let generation = 0;
	function checked(response: Response): Response {
		if (response.status === 401) {
			expired = true;
			options.connection("Session expired");
		}
		if (!response.ok) throw new Error("Cannot confirm dashboard update");
		return response;
	}
	const poll = async () => {
		if (polling) return;
		polling = true;
		const started = generation;
		const path = options.path();
		const replaced = () => started !== generation || path !== options.path();
		try {
			const response = await options.fetch(`/api/events?after=${cursor}`);
			if (replaced()) return;
			const frame = (await checked(response).json()) as {
				events: unknown[];
				nextCursor: number;
				gap?: boolean;
			};
			if (
				!Array.isArray(frame?.events) ||
				!Number.isSafeInteger(frame.nextCursor) ||
				frame.nextCursor < 0 ||
				(!frame.gap && frame.nextCursor < cursor)
			)
				throw new Error("Invalid event page");
			if (replaced()) return;
			const baseline =
				path !== appliedPath ||
				refresh ||
				Boolean(frame.gap) ||
				failures > 0 ||
				expired;
			if (
				baseline ||
				frame.events.length ||
				frame.nextCursor !== cursor ||
				options.now() >= nextRefreshAt
			) {
				const html = await options.fetch(path);
				if (replaced()) return;
				const page = await options.readPage(checked(html));
				if (replaced()) return;
				if (
					!Number.isSafeInteger(page.cursor) ||
					page.cursor < frame.nextCursor ||
					(!frame.gap && page.cursor < cursor)
				)
					throw new Error("Stale dashboard snapshot");
				page.apply({ animate: !baseline && page.cursor > cursor });
				cursor = page.cursor;
				nextRefreshAt = page.nextRefreshAt;
				appliedPath = path;
				refresh = false;
			}
			failures = 0;
			expired = false;
			options.connection("Live");
		} catch {
			if (!replaced() && ++failures === 1 && !expired)
				options.connection("Reconnecting");
		} finally {
			polling = false;
		}
	};
	poll.resync = () => {
		generation++;
		refresh = true;
	};
	return poll;
}

export interface ProgressSignalState {
	kind: "rail" | "job" | "decision";
	identity: string;
	state: string;
	cursor: number;
}

export function classifyProgressSignal(
	previous: ProgressSignalState | undefined,
	next: ProgressSignalState,
): "milestone" | "completed" | "decision" | null {
	if (
		!previous ||
		previous.kind !== next.kind ||
		previous.identity !== next.identity ||
		!Number.isSafeInteger(previous.cursor) ||
		!Number.isSafeInteger(next.cursor) ||
		next.cursor <= previous.cursor ||
		previous.state === next.state
	)
		return null;
	if (next.kind === "decision")
		return next.state === "actionable" ? "decision" : null;
	if (next.kind === "job")
		return next.state === "completed" ? "completed" : null;
	return "milestone";
}

export interface ActiveSweepState {
	workerActive: boolean;
	connection: Connection | "Snapshot";
	documentVisible: boolean;
	reducedMotion: boolean;
	inViewport: boolean;
	eventTime?: number;
	now: number;
}

export function shouldShowActiveSweep(state: ActiveSweepState): boolean {
	return (
		state.workerActive &&
		state.connection === "Live" &&
		state.documentVisible &&
		!state.reducedMotion &&
		state.inViewport &&
		typeof state.eventTime === "number" &&
		state.now >= state.eventTime &&
		state.now - state.eventTime < 60_000
	);
}

export function firstActiveRail(rails: readonly ActiveSweepState[]): number {
	return rails.findIndex(shouldShowActiveSweep);
}

interface Binding {
	state?: string;
	binding?: string;
}
export function decisionUpdate(
	current: Binding,
	fresh: Binding | undefined,
	protectedNode: boolean,
): "update" | "preserve" | "invalidate" {
	if (!protectedNode) return "update";
	if (
		current.state === "actionable" &&
		(fresh?.state !== "actionable" || current.binding !== fresh.binding)
	)
		return "invalidate";
	return "preserve";
}

function initializeDashboard() {
	const root = document.querySelector<HTMLElement>("main[data-cursor]");
	if (!root) return;
	const chatComposer = root.querySelector<HTMLFormElement>(
		"[data-chat-composer]",
	);
	// Chat replies have their own durable cursor, not job events. Refresh keyed
	// snapshots while retaining the composer (including selection and focus).
	const chatRefreshMs = 4000;
	const label = document.getElementById("factory-connection-label");
	const last = document.querySelector<HTMLTimeElement>("#factory-confirmed");
	const signIn = document.getElementById("factory-sign-in-again");
	const announcer = document.getElementById("factory-update");
	const motion = matchMedia("(prefers-reduced-motion: reduce)");
	const live = "[data-live-key], [data-live-list]";
	let deferred: Document | undefined;
	let connection: ActiveSweepState["connection"] = "Snapshot";
	let resyncing = false;
	let sweepExpiry = 0;
	let sweeping: HTMLElement | undefined;
	const visibleRails = new Map<HTMLElement, boolean>();
	const rails = () => [
		...root.querySelectorAll<HTMLElement>('[data-worker-active="true"]'),
	];
	function selectSweep() {
		clearTimeout(sweepExpiry);
		const now = Date.now();
		const elements = rails();
		const states = elements.map(
			(rail): ActiveSweepState => ({
				workerActive: true,
				connection,
				documentVisible: !document.hidden && !resyncing,
				reducedMotion: motion.matches,
				inViewport: visibleRails.get(rail) === true,
				eventTime:
					rail.dataset.eventTime === undefined
						? undefined
						: Number(rail.dataset.eventTime),
				now,
			}),
		);
		const index = firstActiveRail(states);
		const selected = elements[index];
		if (selected !== sweeping) {
			sweeping?.removeAttribute("data-sweeping");
			selected?.setAttribute("data-sweeping", "");
			sweeping = selected;
		}
		const observed = states[index]?.eventTime;
		if (observed !== undefined)
			sweepExpiry = window.setTimeout(selectSweep, observed + 60_000 - now);
	}
	const observer = new IntersectionObserver((entries) => {
		for (const { target, isIntersecting, intersectionRatio } of entries) {
			const rail = target as HTMLElement;
			if (visibleRails.has(rail))
				visibleRails.set(rail, isIntersecting && intersectionRatio > 0);
		}
		selectSweep();
	});
	function observeRails() {
		const active = new Set(rails());
		for (const rail of visibleRails.keys()) {
			if (!active.has(rail)) {
				observer.unobserve(rail);
				visibleRails.delete(rail);
			}
		}
		for (const rail of active) {
			if (!visibleRails.has(rail)) {
				visibleRails.set(rail, false);
				observer.observe(rail);
			}
		}
		selectSweep();
	}
	motion.addEventListener("change", selectSweep);
	observeRails();

	type ProgressEntry = { state: ProgressSignalState; node?: HTMLElement };
	function progressEntries(
		page: ParentNode,
		cursor: number,
	): Map<string, ProgressEntry> {
		const entries = new Map<string, ProgressEntry>();
		const add = (
			kind: ProgressSignalState["kind"],
			identity: string,
			state: string,
			observed: number,
			node?: HTMLElement,
		) => {
			entries.set(`${kind}:${identity}`, {
				state: { kind, identity, state, cursor: observed },
				node,
			});
		};
		for (const rail of page.querySelectorAll<HTMLElement>(
			"[data-progress-id]",
		)) {
			for (const step of rail.querySelectorAll<HTMLElement>(
				"[data-milestone]",
			)) {
				add(
					"rail",
					JSON.stringify([rail.dataset.progressId, step.dataset.milestone]),
					step.dataset.checkpointState ?? "",
					Number(rail.dataset.eventCursor ?? 0),
					step,
				);
			}
		}
		for (const job of page.querySelectorAll<HTMLElement>(
			"[data-progress-job]",
		)) {
			const id = job.dataset.progressJob;
			if (
				!id ||
				(job.hasAttribute("data-activity-completion") &&
					entries.has(`job:${id}`))
			)
				continue;
			add(
				"job",
				id,
				job.dataset.jobState ?? "",
				Number(job.dataset.eventCursor ?? 0),
				job,
			);
		}
		for (const card of page.querySelectorAll<HTMLElement>(
			"[data-progress-decision]:not([data-retained-draft])",
		)) {
			const id = card.dataset.progressDecision;
			if (id) add("decision", id, card.dataset.state ?? "", cursor, card);
		}
		const attention = page.querySelector<HTMLElement>("[data-owed-ids]");
		if (attention?.dataset.owedIds) {
			for (const id of JSON.parse(attention.dataset.owedIds) as string[])
				add(
					"decision",
					id,
					"actionable",
					cursor,
					attention.querySelector<HTMLElement>(".attention-band") ?? undefined,
				);
		}
		return entries;
	}
	let semanticCursor = Number(root.dataset.cursor);
	let semantic = progressEntries(document, semanticCursor);
	function signalChanges(
		next: Document,
		cursor: number,
		animate: boolean,
	): string[] {
		const fresh = progressEntries(next, cursor);
		const previous = semantic;
		const priorCursor = semanticCursor;
		semantic = fresh;
		semanticCursor = cursor;
		if (!animate || document.hidden || resyncing) return [];
		const applied = progressEntries(document, cursor);
		const signaled = new Set<HTMLElement>();
		let milestones = 0;
		let completions = 0;
		let decisions = 0;
		for (const [id, { state }] of fresh) {
			const before =
				previous.get(id)?.state ??
				(state.kind === "decision"
					? { ...state, state: "", cursor: priorCursor }
					: undefined);
			const signal = classifyProgressSignal(before, state);
			if (!signal) continue;
			if (signal === "milestone") milestones++;
			else if (signal === "completed") completions++;
			else decisions++;
			const target = applied.get(id);
			const node = target?.node;
			if (
				!node ||
				target.state.state !== state.state ||
				signaled.has(node) ||
				motion.matches
			)
				continue;
			signaled.add(node);
			node.dataset.progressSignal = signal;
			setTimeout(
				() => {
					delete node.dataset.progressSignal;
				},
				signal === "milestone" ? 280 : signal === "completed" ? 220 : 240,
			);
		}
		return [
			milestones
				? `${milestones} production ${milestones === 1 ? "checkpoint changed" : "checkpoints changed"}`
				: "",
			completions
				? `${completions} repository ${completions === 1 ? "job" : "jobs"} complete`
				: "",
			decisions
				? `${decisions} new ${decisions === 1 ? "decision" : "decisions"}`
				: "",
		].filter(Boolean);
	}

	function slots(parent: ParentNode): HTMLElement[] {
		return [...parent.querySelectorAll<HTMLElement>(live)].filter((slot) => {
			const ancestor = slot.parentElement?.closest(live);
			return !ancestor || ancestor === parent || !parent.contains(ancestor);
		});
	}
	function key(node: HTMLElement): string | undefined {
		return node.dataset.liveKey === undefined
			? node.dataset.liveList === undefined
				? undefined
				: `list:${node.dataset.liveList}`
			: `key:${node.dataset.liveKey}`;
	}
	function protectedNode(element: Element): boolean {
		return (
			element.contains(document.activeElement) ||
			Boolean(element.querySelector("form[data-dirty]"))
		);
	}
	function markDraft(event: Event) {
		if (!(event.target instanceof HTMLElement)) return;
		const form = event.target.closest("form");
		if (form) form.dataset.dirty = "";
	}
	document.addEventListener("input", markDraft);
	document.addEventListener("change", markDraft);
	document.addEventListener(
		"submit",
		(event) => {
			if (
				event.target instanceof HTMLElement &&
				event.target.closest("[data-retained-draft]")
			)
				event.preventDefault();
		},
		true,
	);

	function invalidate(card: HTMLElement) {
		card.dataset.retainedDraft = "";
		delete card.dataset.liveKey;
		card.removeAttribute("id");
		card.dataset.state = "stale";
		const badge = card.querySelector(".status");
		if (badge) badge.textContent = "Previous request";
		for (const field of card.querySelectorAll<HTMLButtonElement>(
			"form button",
		)) {
			field.setAttribute("aria-disabled", "true");
			if (field !== document.activeElement) field.disabled = true;
		}
		// Even if a browser attempts implicit submission, don't send an old version.
		card.querySelector('input[name="version"]')?.removeAttribute("name");
		const notice = document.createElement("p");
		notice.className = "alert";
		notice.textContent =
			"This request changed or expired. Your draft is below and will not be sent. ";
		const review = document.createElement("a");
		review.href = location.pathname + location.search;
		review.textContent = "Reopen current requests";
		notice.append(review);
		card.prepend(notice);
	}

	function reconcile(
		next: Document,
		frame?: { cursor: number; animate: boolean },
	) {
		let postponed = false;
		let invalidated = 0;
		const identity = (element: HTMLElement) => element.dataset.liveKey;
		const nextSlots = new Map(slots(next).map((slot) => [key(slot), slot]));
		const freshRows = new Map(
			[
				...next.querySelectorAll<HTMLElement>("[data-live-key][data-state]"),
			].map((row) => [identity(row), row]),
		);

		const copy = (fresh: HTMLElement) => document.importNode(fresh, true);
		function sameMarkup(current: HTMLElement, fresh: HTMLElement): boolean {
			if (current.isEqualNode(fresh)) return true;
			const transient = "[data-sweeping], [data-progress-signal]";
			if (!current.matches(transient) && !current.querySelector(transient))
				return false;
			const copy = current.cloneNode(true) as HTMLElement;
			for (const node of [copy, ...copy.querySelectorAll(transient)]) {
				node.removeAttribute("data-sweeping");
				node.removeAttribute("data-progress-signal");
			}
			return copy.isEqualNode(fresh);
		}
		function retainIfEditing(
			current: HTMLElement,
			fresh?: HTMLElement,
		): boolean {
			// Some browsers restore values without firing input events.
			for (const field of current.querySelectorAll<
				HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
			>("form input:not([type=hidden]), form textarea, form select")) {
				const dirty =
					field instanceof HTMLSelectElement
						? [...field.options].some(
								(option, index) =>
									option.selected !==
									(option.defaultSelected ||
										(index === 0 &&
											![...field.options].some(
												(item) => item.defaultSelected,
											))),
							)
						: field.value !== field.defaultValue;
				if (dirty && field.form) field.form.dataset.dirty = "";
			}
			if (!protectedNode(current)) return false;
			if (
				current.dataset.configVersion &&
				fresh?.dataset.configVersion &&
				current.dataset.configVersion !== fresh.dataset.configVersion &&
				!current.querySelector("[data-stale-config-draft]")
			) {
				const warning = document.createElement("p");
				warning.dataset.staleConfigDraft = "";
				warning.className = "alert";
				warning.textContent =
					"The effective revision changed. Your draft keeps its original revision and cannot overwrite newer settings.";
				current.prepend(warning);
			}
			if (
				current.dataset.binding &&
				decisionUpdate(
					current.dataset,
					fresh?.dataset ?? freshRows.get(identity(current))?.dataset,
					true,
				) === "invalidate"
			) {
				invalidate(current);
				invalidated++;
			} else postponed = true;
			return true;
		}
		function patch(current: HTMLElement, fresh: HTMLElement): HTMLElement {
			if (current.dataset.liveList !== undefined) {
				patchList(current, fresh);
				return current;
			}
			if (sameMarkup(current, fresh)) return current;
			const nested = slots(current);
			if (nested.length) {
				const incoming = new Map(slots(fresh).map((slot) => [key(slot), slot]));
				for (const slot of nested) {
					const candidate = incoming.get(key(slot));
					if (candidate) patch(slot, candidate);
				}
				return current;
			}
			if (retainIfEditing(current, fresh)) {
				return current.dataset.retainedDraft === undefined
					? current
					: copy(fresh);
			}
			// Preserve disclosure state, even when the event list inside it changes.
			const oldDetails = [...current.querySelectorAll("details")];
			fresh.querySelectorAll("details").forEach((details, index) => {
				if (
					details.firstElementChild?.textContent ===
					oldDetails[index]?.firstElementChild?.textContent
				)
					details.open = oldDetails[index].open;
			});
			if (sameMarkup(current, fresh)) return current;
			const node = copy(fresh);
			current.replaceWith(node);
			return node;
		}
		function patchList(current: HTMLElement, fresh: HTMLElement) {
			const before = [...current.children] as HTMLElement[];
			const byKey = new Map(
				before
					.filter((child) => key(child))
					.map((child) => [key(child), child]),
			);
			const kept = new Set<HTMLElement>();
			let position = current.firstElementChild;
			for (const item of fresh.children as Iterable<HTMLElement>) {
				while (
					position instanceof HTMLElement &&
					position.dataset.retainedDraft !== undefined
				)
					position = position.nextElementSibling;
				const old = key(item)
					? byKey.get(key(item))
					: before.find((child) => !kept.has(child) && child.isEqualNode(item));
				// patch may replace `old` in place; keep the insertion point attached.
				const atPosition = old && old === position;
				const node = old ? patch(old, item) : copy(item);
				kept.add(node);
				if (atPosition && position?.parentElement !== current) position = node;
				if (
					node === position ||
					(node.parentElement === current && protectedNode(node))
				)
					position = node.nextElementSibling;
				else current.insertBefore(node, position);
			}
			for (const child of before) {
				if (
					child.parentElement !== current ||
					kept.has(child) ||
					child.dataset.retainedDraft !== undefined
				)
					continue;
				if (!retainIfEditing(child)) child.remove();
			}
		}

		for (const current of slots(document)) {
			const fresh = nextSlots.get(key(current));
			if (fresh) patch(current, fresh);
		}
		deferred = postponed ? next : undefined;
		observeRails();
		const messages = frame
			? signalChanges(next, frame.cursor, frame.animate)
			: [];
		if (invalidated) messages.push("A saved draft can no longer be submitted");
		if (messages.length && announcer)
			announcer.textContent = `${messages.join("; ")}.`;
	}

	document.addEventListener("focusout", () => {
		queueMicrotask(() => {
			if (deferred) reconcile(deferred);
		});
	});
	function deadline(snapshot: HTMLElement): number {
		const ttl =
			snapshot.dataset.nextExpiry === undefined
				? Infinity
				: Math.max(
						0,
						Number(snapshot.dataset.nextExpiry) -
							Number(snapshot.dataset.renderedAt),
					);
		return (
			performance.now() +
			Math.min(
				ttl,
				chatComposer || location.pathname === "/chat"
					? chatRefreshMs
					: Infinity,
			)
		);
	}
	const poll = createDashboardPoll({
		cursor: Number(root.dataset.cursor),
		nextRefreshAt: deadline(root),
		now: () => performance.now(),
		path: () => location.pathname + location.search,
		fetch: (path) =>
			fetch(path, { cache: "no-store", signal: AbortSignal.timeout(8000) }),
		async readPage(response) {
			const next = new DOMParser().parseFromString(
				await response.text(),
				"text/html",
			);
			const snapshot = next.querySelector<HTMLElement>("main[data-cursor]");
			if (!snapshot?.dataset.cursor)
				throw new Error("Cannot read dashboard snapshot");
			const cursor = Number(snapshot.dataset.cursor);
			return {
				cursor,
				nextRefreshAt: deadline(snapshot),
				apply: ({ animate }) => reconcile(next, { cursor, animate }),
			};
		},
		connection(state) {
			connection = state;
			if (state === "Live") resyncing = false;
			selectSweep();
			if (label && label.textContent !== state) label.textContent = state;
			if (signIn) signIn.hidden = state !== "Session expired";
			if (state === "Live" && last) {
				const time = new Date();
				last.dateTime = time.toISOString();
				last.textContent = `${last.dateTime.slice(11, 19)} UTC`;
			}
		},
	});
	function resyncVisibility() {
		resyncing = true;
		poll.resync();
		selectSweep();
		if (!document.hidden) void poll();
	}
	document.addEventListener("visibilitychange", resyncVisibility);
	window.addEventListener("pageshow", (event) => {
		if (event.persisted) resyncVisibility();
	});
	let pollDelay = 2000;
	async function tick() {
		if (!document.hidden) await poll();
		pollDelay =
			connection === "Reconnecting" || connection === "Session expired"
				? Math.min(8000, pollDelay * 2)
				: 2000;
		setTimeout(tick, pollDelay);
	}
	setTimeout(tick, 2000);
}

// Package only the browser entry point and its shared, dependency-free helpers.
export const DASHBOARD_CLIENT = `(() => {
${createDashboardPoll.toString()}
${classifyProgressSignal.toString()}
${shouldShowActiveSweep.toString()}
${firstActiveRail.toString()}
${decisionUpdate.toString()}
(${initializeDashboard.toString()})();
})();`;
