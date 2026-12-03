import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';

import { createViaSession } from '../src/commands.ts';
import { orderPath } from '../src/path.ts';

const settings = { hole: 0.3, diameter: 0.6, pitch: 1, clearance: 0.2 };

function fixture() {
	const path = orderPath([{ start: { x: 0, y: 0 }, end: { x: 1, y: 0 }, width: 0.8 }]);
	const calls: Array<string> = [];
	const host = {
		read: async () => ({ boardId: 'pcb', net: 'GND', layer: 1, path, lineIds: ['line'], constraints: { vias: [], obstacles: [] }, source: 'selection-1' }),
		begin: async () => {
			calls.push('begin');
			return 'groupId';
		},
		changeTrace: async (_id: string, ids: Array<string>, { width, layer }: { width?: number; layer?: number }) => {
			if (width !== undefined) {
				calls.push(`width ${ids.join(',')} ${width}`);
			}
			if (layer !== undefined) {
				calls.push(`layer ${ids.join(',')} ${layer}`);
			}
		},
		remove: async (_id: string, ids: Array<string>) => {
			calls.push(`remove ${ids.join(',')}`);
		},
		create: async () => {
			calls.push('via');
			return `via-${calls.length}`;
		},
		commit: async () => {
			calls.push('commit');
			return true;
		},
		rollback: async () => {
			calls.push('rollback');
			return true;
		},
	};
	return { host, calls, path };
}

test('stale preview refreshes without opening a write group', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	const session = createViaSession(host);
	const preview = await session.preview(settings);
	host.read = async () => ({ ...await read(), source: 'selection-2' });
	const result = await session.apply(preview.token);
	assert.equal(result.status, 'stale');
	assert.deepEqual(calls, []);
});

test('second via failure rolls back, and an apply in flight cannot be duplicated', async () => {
	const { host, calls } = fixture();
	const create = host.create;
	host.create = async () => {
		if (calls.filter(call => call === 'via').length === 1) {
			throw new Error('write failed');
		}
		return create();
	};
	const session = createViaSession(host);
	const preview = await session.preview(settings);
	const firstApply = session.apply(preview.token);
	await assert.rejects(session.apply(preview.token), /正在应用/);
	await assert.rejects(firstApply, /write failed/);
	assert.deepEqual(calls, ['begin', 'via', 'rollback']);
});

test('a successfully applied token is single use', async () => {
	const { host, calls } = fixture();
	const session = createViaSession(host);
	const preview = await session.preview(settings);
	assert.equal((await session.apply(preview.token)).status, 'applied');
	assert.deepEqual(await session.apply(preview.token), { status: 'refresh' });
	assert.deepEqual(calls, ['begin', 'via', 'via', 'commit']);
});

test('a late preview of the deleted guide cannot displace the replacement preview', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	let finishOldRead: (() => void) | undefined;
	host.read = () => new Promise((resolve) => {
		finishOldRead = () => void read().then(resolve);
	});
	const session = createViaSession(host);
	const obsolete = session.preview(settings);
	session.invalidate();
	host.read = read;
	const latest = await session.preview(settings);
	finishOldRead?.();
	const oldPreview = await obsolete;
	assert.deepEqual(await session.apply(oldPreview.token), { status: 'refresh' });
	assert.equal((await session.apply(latest.token)).status, 'applied');
	assert.deepEqual(calls, ['begin', 'via', 'via', 'commit']);
});

test('applies selected width and removes old vias before adding the new set in one group', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	host.read = async () => ({
		...await read(),
		constraints: { vias: [{ id: 'old', x: 0.5, y: 0, diameter: 0.5, hole: 0.25, sameNet: true, replaceable: true }], obstacles: [] },
	});
	const session = createViaSession(host);
	const preview = await session.preview({ ...settings, width: 1 });
	assert.equal(preview.path.segments[0].width, 1);
	assert.deepEqual(preview.plan.removals.map(via => via.id), ['old']);
	assert.deepEqual(calls, []);
	assert.deepEqual(await session.apply(preview.token), { status: 'applied', count: 2, removed: 1, widthChanged: true, layerChanged: false, layer: 1, path: preview.path });
	assert.deepEqual(calls, ['begin', 'width line 1', 'remove old', 'via', 'via', 'commit']);
});

test('rolls back an interrupted replacement after old vias were deleted', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	host.read = async () => ({
		...await read(),
		constraints: { vias: [{ id: 'old', x: 0, y: 0, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true }], obstacles: [] },
	});
	host.create = async () => {
		throw new Error('write failed');
	};
	const session = createViaSession(host);
	const preview = await session.preview({ ...settings, width: 1 });
	await assert.rejects(session.apply(preview.token), /write failed/);
	assert.deepEqual(calls, ['begin', 'width line 1', 'remove old', 'rollback']);
});

test('an added via changes the removal preview without deleting the newly discovered via', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	const session = createViaSession(host);
	const preview = await session.preview(settings);
	host.read = async () => ({
		...await read(),
		constraints: { vias: [{ id: 'unseen', x: 0.5, y: 0, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true }], obstacles: [] },
	});
	const result = await session.apply(preview.token);
	assert.equal(result.status, 'stale');
	assert.equal(result.preview.plan.removals[0].id, 'unseen');
	assert.deepEqual(calls, []);
});

test('a width-only apply keeps old vias when the preview has no placeable new ones', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	host.read = async () => ({
		...await read(),
		constraints: {
			vias: [{ id: 'keep', x: 0.5, y: 0, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true }],
			obstacles: [{ start: { x: 0, y: 0.45 }, end: { x: 1, y: 0.45 }, radius: 0.1, reason: '异网导线' }],
		},
	});
	const session = createViaSession(host);
	const preview = await session.preview({ ...settings, diameter: 1, width: 0.9 });
	assert.deepEqual(await session.apply(preview.token), { status: 'applied', count: 0, removed: 0, widthChanged: true, layerChanged: false, layer: 1, path: preview.path });
	assert.deepEqual(calls, ['begin', 'width line 0.9', 'commit']);
});

test('a layer change can commit by itself when no replacement vias fit', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	host.read = async () => ({
		...await read(),
		constraints: {
			vias: [],
			obstacles: [{ start: { x: 0, y: 0.4 }, end: { x: 1, y: 0.4 }, radius: 0.2, reason: '异网导线' }],
		},
	});
	const session = createViaSession(host);
	const preview = await session.preview({ ...settings, layer: 2 });
	assert.equal(preview.layer, 1);
	assert.equal(preview.layerChanged, true);
	assert.equal(preview.plan.placements.length, 0);
	assert.deepEqual(calls, []);
	assert.deepEqual(await session.apply(preview.token), { status: 'applied', count: 0, removed: 0, widthChanged: false, layerChanged: true, layer: 2, path: preview.path });
	assert.deepEqual(calls, ['begin', 'layer line 2', 'commit']);
});

test('identical via positions and sizes leave the PCB untouched', async () => {
	const { host, calls } = fixture();
	const read = host.read;
	host.read = async () => ({
		...await read(),
		constraints: { vias: [0, 1].map(x => ({ id: `via-${x}`, x, y: 0, diameter: 0.6, hole: 0.3, sameNet: true, replaceable: true })), obstacles: [] },
	});
	const session = createViaSession(host);
	const preview = await session.preview(settings);
	assert.equal(preview.viasUnchanged, true);
	assert.equal((await session.apply(preview.token)).status, 'stale');
	assert.deepEqual(calls, []);
});
