/**
 * Minimal in-browser ZIP reader used by the skill importer.
 *
 * Skills are folders with a `SKILL.md` at their root, so the only thing
 * this needs to do is unzip the archive and hand back `File` objects whose
 * `webkitRelativePath` matches what a folder pick would produce.
 */

type Translate = (key: string) => string;

/**
 * Extracts a ZIP into files laid out under one skill-root folder.
 *
 * @param zip - The archive the user picked.
 * @param t - Translation lookup for user-facing validation errors.
 * @returns Files ready for the workspace skill upload.
 */
export async function extractSkillZip(zip: File, t: Translate): Promise<File[]> {
	const bytes = new Uint8Array(await zip.arrayBuffer());
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const decoder = new TextDecoder();

	// The end-of-central-directory record sits at the tail; scan back over
	// the (possibly empty) archive comment to find it.
	let eocd = -1;
	const floor = Math.max(0, bytes.length - 65557);
	for (let i = bytes.length - 22; i >= floor; i--) {
		if (view.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error(t('panel.skill.zipInvalid'));

	const total = view.getUint16(eocd + 10, true);
	let cursor = view.getUint32(eocd + 16, true);
	const entries: { path: string; data: Uint8Array }[] = [];

	for (let i = 0; i < total; i++) {
		if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
			break;
		}
		const method = view.getUint16(cursor + 10, true);
		const compressedSize = view.getUint32(cursor + 20, true);
		const nameLength = view.getUint16(cursor + 28, true);
		const extraLength = view.getUint16(cursor + 30, true);
		const commentLength = view.getUint16(cursor + 32, true);
		const localOffset = view.getUint32(cursor + 42, true);
		const rawName = decoder.decode(
			bytes.subarray(cursor + 46, cursor + 46 + nameLength),
		);
		cursor += 46 + nameLength + extraLength + commentLength;

		const path = rawName.replace(/\\/g, '/').replace(/^\.?\//, '');
		if (
			!path ||
			path.endsWith('/') ||
			path.startsWith('__MACOSX/') ||
			path.split('/').includes('.DS_Store')
		) {
			continue;
		}
		if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
			throw new Error(t('panel.skill.zipInvalid'));
		}

		const localNameLength = view.getUint16(localOffset + 26, true);
		const localExtraLength = view.getUint16(localOffset + 28, true);
		const start = localOffset + 30 + localNameLength + localExtraLength;
		const compressed = bytes.subarray(start, start + compressedSize);

		let data: Uint8Array;
		if (method === 0) {
			data = compressed.slice();
		} else if (method === 8) {
			data = await inflateRaw(compressed);
		} else {
			throw new Error(t('panel.skill.zipUnsupported'));
		}
		entries.push({ path, data });
	}

	if (entries.length === 0) throw new Error(t('panel.skill.zipEmpty'));

	// Normalise to one top-level folder so the upload manifest matches
	// what a folder pick produces. If SKILL.md is nested, trim to its
	// parent so it ends up at the skill root.
	const hasRootFiles = entries.some((entry) => !entry.path.includes('/'));
	const roots = new Set(entries.map((entry) => entry.path.split('/')[0]));
	const zipRoot = zip.name.replace(/\.zip$/i, '') || 'skill';
	const wrap = hasRootFiles || roots.size > 1;
	const wrapped = entries.map((entry) => ({
		path: wrap ? `${zipRoot}/${entry.path}` : entry.path,
		data: entry.data,
	}));

	const manifest = wrapped
		.filter((entry) => /(^|\/)SKILL\.md$/i.test(entry.path))
		.sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0];
	if (!manifest) throw new Error(t('panel.skill.zipMissingManifest'));

	const manifestDir = manifest.path.split('/').slice(0, -1).join('/');
	const skillRoot = manifestDir ? manifestDir.split('/').pop() : zipRoot;
	if (!skillRoot) throw new Error(t('panel.skill.zipMissingManifest'));

	return wrapped
		.filter((entry) => !manifestDir || entry.path.startsWith(`${manifestDir}/`))
		.map((entry) => {
			const relative = manifestDir
				? entry.path.slice(manifestDir.length + 1)
				: entry.path;
			const name = relative.split('/').pop() ?? relative;
			const file = new File([new Uint8Array(entry.data)], name);
			// The upload reads this, not just `name`.
			Object.defineProperty(file, 'webkitRelativePath', {
				value: `${skillRoot}/${relative}`,
			});
			return file;
		});
}

/** Inflates a raw DEFLATE stream using the platform's built-in decoder. */
async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([new Uint8Array(data)])
		.stream()
		.pipeThrough(new DecompressionStream('deflate-raw'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}
