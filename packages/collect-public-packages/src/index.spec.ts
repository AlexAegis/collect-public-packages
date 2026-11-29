import type { ExecOutput } from '@actions/exec';
import type { WorkspacePackage } from '@alexaegis/workspace-tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const setOutputMock = vi.hoisted(() => vi.fn());
const setSecretMock = vi.hoisted(() => vi.fn());
const infoMock = vi.hoisted(() => vi.fn());
const errorMock = vi.hoisted(() => vi.fn());
const setFailedMock = vi.hoisted(() => vi.fn());
const getInputMock = vi.hoisted(() => vi.fn());
const getExecOutputMock = vi.hoisted(() => vi.fn());
const collectWorkspacePackagesMock = vi.hoisted(() => vi.fn());

vi.mock('@actions/core', () => {
	return {
		endGroup: vi.fn(),
		error: errorMock,
		getInput: getInputMock,
		info: infoMock,
		setFailed: setFailedMock,
		setOutput: setOutputMock,
		setSecret: setSecretMock,
		startGroup: vi.fn(),
	};
});

vi.mock('@actions/exec', () => {
	return {
		getExecOutput: getExecOutputMock,
	};
});

vi.mock('@alexaegis/workspace-tools', async (importOriginal) => {
	const original = await importOriginal<typeof import('@alexaegis/workspace-tools')>();
	return {
		...original,
		collectWorkspacePackages: collectWorkspacePackagesMock,
	};
});

const PUBLISHED_OUTPUT: ExecOutput = {
	exitCode: 0,
	stdout: JSON.stringify({ name: 'pkg', version: '1.0.0' }),
	stderr: '',
};

const NOT_FOUND_JSON_OUTPUT: ExecOutput = {
	exitCode: 1,
	stdout: JSON.stringify({
		error: {
			code: 'E404',
			summary: '404 Not Found',
		},
	}),
	stderr: '',
};

const workspacePackage = (name?: string, version?: string): WorkspacePackage => {
	const packagePath = `/repo/packages/${name?.split('/').at(-1) ?? 'unnamed'}`;
	return {
		packageJson: {
			private: false,
			...(name === undefined ? {} : { name }),
			...(version === undefined ? {} : { version }),
		},
		packageJsonPath: `${packagePath}/package.json`,
		packageKind: 'regular',
		packagePath,
		packagePathFromRootPackage: packagePath.replace('/repo/', ''),
	};
};

const flushAction = async (): Promise<void> => {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
};

const runAction = async (): Promise<void> => {
	await import('./index.js');
	await flushAction();
};

const outputsByName = (): Record<string, unknown> => {
	const outputs: Record<string, unknown> = {};
	for (const [name, value] of setOutputMock.mock.calls as [string, unknown][]) {
		expect(outputs).not.toHaveProperty(name);
		outputs[name] = value;
	}
	return outputs;
};

beforeEach(() => {
	getInputMock.mockReturnValue('');
	getExecOutputMock.mockResolvedValue(PUBLISHED_OUTPUT);
	collectWorkspacePackagesMock.mockResolvedValue([]);
});

afterEach(() => {
	vi.resetAllMocks();
	vi.resetModules();
});

describe('collect-public-packages', () => {
	it('should collect only packages that are explicitly not private, without the workspace root', async () => {
		await runAction();
		expect(collectWorkspacePackagesMock).toHaveBeenCalledWith({
			skipWorkspaceRoot: true,
			packageJsonMatcher: { private: false },
		});
	});

	it('should split the public packages into published and non-published ones', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('@org/published', '1.0.0'),
			workspacePackage('unpublished', '2.1.0'),
		]);
		getExecOutputMock.mockImplementation((_command: string, args: string[]) =>
			Promise.resolve(
				args.at(-1) === '@org/published@1.0.0' ? PUBLISHED_OUTPUT : NOT_FOUND_JSON_OUTPUT,
			),
		);

		await runAction();

		expect(setFailedMock).not.toHaveBeenCalled();
		expect(getExecOutputMock).toHaveBeenCalledWith(
			'npm',
			['view', '--json', '--', '@org/published@1.0.0'],
			{ ignoreReturnCode: true, silent: true },
		);
		expect(getExecOutputMock).toHaveBeenCalledWith(
			'npm',
			['view', '--json', '--', 'unpublished@2.1.0'],
			{ ignoreReturnCode: true, silent: true },
		);
		const published = {
			package_name: '@org/published',
			package_version: '1.0.0',
			package_name_only_org: '@org',
			package_name_without_org: 'published',
			package_path_from_root_package: 'packages/published',
			is_published: true,
		};
		const unpublished = {
			package_name: 'unpublished',
			package_version: '2.1.0',
			package_name_only_org: '',
			package_name_without_org: 'unpublished',
			package_path_from_root_package: 'packages/unpublished',
			is_published: false,
		};
		expect(outputsByName()).toEqual({
			public_packages: [published, unpublished],
			public_package_names: ['@org/published', 'unpublished'],
			already_published_packages: [published],
			already_published_package_names: ['@org/published'],
			non_published_packages: [unpublished],
			non_published_package_names: ['unpublished'],
		});
	});

	it('should pass the registry input as separate npm arguments', async () => {
		getInputMock.mockReturnValue('https://registry.example.test');
		collectWorkspacePackagesMock.mockResolvedValue([workspacePackage('foo', '1.0.0')]);

		await runAction();

		expect(getInputMock).toHaveBeenCalledWith('registry');
		expect(getExecOutputMock).toHaveBeenCalledWith(
			'npm',
			['view', '--registry', 'https://registry.example.test', '--json', '--', 'foo@1.0.0'],
			{ ignoreReturnCode: true, silent: true },
		);
	});

	it('should set no non-published outputs when every package is published', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('foo', '1.0.0'),
			workspacePackage('bar', '1.0.0'),
		]);

		await runAction();

		expect(setFailedMock).not.toHaveBeenCalled();
		expect(outputsByName()['already_published_package_names']).toEqual(['foo', 'bar']);
		expect(outputsByName()).not.toHaveProperty('non_published_packages');
		expect(outputsByName()).not.toHaveProperty('non_published_package_names');
		expect(infoMock).toHaveBeenCalledWith('no non_published_packages were found!');
	});

	it('should treat E404 from JSON or stderr and empty exit-0 stdout as unpublished', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('json-404', '1.0.0'),
			workspacePackage('stderr-404', '1.0.0'),
			workspacePackage('empty-zero', '1.0.0'),
		]);
		getExecOutputMock.mockImplementation((_command: string, args: string[]) => {
			const spec = args.at(-1);
			if (spec === 'json-404@1.0.0') {
				return Promise.resolve(NOT_FOUND_JSON_OUTPUT);
			}
			if (spec === 'stderr-404@1.0.0') {
				return Promise.resolve({
					exitCode: 1,
					stdout: '',
					stderr: 'npm error code E404\nnpm error 404 Not Found',
				});
			}
			return Promise.resolve({ exitCode: 0, stdout: '   \n', stderr: '' });
		});

		await runAction();

		expect(setFailedMock).not.toHaveBeenCalled();
		expect(errorMock).not.toHaveBeenCalled();
		expect(outputsByName()['non_published_package_names']).toEqual([
			'json-404',
			'stderr-404',
			'empty-zero',
		]);
		expect(outputsByName()).not.toHaveProperty('already_published_packages');
		expect(infoMock).toHaveBeenCalledWith('no already_published_packages were found!');
	});

	it('should reject auth, 5xx and spawn errors without classifying packages as unpublished', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('auth-fail', '1.0.0'),
			workspacePackage('server-fail', '1.0.0'),
			workspacePackage('spawn-fail', '1.0.0'),
		]);
		getExecOutputMock.mockImplementation((_command: string, args: string[]) => {
			const spec = args.at(-1);
			if (spec === 'auth-fail@1.0.0') {
				return Promise.resolve({
					exitCode: 1,
					stdout: JSON.stringify({ error: { code: 'E401', summary: 'Unauthorized' } }),
					stderr: 'npm error code E401',
				});
			}
			if (spec === 'server-fail@1.0.0') {
				return Promise.resolve({
					exitCode: 1,
					stdout: '',
					stderr: 'npm error code E503\nService Unavailable',
				});
			}
			return Promise.reject(Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }));
		});

		await runAction();

		expect(setFailedMock).not.toHaveBeenCalled();
		expect(infoMock).toHaveBeenCalledWith('failed to check the following packages:');
		expect(errorMock).toHaveBeenCalledWith(expect.stringContaining('E401: Unauthorized'));
		expect(errorMock).toHaveBeenCalledWith(expect.stringContaining('npm error code E503'));
		expect(errorMock).toHaveBeenCalledWith(expect.stringContaining('spawn npm ENOENT'));
		expect(outputsByName()).not.toHaveProperty('non_published_packages');
		expect(outputsByName()).not.toHaveProperty('non_published_package_names');
		expect(outputsByName()).not.toHaveProperty('public_packages');
	});

	it('should skip packages without a name', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage(undefined, '1.0.0'),
			workspacePackage('foo', '1.0.0'),
		]);

		await runAction();

		expect(getExecOutputMock).toHaveBeenCalledTimes(1);
		expect(outputsByName()['public_package_names']).toEqual(['foo']);
	});

	it('should report a package without a version and leave it out of the checked packages', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([
			workspacePackage('foo', '1.0.0'),
			workspacePackage('versionless'),
		]);

		await runAction();

		expect(errorMock).toHaveBeenCalledWith(
			'version field is empty in package.json at /repo/packages/versionless',
		);
		expect(setFailedMock).not.toHaveBeenCalled();
		expect(outputsByName()['public_packages']).toEqual([
			expect.objectContaining({ package_name: 'foo' }),
		]);
		expect(outputsByName()['public_package_names']).toEqual(['foo', 'versionless']);
	});

	it('should not set public_packages when no public package passes the check', async () => {
		collectWorkspacePackagesMock.mockResolvedValue([workspacePackage('versionless')]);

		await runAction();

		expect(setFailedMock).not.toHaveBeenCalled();
		expect(outputsByName()).toEqual({ public_package_names: ['versionless'] });
	});

	it('should set no output when the repository has no public packages', async () => {
		await runAction();

		expect(infoMock).toHaveBeenCalledWith('no packages found within this repository!');
		expect(setOutputMock).not.toHaveBeenCalled();
		expect(setFailedMock).not.toHaveBeenCalled();
	});

	it('should fail with the message of an error thrown during collection', async () => {
		collectWorkspacePackagesMock.mockRejectedValue(new Error('broken workspace'));

		await runAction();

		expect(setFailedMock).toHaveBeenCalledWith(
			'error happened while interpreting the workspace: broken workspace',
		);
		expect(setOutputMock).not.toHaveBeenCalled();
	});

	it('should fail with a generic message when collection rejects with a non-error', async () => {
		collectWorkspacePackagesMock.mockRejectedValue('broken workspace');

		await runAction();

		expect(setFailedMock).toHaveBeenCalledWith(
			'unknown error happened while interpreting the workspace!',
		);
		expect(setOutputMock).not.toHaveBeenCalled();
	});
});

describe('getPackageMetadata', () => {
	it.each([
		[undefined, undefined, 'both name and version fields are empty'],
		[undefined, '1.0.0', 'name field is empty'],
		['foo', undefined, 'version field is empty'],
	])('should reject a package with name %s and version %s', async (name, version, message) => {
		const { getPackageMetadata } = await import('./index.js');
		await flushAction();
		await expect(getPackageMetadata(workspacePackage(name, version), '')).rejects.toThrow(
			message,
		);
		expect(getExecOutputMock).not.toHaveBeenCalled();
	});

	it('should reject non-string name and version values when called directly', async () => {
		const { getPackageMetadata } = await import('./index.js');
		await flushAction();

		const badNamePkg = workspacePackage('foo', '1.0.0');
		badNamePkg.packageJson.name = ['a'] as unknown as string;
		await expect(getPackageMetadata(badNamePkg, '')).rejects.toThrow(
			'name field must be a string',
		);

		const badVersionPkg = workspacePackage('foo', '1.0.0');
		badVersionPkg.packageJson.version = 123 as unknown as string;
		await expect(getPackageMetadata(badVersionPkg, '')).rejects.toThrow(
			'version field must be a string',
		);
		expect(getExecOutputMock).not.toHaveBeenCalled();
	});

	it('should validate registry and mask credentials when called directly', async () => {
		const { getPackageMetadata } = await import('./index.js');
		await flushAction();

		await expect(
			getPackageMetadata(workspacePackage('foo', '1.0.0'), 'file:///etc/passwd'),
		).rejects.toThrow('http or https protocol');

		const result = await getPackageMetadata(
			workspacePackage('foo', '1.0.0'),
			'https://user:token@registry.example.test',
		);
		expect(result.isPublished).toBe(true);
		expect(setSecretMock).toHaveBeenCalledWith('token');
		expect(setSecretMock).toHaveBeenCalledWith('user');
	});
});
