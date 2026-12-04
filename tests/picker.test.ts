import assert from 'node:assert/strict';
// eslint-disable-next-line test/no-import-node-test -- Use the project's Node.js test runner.
import { test } from 'node:test';

import { pickGroundTrack } from '../src/index.ts';
import { pcbViaHost, readCanvasGuide, readGroundGuide, readGroundSelection, readPinnedGuide } from '../src/pcb.ts';
import { planVias } from '../src/via-layout.ts';

async function exercisePicker(ambiguousOnOpen: boolean) {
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
	const signal = { ...line, getState_PrimitiveId: () => 'signal', getState_Net: () => 'CLK', getState_StartY: () => 140, getState_EndY: () => 140 };
	const continuation = { ...line, getState_PrimitiveId: () => 'continuation', getState_StartX: () => 20, getState_EndX: () => 100 };
	const groundPad = {
		...line,
		getState_PrimitiveType: () => 'ComponentPad',
		getState_PrimitiveId: () => 'ground-pad',
		getState_X: () => 100,
		getState_Y: () => 100,
		getState_Pad: () => ['RECT', 32, 24, 0],
		getState_Hole: () => null,
		getConnectedPrimitives: async () => [line, continuation, signal],
	};
	const signalPad = { ...groundPad, getState_PrimitiveId: () => 'signal-pad', getState_Net: () => 'CLK', getState_Y: () => 140 };
	const component = { ...line, getState_PrimitiveType: () => 'Component', getState_PrimitiveId: () => 'package' };
	const drawing = { ...line, getState_PrimitiveId: () => 'drawing', getState_Net: () => '', getState_Layer: () => 13 };
	const unassigned = { ...line, getState_PrimitiveId: () => 'unassigned', getState_Net: () => '' };
	interface Message {
		id?: number;
		action?: string;
		error?: string;
		selectionId?: number;
		state?: { net?: string; source?: string };
		message?: string;
		value?: {
			net?: string;
			clearanceDefault?: number;
			preferences?: { pitch: number };
			projectId?: string;
			selectionId?: number;
			layers?: Array<{ id: number; name: string }>;
			source?: string;
			token?: number;
			status?: string;
			plan?: { removals: Array<unknown>; placements: Array<unknown> };
		} | number;
	}
	const published: Array<Message> = [];
	let frameExists = false;
	let projectUuid = 'project-a';
	let boardUuid = 'board';
	const preferences = new Map<string, object>();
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
	let selectedIdsOverride: Array<string> | undefined;
	let primitiveAtCursor: typeof line | undefined;
	let nearby: Array<typeof line> = [];
	let componentPads: Array<typeof groundPad> = [];
	let cursorPosition = { x: 200, y: 100 };
	let receive: (value: object) => void = () => {};
	let mouseEvent: ((type: string, items: Array<object>) => Promise<void>) | undefined;
	let primitiveEvent: typeof mouseEvent;
	Object.assign(globalThis, {
		EDMT_EditorDocumentType: { PCB: 3 },
		EPCB_LayerId: { TOP: 1, BOTTOM: 2, INNER_1: 15, INNER_30: 44 },
		EPCB_PrimitiveType: { LINE: 'Line', PAD: 'Pad', COMPONENT_PAD: 'ComponentPad', COMPONENT: 'Component', ARC: 'Arc', POLYLINE: 'Polyline' },
		EPCB_PrimitivePadShapeType: { RECTANGLE: 'RECT', REGULAR_POLYGON: 'NGON', POLYLINE_COMPLEX_POLYGON: 'POLYGON' },
		EPCB_PrimitiveViaType: { VIA: 0 },
		EPCB_LayerType: { SIGNAL: 'SIGNAL' },
		EPCB_LayerStatus: { NOT_USED: 0 },
		ESYS_ToastMessageType: { INFO: 'info', WARNING: 'warn' },
		eda: {
			dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: boardUuid, parentProjectUuid: ambiguousOnOpen ? undefined : projectUuid, tabId: 'board@project', documentType: 3 }) },
			dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: projectUuid }) },
			sys_Storage: {
				getExtensionUserConfig: (key: string) => preferences.get(key),
				setExtensionUserConfig: async (key: string, value: object) => {
					preferences.set(key, value);
					return true;
				},
			},
			dmt_EditorControl: { activateDocument: async () => true },
			pcb_Drc: {
				getCurrentRuleConfiguration: async () => ({ config: { Spacing: { 'Safe Spacing': { board: {
					unit: 'mil',
					isSetDefault: true,
					row: ['Track', 'SMD Pad', 'Via', 'Board Outline'],
					tables: { 1: { content: [[4], [6, 6], [6, 6, 6], [12, 12, 12, 12]] } },
				} } } } }),
				getNetRules: async () => { throw new Error('Unavailable'); },
				getAllNetClasses: async () => [],
			},
			pcb_SelectControl: {
				clearSelected: async () => {
					selected = [];
					return true;
				},
				getAllSelectedPrimitives: async () => selected,
				getAllSelectedPrimitives_PrimitiveId: async () => selectedIdsOverride ?? selected.map(item => item.getState_PrimitiveId()),
				getCurrentMousePosition: async () => cursorPosition,
			},
			pcb_Document: {
				getPrimitiveAtPoint: async () => primitiveAtCursor,
				getPrimitivesInRegion: async () => {
					if (ambiguousOnOpen)
						throw new Error('单多边形验证不通过');
					return nearby;
				},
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
				get: async (id: string | Array<string>) => Array.isArray(id) ? [line, signal, continuation].filter(item => id.includes(item.getState_PrimitiveId())) : line,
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
			pcb_Primitive: {
				getPrimitivesBBox: async ([id]: Array<string>) => id === 'custom-pad'
					? { minX: 186, maxX: 214, minY: 89, maxY: 111 }
					: undefined,
			},
			pcb_PrimitiveArc: { getAll: async () => [] },
			pcb_PrimitiveComponent: { getAll: async () => nearby.filter(item => item.getState_PrimitiveType() === 'Component'), getAllPinsByPrimitiveId: async () => componentPads },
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
					selected = [];
					selectedIdsOverride = undefined;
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

	selected = [line, groundPad, signal, signalPad];
	selectedIdsOverride = ambiguousOnOpen ? undefined : ['trace'];
	await pickGroundTrack();
	const send = async (id: number, action: string, payload = {}) => {
		receive({ id, action, ...payload });
		await new Promise(resolve => setImmediate(resolve));
		return published.find(message => message.id === id);
	};
	const replyData = (message?: Message) => typeof message?.value === 'object' ? message.value : undefined;
	let result = replyData(await send(1, 'ready'));
	if (ambiguousOnOpen) {
		assert.equal(result?.net, undefined);
		await send(88, 'pick');
		primitiveAtCursor = line;
		await mouseEvent!('selected', [{ primitiveType: 'Line', primitiveId: 'signal' }]);
		result = { ...result, ...published.at(-1)?.state };
		primitiveAtCursor = undefined;
	}

	assert.equal(result?.net, 'AGND');
	assert.ok(Math.abs((result.clearanceDefault ?? -1) - 0.1524) < 1e-9);
	assert.equal(result.layers?.find(layer => layer.id === 2)?.name, '底层');
	assert.deepEqual(result.layers?.map(layer => layer.id), [1, 2, 15]);
	assert.ok(mouseEvent);
	selected = [line, groundPad, signal, signalPad];
	selectedIdsOverride = ['trace'];
	await mouseEvent('selected', [{ primitiveType: 'Line', primitiveId: 'signal' }]);
	assert.equal(published.at(-1)?.action, 'selectionCleared');
	assert.equal(published.at(-1)?.error, undefined);
	selectedIdsOverride = undefined;
	selected = [line, drawing, unassigned];
	assert.equal((await readCanvasGuide('board'))?.guide.net, 'AGND');
	selected = [unassigned];
	await assert.rejects(readCanvasGuide('board'), /已分配网络/);
	selected = [line, signal];
	assert.equal((await readCanvasGuide('board', ['trace']))?.guide.net, 'AGND');
	await assert.rejects(readCanvasGuide('board'), /拾取地线/);
	selected = [line];
	assert.equal((await readCanvasGuide('board', ['trace', 'signal']))?.guide.net, 'AGND');
	// The selection contains both nets; the single line in the notification is the other pin's.
	selected = [line, signal];
	primitiveAtCursor = line;
	assert.equal((await readCanvasGuide('board', ['signal'], 'click'))?.guide.net, 'AGND');
	primitiveAtCursor = undefined;
	selected = [line];
	const beforeMove = published.length;
	await mouseEvent('move', [{ primitiveType: 'Line', primitiveId: 'trace' }]);
	assert.equal(published.length, beforeMove);
	const settings = { hole: 0.3, diameter: 0.6, pitch: 2.54, clearance: 0.508 };
	const initial = replyData(await send(26, 'preview', { settings }));
	const traceHit = { primitiveType: 'Line', primitiveId: 'trace' };
	const signalHit = { primitiveType: 'Line', primitiveId: 'signal' };
	selected = [line, signal];
	await mouseEvent('selected', [traceHit, signalHit]);
	assert.match(published.at(-1)?.error ?? '', /拾取地线/);
	assert.match((await send(27, 'apply', { token: initial?.token }))?.error ?? '', /确认导线范围/);
	assert.deepEqual(deletionCalls, []);

	// The two host selection getters agree on a mixed set and the live hit has an unrelated ID.
	primitiveAtCursor = { ...signal, getState_PrimitiveId: () => 'different-line' };
	await mouseEvent('selected', [traceHit, signalHit]);
	assert.match(published.at(-1)?.error ?? '', /拾取地线/);
	primitiveAtCursor = undefined;

	await send(28, 'pick');
	await mouseEvent('selected', [{ primitiveType: 'Pad', primitiveId: 'pad' }]);
	assert.equal(published.at(-1)?.action, 'pickFinished');
	assert.equal(published.at(-1)?.state, undefined);
	await mouseEvent('selected', [traceHit, signalHit]);
	assert.match(published.at(-1)?.error ?? '', /拾取地线/);

	await send(30, 'pick');
	await mouseEvent('clearSelected', []);
	assert.equal(published.at(-1)?.action, 'pickFinished');
	assert.equal(published.at(-1)?.state, undefined);
	assert.match(published.at(-1)?.message ?? '', /未拾取到/);
	await mouseEvent('selected', [traceHit]);
	assert.equal(published.at(-1)?.action, 'selectionCleared');

	await send(31, 'pick');
	primitiveAtCursor = line;
	await Promise.all([
		mouseEvent('selected', [signalHit, traceHit]),
		mouseEvent('clearSelected', []),
	]);
	assert.equal(published.at(-1)?.action, 'pickFinished');
	assert.equal(published.at(-1)?.state?.net, 'AGND');

	// A selection around a two-pin footprint can include the other pin's trace.
	const padHit = { primitiveType: 'ComponentPad', primitiveId: 'ground-pad' };
	selected = [line, groundPad, signal, signalPad];
	primitiveAtCursor = groundPad;
	cursorPosition = { x: 100, y: 100 };
	await mouseEvent('selected', [traceHit, padHit, signalHit]);
	assert.equal(published.at(-1)?.action, 'selectionCleared');
	assert.equal(published.at(-1)?.error, undefined);
	await send(32, 'pick');
	await mouseEvent('selected', [traceHit, padHit, signalHit]);
	assert.equal(published.at(-1)?.action, 'pickFinished');
	assert.equal(published.at(-1)?.state?.net, 'AGND');
	assert.ok(published.at(-1)?.state?.source);

	// A direct click hits the actual ground wire even when the event lists only the other pin's wire.
	primitiveAtCursor = line;
	await send(72, 'pick');
	await mouseEvent('selected', [signalHit]);
	assert.equal(published.at(-1)?.state?.net, 'AGND');
	assert.doesNotMatch(published.at(-1)?.state?.source ?? '', /signal/);
	primitiveAtCursor = groundPad;

	// Two collinear segments through the GND pad still form one guide.
	lines = [line, continuation];
	selected = [line, continuation, groundPad, signal, signalPad];
	await send(33, 'pick');
	await mouseEvent('selected', [traceHit, padHit, signalHit, { primitiveType: 'Line', primitiveId: 'continuation' }]);
	assert.match(published.at(-1)?.state?.source ?? '', /continuation/);
	assert.doesNotMatch(published.at(-1)?.state?.source ?? '', /signal/);
	lines = [line];
	primitiveAtCursor = undefined;
	selected = [line];
	await send(34, 'pick');
	await mouseEvent('selected', [traceHit]);

	// A through via must avoid the same-net SMD pad on the opposite copper face as well.
	const padSettings = { ...settings, clearance: 0 };
	const beforePad = replyData(await send(35, 'preview', { settings: padSettings }));
	nearby = [component];
	componentPads = [{ ...groundPad, getState_X: () => 200, getState_Layer: () => 1 }];
	const withPad = await readGroundSelection('board', padSettings, ['trace']);
	const padPlan = planVias(withPad.path, padSettings, withPad.constraints);
	assert.ok(padPlan.skipped.some(point => point.reason === '同网焊盘' && Math.abs(point.x - 5.08) < 1e-6));
	assert.equal(padPlan.placements.length, 2);
	assert.equal(replyData(await send(36, 'apply', { token: beforePad?.token }))?.status, 'stale');
	assert.deepEqual(deletionCalls, []);
	const fresh = replyData(await send(37, 'preview', { settings: padSettings }));
	assert.equal(replyData(await send(38, 'apply', { token: fresh?.token }))?.status, 'applied');
	assert.equal(vias.length, 2);
	assert.ok(vias.every(via => Math.abs(via.x - 200) > 20 + 0.3 / 0.0254));
	vias.length = 0;
	deletionCalls.length = 0;

	componentPads = [{
		...groundPad,
		getState_PrimitiveId: () => 'custom-pad',
		getState_X: () => 200,
		getState_Net: () => '',
		getState_Pad: () => { throw new Error('单多边形验证不通过'); },
	}];
	const custom = await readGroundSelection('board', padSettings, ['trace']);
	assert.ok(custom.constraints.obstacles.some(obstacle => obstacle.reason === '无网焊盘'));
	assert.ok(planVias(custom.path, padSettings, custom.constraints).placements.every(point => Math.abs(point.x - 5.08) >= 0.3 + Math.hypot(14, 11) * 0.0254 - 1e-9));
	componentPads[0] = { ...componentPads[0], getState_PrimitiveId: () => 'unknown-outline' };
	await assert.rejects(readGroundSelection('board', padSettings, ['trace']), /无法确认焊盘轮廓/);
	nearby = [];
	componentPads = [];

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
	assert.equal(published.at(-1)?.action, 'pickFinished');
	const picked = published.at(-1)?.state;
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
	const edits = [1.5, 1.75].map((pitch, i) => send(600 + i, 'savePreferences', { projectId: projectUuid, preferences: { pitch } }));
	await Promise.all(edits);
	async function reopen(id: number) {
		frameExists = false;
		await pickGroundTrack();
		return replyData(await send(id, 'ready'));
	}
	boardUuid = 'second-board';
	assert.equal((await reopen(602))?.preferences?.pitch, 1.75);
	projectUuid = 'project-b';
	assert.equal((await reopen(603))?.preferences, undefined);
	assert.match((await send(604, 'savePreferences', { projectId: 'project-a', preferences: { pitch: 9 } }))?.error ?? '', /工程已切换/);
	projectUuid = 'project-a';
	assert.equal((await reopen(605))?.preferences?.pitch, 1.75);
}

test('opens with a verified preselected wire and follows subsequent canvas picks', () => exercisePicker(false));
test('opens with mixed raw IDs and accepts a direct ground pick without a route selector', () => exercisePicker(true));
