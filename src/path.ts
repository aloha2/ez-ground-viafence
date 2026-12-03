export interface Point {
	x: number;
	y: number;
}

export interface Segment {
	start: Point;
	end: Point;
	width: number;
}

export interface Path {
	vertices: Array<Point>;
	segments: Array<Segment>;
	offsets: Array<number>;
	length: number;
	closed: boolean;
}

export const coordinateTolerance = 0.000254;

export function distance(a: Point, b: Point): number {
	return Math.hypot(a.x - b.x, a.y - b.y);
}

function comparePoints(a: Point, b: Point): number {
	return a.x - b.x || a.y - b.y;
}

interface GuideSegment extends Segment {
	id: string;
}

export function traceGuide(segments: Array<GuideSegment>, pickedId: string): { ids: Array<string>; fork: boolean } {
	const ends = new Map<string, Array<{ point: Point; other: Point; id: string }>>();
	const cell = (value: number) => Math.floor(value / coordinateTolerance);
	for (const { start, end, id } of segments) {
		if (distance(start, end) <= coordinateTolerance) {
			continue;
		}
		for (const [point, other] of [[start, end], [end, start]]) {
			const key = `${cell(point.x)}:${cell(point.y)}`;
			const entries = ends.get(key) ?? [];
			entries.push({ point, other, id });
			ends.set(key, entries);
		}
	}
	const picked = segments.find(segment => segment.id === pickedId);
	if (!picked || distance(picked.start, picked.end) <= coordinateTolerance) {
		throw new Error('请选择一条有长度的铜线。');
	}
	const ids = new Set([pickedId]);
	let fork = false;
	for (const endpoint of [picked.start, picked.end]) {
		let point = endpoint;
		let previous = pickedId;
		while (true) {
			const nearby = [];
			for (const x of [-1, 0, 1]) {
				for (const y of [-1, 0, 1]) {
					nearby.push(...(ends.get(`${cell(point.x) + x}:${cell(point.y) + y}`) ?? []));
				}
			}
			const next = nearby.filter(end => end.id !== previous && distance(end.point, point) <= coordinateTolerance);
			if (next.length !== 1 || ids.has(next[0].id)) {
				fork ||= next.length > 1;
				break;
			}
			ids.add(next[0].id);
			previous = next[0].id;
			point = next[0].other;
		}
	}
	return { ids: [...ids], fork };
}

interface Edge {
	a: number;
	b: number;
	width: number;
}

export function orderPath(segments: Array<Segment>): Path {
	const points: Array<Point> = [];
	const edges = new Map<string, Edge>();
	const sorted = [...segments].sort((x, y) => comparePoints(x.start, y.start) || comparePoints(x.end, y.end));
	for (const segment of sorted) {
		if (![segment.start.x, segment.start.y, segment.end.x, segment.end.y, segment.width].every(Number.isFinite) || segment.width <= 0) {
			throw new Error('所选铜线包含无效坐标或线宽。');
		}
		if (distance(segment.start, segment.end) <= coordinateTolerance) {
			continue;
		}
		const [a, b] = [segment.start, segment.end].map((point) => {
			const index = points.findIndex(saved => distance(saved, point) <= coordinateTolerance);
			return index === -1 ? points.push(point) - 1 : index;
		}).sort((x, y) => x - y);
		if (a === b) {
			continue;
		}
		const key = `${a}:${b}`;
		edges.set(key, { a, b, width: Math.max(segment.width, edges.get(key)?.width ?? 0) });
	}
	if (!edges.size) {
		throw new Error('请选择一条有长度的铜线。');
	}

	const links = points.map(() => new Map<number, number>());
	for (const { a, b, width } of edges.values()) {
		links[a].set(b, width);
		links[b].set(a, width);
	}
	if (links.some(link => link.size > 2)) {
		throw new Error('所选铜线有分叉，请只选择要布孔的一条连续路径。');
	}
	const active = points.map((_, index) => index).filter(index => links[index].size);
	const ends = active.filter(index => links[index].size === 1);
	if (ends.length !== 0 && ends.length !== 2) {
		throw new Error('选区中的线段不相连，请补选中间线段。');
	}

	const closed = !ends.length;
	const start = [...(closed ? active : ends)].sort((a, b) => comparePoints(points[a], points[b]))[0];
	const vertices = [points[start]];
	const ordered: Array<Segment> = [];
	const offsets = [0];
	let previous = -1;
	let current = start;
	let length = 0;
	while (ordered.length < edges.size) {
		const next = [...links[current].keys()].filter(index => index !== previous).sort((a, b) => comparePoints(points[a], points[b]))[0];
		if (next === undefined) {
			break;
		}
		ordered.push({ start: points[current], end: points[next], width: links[current].get(next)! });
		length += distance(points[current], points[next]);
		offsets.push(length);
		if (next === start) {
			break;
		}
		vertices.push(points[next]);
		previous = current;
		current = next;
	}
	if (ordered.length !== edges.size) {
		throw new Error('选区包含多条独立路径，请只选择一条。');
	}
	return { vertices, segments: ordered, offsets, length, closed };
}

function segmentRatio(point: Point, start: Point, end: Point): number {
	const dx = end.x - start.x;
	const dy = end.y - start.y;
	const lengthSquared = dx * dx + dy * dy;
	return lengthSquared === 0 ? 0 : Math.min(1, Math.max(0, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
}

function interpolate(start: Point, end: Point, fraction: number): Point {
	return { x: start.x + (end.x - start.x) * fraction, y: start.y + (end.y - start.y) * fraction };
}

export function distanceToSegment(point: Point, start: Point, end: Point): number {
	return distance(point, interpolate(start, end, segmentRatio(point, start, end)));
}

export function coversSegment(segment: Segment, pieces: Array<Segment>): boolean {
	const { start, end } = segment;
	const length = distance(start, end);
	if (length <= coordinateTolerance) {
		return true;
	}
	const dx = (end.x - start.x) / length;
	const dy = (end.y - start.y) / length;
	const across = (point: Point) => (point.y - start.y) * dx - (point.x - start.x) * dy;
	const along = (point: Point) => (point.x - start.x) * dx + (point.y - start.y) * dy;
	const intervals = pieces
		.filter(piece => Math.abs(across(piece.start)) <= coordinateTolerance && Math.abs(across(piece.end)) <= coordinateTolerance)
		.map((piece) => {
			const a = along(piece.start);
			const b = along(piece.end);
			return { start: Math.min(a, b), end: Math.max(a, b) };
		})
		.sort((a, b) => a.start - b.start);
	let covered = 0;
	for (const interval of intervals) {
		if (interval.start > covered + coordinateTolerance) {
			return false;
		}
		covered = Math.max(covered, interval.end);
		if (covered >= length - coordinateTolerance) {
			return true;
		}
	}
	return false;
}

export function projectOntoPath(path: Path, point: Point): { point: Point; distance: number; along: number } {
	let best = { point: path.segments[0].start, distance: Infinity, along: 0 };
	for (const [index, segment] of path.segments.entries()) {
		const fraction = segmentRatio(point, segment.start, segment.end);
		const projected = interpolate(segment.start, segment.end, fraction);
		const separation = distance(point, projected);
		if (separation < best.distance) {
			best = { point: projected, distance: separation, along: path.offsets[index] + distance(segment.start, segment.end) * fraction };
		}
	}
	return best;
}

export function pointAlongPath(path: Path, along: number): Point {
	const position = path.closed ? (along % path.length + path.length) % path.length : Math.min(path.length, Math.max(0, along));
	let low = 0;
	let high = path.segments.length - 1;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (path.offsets[mid + 1] < position) {
			low = mid + 1;
		}
		else {
			high = mid;
		}
	}
	const { start, end } = path.segments[low];
	return interpolate(start, end, (position - path.offsets[low]) / (path.offsets[low + 1] - path.offsets[low]));
}
