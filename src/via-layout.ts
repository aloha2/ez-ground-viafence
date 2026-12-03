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
	largestGap: number;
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

function anchorsAlong(path: Path): Array<number> {
	const anchors = [0];
	for (let index = 1; index < path.segments.length; index++) {
		const previous = path.segments[index - 1];
		const next = path.segments[index];
		const ax = previous.end.x - previous.start.x;
		const ay = previous.end.y - previous.start.y;
		const bx = next.end.x - next.start.x;
		const by = next.end.y - next.start.y;
		if (Math.abs(ax * by - ay * bx) > 1e-6 * Math.hypot(ax, ay) * Math.hypot(bx, by) || ax * bx + ay * by < 0) {
			anchors.push(path.offsets[index]);
		}
	}
	anchors.push(path.length);
	return anchors;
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
	const roundingTolerance = 1e-9;
	const placements: Array<ViaPosition> = [];
	const skipped: Array<SkippedVia> = [];
	const { removals, remaining } = partitionGuideVias(path, constraints.vias);

	function blocked(point: Point): string | undefined {
		if (placements.some(other => distance(point, other) + roundingTolerance < minimumNewViaDistance)) {
			return '候选孔间距太小';
		}
		if (remaining.some(via => distance(point, via) + roundingTolerance < radius + via.diameter / 2 + clearance)) {
			return '已有过孔';
		}
		return constraints.obstacles.find(obstacle => distanceToSegment(point, obstacle.start, obstacle.end) < radius + obstacle.radius + clearance - coordinateTolerance)?.reason;
	}

	function place(along: number, alternate: boolean): void {
		const point = pointAlongPath(path, along);
		const reason = blocked(point);
		if (!reason) {
			placements.push({ ...point, along });
			return;
		}
		if (alternate && reason !== '候选孔间距太小') {
			const step = pitch / 8;
			for (const shift of [step, -step, step * 2, -step * 2]) {
				const shifted = along + shift;
				if (!path.closed && (shifted < 0 || shifted > path.length)) {
					continue;
				}
				const alternative = pointAlongPath(path, shifted);
				if (!blocked(alternative)) {
					const position = path.closed ? (shifted % path.length + path.length) % path.length : shifted;
					placements.push({ ...alternative, along: position });
					return;
				}
			}
		}
		skipped.push({ ...point, along, reason });
	}

	const anchors = anchorsAlong(path);
	for (const anchor of path.closed ? anchors.slice(0, -1) : anchors) {
		place(anchor, true);
	}
	for (let index = 1; index < anchors.length; index++) {
		const start = anchors[index - 1];
		const span = anchors[index] - start;
		const divisions = Math.max(1, Math.round(span / pitch));
		for (let part = 1; part < divisions; part++) {
			place(start + span * part / divisions, false);
		}
	}

	placements.sort((a, b) => a.along - b.along);
	skipped.sort((a, b) => a.along - b.along);
	const distances = placements.map(point => point.along);
	const bounds = path.closed && distances.length ? [...distances, distances[0] + path.length] : [0, ...distances, path.length];
	const largestGap = Math.max(...bounds.slice(1).map((end, i) => end - bounds[i]));
	const overhangCount = placements.filter(point => !fitsCopper(path, point, radius)).length;
	return { placements, removals: placements.length ? removals : [], skipped, overhangCount, largestGap };
}
