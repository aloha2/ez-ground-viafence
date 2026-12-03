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
	assert.equal(result.largestGap, 1);
});

test('applies the entered edge clearance to distinct anchors around short chamfers', () => {
	const mil = 0.0254;
	const track = path([[0, 0], [200, 0], [215, 15], [215, 35], [300, 120]].map(([x, y]) => [x * mil, y * mil]));
	const result = planVias(track, { hole: 12 * mil, diameter: 20 * mil, pitch: 100 * mil, clearance: 50 * mil }, { vias: [], obstacles: [] });
	const atChamfer = result.placements.filter(point => point.along >= 200 * mil - 1e-9 && point.along <= 242 * mil);
	assert.equal(atChamfer.length, 1);
	assert.ok(result.skipped.some(point => point.reason === '候选孔间距太小'));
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
	assert.ok(narrow.placements.every(p => narrow.placements.every(q => p === q || Math.hypot(p.x - q.x, p.y - q.y) >= settings.diameter + settings.clearance - 0.0001)));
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
	assert.ok(result.skipped.some(point => point.x === 2 && point.reason === '已有过孔'));
});

test('still checks the full via diameter against nearby copper on a narrow trace', () => {
	const blocked = planVias(path([[0, 0], [2, 0]], 0.4), settings, {
		vias: [{ id: 'old', x: 1, y: 0, diameter: 0.4, hole: 0.2, sameNet: true, replaceable: true }],
		obstacles: [{ start: { x: 0, y: 0.45 }, end: { x: 2, y: 0.45 }, radius: 0.1, reason: '异网导线' }],
	});
	assert.equal(blocked.placements.length, 0);
	assert.equal(blocked.removals.length, 0);
	assert.equal(blocked.overhangCount, 0);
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
