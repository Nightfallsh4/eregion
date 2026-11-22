export const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ranges = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 7],
] as const;

function field(source: string, min: number, max: number) {
	const values = new Set<number>();
	for (const item of source.split(",")) {
		const match =
			/^(\*|([0-9]{1,2})(?:-([0-9]{1,2}))?)(?:\/([0-9]{1,2}))?$/.exec(item);
		if (!match) throw new Error("Invalid numeric cron field");
		const [, term, start, end, stride] = match;
		const a = term === "*" ? min : Number(start);
		const b = term === "*" ? max : end ? Number(end) : stride ? max : a;
		const step = stride ? Number(stride) : 1;
		if (a < min || b > max || a > b || step < 1 || step > max - min + 1)
			throw new Error("Cron value or step is out of range");
		for (let n = a; n <= b; n += step) values.add(max === 7 && n === 7 ? 0 : n);
	}
	return { wildcard: source.startsWith("*"), values };
}

export function parseCron(source: string) {
	if (typeof source !== "string" || source.length > 128)
		throw new Error("Cron requires five numeric UTC fields");
	const parts = source.trim().split(/[ \t]+/);
	if (parts.length !== 5)
		throw new Error("Cron requires five numeric UTC fields");
	const [minute, hour, dom, month, dow] = ranges.map(([min, max], i) =>
		field(parts[i], min, max),
	);
	const dayMatches = (date: Date) => {
		const d = dom.values.has(date.getUTCDate()),
			w = dow.values.has(date.getUTCDay());
		return (
			month.values.has(date.getUTCMonth() + 1) &&
			(dom.wildcard || dow.wildcard ? d && w : d || w)
		);
	};
	const hours = [...hour.values].sort((a, b) => a - b),
		minutes = [...minute.values].sort((a, b) => a - b);
	function search(at: number, direction: 1 | -1): number | undefined {
		if (!Number.isFinite(at)) return undefined;
		const hs = direction === 1 ? hours : [...hours].reverse();
		const ms = direction === 1 ? minutes : [...minutes].reverse();
		let day = Math.floor(at / DAY) * DAY;
		// Eight years also covers the leap-day gap across a non-leap century.
		for (let i = 0; i <= 8 * 366; i++, day += direction * DAY) {
			if (!dayMatches(new Date(day))) continue;
			for (const h of hs)
				for (const m of ms) {
					const candidate = day + (h * 60 + m) * MINUTE;
					if ((candidate - at) * direction > 0) return candidate;
				}
		}
	}
	return {
		matches: (date: Date) =>
			dayMatches(date) &&
			hour.values.has(date.getUTCHours()) &&
			minute.values.has(date.getUTCMinutes()),
		next: (after: number) => search(after, 1),
		previous: (before: number) => search(before, -1),
	};
}
