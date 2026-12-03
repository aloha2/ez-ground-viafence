import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';

import { pickGroundTrack } from '../src/index.ts';

test('uses the installed extension event contract and picks from a Chinese PCB without mouse enum injection', async () => {
	const line = {
		getState_PrimitiveType: () => 'Line',
		getState_PrimitiveId: () => 'trace',
		getState_Net: () => 'AGND',
		getState_Layer: () => 2,
		getState_LineWidth: () => 30,
		getState_PrimitiveLock: () => false,
		getState_StartX: () => 100,
		getState_StartY: () => 100,
		getState_EndX: () => 300,
		getState_EndY: () => 100,
	};
	interface Message { id?: number; action?: string; error?: string; state?: { net: string; layerName: string } }
	const published: Array<Message> = [];
	let frameExists = false;
	let available = true;
	let deletionFails = true;
	const deletionCalls: Array<string> = [];
	let selected: Array<typeof line> = [];
	let receive: (value: object) => void = () => {};
	let mouseEvent: ((type: string, items: Array<object>) => Promise<void>) | undefined;
	let primitiveEvent: typeof mouseEvent;
	Object.assign(globalThis, {
		EDMT_EditorDocumentType: { PCB: 3 },
		EPCB_LayerId: { TOP: 1, BOTTOM: 2, INNER_1: 15, INNER_30: 44 },
		EPCB_PrimitiveType: { LINE: 'Line', ARC: 'Arc', POLYLINE: 'Polyline' },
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
				beginCommandGroup: async () => {
					deletionCalls.push('begin');
					return { groupId: 'removal-group' };
				},
				commitCommandGroup: async () => {
					deletionCalls.push('commit');
					return true;
				},
				rollbackCommandGroup: async () => {
					available = true;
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
				getAll: async () => available ? [line] : [],
				delete: async (ids: Array<string>) => {
					assert.deepEqual(ids, ['trace']);
					deletionCalls.push('delete trace');
					available = false;
					await primitiveEvent?.('delete', [{ primitiveId: 'trace' }]);
					return !deletionFails;
				},
			},
			pcb_Net: { getAllNetsName: async () => ['GND', 'AGND'] },
			pcb_Layer: {
				getAllLayers: async () => ['Top Layer', 'Bottom Layer', '电源走线'].map((name, index) => ({
					name,
					id: [1, 2, 15][index],
					type: 'SIGNAL',
					layerStatus: 1,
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
				openIFrame: async () => {
					frameExists = true;
					return true;
				},
				hideIFrame: async () => true,
				showIFrame: async () => true,
			},
			sys_I18n: { getCurrentLanguage: async () => 'zh-Hans' },
			sys_Message: { showToastMessage() {} },
			sys_Dialog: { showInformationMessage: (message: string) => assert.fail(message) },
		},
	});

	await pickGroundTrack();
	receive({ id: 1, action: 'pick' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(published.find(item => item.id === 1)?.error, undefined);
	assert.ok(mouseEvent);
	await mouseEvent('move', [{ primitiveType: 'Line', primitiveId: 'trace' }]);
	assert.equal(published.length, 1);
	await mouseEvent('selected', [{ primitiveType: 'Line', primitiveId: 'trace' }]);
	const result = published.find(item => item.action === 'guide')?.state;
	assert.equal(result?.net, 'AGND');
	assert.equal(result.layerName, '底层');
	assert.equal(mouseEvent, undefined);

	assert.ok(primitiveEvent);
	await primitiveEvent('delete', [{ primitiveId: 'other-trace' }]);
	assert.notEqual(published.at(-1)?.action, 'guideRemoved');
	await primitiveEvent('delete', [{ primitiveId: 'trace' }]);
	assert.equal(published.at(-1)?.action, 'guideRemoved');
	receive({ id: 2, action: 'pick' });
	await new Promise(resolve => setImmediate(resolve));
	selected = [line];
	await pickGroundTrack();
	assert.equal(published.at(-1)?.state?.net, 'AGND');
	assert.equal(mouseEvent, undefined);

	// An editor may miss the deletion notification while its PCB is in the background.
	available = false;
	receive({ id: 3, action: 'preview', settings: { hole: 0.3, diameter: 0.6, pitch: 2.54, clearance: 0.508 } });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(published.at(-2)?.action, 'guideRemoved');
	assert.match(published.at(-1)?.error ?? '', /原导引已删除/);

	available = true;
	receive({ id: 4, action: 'pick' });
	await new Promise(resolve => setImmediate(resolve));
	selected = [line];
	await pickGroundTrack();
	assert.equal(published.at(-1)?.state?.net, 'AGND');
	receive({ id: 5, action: 'removeGuide' });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(deletionCalls, ['begin', 'delete trace', 'rollback']);
	assert.match(published.at(-1)?.error ?? '', /未能移除/);
	assert.equal(available, true);
	deletionFails = false;
	receive({ id: 6, action: 'removeGuide' });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(deletionCalls, ['begin', 'delete trace', 'rollback', 'begin', 'delete trace', 'commit']);
	assert.equal(published.at(-2)?.action, 'guideRemoved');
	assert.equal(available, false);
});
