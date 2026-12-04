/**
 * 入口文件 / Entry File
 *
 * 本文件为默认扩展入口文件，如果你想要配置其它文件作为入口文件，
 * 请修改 `extension.json` 中的 `entry` 字段。
 * This is the default extension entry file. If you want to use another file as the entry,
 * please modify the `entry` field in `extension.json`.
 *
 * 请在此处使用 `export`  导出所有你希望在 `headerMenus` 中引用的方法，
 * 方法通过方法名与 `headerMenus` 关联。
 * Please use `export` here to export all methods you want to reference in `headerMenus`.
 * Methods are associated with `headerMenus` by their method names.
 *
 * 如需了解更多开发细节，请阅读：
 * https://prodocs.lceda.cn/cn/api/guide/
 * For more development details, please visit:
 * https://prodocs.easyeda.com/en/api/guide/
 */
import type { Point } from './path.ts';
import type { GroundGuide, PcbPage } from './pcb.ts';
import type { ViaSettings } from './via-layout.ts';
import type { ViaRule } from './via-rules.ts';
import extensionConfig from '../extension.json' with { type: 'json' };
import { createViaSession } from './commands.ts';
import { assertPcb, captureCanvasPoint, currentPcbPage, InvalidGroundGuideError, locateOnPcb, pcbViaHost, readCanvasGuide, readCopperLayers, readPinnedGuide, readViaDefaults, recoverGroundGuide, removeAlongVias, removeGroundGuide, requireCommandGroups } from './pcb.ts';

const windowId = 'ez-ground-vias';
const requestTopic = 'ez-ground-vias.v5_5.request';
const replyTopic = 'ez-ground-vias.v5_5.reply';
const eventTopic = 'ez-ground-vias.v5_5.event';
const pickerId = 'ez-ground-vias-v5-3-pick';
const deleteListenerId = 'ez-ground-vias-v5-3-delete';
let opening = false;
let preferenceWrite = Promise.resolve();
let panel: { boardId: string; projectId?: string; resume: () => Promise<void>; dispose: () => void; busy: () => boolean } | undefined;

type PanelRequest = { id: number; action: 'ready' }
	| { id: number; action: 'savePreferences'; projectId: string; preferences: Record<string, number | string> }
	| { id: number; action: 'pick' }
	| { id: number; action: 'cancelPick' }
	| { id: number; action: 'useSelection'; selectionId: number }
	| { id: number; action: 'preview'; settings: ViaSettings }
	| { id: number; action: 'apply'; token: number }
	| { id: number; action: 'removeGuide'; source: string }
	| { id: number; action: 'removeVias'; source: string }
	| { id: number; action: 'locate'; point: Point };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// eslint-disable-next-line unused-imports/no-unused-vars
export function activate(status?: 'onStartupFinished', arg?: string): void {}

export async function pickGroundTrack(): Promise<void> {
	if (opening) {
		return;
	}
	opening = true;
	try {
		const page = await currentPcbPage();
		page.projectId ??= (await eda.dmt_Project?.getCurrentProjectInfo?.().catch(() => undefined))?.uuid;
		if (panel?.boardId === page.id && panel.projectId === page.projectId && await eda.sys_IFrame.isIFrameAlreadyExist(windowId)) {
			if (!panel.busy()) {
				await panel.resume();
			}
			return;
		}
		if (panel?.busy()) {
			throw new Error('正在处理上一块 PCB，请稍候。');
		}
		panel?.dispose();
		if (await eda.sys_IFrame.isIFrameAlreadyExist(windowId)) {
			await eda.sys_IFrame.closeIFrame(windowId);
		}
		requireCommandGroups();
		await openGroundPanel(page);
	}
	catch (error) {
		eda.sys_Dialog.showInformationMessage(errorMessage(error), 'EZ包地线');
	}
	finally {
		opening = false;
	}
}

async function openGroundPanel(page: PcbPage): Promise<void> {
	const boardId = page.id;
	const preferenceKey = page.projectId && `panel-settings.v1.${page.projectId}`;
	let guide: GroundGuide | undefined;
	let guideMessage = '';
	let picking = false;
	let resolvingPick = false;
	let selectionId = 0;
	let offered: Awaited<ReturnType<typeof readCanvasGuide>>;
	let selectionRejected = false;
	let watchingSelection = false;
	let ready = false;
	let updatingGuide = false;
	let removing = false;
	let watchingDeletes = false;
	let disposed = false;
	const bus = eda.sys_MessageBus;
	const session = createViaSession(pcbViaHost(boardId, () => {
		if (!guide) {
			throw new Error('请先拾取要布孔的铜线。');
		}
		return guide;
	}));
	const isBusy = () => resolvingPick || updatingGuide || removing || session.isApplying();

	function forgetGuide(previous: GroundGuide | undefined, message = new InvalidGroundGuideError().message) {
		if (disposed || !previous || guide !== previous) {
			return;
		}
		guide = undefined;
		picking = false;
		clearOffer();
		guideMessage = message;
		session.invalidate();
		bus.publish(eventTopic, { action: 'guideRemoved', message: guideMessage });
	}

	async function revalidateGuide(previous = guide) {
		if (previous) {
			try {
				const current = await readPinnedGuide(boardId, previous);
				if (!updatingGuide && !removing && guide === previous && current.source !== previous.source) {
					guide = current;
				}
			}
			catch (error) {
				if (!updatingGuide && !removing && error instanceof InvalidGroundGuideError) {
					forgetGuide(previous);
				}
			}
		}
	}

	async function getPanelState(candidate?: GroundGuide): Promise<{
		path?: GroundGuide['path'];
		net?: string;
		layer?: number;
		source?: string;
		layers: Awaited<ReturnType<typeof readCopperLayers>>;
		rule?: ViaRule;
		clearanceDefault?: number;
		message: string;
	}> {
		const layers = await readCopperLayers(boardId);
		const selected = candidate ?? guide;
		const defaults = await readViaDefaults(boardId, selected?.net ?? 'GND');
		if (!candidate && selected !== guide) {
			return getPanelState();
		}
		return {
			path: selected?.path,
			net: selected?.net,
			layer: selected?.layer,
			source: selected?.source,
			layers,
			...defaults,
			message: guideMessage,
		};
	}

	function adoptPickedGuide(picked: NonNullable<typeof offered>) {
		session.invalidate();
		guide = picked.guide;
		guideMessage = picked.fork ? '导引止于分叉处。可多选线段指定范围。' : '';
	}

	function clearOffer() {
		selectionId++;
		offered = undefined;
		selectionRejected = false;
	}

	// The iframe can move focus off the PCB and trigger selection events while it opens.
	try {
		const picked = await readCanvasGuide(boardId);
		if (picked) {
			adoptPickedGuide(picked);
		}
	}
	catch (error) {
		selectionRejected = true;
		guideMessage = errorMessage(error);
	}

	async function offerSelection(id: number, clicked?: Array<string>, point?: Promise<Point | undefined>) {
		try {
			const picked = await readCanvasGuide(boardId, clicked, clicked ? 'click' : 'selection', point);
			if (id !== selectionId || disposed || isBusy()) {
				return;
			}
			if (picked && (!guide || !picked.guide.ids.every(id => guide?.ids.includes(id)))) {
				offered = picked;
				bus.publish(eventTopic, { action: 'selection', selectionId: id });
			}
			else {
				bus.publish(eventTopic, { action: 'selectionCleared' });
			}
		}
		catch (error) {
			if (id === selectionId && !disposed && !isBusy()) {
				selectionRejected = true;
				bus.publish(eventTopic, { action: 'selectionCleared', error: errorMessage(error) });
			}
		}
	}

	async function finishPick(ids: Array<string>, needsPointLookup: boolean, point?: Promise<Point | undefined>) {
		resolvingPick = true;
		try {
			if ((await currentPcbPage().catch(() => undefined))?.id !== boardId || disposed) {
				return;
			}
			picking = false;
			clearOffer();
			const picked = ids.length || needsPointLookup ? await readCanvasGuide(boardId, ids, needsPointLookup ? 'pickAtCursor' : 'pick', point) : undefined;
			if (picked) {
				const state = await getPanelState(picked.guide);
				adoptPickedGuide(picked);
				bus.publish(eventTopic, { action: 'pickFinished', state: { ...state, message: guideMessage } });
			}
			else {
				bus.publish(eventTopic, { action: 'pickFinished', message: '未拾取到可用铜线。' });
			}
		}
		catch (error) {
			bus.publish(eventTopic, { action: 'pickFinished', message: errorMessage(error) });
		}
		finally {
			resolvingPick = false;
		}
	}

	const subscription = bus.subscribe(requestTopic, (request: PanelRequest) => {
		if (request && Number.isInteger(request.id) && !disposed) {
			void handleRequest(request);
		}
	});

	function dispose() {
		disposed = true;
		clearOffer();
		if (watchingSelection) {
			eda.pcb_Event.removeEventListener(pickerId);
		}
		if (watchingDeletes) {
			eda.pcb_Event.removeEventListener(deleteListenerId);
		}
		subscription.cancel();
		if (panel?.dispose === dispose) {
			panel = undefined;
		}
	}

	async function handleRequest(request: PanelRequest) {
		const previous = guide;
		try {
			if (request.action === 'savePreferences') {
				if (!preferenceKey || request.projectId !== page.projectId)
					throw new Error('工程已切换。');
				const write = preferenceWrite.then(async () => {
					if (!await eda.sys_Storage.setExtensionUserConfig(preferenceKey, request.preferences)) {
						throw new Error('未能保存当前工程的布孔参数。');
					}
				});
				preferenceWrite = write.catch(() => {});
				await write;
				bus.publish(replyTopic, { id: request.id, value: true });
				return;
			}
			if (removing || updatingGuide || resolvingPick) {
				throw new Error('正在处理导引铜线，请稍候。');
			}
			let value;
			switch (request.action) {
				case 'ready':
					await preferenceWrite;
					value = {
						...await getPanelState(),
						projectId: page.projectId,
						preferences: preferenceKey ? await eda.sys_Storage.getExtensionUserConfig(preferenceKey) : undefined,
						selectionId,
						about: {
							name: extensionConfig.displayName,
							version: extensionConfig.version,
							publisher: extensionConfig.publisher,
						},
					};
					ready = true;
					break;
				case 'useSelection':
					await assertPcb(boardId);
					if (request.selectionId === selectionId && offered) {
						adoptPickedGuide(offered);
						clearOffer();
						picking = false;
						value = await getPanelState();
					}
					break;
				case 'preview':
					value = await session.preview(request.settings);
					break;
				case 'apply': {
					if (offered || picking || selectionRejected) {
						throw new Error('请先确认导线范围。');
					}
					clearOffer();
					updatingGuide = true;
					try {
						const result = await session.apply(request.token);
						value = result;
						if (result.status === 'applied' && previous) {
							try {
								guide = await recoverGroundGuide(boardId, previous.net, result.layer, result.path);
								value = { ...result, path: guide.path, source: guide.source };
							}
							catch {
								const guideMessage = '请重新选中导线，确认当前范围。';
								forgetGuide(previous, guideMessage);
								value = { ...result, guideMessage };
							}
						}
					}
					finally {
						updatingGuide = false;
					}
					break;
				}
				case 'removeGuide':
					if (!previous) {
						throw new Error('请先拾取要移除的导引铜线。');
					}
					if (offered || picking || selectionRejected) {
						throw new Error('请先确认导线范围。');
					}
					removing = true;
					clearOffer();
					session.invalidate();
					try {
						const count = await removeGroundGuide(boardId, previous, request.source);
						value = `已移除 ${count} 段导线 · Ctrl+Z 可撤销`;
						forgetGuide(previous, value);
					}
					finally {
						removing = false;
					}
					break;
				case 'removeVias':
					if (!previous || offered || picking || selectionRejected) {
						throw new Error('请先确认导线范围。');
					}
					removing = true;
					clearOffer();
					try {
						const count = await removeAlongVias(boardId, previous, request.source);
						if (count > 0) {
							session.invalidate();
						}
						value = count;
					}
					finally {
						removing = false;
					}
					break;
				case 'pick':
					if (!watchingSelection) {
						throw new Error('无法监听画布。请先在 PCB 上选线，再打开工具。');
					}
					await assertPcb(boardId);
					clearOffer();
					picking = true;
					break;
				case 'cancelPick':
					clearOffer();
					picking = false;
					break;
				case 'locate':
					if (![request.point.x, request.point.y].every(Number.isFinite)) {
						throw new Error('该位置坐标无效。');
					}
					await locateOnPcb(boardId, request.point);
					break;
			}
			bus.publish(replyTopic, { id: request.id, value });
		}
		catch (error) {
			if (error instanceof InvalidGroundGuideError) {
				forgetGuide(previous);
			}
			bus.publish(replyTopic, { id: request.id, error: errorMessage(error) });
		}
	}

	try {
		// The 4.1 host accepts the literal event names without exposing the enum.
		eda.pcb_Event.addMouseEventListener(pickerId, 'all', async (event, items) => {
			if ((event !== 'selected' && event !== 'clearSelected') || !ready || disposed || isBusy()) {
				return;
			}
			const hits = event === 'selected' && Array.isArray(items) ? items : [];
			const ids = hits.filter(item => item.primitiveType === EPCB_PrimitiveType.LINE).map(item => item.primitiveId);
			const point = event === 'selected' ? captureCanvasPoint() : undefined;
			if (picking) {
				await finishPick(ids, hits.length > 0, point);
				return;
			}
			clearOffer();
			const id = selectionId;
			if ((await currentPcbPage().catch(() => undefined))?.id !== boardId || id !== selectionId || disposed || isBusy()) {
				return;
			}
			if (event === 'clearSelected') {
				bus.publish(eventTopic, { action: 'selectionCleared' });
			}
			else {
				await offerSelection(id, ids, point);
			}
		});
		watchingSelection = eda.pcb_Event.isEventListenerAlreadyExist(pickerId);
	}
	catch {
		// Opening the menu still reads the current canvas selection.
	}

	try {
		eda.pcb_Event.addPrimitiveEventListener(deleteListenerId, 'all', async (event, items) => {
			const previous = guide;
			if (!updatingGuide && !removing && event === 'delete' && previous && Array.isArray(items) && items.some(item => previous.ids.includes(item.primitiveId))) {
				await revalidateGuide(previous);
			}
		});
		watchingDeletes = true;
	}
	catch {
		// Revalidate the pinned IDs during preview and on return to the panel.
	}

	panel = {
		projectId: page.projectId,
		boardId,
		dispose,
		busy: isBusy,
		resume: async () => {
			if (!picking) {
				clearOffer();
				await offerSelection(selectionId);
			}
			await eda.sys_IFrame.showIFrame(windowId);
			if (!picking && !offered) {
				bus.publish(eventTopic, { action: 'resume' });
			}
		},
	};

	try {
		const viewport = eda.sys_Window?.getViewportSize?.();
		const width = viewport ? Math.min(740, Math.max(1, viewport.width - 32)) : 740;
		const height = viewport ? Math.min(700, Math.max(1, viewport.height - 56)) : 700;
		const opened = await eda.sys_IFrame.openIFrame('/iframe/index.html', width, height, windowId, {
			title: '沿地线布孔',
			grayscaleMask: false,
			onBeforeCloseCallFn: () => !isBusy(),
			buttonCallbackFn: (button) => {
				if (button === 'close') {
					dispose();
				}
			},
		});
		if (!opened) {
			throw new Error('无法打开包地线窗口。');
		}
	}
	catch (error) {
		dispose();
		throw error;
	}
}
