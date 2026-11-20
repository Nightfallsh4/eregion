type Connection = "Live" | "Reconnecting" | "Session expired";
interface PollOptions {
	cursor: number;
	nextRefreshAt: number;
	now(): number;
	path(): string;
	fetch(path: string): Promise<Response>;
	readPage(
		response: Response,
	): Promise<{ cursor: number; nextRefreshAt: number; apply(): void }>;
	connection(state: Connection): void;
}

export function createDashboardPoll(options: PollOptions): () => Promise<void> {
	let { cursor, nextRefreshAt } = options;
	let failures = 0;
	let expired = false;
	let polling = false;
	async function checked(response: Response): Promise<Response> {
		if (response.status === 401) {
			expired = true;
			options.connection("Session expired");
		}
		if (!response.ok) throw new Error("Cannot confirm dashboard update");
		return response;
	}
	return async () => {
		if (polling) return;
		polling = true;
		try {
			const response = await checked(
				await options.fetch(`/api/events?after=${cursor}`),
			);
			const frame = (await response.json()) as {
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
			if (
				frame.events.length ||
				frame.nextCursor !== cursor ||
				frame.gap ||
				failures > 0 ||
				expired ||
				options.now() >= nextRefreshAt
			) {
				const page = await options.readPage(
					await checked(await options.fetch(options.path())),
				);
				if (
					!Number.isSafeInteger(page.cursor) ||
					page.cursor < frame.nextCursor
				)
					throw new Error("Stale dashboard snapshot");
				page.apply();
				cursor = page.cursor;
				nextRefreshAt = page.nextRefreshAt;
			}
			failures = 0;
			expired = false;
			options.connection("Live");
		} catch {
			if (++failures >= 2 && !expired) options.connection("Reconnecting");
		} finally {
			polling = false;
		}
	};
}

export function stateSignal(
	before: string | undefined,
	after: string | undefined,
	decision: boolean,
	reduced = false,
): "changed" | "completed" | "decision" | undefined {
	if (reduced || before === after || !after) return;
	if (decision) return after === "actionable" ? "decision" : undefined;
	if (before && before !== "unknown" && after !== "unknown")
		return after === "completed" ? "completed" : "changed";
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
	const label = document.getElementById("factory-connection-label");
	const last = document.querySelector<HTMLTimeElement>("#factory-confirmed");
	const signIn = document.getElementById("factory-sign-in-again");
	const announcer = document.getElementById("factory-update");
	const motion = matchMedia("(prefers-reduced-motion: reduce)");
	const live = "[data-live-key], [data-live-list]";
	let deferred: Document | undefined;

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

	function reconcile(next: Document) {
		let postponed = false;
		let taskChanges = 0;
		let newDecisions = 0;
		let invalidated = 0;
		const candidates = new Set<string>();
		const previousStates = new Map<string, string>();
		const identity = (element: HTMLElement) =>
			element.dataset.identity ?? element.dataset.liveKey;
		for (const element of root?.querySelectorAll<HTMLElement>(
			"[data-live-key][data-state]",
		) ?? []) {
			const id = identity(element);
			if (id && element.dataset.state)
				previousStates.set(id, element.dataset.state);
		}
		const nextSlots = new Map(slots(next).map((slot) => [key(slot), slot]));
		const freshRows = new Map(
			[
				...next.querySelectorAll<HTMLElement>("[data-live-key][data-state]"),
			].map((row) => [identity(row), row]),
		);

		function changed(element: HTMLElement) {
			const id = identity(element);
			if (!id || candidates.has(id)) return;
			const signal = stateSignal(
				previousStates.get(id),
				element.dataset.state,
				id.startsWith("request-"),
			);
			if (!signal) return;
			candidates.add(id);
			if (signal === "decision") newDecisions++;
			else taskChanges++;
			if (motion.matches) return;
			element.dataset.signal = signal;
			setTimeout(() => {
				delete element.dataset.signal;
			}, 240);
		}
		function copy(fresh: HTMLElement): HTMLElement {
			const node = document.importNode(fresh, true);
			changed(node);
			for (const child of node.querySelectorAll<HTMLElement>(
				"[data-live-key][data-state]",
			))
				changed(child);
			return node;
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
			if (current.isEqualNode(fresh)) return current;
			const nested = slots(current);
			if (nested.length) {
				const incoming = new Map(slots(fresh).map((slot) => [key(slot), slot]));
				for (const slot of nested) {
					const candidate = incoming.get(key(slot));
					if (candidate) patch(slot, candidate);
				}
				for (const part of current.querySelectorAll<HTMLElement>(
					":scope > [data-live-part]",
				)) {
					const replacement = fresh.querySelector<HTMLElement>(
						":scope > [data-live-part]",
					);
					if (replacement && !part.isEqualNode(replacement)) {
						if (protectedNode(part)) postponed = true;
						else part.replaceWith(document.importNode(replacement, true));
					}
				}
				if (fresh.dataset.state !== undefined)
					current.dataset.state = fresh.dataset.state;
				changed(current);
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
			if (current.isEqualNode(fresh)) return current;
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
		const messages = [
			taskChanges
				? `${taskChanges} work status ${taskChanges === 1 ? "change" : "changes"}`
				: "",
			newDecisions
				? `${newDecisions} new ${newDecisions === 1 ? "decision" : "decisions"}`
				: "",
			invalidated ? "a saved draft can no longer be submitted" : "",
		].filter(Boolean);
		if (messages.length && announcer)
			announcer.textContent = `${messages.join("; ")}.`;
	}

	document.addEventListener("focusout", () => {
		queueMicrotask(() => {
			if (deferred) reconcile(deferred);
		});
	});
	function deadline(snapshot: HTMLElement): number {
		return snapshot.dataset.nextExpiry === undefined
			? Infinity
			: performance.now() +
					Math.max(
						0,
						Number(snapshot.dataset.nextExpiry) -
							Number(snapshot.dataset.renderedAt),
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
			return {
				cursor: Number(snapshot.dataset.cursor),
				nextRefreshAt: deadline(snapshot),
				apply: () => reconcile(next),
			};
		},
		connection(state) {
			if (label && label.textContent !== state) label.textContent = state;
			if (signIn) signIn.hidden = state !== "Session expired";
			if (state === "Live" && last) {
				const time = new Date();
				last.dateTime = time.toISOString();
				last.textContent = time.toLocaleTimeString();
			}
		},
	});
	async function tick() {
		await poll();
		setTimeout(tick, 2000);
	}
	setTimeout(tick, 2000);
}

// Package only the browser entry point and its shared, dependency-free helpers.
export const DASHBOARD_CLIENT = `(() => {
${createDashboardPoll.toString()}
${stateSignal.toString()}
${decisionUpdate.toString()}
(${initializeDashboard.toString()})();
})();`;
