import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const packageDir = dirname(fileURLToPath(import.meta.url));
const bundlePath = resolve(packageDir, '..', '..', '..', 'public', 'index.js');

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), 'collect-public-packages-bundle-'));
	tempDirs.push(dir);
	return dir;
};

const writeJson = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
	await mkdir(dirname(filePath), { recursive: true });
	await writeFile(filePath, `${JSON.stringify(data, undefined, 2)}\n`, 'utf8');
};

interface StubNpmResponse {
	exitCode: number;
	stdout?: string;
	stderr?: string;
}

const createStubNpm = async (
	rootDir: string,
	responses: Record<string, StubNpmResponse>,
): Promise<{ binDir: string; argsLogPath: string }> => {
	const binDir = join(rootDir, 'stub-bin');
	await mkdir(binDir, { recursive: true });
	const argsLogPath = join(rootDir, 'npm-args.jsonl');
	const stubScriptPath = join(rootDir, 'stub-npm.mjs');
	const responsesPath = join(rootDir, 'stub-responses.json');
	await writeFile(responsesPath, JSON.stringify(responses), 'utf8');
	await writeFile(
		stubScriptPath,
		[
			"import { appendFileSync, readFileSync } from 'node:fs';",
			'const args = process.argv.slice(2);',
			String.raw`appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + '\n', 'utf8');`,
			`const responses = JSON.parse(readFileSync(${JSON.stringify(responsesPath)}, 'utf8'));`,
			'const spec = args.at(-1) ?? "";',
			'const reply = responses[spec] ?? { exitCode: 1, stdout: JSON.stringify({ error: { code: "E404", summary: "Not Found" } }), stderr: "" };',
			'if (reply.stdout) process.stdout.write(reply.stdout);',
			'if (reply.stderr) process.stderr.write(reply.stderr);',
			'process.exit(reply.exitCode);',
		].join('\n'),
		'utf8',
	);

	const npmShimPath = join(binDir, 'npm');
	await writeFile(
		npmShimPath,
		`#!/bin/sh\nexec "${process.execPath}" "${stubScriptPath}" "$@"\n`,
		'utf8',
	);
	await chmod(npmShimPath, 0o755);

	return { binDir, argsLogPath };
};

const parseGithubOutput = (content: string): Record<string, unknown> => {
	const outputs: Record<string, unknown> = {};
	const lines = content.replaceAll('\r\n', '\n').split('\n');
	let index = 0;

	while (index < lines.length) {
		const line = lines[index] ?? '';
		index += 1;
		if (!line) {
			continue;
		}
		const heredocIndex = line.indexOf('<<');
		if (heredocIndex !== -1) {
			const name = line.slice(0, heredocIndex);
			const marker = line.slice(heredocIndex + 2);
			const valueLines: string[] = [];
			while (index < lines.length && lines[index] !== marker) {
				valueLines.push(lines[index] ?? '');
				index += 1;
			}
			expect(lines[index]).toBe(marker);
			index += 1;
			expect(outputs).not.toHaveProperty(name);
			outputs[name] = JSON.parse(valueLines.join('\n'));
			continue;
		}

		const equalsIndex = line.indexOf('=');
		expect(equalsIndex).toBeGreaterThan(0);
		const name = line.slice(0, equalsIndex);
		expect(outputs).not.toHaveProperty(name);
		outputs[name] = JSON.parse(line.slice(equalsIndex + 1));
	}

	return outputs;
};

const buildCleanEnv = (
	binDir: string,
	outputPath: string,
	extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv => {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith('INPUT_') || key.startsWith('GITHUB_')) {
			continue;
		}
		env[key] = value;
	}
	env['PATH'] = `${binDir}${delimiter}${process.env['PATH'] ?? ''}`;
	env['GITHUB_OUTPUT'] = outputPath;
	return { ...env, ...extraEnv };
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await rm(dir, { recursive: true, force: true });
		}
	}
});

describe('public/index.js bundle smoke test', () => {
	it('should execute the built bundle, write valid JSON GITHUB_OUTPUT entries and pass safe npm args', async () => {
		const tempDir = await createTempDir();
		const workspaceDir = join(tempDir, 'workspace');
		const outputPath = join(tempDir, 'github-output.txt');
		await writeFile(outputPath, '', 'utf8');

		await writeJson(join(workspaceDir, 'package.json'), {
			name: 'workspace-root',
			version: '1.0.0',
			private: false,
		});
		await writeFile(
			join(workspaceDir, 'pnpm-workspace.yaml'),
			"packages:\n  - 'packages/*'\n",
			'utf8',
		);
		await writeJson(join(workspaceDir, 'packages', 'published', 'package.json'), {
			name: '@acme/published',
			version: '1.2.3',
			private: false,
		});
		await writeJson(join(workspaceDir, 'packages', 'unpublished', 'package.json'), {
			name: 'unpublished-pkg',
			version: '0.1.0',
			private: false,
		});
		await writeJson(join(workspaceDir, 'packages', 'private-pkg', 'package.json'), {
			name: 'private-pkg',
			version: '1.0.0',
			private: true,
		});
		await writeJson(join(workspaceDir, 'packages', 'implicit-private', 'package.json'), {
			name: 'implicit-private',
			version: '1.0.0',
		});

		const { binDir, argsLogPath } = await createStubNpm(tempDir, {
			'@acme/published@1.2.3': {
				exitCode: 0,
				stdout: JSON.stringify({ name: '@acme/published', version: '1.2.3' }),
			},
			'unpublished-pkg@0.1.0': {
				exitCode: 1,
				stdout: JSON.stringify({ error: { code: 'E404', summary: '404 Not Found' } }),
			},
		});

		await execFileAsync(process.execPath, [bundlePath], {
			cwd: workspaceDir,
			env: buildCleanEnv(binDir, outputPath),
		});

		const outputs = parseGithubOutput(await readFile(outputPath, 'utf8'));
		const published = {
			package_name: '@acme/published',
			package_version: '1.2.3',
			package_name_only_org: '@acme',
			package_name_without_org: 'published',
			package_path_from_root_package: join('packages', 'published'),
			is_published: true,
		};
		const unpublished = {
			package_name: 'unpublished-pkg',
			package_version: '0.1.0',
			package_name_only_org: '',
			package_name_without_org: 'unpublished-pkg',
			package_path_from_root_package: join('packages', 'unpublished'),
			is_published: false,
		};
		expect(outputs['public_package_names']).toHaveLength(2);
		expect(outputs['public_package_names']).toEqual(
			expect.arrayContaining(['@acme/published', 'unpublished-pkg']),
		);
		expect(outputs['public_packages']).toHaveLength(2);
		expect(outputs['public_packages']).toEqual(
			expect.arrayContaining([published, unpublished]),
		);
		expect(outputs['already_published_packages']).toEqual([published]);
		expect(outputs['already_published_package_names']).toEqual(['@acme/published']);
		expect(outputs['non_published_packages']).toEqual([unpublished]);
		expect(outputs['non_published_package_names']).toEqual(['unpublished-pkg']);

		const argsLog = await readFile(argsLogPath, 'utf8');
		const recordedArgs = argsLog
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as string[]);
		expect(recordedArgs).toHaveLength(2);
		expect(recordedArgs).toEqual(
			expect.arrayContaining([
				['view', '--json', '--', '@acme/published@1.2.3'],
				['view', '--json', '--', 'unpublished-pkg@0.1.0'],
			]),
		);
	});

	it('should omit empty outputs in GITHUB_OUTPUT', async () => {
		const tempDir = await createTempDir();
		const workspaceDir = join(tempDir, 'workspace');
		const outputPath = join(tempDir, 'github-output.txt');
		await writeFile(outputPath, '', 'utf8');

		await writeJson(join(workspaceDir, 'package.json'), {
			name: 'single-published',
			version: '1.0.0',
			private: false,
		});

		const { binDir } = await createStubNpm(tempDir, {
			'single-published@1.0.0': {
				exitCode: 0,
				stdout: JSON.stringify({ name: 'single-published', version: '1.0.0' }),
			},
		});

		await execFileAsync(process.execPath, [bundlePath], {
			cwd: workspaceDir,
			env: buildCleanEnv(binDir, outputPath),
		});

		const outputs = parseGithubOutput(await readFile(outputPath, 'utf8'));
		expect(outputs['already_published_package_names']).toEqual(['single-published']);
		expect(outputs).not.toHaveProperty('non_published_packages');
		expect(outputs).not.toHaveProperty('non_published_package_names');
	});

	it('should enforce E401 rejection, credential masking and log sanitization in the built bundle', async () => {
		const tempDir = await createTempDir();
		const workspaceDir = join(tempDir, 'workspace');
		const outputPath = join(tempDir, 'github-output.txt');
		await writeFile(outputPath, '', 'utf8');

		await writeJson(join(workspaceDir, 'package.json'), {
			name: 'root',
			private: true,
			workspaces: ['packages/*'],
		});
		await writeJson(join(workspaceDir, 'packages', 'auth-pkg', 'package.json'), {
			name: 'auth-pkg',
			version: '1.0.0',
			private: false,
		});
		await writeJson(join(workspaceDir, 'packages', 'cmd-pkg', 'package.json'), {
			name: '::stop-commands::end',
			version: '1.0.0',
			private: false,
		});

		const { binDir } = await createStubNpm(tempDir, {
			'auth-pkg@1.0.0': {
				exitCode: 1,
				stdout: JSON.stringify({
					error: {
						code: 'E401',
						summary:
							'Unauthorized GET https://bot:top-secret@registry.example.test/npm',
					},
				}),
			},
		});

		const { stdout } = await execFileAsync(process.execPath, [bundlePath], {
			cwd: workspaceDir,
			env: buildCleanEnv(binDir, outputPath, {
				INPUT_REGISTRY: 'https://bot:top-secret@registry.example.test/npm',
			}),
		});

		const outputs = parseGithubOutput(await readFile(outputPath, 'utf8'));
		expect(outputs['public_package_names']).toEqual(['auth-pkg']);
		expect(outputs).not.toHaveProperty('non_published_packages');
		expect(outputs).not.toHaveProperty('public_packages');

		const lines = stdout.replaceAll('\r\n', '\n').split('\n');
		expect(lines).toContain('::add-mask::top-secret');
		expect(lines).toContain('- registry: https://registry.example.test/npm');
		expect(lines).not.toContain('::stop-commands::end');
		expect(
			lines.some(
				(line) =>
					line.startsWith('::error::') &&
					line.includes('https://registry.example.test/npm') &&
					!line.includes('top-secret'),
			),
		).toBe(true);
		expect(lines.filter((line) => !line.startsWith('::add-mask::')).join('\n')).not.toContain(
			'top-secret',
		);
	});
});
