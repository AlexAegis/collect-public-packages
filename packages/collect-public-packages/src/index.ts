import {
	endGroup,
	error,
	getInput,
	info,
	setFailed,
	setOutput,
	setSecret,
	startGroup,
} from '@actions/core';
import { getExecOutput } from '@actions/exec';
import {
	collectWorkspacePackages,
	getPackageJsonTemplateVariables,
	type WorkspacePackage,
} from '@alexaegis/workspace-tools';
import {
	formatRejectionReason,
	interpretNpmViewOutput,
	mapSettledWithConcurrency,
	MAX_CONCURRENT_REGISTRY_CHECKS,
} from './registry.js';
import {
	isValidPackageName,
	isValidPackageVersion,
	redactRegistryCredentials,
	sanitizeForLog,
	validateRegistry,
	type ValidatedRegistry,
} from './validation.js';

interface PackageIsPublishedResult {
	packageName: string;
	packageNameWithoutOrg: string;
	packageNameOnlyOrg: string;
	packageVersion: string;
	packagePathFromRootPackage: string;
	isPublished: boolean;
}

interface PackageIsPublishedRejectionResult {
	workspacePackage: WorkspacePackage;
	message: string;
}

type NamedWorkspacePackage = WorkspacePackage & {
	packageJson: WorkspacePackage['packageJson'] & { name: string };
};

class PackageCheckError extends Error implements PackageIsPublishedRejectionResult {
	workspacePackage: WorkspacePackage;

	constructor(reason: PackageIsPublishedRejectionResult) {
		super(reason.message);
		this.workspacePackage = reason.workspacePackage;
	}
}

const isNamedWorkspacePackage = (pkg: WorkspacePackage): pkg is NamedWorkspacePackage => {
	const name: unknown = pkg.packageJson.name;
	return typeof name === 'string' && name.length > 0;
};

const logGroupLines = (title: string, lines: readonly string[]): void => {
	startGroup(title);
	try {
		for (const line of lines) {
			info(line);
		}
	} finally {
		endGroup();
	}
};

const checkPackageMetadata = async (
	workspacePackage: WorkspacePackage,
	validatedRegistry: ValidatedRegistry,
): Promise<PackageIsPublishedResult> => {
	const rawName: unknown = workspacePackage.packageJson.name;
	const rawVersion: unknown = workspacePackage.packageJson.version;
	const safePackagePath = sanitizeForLog(workspacePackage.packagePath);

	const hasMissingName = rawName === undefined || rawName === '';
	const hasMissingVersion = rawVersion === undefined || rawVersion === '';

	if (hasMissingName && hasMissingVersion) {
		throw new PackageCheckError({
			workspacePackage,
			message: `both name and version fields are empty in package.json at ${safePackagePath}`,
		});
	}
	if (hasMissingName) {
		throw new PackageCheckError({
			workspacePackage,
			message: `name field is empty in package.json at ${safePackagePath}`,
		});
	}
	if (typeof rawName !== 'string') {
		throw new PackageCheckError({
			workspacePackage,
			message: `name field must be a string in package.json at ${safePackagePath}`,
		});
	}
	if (hasMissingVersion) {
		throw new PackageCheckError({
			workspacePackage,
			message: `version field is empty in package.json at ${safePackagePath}`,
		});
	}
	if (typeof rawVersion !== 'string') {
		throw new PackageCheckError({
			workspacePackage,
			message: `version field must be a string in package.json at ${safePackagePath}`,
		});
	}

	const packageName = rawName;

	if (!isValidPackageName(packageName)) {
		throw new PackageCheckError({
			workspacePackage,
			message: `invalid package name in package.json at ${safePackagePath}`,
		});
	}

	const packageVersion = rawVersion;

	if (!isValidPackageVersion(packageVersion)) {
		throw new PackageCheckError({
			workspacePackage,
			message: `invalid package version in package.json at ${safePackagePath}`,
		});
	}

	const variables = getPackageJsonTemplateVariables(workspacePackage.packageJson);
	const args = [
		'view',
		...(validatedRegistry.raw ? ['--registry', validatedRegistry.raw] : []),
		'--json',
		'--',
		`${packageName}@${packageVersion}`,
	];

	let output: Awaited<ReturnType<typeof getExecOutput>>;
	try {
		output = await getExecOutput('npm', args, {
			ignoreReturnCode: true,
			silent: true,
		});
	} catch (error_) {
		const rawReason = formatRejectionReason(error_);
		const safeReason = sanitizeForLog(redactRegistryCredentials(rawReason, validatedRegistry));
		throw new PackageCheckError({
			workspacePackage,
			message: `failed to run npm view for ${sanitizeForLog(packageName)}@${sanitizeForLog(packageVersion)}: ${safeReason}`,
		});
	}

	const interpreted = interpretNpmViewOutput(output, validatedRegistry);
	if ('errorDetail' in interpreted) {
		throw new PackageCheckError({
			workspacePackage,
			message: `npm view failed for ${sanitizeForLog(packageName)}@${sanitizeForLog(packageVersion)}: ${interpreted.errorDetail}`,
		});
	}

	return {
		packageName,
		packageVersion,
		packageNameOnlyOrg: variables.packageOrg,
		packageNameWithoutOrg: variables.packageNameWithoutOrg,
		packagePathFromRootPackage: workspacePackage.packagePathFromRootPackage,
		isPublished: interpreted.isPublished,
	};
};

export const getPackageMetadata = async (
	workspacePackage: WorkspacePackage,
	registry: string,
): Promise<PackageIsPublishedResult> => {
	let validatedRegistry: ValidatedRegistry;
	try {
		validatedRegistry = validateRegistry(registry);
	} catch (error_) {
		throw new PackageCheckError({
			workspacePackage,
			message: formatRejectionReason(error_),
		});
	}

	for (const secret of validatedRegistry.secrets) {
		setSecret(secret);
	}

	return checkPackageMetadata(workspacePackage, validatedRegistry);
};

const changeShallowCasingFromCamelToSnake = (o: PackageIsPublishedResult) => {
	return Object.fromEntries(
		Object.entries(o).map(([key, value]) => [
			key.replaceAll(/[A-Z]/g, (c) => {
				return '_' + c.toLowerCase();
			}),
			value,
		]),
	);
};

void (async () => {
	const registryOption = getInput('registry');
	let validatedRegistry: ValidatedRegistry | undefined;

	try {
		validatedRegistry = validateRegistry(registryOption);
		for (const secret of validatedRegistry.secrets) {
			setSecret(secret);
		}

		info('start package collection with the following options:');
		info(`- registry: ${validatedRegistry.display}`);

		const collectedPackages = await collectWorkspacePackages({
			skipWorkspaceRoot: true, // Will let single package repos through, in monorepos, you don't want to publish the workspace itself
			packageJsonMatcher: {
				private: false, // A package is public when its explicitly not private.
			},
		});

		const workspacePackages = collectedPackages.filter((pkg) => isNamedWorkspacePackage(pkg));
		const activeRegistry = validatedRegistry;

		let packagePublishInformation: PromiseSettledResult<PackageIsPublishedResult>[];
		startGroup('npm output:');
		try {
			packagePublishInformation = await mapSettledWithConcurrency(
				workspacePackages,
				MAX_CONCURRENT_REGISTRY_CHECKS,
				(workspacePackage) => checkPackageMetadata(workspacePackage, activeRegistry),
			);
			for (const [index, workspacePackage] of workspacePackages.entries()) {
				const result = packagePublishInformation[index];
				if (result?.status === 'fulfilled') {
					info(
						`- ${sanitizeForLog(result.value.packageName)}@${sanitizeForLog(result.value.packageVersion)}: ${result.value.isPublished ? 'published' : 'not published'}`,
					);
				} else {
					const rawVersion: unknown = workspacePackage.packageJson.version;
					const safeVersion =
						typeof rawVersion === 'string' ? sanitizeForLog(rawVersion) : '';
					const label = `${sanitizeForLog(workspacePackage.packageJson.name)}@${safeVersion}`;
					info(`- ${label}: check failed`);
				}
			}
		} finally {
			endGroup();
		}

		const rejectedChecks = packagePublishInformation.filter(
			(result): result is PromiseRejectedResult => result.status === 'rejected',
		);

		if (rejectedChecks.length > 0) {
			info('failed to check the following packages:');
			for (const rejection of rejectedChecks) {
				const rawReason = formatRejectionReason(rejection.reason);
				error(sanitizeForLog(redactRegistryCredentials(rawReason, activeRegistry)));
			}
		}

		const fulfilledChecks = packagePublishInformation.filter(
			(result): result is PromiseFulfilledResult<PackageIsPublishedResult> =>
				result.status === 'fulfilled',
		);

		const alreadyPublishedPackages = fulfilledChecks
			.filter((result) => result.value.isPublished)
			.map((result) => result.value);
		const nonPublishedPackages = fulfilledChecks
			.filter((result) => !result.value.isPublished)
			.map((result) => result.value);
		const validNamedPackages = workspacePackages.filter((workspacePackage) =>
			isValidPackageName(workspacePackage.packageJson.name),
		);

		if (workspacePackages.length > 0) {
			if (validNamedPackages.length > 0) {
				logGroupLines(
					'public_packages found:',
					validNamedPackages.map(
						(publicWorkspacePackage) =>
							`- ${sanitizeForLog(publicWorkspacePackage.packageJson.name)}`,
					),
				);
			}
			if (fulfilledChecks.length > 0) {
				setOutput(
					'public_packages',
					fulfilledChecks.map((result) =>
						changeShallowCasingFromCamelToSnake(result.value),
					),
				);
			}
			if (validNamedPackages.length > 0) {
				setOutput(
					'public_package_names',
					validNamedPackages.map((workspacePackage) => workspacePackage.packageJson.name),
				);
			}

			if (alreadyPublishedPackages.length > 0) {
				logGroupLines(
					'already_published_packages found:',
					alreadyPublishedPackages.map(
						(result) =>
							`- ${sanitizeForLog(result.packageName)}@${sanitizeForLog(result.packageVersion)}`,
					),
				);
				setOutput(
					'already_published_packages',
					alreadyPublishedPackages.map((result) =>
						changeShallowCasingFromCamelToSnake(result),
					),
				);
				setOutput(
					'already_published_package_names',
					alreadyPublishedPackages.map((pkg) => pkg.packageName),
				);
			} else {
				info('no already_published_packages were found!');
			}

			if (nonPublishedPackages.length > 0) {
				logGroupLines(
					'non_published_packages found:',
					nonPublishedPackages.map(
						(result) =>
							`- ${sanitizeForLog(result.packageName)}@${sanitizeForLog(result.packageVersion)}`,
					),
				);
				setOutput(
					'non_published_packages',
					nonPublishedPackages.map((result) =>
						changeShallowCasingFromCamelToSnake(result),
					),
				);
				setOutput(
					'non_published_package_names',
					nonPublishedPackages.map((pkg) => pkg.packageName),
				);
			} else {
				info('no non_published_packages were found!');
			}
		} else {
			info('no packages found within this repository!');
		}
	} catch (error_) {
		if (error_ instanceof Error) {
			const safeMessage = sanitizeForLog(
				validatedRegistry
					? redactRegistryCredentials(error_.message, validatedRegistry)
					: error_.message,
			);
			setFailed('error happened while interpreting the workspace: ' + safeMessage);
		} else {
			setFailed('unknown error happened while interpreting the workspace!');
		}
	}
})();
