import type { Segment } from '../src/path.ts';
import assert from 'node:assert/strict';

// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';
import { orderPath, projectOntoPath, traceGuide } from '../src/path.ts';

function line(x1: number, y1: number, x2: number, y2: number): Segment {
	return { start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, width: 0.8 };
}

test('sorts reversed segments and projects onto the resulting L-shaped path', () => {
	const path = orderPath([line(4, 3, 4, 0), line(4, 0, 0, 0)]);
	assert.deepEqual(path.vertices, [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 3 }]);
	assert.equal(path.length, 7);
	assert.equal(path.closed, false);
	assert.deepEqual(projectOntoPath(path, { x: 4.5, y: 2 }), { point: { x: 4, y: 2 }, distance: 0.5, along: 6 });
});

test('recognizes the seam of a loop and ignores repeated zero-length vertices', () => {
	const path = orderPath([line(1, 1, 0, 1), line(0, 0, 1, 0), line(0, 1, 0, 0), line(1, 0, 1, 1), line(0, 0, 0, 0)]);
	assert.equal(path.closed, true);
	assert.equal(path.length, 4);
	assert.equal(path.vertices.length, 4);
});

test('rejects a branch and a disconnected selection', () => {
	assert.throws(() => orderPath([line(0, 0, 1, 0), line(1, 0, 2, 0), line(1, 0, 1, 1)]), /分叉/);
	assert.throws(() => orderPath([line(0, 0, 1, 0), line(3, 0, 4, 0)]), /不相连/);
});

test('picks a connected guide from one segment, ending at the first fork', () => {
	const lines = [
		{ id: 'a', ...line(0, 0, 2, 0) },
		{ id: 'b', ...line(2.0002, 0, 4, 0) },
		{ id: 'c', ...line(4, 0, 6, 0) },
		{ id: 'd', ...line(4, 0, 4, 2) },
		{ id: 'other', ...line(10, 0, 12, 0) },
	];
	const result = traceGuide(lines, 'b');
	assert.deepEqual(result.ids.toSorted(), ['a', 'b']);
	assert.equal(result.fork, true);
});

test('a single click on a loop follows it without repeating its seam', () => {
	const lines = [line(0, 0, 1, 0), line(1, 0, 1, 1), line(1, 1, 0, 1), line(0, 1, 0, 0)]
		.map((segment, index) => ({ ...segment, id: String(index) }));
	const result = traceGuide(lines, '2');
	assert.deepEqual(result.ids.toSorted(), ['0', '1', '2', '3']);
	assert.equal(result.fork, false);
});
