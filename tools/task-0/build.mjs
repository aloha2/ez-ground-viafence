import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

import { packageExtension } from '../../build/utils.ts';
import sdkBuild from '../../config/esbuild.common.ts';
import extensionConfig from '../../extension.json' with { type: 'json' };

const name = 'ez-ground-via-fence-probe';
const version = '0.1.0';
const manifest = {
	name,
	version,
	uuid: createHash('sha256').update(name).digest('hex').slice(0, 32),
	displayName: 'EZ包地线 · 任务 0 探针',
	description: '在 EZ_TASK0 专用测试 PCB 上核验读线、整批撤销和失败回滚。',
	publisher: extensionConfig.publisher,
	engines: { eda: '^4.1.93' },
	license: 'Apache-2.0',
	categories: 'Other',
	entry: './dist/index',
	activationEvents: {},
	dependentExtensions: {},
	images: { logo: './images/logo.png' },
	headerMenus: {
		pcb: [{
			id: 'ez-task-0-menu',
			title: 'EZ包地线探针',
			menuItems: [
				{ id: 'seed', title: '准备 L 形测试走线', registerFn: 'seedTracks' },
				{ id: 'selection', title: '读取选中的图元', registerFn: 'inspectSelection' },
				{ id: 'apiUndo', title: '验证 API 整批撤销', registerFn: 'checkApiUndo' },
				{ id: 'rollback', title: '验证故障回滚', registerFn: 'checkRollback' },
				{ id: 'nativeUndo', title: '写入两孔以测试 Ctrl+Z', registerFn: 'placeForNativeUndo' },
				{ id: 'verifyUndo', title: '核验 Ctrl+Z', registerFn: 'verifyNativeUndo' },
			],
		}],
	},
};

async function packageProbe(projectDir, staging) {
	const outputDir = path.join(projectDir, 'build', 'dist');
	await fs.mkdir(outputDir, { recursive: true });
	await fs.mkdir(path.join(staging, 'images'), { recursive: true });
	await fs.copyFile(path.join(projectDir, 'images', 'logo.png'), path.join(staging, 'images', 'logo.png'));
	await fs.writeFile(path.join(staging, '.edaignore'), '.edaignore\n');
	await fs.writeFile(path.join(staging, 'extension.json'), `${JSON.stringify(manifest, null, '\t')}\n`);
	await esbuild.build({
		...sdkBuild,
		absWorkingDir: projectDir,
		entryPoints: { index: './tools/task-0/index.ts' },
		outdir: path.join(staging, 'dist'),
	});

	const artifact = path.join(outputDir, `${name}_v${version}.eext`);
	await packageExtension(staging, artifact);
	const script = path.join(outputDir, 'ez-task-0-script.js');
	const bundle = await fs.readFile(path.join(staging, 'dist', 'index.js'), 'utf8');
	await fs.writeFile(script, `${bundle}\nedaEsbuildExportName.runScriptProbe();\n`);
	console.log(artifact);
	console.log(script);
}

async function buildProbe() {
	const projectDir = fileURLToPath(new URL('../../', import.meta.url));
	const tempDir = await fs.realpath(os.tmpdir());
	const stagePrefix = 'ez-task-0-stage-';
	const staging = await fs.mkdtemp(path.join(tempDir, stagePrefix));
	try {
		await packageProbe(projectDir, staging);
	}
	finally {
		await removeStagingDirectory(staging, tempDir, stagePrefix);
	}
}

async function removeStagingDirectory(staging, tempDir, stagePrefix) {
	const resolvedStage = await fs.realpath(staging);
	if (path.dirname(resolvedStage) !== tempDir || !path.basename(resolvedStage).startsWith(stagePrefix)) {
		throw new Error(`Unexpected staging directory: ${resolvedStage}`);
	}
	await fs.rm(resolvedStage, { recursive: true });
}

buildProbe().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
