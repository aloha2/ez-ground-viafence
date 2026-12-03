import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';

import { pickGroundTrack } from '../src/index.ts';
import { pcbViaHost, readGroundGuide, readPinnedGuide } from '../src/pcb.ts';

test('uses the installed extension event contract and picks from a Chinese PCB without mouse enum injection', async () => {
	let currentLayer = 2;
	const line = {
		getState_PrimitiveType: () => 'Line',
		getState_PrimitiveId: () => 'trace',
		getState_Net: () => 'AGND',
		getState_Layer: () => currentLayer,
		getState_LineWidth: () => 30,
		getState_PrimitiveLock: () => false,
		getState_StartX: () => 100,
		getState_StartY: () => 100,
		getState_EndX: () => 300,
		getState_EndY: () => 100,
	};
	interface Message {
		id?: number;
		action?: string;
		error?: string;
		selectionId?: number;
		value?: {
			net?: string;
			layers?: Array<{ id: number; name: string }>;
			source?: string;
			token?: number;
			status?: string;
			plan?: { removals: Array<unknown>; placements: Array<unknown> };
		} | number;
	}
	const published: Array<Message> = [];
	let frameExists = false;
	let available = true;
	let deletionFails = true;
	let lines = [line];
	let reshape: 'split' | 'merge' | undefined;
	interface TestVia { x: number; y: number; id: string; locked?: boolean; net?: string; type?: number }
	const vias: Array<TestVia> = [];
	let viaSnapshot: Array<TestVia> = [];
	let failViaDelete = false;
	let resegmentAfterViaRemoval = false;
	const deletionCalls: Array<string> = [];
	let selected: Array<typeof line> = [];
	let receive: (value: object) => void = () => {};
	let mouseEvent: ((type: string, items: Array<object>) => Promise<void>) | undefined;
	let primitiveEvent: typeof mouseEvent;
	Object.assign(globalThis, {
		EDMT_EditorDocumentType: { PCB: 3 },
		EPCB_LayerId: { TOP: 1, BOTTOM: 2, INNER_1: 15, INNER_30: 44 },
		EPCB_PrimitiveType: { LINE: 'Line', ARC: 'Arc', POLYLINE: 'Polyline' },
		EPCB_PrimitiveViaType: { VIA: 0 },
		EPCB_LayerType: { SIGNAL: 'SIGNAL' },
		EPCB_LayerStatus: { NOT_USED: 0 },
		ESYS_ToastMessageType: { INFO: 'info', WARNING: 'warn' },
		eda: {
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: 'board', tabId: 'board@project', documentType: 3 }) },
			dmt_EditorControl: { activateDocument: async () => true },
			pcb_SelectControl: {
				clearSelected: async () => {
					selected = [];
					return true;
				},
				getAllSelectedPrimitives: async () => selected,
			},
			pcb_Document: {
				getPrimitivesInRegion: async () => [],
				beginCommandGroup: async () => {
					viaSnapshot = [...vias];
					deletionCalls.push('begin');
					return { groupId: 'removal-group' };
				},
				commitCommandGroup: async () => {
					deletionCalls.push('commit');
					return true;
				},
				rollbackCommandGroup: async () => {
					available = true;
					vias.splice(0, vias.length, ...viaSnapshot);
					deletionCalls.push('rollback');
					return true;
				},
			},
			pcb_Event: {
				addMouseEventListener: (_id: string, type: string, fn: typeof mouseEvent) => {
					assert.equal(type, 'all');
					mouseEvent = fn;
				},
				addPrimitiveEventListener: (_id: string, _type: string, fn: typeof primitiveEvent) => {
					primitiveEvent = fn;
				},
				removeEventListener: () => { mouseEvent = undefined; },
				isEventListenerAlreadyExist: () => Boolean(mouseEvent),
			},
			pcb_PrimitiveLine: {
				get: async (id: string | Array<string>) => Array.isArray(id) ? [line] : line,
				getAll: async (_net: string, layer?: number) => available && (layer === undefined || layer === currentLayer) ? lines : [],
				modify: async (id: string, property: { layer?: number }) => {
					assert.equal(id, 'trace');
					assert.deepEqual(property, { layer: 1 });
					currentLayer = 1;
					return line;
				},
				delete: async (ids: Array<string>) => {
					assert.deepEqual(ids, ['trace']);
					deletionCalls.push('delete trace');
					available = false;
					await primitiveEvent?.('delete', [{ primitiveId: 'trace' }]);
					return !deletionFails;
				},
			},
			pcb_PrimitivePad: { getAll: async () => [] },
			pcb_PrimitiveVia: {
				getAll: async () => vias.map(via => ({
					getState_X: () => via.x,
					getState_Y: () => via.y,
					getState_PrimitiveId: () => via.id,
					getState_Diameter: () => 24,
					getState_HoleDiameter: () => 12,
					getState_Net: () => via.net ?? 'AGND',
					getState_ViaType: () => via.type ?? 0,
					getState_PrimitiveLock: () => Boolean(via.locked),
				})),
				delete: async (ids: Array<string>) => {
					const targets = failViaDelete ? ids.slice(0, 1) : ids;
					const kept = vias.filter(via => !targets.includes(via.id));
					vias.splice(0, vias.length, ...kept);
					if (resegmentAfterViaRemoval && !failViaDelete) {
						lines = [
							{ ...line, getState_PrimitiveId: () => 'new-left', getState_EndX: () => 200 },
							{ ...line, getState_PrimitiveId: () => 'new-right', getState_StartX: () => 200 },
						];
						await primitiveEvent?.('delete', [{ primitiveId: 'trace' }]);
					}
					return !failViaDelete;
				},
				create: async (_net: string, x: number, y: number) => {
					if (reshape === 'split') {
						lines = [
							{ ...line, getState_EndX: () => 200 },
							{ ...line, getState_PrimitiveId: () => 'right', getState_StartX: () => 200 },
							{ ...line, getState_PrimitiveId: () => 'other', getState_StartX: () => 300, getState_EndX: () => 400 },
						];
						reshape = undefined;
						await primitiveEvent?.('delete', [{ primitiveId: 'trace' }]);
					}
					else if (reshape === 'merge') {
						lines = [line];
						reshape = undefined;
						await primitiveEvent?.('delete', [{ primitiveId: 'trace' }, { primitiveId: 'right' }]);
					}
					const id = `via-${vias.length}`;
					vias.push({ x, y, id });
					return { getState_PrimitiveId: () => id };
				},
			},
			pcb_Net: { getAllNetsName: async () => ['GND', 'AGND'] },
			pcb_Layer: {
				getAllLayers: async () => ['Top Layer', 'Bottom Layer', '电源走线', '内层 2'].map((name, index) => ({
					name,
					id: [1, 2, 15, 16][index],
					type: 'SIGNAL',
					layerStatus: index === 3 ? 0 : 1,
					locked: index === 2,
				})),
			},
			sys_MessageBus: {
				subscribe: (_topic: string, fn: typeof receive) => {
					receive = fn;
					return { cancel() {} };
				},
				publish: (_topic: string, value: Message) => published.push(value),
			},
			sys_IFrame: {
				isIFrameAlreadyExist: async () => frameExists,
				openIFrame: async (_path: string, width: number, height: number) => {
					assert.equal(width, 688);
					assert.equal(height, 549);
					frameExists = true;
					return true;
				},
				hideIFrame: async () => true,
				showIFrame: async () => true,
			},
			sys_Window: { getViewportSize: () => ({ width: 720, height: 605 }) },
			sys_I18n: { getCurrentLanguage: async () => 'zh-Hans' },
			sys_Message: { showToastMessage() {} },
			sys_Dialog: { showInformationMessage: (message: string) => assert.fail(message) },
		},
	});

	await pickGroundTrack();
	const send = async (id: number, action: string, payload = {}) => {
		receive({ id, action, ...payload });
		await new Promise(resolve => setImmediate(resolve));
		return published.find(message => message.id === id);
	};
	const replyData = (message?: Message) => typeof message?.value === 'object' ? message.value : undefined;
	selected = [line];
	const result = replyData(await send(1, 'ready'));
	assert.equal(result?.net, 'AGND');
	assert.equal(result.layers?.find(layer => layer.id === 2)?.name, '底层');
	assert.deepEqual(result.layers?.map(layer => layer.id), [1, 2, 15]);
	assert.ok(mouseEvent);
	await mouseEvent('move', [{ primitiveType: 'Line', primitiveId: 'trace' }]);
	assert.equal(published.length, 1);
	const settings = { hole: 0.3, diameter: 0.6, pitch: 2.54, clearance: 0.508 };
	const first = replyData(await send(11, 'preview', { settings }));
	assert.ok(first?.token);
	reshape = 'split';
	assert.equal(replyData(await send(12, 'apply', { token: first.token }))?.status, 'applied');
	assert.equal(published.some(item => item.action === 'guideRemoved'), false);
	await mouseEvent('clearSelected', []);
	const second = replyData(await send(13, 'preview', { settings: { ...settings, pitch: 5.08 } }));
	assert.equal(second?.plan?.removals.length, 3);
	reshape = 'merge';
	assert.equal(replyData(await send(14, 'apply', { token: second?.token }))?.status, 'applied');
	assert.equal(vias.length, 2);
	assert.equal(published.some(item => item.action === 'guideRemoved'), false);
	deletionCalls.length = 0;
	vias.push(
		{ x: 150, y: 100, id: 'locked', locked: true },
		{ x: 190, y: 100, id: 'blind', type: 1 },
		{ x: 210, y: 100, id: 'foreign', net: 'GND' },
		{ x: 200, y: 130, id: 'off-guide' },
	);
	vias.push({ x: 220, y: 100, id: 'late' });
	assert.match((await send(18, 'removeVias', { source: 'old' }))?.error ?? '', /核对更新后的范围/);
	assert.deepEqual(deletionCalls, []);
	const deletion = { source: result.source };
	failViaDelete = true;
	assert.match((await send(19, 'removeVias', deletion))?.error ?? '', /未能清除旧过孔/);
	assert.equal(vias.length, 7);
	assert.deepEqual(deletionCalls, ['begin', 'rollback']);
	failViaDelete = false;
	assert.equal((await send(20, 'removeVias', deletion))?.value, 3);
	assert.equal((await send(21, 'removeVias', deletion))?.value, 0);
	assert.deepEqual(vias.map(via => via.id), ['locked', 'blind', 'foreign', 'off-guide']);
	assert.equal(available, true);
	assert.deepEqual(deletionCalls, ['begin', 'rollback', 'begin', 'commit']);
	assert.equal(published.some(item => item.action === 'guideRemoved'), false);
	deletionCalls.length = 0;
	const beforeRemoval = replyData(await send(22, 'preview', { settings }));
	assert.ok(beforeRemoval?.token);
	resegmentAfterViaRemoval = true;
	vias.push({ x: 250, y: 100, id: 'redrawn-via' });
	assert.equal((await send(23, 'removeVias', deletion))?.value, 1);
	assert.equal(replyData(await send(24, 'apply', { token: beforeRemoval.token }))?.status, 'refresh');
	const afterRemoval = replyData(await send(25, 'preview', { settings }));
	assert.ok(afterRemoval?.token && afterRemoval.plan?.placements.length);
	assert.equal(afterRemoval.plan.removals.length, 0);
	assert.notEqual(afterRemoval.source, result.source);
	assert.equal(published.some(item => item.action === 'guideRemoved'), false);
	resegmentAfterViaRemoval = false;
	lines = [line];
	deletionCalls.length = 0;

	assert.ok(primitiveEvent);
	await primitiveEvent('delete', [{ primitiveId: 'other-trace' }]);
	assert.notEqual(published.at(-1)?.action, 'guideRemoved');
	available = false;
	await primitiveEvent('delete', [{ primitiveId: 'trace' }]);
	assert.equal(published.at(-1)?.action, 'guideRemoved');
	available = true;
	selected = [line];
	await mouseEvent('selected', [{ primitiveType: 'Line', primitiveId: 'trace' }]);
	assert.equal(published.at(-1)?.action, 'selection');
	assert.equal(replyData(await send(2, 'useSelection', { selectionId: published.at(-1)?.selectionId }))?.net, 'AGND');
	const guide = await readGroundGuide('board', ['trace']);
	const host = pcbViaHost('board', () => guide);
	await assert.rejects(host.read({ ...settings, layer: 15 }), /未锁定的铜层/);
	await assert.rejects(host.read({ ...settings, layer: 16 }), /可布线/);
	await host.changeTrace('board', guide.ids, { layer: 1 });
	assert.equal((await readPinnedGuide('board', guide)).layer, 1);

	// An editor may miss the deletion notification while its PCB is in the background.
	available = false;
	receive({ id: 3, action: 'preview', settings: { hole: 0.3, diameter: 0.6, pitch: 2.54, clearance: 0.508 } });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(published.at(-2)?.action, 'guideRemoved');
	assert.match(published.at(-1)?.error ?? '', /原导引已变化/);

	available = true;
	await send(4, 'pick');
	selected = [line];
	await mouseEvent('selected', [{ primitiveType: 'Line', primitiveId: 'trace' }]);
	const picked = replyData(await send(15, 'useSelection', { selectionId: published.at(-1)?.selectionId }));
	assert.equal(picked?.net, 'AGND');
	assert.match((await send(16, 'removeGuide', { source: 'old' }))?.error ?? '', /核对更新后的范围/);
	assert.deepEqual(deletionCalls, []);
	receive({ id: 5, action: 'removeGuide', source: picked.source });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(deletionCalls, ['begin', 'delete trace', 'rollback']);
	assert.match(published.at(-1)?.error ?? '', /未能移除/);
	assert.equal(available, true);
	deletionFails = false;
	receive({ id: 6, action: 'removeGuide', source: picked.source });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(deletionCalls, ['begin', 'delete trace', 'rollback', 'begin', 'delete trace', 'commit']);
	assert.equal(published.at(-2)?.action, 'guideRemoved');
	assert.equal(available, false);
});
