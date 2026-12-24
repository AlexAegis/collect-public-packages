import { collectWorkspacePackages } from '@alexaegis/workspace-tools';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const tempDirs: string[] = [];

const createTempWorkspace = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), 'collect-public-packages-ws-'));
	tempDirs.push(dir);
	return dir;
};

const writeJson = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
	await mkdir(join(filePath, '..'), { recursive: true });
	await writeFile(filePath, `${JSON.stringify(data, undefined, 2)}\n`, 'utf8');
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

describe('workspace discovery integration', () => {
	it('should collect only private: false member packages from pnpm-workspace.yaml and skip monorepo root', async () => {
		const rootDir = await createTempWorkspace();
		await writeJson(join(rootDir, 'package.json'), {
			name: 'monorepo-root',
			version: '1.0.0',
			private: false,
		});
		await writeFile(
			join(rootDir, 'pnpm-workspace.yaml'),
			"packages:\n  - 'packages/*'\n",
			'utf8',
		);
		await writeJson(join(rootDir, 'packages', 'public-a', 'package.json'), {
			name: '@acme/public-a',
			version: '1.0.0',
			private: false,
		});
		await writeJson(join(rootDir, 'packages', 'private-b', 'package.json'), {
			name: '@acme/private-b',
			version: '1.0.0',
			private: true,
		});
		await writeJson(join(rootDir, 'packages', 'omitted-c', 'package.json'), {
			name: '@acme/omitted-c',
			version: '1.0.0',
		});

		const packages = await collectWorkspacePackages({
			cwd: rootDir,
			skipWorkspaceRoot: true,
			packageJsonMatcher: { private: false },
		});

		expect(packages.map((pkg) => pkg.packageJson.name)).toEqual(['@acme/public-a']);
		expect(packages[0]?.packagePathFromRootPackage).toBe(join('packages', 'public-a'));
	});

	it('should discover public packages declared via package.json workspaces', async () => {
		const rootDir = await createTempWorkspace();
		await writeJson(join(rootDir, 'package.json'), {
			name: 'npm-workspace-root',
			version: '1.0.0',
			private: false,
			workspaces: ['libs/*'],
		});
		await writeJson(join(rootDir, 'libs', 'alpha', 'package.json'), {
			name: 'alpha',
			version: '2.0.0',
			private: false,
		});
		await writeJson(join(rootDir, 'libs', 'beta', 'package.json'), {
			name: 'beta',
			version: '2.0.0',
			private: true,
		});
		await writeJson(join(rootDir, 'libs', 'gamma', 'package.json'), {
			name: 'gamma',
			version: '2.0.0',
		});

		const packages = await collectWorkspacePackages({
			cwd: rootDir,
			skipWorkspaceRoot: true,
			packageJsonMatcher: { private: false },
		});

		expect(packages.map((pkg) => pkg.packageJson.name)).toEqual(['alpha']);
		expect(packages[0]?.packagePathFromRootPackage).toBe(join('libs', 'alpha'));
	});

	it('should combine pnpm-workspace.yaml and package.json workspaces', async () => {
		const rootDir = await createTempWorkspace();
		await writeJson(join(rootDir, 'package.json'), {
			name: 'combined-root',
			private: true,
			workspaces: ['libs/*'],
		});
		await writeFile(
			join(rootDir, 'pnpm-workspace.yaml'),
			"packages:\n  - 'packages/*'\n",
			'utf8',
		);
		await writeJson(join(rootDir, 'libs', 'lib-one', 'package.json'), {
			name: 'lib-one',
			version: '1.0.0',
			private: false,
		});
		await writeJson(join(rootDir, 'packages', 'pkg-two', 'package.json'), {
			name: 'pkg-two',
			version: '1.0.0',
			private: false,
		});

		const packages = await collectWorkspacePackages({
			cwd: rootDir,
			skipWorkspaceRoot: true,
			packageJsonMatcher: { private: false },
		});

		const names = packages.map((pkg) => pkg.packageJson.name);
		expect(names).toHaveLength(2);
		expect(names).toEqual(expect.arrayContaining(['lib-one', 'pkg-two']));
	});

	it('should include the root package in a single-package repository only when private is false', async () => {
		const publicRoot = await createTempWorkspace();
		await writeJson(join(publicRoot, 'package.json'), {
			name: 'single-public',
			version: '0.5.0',
			private: false,
		});

		const foundPublic = await collectWorkspacePackages({
			cwd: publicRoot,
			skipWorkspaceRoot: true,
			packageJsonMatcher: { private: false },
		});
		expect(foundPublic.map((pkg) => pkg.packageJson.name)).toEqual(['single-public']);
		expect(foundPublic[0]?.packagePathFromRootPackage).toBe('.');

		const privateRoot = await createTempWorkspace();
		await writeJson(join(privateRoot, 'package.json'), {
			name: 'single-private',
			version: '0.5.0',
			private: true,
		});
		expect(
			await collectWorkspacePackages({
				cwd: privateRoot,
				skipWorkspaceRoot: true,
				packageJsonMatcher: { private: false },
			}),
		).toEqual([]);

		const omittedRoot = await createTempWorkspace();
		await writeJson(join(omittedRoot, 'package.json'), {
			name: 'single-omitted',
			version: '0.5.0',
		});
		expect(
			await collectWorkspacePackages({
				cwd: omittedRoot,
				skipWorkspaceRoot: true,
				packageJsonMatcher: { private: false },
			}),
		).toEqual([]);
	});
});
