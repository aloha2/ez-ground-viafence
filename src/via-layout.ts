import type { Path, Point } from './path.ts';
import { coordinateTolerance, distance, distanceToSegment, pointAlongPath, projectOntoPath } from './path.ts';

export interface ViaSettings {
	hole: number;
	diameter: number;
	pitch: number;
	clearance: number;
	width?: number;
	layer?: number;
}

export interface ExistingVia extends Point {
	id: string;
	diameter: number;
	hole: number;
	sameNet: boolean;
	replaceable: boolean;
}

export interface Obstacle {
	pad?: boolean;
	start: Point;
	end: Point;
	radius: number;
	reason: string;
}

export interface LayoutConstraints {
	vias: Array<ExistingVia>;
	obstacles: Array<Obstacle>;
}

export interface ViaPosition extends Point {
	along: number;
}

export interface SkippedVia extends ViaPosition {
	reason: string;
}

export interface ViaPlan {
	placements: Array<ViaPosition>;
	removals: Array<ExistingVia & ViaPosition>;
	skipped: Array<SkippedVia>;
	overhangCount: number;
}

export function validateSettings(settings: ViaSettings): void {
	const { hole, diameter, pitch, clearance, width } = settings;
	if (![hole, diameter, pitch, clearance].every(Number.isFinite)) {
		throw new Error('请输入有效的毫米数值。');
	}
	if (hole <= 0 || diameter <= hole) {
		throw new Error('过孔内径须大于 0，过孔外径须大于过孔内径。');
	}
	if (pitch <= 0 || clearance < 0) {
		throw new Error('孔中心距须大于 0，过孔避让间距须大于或等于 0。');
	}
	if (width !== undefined && (!Number.isFinite(width) || width <= 0)) {
		throw new Error('导线宽度须大于 0。');
	}
}

function fitsCopper(path: Path, point: Point, radius: number): boolean {
	return path.segments.some(segment => distanceToSegment(point, segment.start, segment.end) + radius <= segment.width / 2 + 1e-9);
}

function cornersAlong(path: Path): Array<number> {
	const corners = [];
	for (let index = 1; index < path.segments.length; index++) {
		const previous = path.segments[index - 1];
		const next = path.segments[index];
		const ax = previous.end.x - previous.start.x;
		const ay = previous.end.y - previous.start.y;
		const bx = next.end.x - next.start.x;
		const by = next.end.y - next.start.y;
		if (Math.abs(ax * by - ay * bx) > 1e-6 * Math.hypot(ax, ay) * Math.hypot(bx, by) || ax * bx + ay * by < 0) {
			corners.push(path.offsets[index]);
		}
	}
	return corners;
}

export function partitionGuideVias(path: Path, vias: Array<ExistingVia>) {
	const removals: ViaPlan['removals'] = [];
	const remaining: Array<ExistingVia> = [];
	for (const via of vias) {
		if (!via.sameNet || !via.replaceable) {
			remaining.push(via);
			continue;
		}
		const projected = projectOntoPath(path, via);
		if (projected.distance <= coordinateTolerance) {
			removals.push({ ...via, along: path.closed ? projected.along % path.length : projected.along });
		}
		else {
			remaining.push(via);
		}
	}
	removals.sort((a, b) => a.along - b.along || a.id.localeCompare(b.id));
	return { removals, remaining };
}

export function planVias(path: Path, settings: ViaSettings, constraints: LayoutConstraints): ViaPlan {
	validateSettings(settings);
	if (path.length / settings.pitch > 10000) {
		throw new Error('这条路径的候选孔位过多，请增大孔中心距或分段预览。');
	}
	const { diameter, pitch, clearance } = settings;
	const radius = diameter / 2;
	const minimumNewViaDistance = diameter + clearance;
	const targetPitch = Math.max(pitch, minimumNewViaDistance);
	const minimumAdjacentDistance = Math.max(pitch * 0.7, minimumNewViaDistance);
	const roundingTolerance = 1e-9;
	const minimumDistanceSquared = Math.max(0, minimumNewViaDistance - roundingTolerance) ** 2;
	const { removals, remaining } = partitionGuideVias(path, constraints.vias);
	const corners = cornersAlong(path);
	const barriers = [
		...remaining.map(via => ({ start: via, end: via, radius: via.diameter / 2, reason: '已有过孔', pad: false })),
		...constraints.obstacles,
	];

	function intersects(point: Point, obstacle: Obstacle, margin: number): boolean {
		return distanceToSegment(point, obstacle.start, obstacle.end) + roundingTolerance < radius + obstacle.radius + margin;
	}

	// Each expanded obstacle is convex. On one straight segment its blocked part
	// is a single interval, so advance to its exit before checking the others.
	function padEnd(along: number, direction: number) {
		const end = { ...(direction > 0 ? path.segments[0].start : path.segments[path.segments.length - 1].end), along };
		if (path.closed || !barriers.some(obstacle => obstacle.pad && intersects(end, obstacle, 0))) {
			return { nearest: end, preferred: end };
		}
		const offsets = direction > 0 ? path.offsets.slice(1) : path.offsets.slice(0, -1).reverse();
		let cursor = end;
		for (const limit of offsets) {
			const tip = position(limit);
			let obstacle = barriers.find(item => intersects(cursor, item, clearance));
			while (obstacle && !intersects(tip, obstacle, clearance)) {
				let inside = cursor.along;
				let outside = limit;
				while (Math.abs(outside - inside) > coordinateTolerance) {
					const mid = (inside + outside) / 2;
					if (intersects(position(mid), obstacle, clearance))
						inside = mid;
					else outside = mid;
				}
				cursor = position(outside);
				obstacle = barriers.find(item => intersects(cursor, item, clearance));
			}
			if (!obstacle) {
				const ordered = direction > 0 ? corners : [...corners].reverse();
				const turn = ordered.find((at) => {
					const delta = direction * (at - cursor.along);
					return delta >= -coordinateTolerance && delta <= targetPitch / 2 && !staticBlock(position(at));
				});
				return { nearest: cursor, preferred: turn === undefined ? cursor : position(turn) };
			}
			cursor = tip;
		}
		return { nearest: end, preferred: end };
	}

	const start = padEnd(0, 1);
	const finish = path.closed ? { nearest: position(path.length), preferred: position(path.length) } : padEnd(path.length, -1);
	let first = start.preferred;
	let last = finish.preferred;
	const shifted = start.nearest.along > 0 || finish.nearest.along < path.length;
	if (shifted && (first.along > last.along || distance(first, last) < minimumAdjacentDistance)) {
		first = start.nearest;
		last = finish.nearest;
	}
	const span = Math.max(0, last.along - first.along);
	const intervals = Math.max(1, Math.min(Math.round(span / targetPitch), Math.floor((span + roundingTolerance) / minimumAdjacentDistance)));
	const nominalStep = span / intervals;
	const nominalPositions = Array.from({ length: intervals + Number(!path.closed) }, (_, index) => first.along + index * nominalStep);
	const slots: Array<ViaPosition | undefined> = nominalPositions.map(() => undefined);
	const anchors = new Set<number>();
	const travel = Math.min(nominalStep * 0.4, targetPitch * 0.4);
	const isOpenEndpoint = (index: number) => !path.closed && (index === 0 || index === slots.length - 1);

	function staticBlock(point: Point, margin = clearance): string | undefined {
		return barriers.find(obstacle => intersects(point, obstacle, margin))?.reason;
	}

	function neighborIndex(index: number, direction: number): number | undefined {
		for (let offset = 1; offset < slots.length; offset++) {
			const next = index + direction * offset;
			if (!path.closed && (next < 0 || next >= slots.length)) {
				return undefined;
			}
			const wrapped = (next + slots.length) % slots.length;
			if (slots[wrapped]) {
				return wrapped;
			}
		}
		return undefined;
	}

	function neighbors(index: number): Array<ViaPosition> {
		const indices = new Set([neighborIndex(index, -1), neighborIndex(index, 1)]);
		return [...indices].flatMap(i => i === undefined ? [] : [slots[i]!]);
	}

	function blocked(index: number, point: Point, adjacent?: Array<ViaPosition>): string | undefined {
		const fixed = staticBlock(point);
		if (fixed) {
			return fixed;
		}
		if ((adjacent ?? neighbors(index)).some(other => distance(point, other) + roundingTolerance < minimumAdjacentDistance)
			|| slots.some((other, slot) => slot !== index && other && (point.x - other.x) ** 2 + (point.y - other.y) ** 2 < minimumDistanceSquared)) {
			return '候选孔间距太小';
		}
		return undefined;
	}

	function position(along: number): ViaPosition {
		return { ...pointAlongPath(path, along), along };
	}

	function spacingError(index: number, point: Point): number {
		return Math.max(0, ...neighbors(index).map(other => Math.abs(distance(point, other) - targetPitch)));
	}

	function alternatives(index: number): Array<ViaPosition> {
		const nominal = nominalPositions[index];
		return [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8, -8]
			.map(step => nominal + step * travel / 8)
			.filter(along => path.closed || (along >= first.along && along <= last.along))
			.map(position)
			.filter(point => !staticBlock(point));
	}

	function bestPosition(index: number, candidates: Array<ViaPosition>): ViaPosition | undefined {
		const adjacent = neighbors(index);
		return candidates.filter(point => !blocked(index, point, adjacent))
			.sort((a, b) => spacingError(index, a) - spacingError(index, b)
				|| Math.abs(a.along - nominalPositions[index]) - Math.abs(b.along - nominalPositions[index]))[0];
	}

	function fillGap(index: number) {
		const candidates = alternatives(index);
		const direct = bestPosition(index, candidates);
		if (direct) {
			slots[index] = direct;
			return;
		}
		// A pad can push a point toward its neighbor. Shift that pair together when both positions fit.
		for (const nearby of new Set([neighborIndex(index, -1), neighborIndex(index, 1)])) {
			if (nearby === undefined || anchors.has(nearby) || !candidates.length) {
				continue;
			}
			const previous = slots[nearby]!;
			const moves = alternatives(nearby).sort((a, b) => Math.abs(a.along - previous.along) - Math.abs(b.along - previous.along));
			for (const moved of moves) {
				if (blocked(nearby, moved)) {
					continue;
				}
				slots[nearby] = moved;
				const fit = bestPosition(index, candidates);
				if (fit) {
					slots[index] = fit;
					return;
				}
				slots[nearby] = previous;
			}
		}
	}

	function balanceNeighbors(index: number) {
		for (const nearby of new Set([neighborIndex(index, -1), neighborIndex(index, 1)])) {
			if (nearby === undefined || anchors.has(nearby)) {
				continue;
			}
			const existing = slots[nearby]!;
			const balanced = bestPosition(nearby, alternatives(nearby));
			if (balanced && spacingError(nearby, balanced) + roundingTolerance < spacingError(nearby, existing)) {
				slots[nearby] = balanced;
			}
		}
	}

	// Anchor compatible turns before filling the straight runs on either side.
	// Represent the closed seam at both ends of the distance scale, but place it once.
	const ends = path.closed ? [0] : first.along > 0 && last.along === path.length ? [intervals, 0] : [0, intervals];
	for (const index of ends) {
		const point = index === 0 ? first : last;
		const exactEnd = isOpenEndpoint(index) && (index === 0 ? point.along === 0 : point.along === path.length);
		if (exactEnd ? !staticBlock(point, 0) : !blocked(index, point)) {
			slots[index] = point;
			anchors.add(index);
		}
	}
	const turns = corners.map(along => ({ along, index: Math.round((along - first.along) / nominalStep) })).filter(({ index }) => index > 0 && index < intervals).sort((a, b) => Math.abs(a.along - nominalPositions[a.index]) - Math.abs(b.along - nominalPositions[b.index]) || a.along - b.along);
	for (const { along, index } of turns) {
		if (anchors.has(index)) {
			continue;
		}
		const point = position(along);
		if (blocked(index, point)) {
			continue;
		}
		// Leave enough path length for the intervening holes before fixing this turn.
		const fits = [-1, 1].every((direction) => {
			const neighbor = neighborIndex(index, direction);
			if (neighbor === undefined) {
				return true;
			}
			const wraps = direction < 0 ? neighbor > index : neighbor < index;
			const count = wraps ? intervals - Math.abs(neighbor - index) : Math.abs(neighbor - index);
			const delta = Math.abs(slots[neighbor]!.along - along);
			return (wraps ? path.length - delta : delta) + roundingTolerance >= minimumAdjacentDistance * count;
		});
		if (fits) {
			slots[index] = point;
			anchors.add(index);
		}
	}
	const boundaries = [...new Set([0, ...anchors, intervals])].sort((a, b) => a - b);
	for (let i = 1; i < boundaries.length; i++) {
		const left = boundaries[i - 1];
		const right = boundaries[i];
		const start = slots[left]?.along ?? nominalPositions[left];
		const end = right === intervals ? last.along : slots[right]!.along;
		for (let j = left + 1; j < right; j++) {
			nominalPositions[j] = start + (end - start) * (j - left) / (right - left);
		}
	}
	for (const [index, along] of nominalPositions.entries()) {
		if (!slots[index] && !isOpenEndpoint(index)) {
			const point = position(along);
			if (!blocked(index, point)) {
				slots[index] = point;
			}
		}
	}
	for (const [index, point] of slots.entries()) {
		if (!point && !isOpenEndpoint(index)) {
			fillGap(index);
			const recovered = slots[index];
			if (recovered) {
				balanceNeighbors(index);
			}
		}
	}

	const normalize = (along: number) => path.closed ? (along % path.length + path.length) % path.length : along;
	const placements = slots.flatMap(point => point ? [{ ...point, along: normalize(point.along) }] : []);
	const skipped = nominalPositions.flatMap((along, index) => {
		if (slots[index]) {
			return [];
		}
		const point = position(along);
		return [{ ...point, reason: blocked(index, point) ?? '候选孔间距太小' }];
	});
	placements.sort((a, b) => a.along - b.along);
	const overhangCount = placements.filter(point => !fitsCopper(path, point, radius)).length;
	return { placements, removals: placements.length ? removals : [], skipped, overhangCount };
}
