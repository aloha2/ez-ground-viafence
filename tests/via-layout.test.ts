import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';

import { orderPath } from '../src/path.ts';
import { planVias } from '../src/via-layout.ts';

const settings = { hole: 0.3, diameter: 0.6, pitch: 1, clearance: 0.2 };

function path(points: Array<[number, number]>, width = 0.8) {
	return orderPath(points.slice(1).map(([x, y], i) => ({ start: { x: points[i][0], y: points[i][1] }, end: { x, y }, width })));
}

test('places eight vias along a 4 by 3 mm L and anchors the corner and ends', () => {
	const result = planVias(path([[0, 0], [4, 0], [4, 3]]), settings, { vias: [], obstacles: [] });
	assert.deepEqual(result.placements.map(p => p.along), [0, 1, 2, 3, 4, 5, 6, 7]);
	assert.equal(result.skipped.length, 0);
});

test('keeps a 24.9 mil diagonal from adding a second corner via at a 100 mil pitch', () => {
	const mil = 0.0254;
	const track = path([[0, 0], [200, 0], [217.6, 17.6], [417.6, 17.6]].map(([x, y]) => [x * mil, y * mil]));
	const result = planVias(track, { hole: 8 * mil, diameter: 16 * mil, pitch: 100 * mil, clearance: 6 * mil }, { vias: [], obstacles: [] });
	assert.equal(result.placements.length, 5);
	const gaps = result.placements.slice(1).map((point, index) => Math.hypot(point.x - result.placements[index].x, point.y - result.placements[index].y) / mil);
	assert.ok(gaps.every(gap => gap >= 80 && gap <= 120));
});

test('does not move a safe guide endpoint onto a nearby bend', () => {
	const track = path([[0, 0], [0.1, 0], [1.1, 1]]);
	const result = planVias(track, settings, { vias: [], obstacles: [] });
	assert.deepEqual(result.placements.map(({ x, y }) => [x, y]), [[0, 0], [1.1, 1]]);
});

test('puts the hole center on the bend and redistributes both straight runs', () => {
	const track = path([[0, 0], [2.3, 0], [2.3, 2.7]]);
	const result = planVias(track, settings, { vias: [], obstacles: [] });
	assert.deepEqual(result.placements[2], { x: 2.3, y: 0, along: 2.3 });
	const gaps = result.placements.slice(1).map((p, i) => p.along - result.placements[i].along);
	assert.ok(gaps.every(gap => gap > 0.89 && gap < 1.16));
	const blocked = planVias(track, settings, { vias: [], obstacles: [{
		start: { x: 2.3, y: 0 },
		end: { x: 2.3, y: 0 },
		radius: 0.02,
		reason: '同网焊盘',
	}] });
	assert.ok(blocked.placements.length > 1);
	assert.ok(blocked.placements.every(p => Math.hypot(p.x - 2.3, p.y) >= 0.52 - 1e-9));
});

test('centers a via on the 45-degree bend at a 100 mil pitch', () => {
	const mil = 0.0254;
	const diagonal = 230 * mil / Math.sqrt(2);
	const route = path([[0, 0], [diagonal, diagonal], [diagonal + 270 * mil, diagonal]]);
	const result = planVias(route, { hole: 8 * mil, diameter: 16 * mil, pitch: 100 * mil, clearance: 6 * mil }, { vias: [], obstacles: [] });
	const corner = result.placements[2];
	assert.ok(Math.hypot(corner.x - diagonal, corner.y - diagonal) < 1e-9);
	const gaps = result.placements.slice(1).map((p, i) => Math.hypot(p.x - result.placements[i].x, p.y - result.placements[i].y) / mil);
	assert.deepEqual(gaps.map(gap => Math.round(gap)), [115, 115, 90, 90, 90]);
});

test('pins both open endpoints even when the guide is shorter than the nominal pitch', () => {
	const result = planVias(path([[0, 0], [0.5, 0]]), { ...settings, diameter: 0.4, clearance: 0 }, { vias: [], obstacles: [] });
	assert.deepEqual(result.placements.map(point => point.along), [0, 0.5]);
});

test('pins a free end and moves the pad end just beyond the required clearance', () => {
	const track = path([[0, 0], [2, 2], [5, 2]]);
	const pad = { start: { x: 5, y: 2 }, end: { x: 5, y: 2 }, radius: 0.4, pad: true, reason: '同网焊盘' };
	const nearby = { start: { x: 0, y: -0.45 }, end: { x: 1, y: -0.45 }, radius: 0.1, reason: '异网导线' };
	const plan = planVias(track, settings, { obstacles: [nearby, pad], vias: [] });
	assert.deepEqual(plan.placements[0], { x: 0, y: 0, along: 0 });
	const last = plan.placements.at(-1)!;
	assert.ok(last.x <= 4.100001 && last.x > 4.0997);
	assert.equal(last.y, 2);
});

test('snaps both pad-end holes to nearby bends using 70 mil pitch and 6 mil clearance', () => {
	const mil = 0.0254;
	const track = path([[0, 0], [30 * mil, 0], [100 * mil, 70 * mil], [130 * mil, 70 * mil]]);
	const ends = [track.vertices[0], track.vertices.at(-1)!];
	const obstacles = ends.map(point => ({ start: point, end: point, radius: 10 * mil, pad: true, reason: '同网焊盘' }));
	const via = { hole: 8 * mil, diameter: 16 * mil, pitch: 70 * mil, clearance: 6 * mil };
	const plan = planVias(track, via, { vias: [], obstacles });
	assert.ok(plan.placements.length >= 2);
	for (const [index, vertex] of [[0, 1], [-1, 2]]) {
		const hole = plan.placements.at(index)!;
		assert.ok(Math.hypot(hole.x - track.vertices[vertex].x, hole.y - track.vertices[vertex].y) < 1e-9);
	}
	for (const hole of plan.placements) {
		assert.ok(ends.every(end => Math.hypot(hole.x - end.x, hole.y - end.y) >= 24 * mil - 1e-9));
	}
	assert.equal(plan.skipped.length, 0);
});

test('avoids placing two end holes in a short opening between pads', () => {
	const track = path([[0, 0], [2.2, 0]]);
	const obstacles = track.vertices.map(point => ({ start: point, end: point, radius: 0.5, pad: true, reason: '同网焊盘' }));
	const plan = planVias(track, settings, { vias: [], obstacles });
	assert.equal(plan.placements.length, 1);
	assert.ok(plan.placements[0].x >= 1 && plan.placements[0].x <= 1.2);
	const covered = planVias(track, settings, { vias: [], obstacles: obstacles.map(o => ({ ...o, radius: 2 })) });
	assert.equal(covered.placements.length, 0);
});

test('redistributes the holes next to a blocked position when shifting one hole alone would crowd its neighbor', () => {
	const track = path([[0, 0], [4, 0]]);
	const pad = { start: { x: 2, y: 0 }, end: { x: 2, y: 0 }, radius: 0.06, reason: '同网焊盘' };
	const result = planVias(track, { ...settings, diameter: 0.4, clearance: 0.1 }, { vias: [], obstacles: [pad] });
	assert.equal(result.placements.length, 5);
	assert.ok(result.placements.every(point => Math.abs(point.x - 2) >= 0.36 - 1e-9));
	const gaps = result.placements.slice(1).map((point, index) => point.along - result.placements[index].along);
	assert.ok(gaps.every(gap => gap >= 0.7 - 1e-9));
});

test('applies the entered edge clearance around short chamfers', () => {
	const mil = 0.0254;
	const track = path([[0, 0], [200, 0], [215, 15], [215, 35], [300, 120]].map(([x, y]) => [x * mil, y * mil]));
	const result = planVias(track, { hole: 12 * mil, diameter: 20 * mil, pitch: 100 * mil, clearance: 50 * mil }, { vias: [], obstacles: [] });
	const atChamfer = result.placements.filter(point => point.along >= 200 * mil - 1e-9 && point.along <= 242 * mil);
	assert.ok(atChamfer.length <= 1);
	assert.equal(result.placements.length, 5);
	for (const p of result.placements) {
		assert.ok(result.placements.every(other => p === other || Math.hypot(p.x - other.x, p.y - other.y) >= 70 * mil - 1e-9));
	}
});

test('uses the closing seam once and compares close U-shaped legs in two dimensions', () => {
	const loop = planVias(path([[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]), settings, { vias: [], obstacles: [] });
	assert.equal(loop.placements.length, 8);
	assert.equal(loop.placements.filter(p => p.x === 0 && p.y === 0).length, 1);
	const narrow = planVias(path([[0, 0], [3, 0], [3, 0.5], [0, 0.5]]), settings, { vias: [], obstacles: [] });
	assert.ok(narrow.skipped.length > 0);
	assert.ok(narrow.placements.every(p => narrow.placements.every(q => p === q || (p === narrow.placements[0] && q === narrow.placements.at(-1)) || (q === narrow.placements[0] && p === narrow.placements.at(-1)) || Math.hypot(p.x - q.x, p.y - q.y) >= settings.diameter + settings.clearance - 0.0001)));
});

test('replaces every eligible on-path via regardless of size and leaves out-of-scope vias as obstacles', () => {
	const result = planVias(path([[0, 0], [4, 0]]), settings, {
		vias: [
			{ id: 'old-small', x: 1, y: 0, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true },
			{ id: 'old-large', x: 1.5, y: 0, diameter: 1, hole: 0.5, sameNet: true, replaceable: true },
			{ id: 'off-path', x: 2, y: 0.2, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true },
			{ id: 'protected', x: 3, y: 0, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: false },
			{ id: 'foreign', x: 4, y: 0, diameter: 0.6, hole: 0.3, sameNet: false, replaceable: false },
		],
		obstacles: [],
	});
	assert.deepEqual(result.removals.map(p => p.id), ['old-small', 'old-large']);
	assert.deepEqual(result.placements.map(p => p.along), [0, 1]);
	assert.ok(result.skipped.some(p => p.reason === '已有过孔'));
});

test('centers wider vias on a narrow trace and only warns about the overhang', () => {
	const tooWide = planVias(path([[0, 0], [2, 0]], 0.4), settings, {
		vias: [{ id: 'keep', x: 1, y: 0, diameter: 0.4, hole: 0.2, sameNet: true, replaceable: true }],
		obstacles: [],
	});
	assert.deepEqual(tooWide.placements.map(p => [p.x, p.y]), [[0, 0], [1, 0], [2, 0]]);
	assert.deepEqual(tooWide.removals.map(p => p.id), ['keep']);
	assert.equal(tooWide.overhangCount, 3);
	assert.equal(tooWide.skipped.length, 0);
});

test('honors edge clearance against a retained same-net via off the guide', () => {
	const track = path([[0, 0], [4, 0]]);
	const vias = [{ id: 'off-guide', x: 2, y: 0.7, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true }];
	const constraints = { vias, obstacles: [] };
	assert.ok(planVias(track, { ...settings, clearance: 0 }, constraints).placements.some(point => point.x === 2));
	const result = planVias(track, settings, constraints);
	assert.equal(result.removals.length, 0);
	assert.equal(result.placements.length, 5);
	assert.ok(result.placements.every(point => Math.hypot(point.x - vias[0].x, point.y - vias[0].y) >= 0.8 - 1e-9));
});

test('still checks the full via diameter against nearby copper on a narrow trace', () => {
	const blocked = planVias(path([[0, 0], [2, 0]], 0.4), settings, {
		vias: [{ id: 'old', x: 1, y: 0, diameter: 0.4, hole: 0.2, sameNet: true, replaceable: true }],
		obstacles: [{ start: { x: 0, y: 0.45 }, end: { x: 2, y: 0.45 }, radius: 0.1, reason: '异网导线' }],
	});
	assert.deepEqual(blocked.placements.map(p => p.along), [0, 2]);
	assert.equal(blocked.removals.length, 1);
	assert.equal(blocked.overhangCount, 2);
	assert.ok(blocked.skipped.every(p => p.reason === '异网导线'));
});

test('changing the nominal pitch from 100 to 300 mil replaces thirteen old vias with five new ones', () => {
	const track = path([[0, 0], [30.48, 0]]);
	const first = planVias(track, { ...settings, pitch: 2.54 }, { vias: [], obstacles: [] });
	const vias = first.placements.map(({ x, y }, index) => ({
		id: String(index),
		x,
		y,
		diameter: 0.6,
		hole: 0.3,
		sameNet: true,
		replaceable: true,
	}));
	const replacement = planVias(track, { ...settings, pitch: 7.62 }, { vias, obstacles: [] });
	assert.equal(replacement.removals.length, 13);
	assert.equal(replacement.placements.length, 5);
});

test('validated dimensions reject a hole with no annular ring', () => {
	assert.throws(() => planVias(path([[0, 0], [1, 0]]), { ...settings, hole: 0.65 }, { vias: [], obstacles: [] }), /内径/);
});
