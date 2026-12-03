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
import { assertPcb, currentPcbPage, InvalidGroundGuideError, locateOnPcb, pcbViaHost, pickGroundGuide, readCopperLayerNames, readGroundGuide, readPinnedGuide, readViaRule, removeGroundGuide, requireCommandGroups } from './pcb.ts';

const windowId = 'ez-ground-vias';
const requestTopic = 'ez-ground-vias.v5.request';
const replyTopic = 'ez-ground-vias.v5.reply';
const eventTopic = 'ez-ground-vias.v5.event';
const pickerId = 'ez-ground-vias-v5-pick';
const deleteListenerId = 'ez-ground-vias-v5-delete';
let opening = false;
let panel: { boardId: string; resume: () => Promise<void>; dispose: () => void; busy: () => boolean } | undefined;

type PanelRequest = { id: number; action: 'ready' }
	| { id: number; action: 'pick' }
	| { id: number; action: 'preview'; settings: ViaSettings }
	| { id: number; action: 'apply'; token: number }
	| { id: number; action: 'removeGuide' }
	| { id: number; action: 'locate'; point: Point };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// eslint-disable-next-line unused-imports/no-unused-vars
export function activate(status?: 'onStartupFinished', arg?: string): void {}

export function about(): void {
	eda.sys_Dialog.showInformationMessage(`EZ包地线 v${extensionConfig.version}`, 'EZ包地线');
}

export async function pickGroundTrack(): Promise<void> {
	if (opening) {
		return;
	}
	opening = true;
	try {
		const page = await currentPcbPage();
		if (panel?.boardId === page.id && await eda.sys_IFrame.isIFrameAlreadyExist(windowId)) {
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
	let guide: GroundGuide | undefined;
	let guideMessage = '';
	let picking = false;
	let pickSequence = 0;
	let updatingGuide = false;
	let removingGuide = false;
	let startingMode = false;
	let watchingDeletes = false;
	let disposed = false;
	const bus = eda.sys_MessageBus;
	const session = createViaSession(pcbViaHost(boardId, () => {
		if (!guide) {
			throw new Error('请先拾取要布孔的铜线。');
		}
		return guide;
	}));

	const initialGuide = readGroundGuide(boardId).then((selected) => {
		guide = selected;
	}).catch(async (error) => {
		const selected = await eda.pcb_SelectControl.getAllSelectedPrimitives().catch(() => []);
		if (selected?.length) {
			guideMessage = errorMessage(error);
		}
	});

	function toast(message: string, type = ESYS_ToastMessageType.INFO) {
		eda.sys_Message.showToastMessage(message, type, 7, undefined, undefined, undefined, 'ez-vias-canvas-picking');
	}

	function forgetGuide(previous: GroundGuide | undefined, message = new InvalidGroundGuideError().message) {
		if (disposed || !previous || guide !== previous) {
			return;
		}
		guide = undefined;
		guideMessage = message;
		session.invalidate();
		if (picking) {
			stopPicking();
			void eda.sys_IFrame.showIFrame(windowId).catch(() => {});
		}
		bus.publish(eventTopic, { action: 'guideRemoved', message: guideMessage });
	}

	async function revalidateGuide() {
		const previous = guide;
		if (previous) {
			try {
				await readPinnedGuide(boardId, previous);
			}
			catch (error) {
				if (error instanceof InvalidGroundGuideError) {
					forgetGuide(previous);
				}
			}
		}
	}

	function stopPicking() {
		if (picking) {
			eda.pcb_Event.removeEventListener(pickerId);
		}
		picking = false;
		pickSequence++;
	}

	async function getPanelState(): Promise<{
		path?: GroundGuide['path'];
		net?: string;
		layer?: number;
		layerName?: string;
		rule?: ViaRule;
		message: string;
	}> {
		const layerNames = await readCopperLayerNames(boardId);
		const selected = guide;
		const rule = await readViaRule(boardId, selected?.net ?? 'GND');
		if (selected !== guide) {
			return getPanelState();
		}
		return {
			path: selected?.path,
			net: selected?.net,
			layer: selected?.layer,
			layerName: selected ? layerNames[selected.layer] : undefined,
			rule,
			message: guideMessage,
		};
	}

	async function showGuide() {
		updatingGuide = true;
		try {
			const state = await getPanelState();
			await eda.sys_IFrame.showIFrame(windowId);
			if (!disposed && guide?.path === state.path) {
				bus.publish(eventTopic, { action: 'guide', state });
			}
		}
		catch (error) {
			await eda.sys_IFrame.showIFrame(windowId);
			bus.publish(eventTopic, { action: 'resume', error: errorMessage(error) });
		}
		finally {
			updatingGuide = false;
		}
	}

	async function focusCanvas() {
		await assertPcb(boardId);
		if (!await eda.sys_IFrame.hideIFrame(windowId)) {
			throw new Error('无法返回 PCB 画布。');
		}
		try {
			if (page.tabId) {
				await eda.dmt_EditorControl.activateDocument(page.tabId);
			}
			await assertPcb(boardId);
		}
		catch (error) {
			await eda.sys_IFrame.showIFrame(windowId);
			throw error;
		}
	}

	async function beginPicking() {
		stopPicking();
		await focusCanvas();
		const sequence = pickSequence;
		picking = true;
		let processing = false;
		try {
			await eda.pcb_SelectControl.clearSelected();
			// The 4.1 host accepts the public event contract without exposing EPCB_MouseEventType.
			eda.pcb_Event.addMouseEventListener(pickerId, 'all', async (event, items) => {
				if (event !== 'selected' || processing || sequence !== pickSequence || disposed) {
					return;
				}
				processing = true;
				try {
					const ids = Array.isArray(items) ? items.filter(item => item.primitiveType === EPCB_PrimitiveType.LINE).map(item => item.primitiveId) : [];
					const picked = await readPickedGuide(ids);
					await assertPcb(boardId);
					if (sequence !== pickSequence || disposed) {
						return;
					}
					stopPicking();
					adoptPickedGuide(picked);
					await showGuide();
				}
				catch (error) {
					toast(errorMessage(error), ESYS_ToastMessageType.WARNING);
				}
				finally {
					processing = false;
				}
			});
			if (!eda.pcb_Event.isEventListenerAlreadyExist(pickerId)) {
				throw new Error('EDA 未注册画布拾取事件。');
			}
		}
		catch (error) {
			stopPicking();
			await eda.sys_IFrame.showIFrame(windowId);
			throw error;
		}
		toast('点击一段有网络的 PCB 铜线。如果面板未返回，保持选中并再次打开「沿地线布孔」。');
	}

	async function readPickedGuide(ids: Array<string> = []) {
		if (ids.length === 1) {
			return pickGroundGuide(boardId, ids[0]);
		}
		const selected = await readGroundGuide(boardId, ids.length > 1 ? ids : undefined);
		return selected.ids.length === 1 ? pickGroundGuide(boardId, selected.ids[0]) : { guide: selected, fork: false };
	}

	function adoptPickedGuide(picked: Awaited<ReturnType<typeof readPickedGuide>>) {
		session.invalidate();
		guide = picked.guide;
		guideMessage = picked.fork ? '路径已在分叉处停止。可在 PCB 上预选指定线段来跨过分叉。' : '';
	}

	const subscription = bus.subscribe(requestTopic, (request: PanelRequest) => {
		if (request && Number.isInteger(request.id) && !disposed) {
			void handleRequest(request);
		}
	});

	function dispose() {
		disposed = true;
		stopPicking();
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
			if (removingGuide) {
				throw new Error('正在移除导引铜线，请稍候。');
			}
			let value;
			switch (request.action) {
				case 'ready':
					await initialGuide;
					value = await getPanelState();
					break;
				case 'preview':
					value = await session.preview(request.settings);
					break;
				case 'apply':
					value = await session.apply(request.token);
					break;
				case 'removeGuide':
					if (!previous) {
						throw new Error('请先拾取要移除的导引铜线。');
					}
					if (startingMode || picking || updatingGuide || session.isApplying()) {
						throw new Error('请先结束当前操作。');
					}
					removingGuide = true;
					session.invalidate();
					try {
						const count = await removeGroundGuide(boardId, previous);
						value = `已移除 ${count} 段导引铜线。在 PCB 画布按一次 Ctrl+Z 可恢复铜线。`;
						forgetGuide(previous, value);
					}
					finally {
						removingGuide = false;
					}
					break;
				case 'pick':
					if (startingMode || picking) {
						throw new Error('请先结束当前画布操作。');
					}
					startingMode = true;
					try {
						session.invalidate();
						await beginPicking();
					}
					finally {
						startingMode = false;
					}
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
		eda.pcb_Event.addPrimitiveEventListener(deleteListenerId, 'all', async (event, items) => {
			const previous = guide;
			if (!removingGuide && event === 'delete' && previous && Array.isArray(items) && items.some(item => previous.ids.includes(item.primitiveId))) {
				if ((await currentPcbPage().catch(() => undefined))?.id === boardId && !removingGuide) {
					forgetGuide(previous);
				}
			}
		});
		watchingDeletes = true;
	}
	catch {
		// Revalidate the pinned IDs during preview and on return to the panel.
	}

	const isBusy = () => startingMode || updatingGuide || removingGuide || session.isApplying();
	panel = {
		boardId,
		dispose,
		busy: isBusy,
		resume: async () => {
			const wasPicking = picking;
			stopPicking();
			if (wasPicking && (await eda.pcb_SelectControl.getAllSelectedPrimitives()).length) {
				try {
					adoptPickedGuide(await readPickedGuide());
					await showGuide();
					return;
				}
				catch (error) {
					await eda.sys_IFrame.showIFrame(windowId);
					bus.publish(eventTopic, { action: 'resume', error: errorMessage(error) });
					return;
				}
			}
			await eda.sys_IFrame.showIFrame(windowId);
			bus.publish(eventTopic, { action: 'resume' });
			void revalidateGuide();
		},
	};

	try {
		const opened = await eda.sys_IFrame.openIFrame('/iframe/index.html', 650, 530, windowId, {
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
