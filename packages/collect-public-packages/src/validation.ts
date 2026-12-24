export interface ValidatedRegistry {
	raw: string;
	display: string;
	secrets: string[];
}

const MAX_PACKAGE_NAME_LENGTH = 214;
const MAX_PACKAGE_VERSION_LENGTH = 256;
const PACKAGE_NAME_REGEX = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SEMVER_VERSION_REGEX =
	/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const hasControlOrWhitespace = (value: string): boolean => {
	for (let index = 0; index < value.length; index += 1) {
		// eslint-disable-next-line unicorn/prefer-code-point -- the loop steps by code unit
		const code = value.charCodeAt(index);
		if (
			code === 0x20_28 ||
			code === 0x20_29 ||
			code <= 0x20 ||
			(code >= 0x7f && code <= 0x9f) ||
			/\s/.test(value.charAt(index))
		) {
			return true;
		}
	}
	return false;
};

export const sanitizeForLog = (value: string): string => {
	let result = '';
	for (let index = 0; index < value.length; index += 1) {
		// eslint-disable-next-line unicorn/prefer-code-point -- the loop steps by code unit
		const code = value.charCodeAt(index);
		if (code === 0x0d) {
			result += String.raw`\r`;
		} else if (code === 0x0a) {
			result += String.raw`\n`;
		} else if (
			code === 0x20_28 ||
			code === 0x20_29 ||
			code <= 0x1f ||
			(code >= 0x7f && code <= 0x9f)
		) {
			result += String.raw`\u{${code.toString(16)}}`;
		} else {
			result += value.charAt(index);
		}
	}
	return result;
};

export const isValidPackageName = (name: string): boolean => {
	return (
		name.length > 0 &&
		name.length <= MAX_PACKAGE_NAME_LENGTH &&
		!name.includes('..') &&
		PACKAGE_NAME_REGEX.test(name)
	);
};

export const isValidPackageVersion = (version: string): boolean => {
	return (
		version.length > 0 &&
		version.length <= MAX_PACKAGE_VERSION_LENGTH &&
		SEMVER_VERSION_REGEX.test(version)
	);
};

const decodePercentEncoded = (value: string): string | undefined => {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
};

const addNonTrivialSecret = (secrets: Set<string>, value: string): void => {
	if (value.length >= 2) {
		secrets.add(value);
	}
};

const addPercentCaseVariants = (secrets: Set<string>, value: string): void => {
	addNonTrivialSecret(secrets, value);
	addNonTrivialSecret(
		secrets,
		value.replaceAll(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
	);
	addNonTrivialSecret(
		secrets,
		value.replaceAll(/%[0-9a-f]{2}/g, (hex) => hex.toUpperCase()),
	);
};

const extractAuthorityParts = (raw: string): { userinfo: string; hostname: string } => {
	const afterScheme = raw.slice(raw.indexOf('://') + 3);
	const pathStart = afterScheme.indexOf('/');
	const authority = pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
	const atIndex = authority.lastIndexOf('@');
	const userinfo = authority.slice(0, atIndex);
	const hostPort = authority.slice(atIndex + 1);
	if (hostPort.startsWith('[')) {
		return { userinfo, hostname: hostPort.slice(0, hostPort.indexOf(']') + 1) };
	}
	const colonIndex = hostPort.indexOf(':');
	return {
		userinfo,
		hostname: colonIndex === -1 ? hostPort : hostPort.slice(0, colonIndex),
	};
};

const escapeRegExp = (value: string): string => {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
};

export const validateRegistry = (registry: string): ValidatedRegistry => {
	if (!registry) {
		return { raw: '', display: '', secrets: [] };
	}

	if (hasControlOrWhitespace(registry)) {
		throw new Error('registry input must not contain whitespace or control characters');
	}

	let parsed: URL;
	try {
		parsed = new URL(registry);
	} catch {
		throw new Error('registry input must be a valid http or https URL');
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error('registry input must use http or https protocol');
	}

	if (!/^https?:\/\/[^/]/i.test(registry) || registry.includes('\\')) {
		throw new Error('registry input must be a valid http or https URL');
	}

	if (registry.includes('?') || registry.includes('#')) {
		throw new Error('registry input must not contain query parameters or fragments');
	}

	const secretSet = new Set<string>();
	let display = registry;

	if (parsed.username || parsed.password) {
		secretSet.add(registry);
		secretSet.add(parsed.href);
		if (parsed.pathname === '/') {
			secretSet.add(parsed.href.slice(0, -1));
		}

		const { userinfo: rawUserinfo } = extractAuthorityParts(registry);
		addPercentCaseVariants(secretSet, rawUserinfo);

		if (parsed.username && parsed.password) {
			addPercentCaseVariants(secretSet, `${parsed.username}:${parsed.password}`);
		}

		for (const credential of [parsed.password, parsed.username]) {
			if (!credential) {
				continue;
			}

			addPercentCaseVariants(secretSet, credential);
			const decoded = decodePercentEncoded(credential);
			if (decoded === undefined) {
				continue;
			}

			addNonTrivialSecret(secretSet, decoded);
			addPercentCaseVariants(secretSet, encodeURIComponent(decoded));
		}

		const sanitized = new URL(parsed.href);
		sanitized.username = '';
		sanitized.password = '';
		display = sanitized.href;
	}

	const secrets = [...secretSet].toSorted((a, b) => b.length - a.length);
	return { raw: registry, display, secrets };
};

export const redactRegistryCredentials = (
	text: string,
	validatedRegistry: ValidatedRegistry,
): string => {
	if (validatedRegistry.secrets.length === 0) {
		return text;
	}

	const parsed = new URL(validatedRegistry.raw);
	const { hostname: rawHostname } = extractAuthorityParts(validatedRegistry.raw);
	const hostnames = new Set<string>([parsed.hostname, rawHostname]);

	let result = text;
	for (const hostname of hostnames) {
		const pattern = new RegExp(
			String.raw`(https?:\/\/)[^/\s@]+@(?=${escapeRegExp(hostname)}(?::\d+)?(?![A-Za-z0-9._-]))`,
			'gi',
		);
		result = result.replace(pattern, '$1');
	}

	for (const secret of validatedRegistry.secrets) {
		result = result.replaceAll(secret, '***');
	}

	return result;
};
