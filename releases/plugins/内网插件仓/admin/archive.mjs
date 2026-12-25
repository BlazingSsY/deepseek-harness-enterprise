import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const localRuntime = fileURLToPath(new URL('../runtime/package.json', import.meta.url));
const require = createRequire(fs.existsSync(localRuntime) ? localRuntime : '/opt/warehouse/runtime/package.json');
const tar = require('tar-stream');
export const semver = require('semver');

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function validPackageName(value) {
  return typeof value === 'string' && value.length <= 214 &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value);
}

export async function inspectArchive(bytes, maxUnpackedBytes) {
  let unpacked;
  try {
    unpacked = gunzipSync(bytes, { maxOutputLength: maxUnpackedBytes });
  } catch {
    throw new ApiError(400, 'INVALID_GZIP', '文件不是有效的 .tgz，或解压大小超过限制。');
  }
  if (unpacked.length % 512 !== 0) throw new ApiError(400, 'INVALID_TAR', '归档长度不符合 tar 格式。');
  const paths = new Set();
  let manifestBytes;
  let fileCount = 0;
  await new Promise((resolve, reject) => {
    const extract = tar.extract();
    extract.on('error', () => reject(new ApiError(400, 'UNSAFE_ARCHIVE', '归档格式无效，或包含链接、重复文件、不安全路径。')));
    extract.on('finish', resolve);
    extract.on('entry', (header, stream, next) => {
      // The extractor reports failures; the entry stream receives the same error too.
      stream.on('error', () => {});
      const name = header.name;
      const parts = name.replace(/\/$/, '').split('/');
      if (typeof name !== 'string' || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name) || name.startsWith('/') || /^[A-Za-z]:/.test(parts[1] ?? '') ||
          parts[0] !== 'package' || parts.some(p => !p || p === '.' || p === '..') ||
          !['file', 'directory'].includes(header.type) || paths.has(name.replace(/\/$/, '')) ||
          !Number.isSafeInteger(header.size) || header.size < 0 || header.size > maxUnpackedBytes || ++fileCount > 10000) {
        extract.destroy(new Error('Unsafe tar entry'));
        stream.resume();
        return;
      }
      paths.add(name.replace(/\/$/, ''));
      if (name === 'package/package.json') {
        if (header.type !== 'file' || header.size > 256 * 1024) {
          extract.destroy(new Error('Invalid manifest'));
          stream.resume();
          return;
        }
        const chunks = [];
        stream.on('data', chunk => chunks.push(chunk));
        stream.on('end', () => { manifestBytes = Buffer.concat(chunks); next(); });
      } else {
        stream.on('end', next);
        stream.resume();
      }
    });
    extract.end(unpacked);
  });
  let manifest;
  try { manifest = JSON.parse(manifestBytes?.toString('utf8')); }
  catch { throw new ApiError(400, 'INVALID_MANIFEST', '归档必须包含有效的 package/package.json。'); }
  if (!manifest || Array.isArray(manifest) || typeof manifest !== 'object' ||
      !validPackageName(manifest.name) || typeof manifest.version !== 'string' ||
      manifest.version.length > 128 || semver.valid(manifest.version) !== manifest.version) {
    throw new ApiError(400, 'INVALID_MANIFEST', 'npm 包名或版本无效。');
  }
  const dependencyMap = new Map();
  const unsupportedDependencies = [];
  for (const [field, optional] of [['dependencies', false], ['optionalDependencies', true]]) {
    const values = manifest[field];
    if (values === undefined) continue;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new ApiError(400, 'INVALID_MANIFEST', '依赖声明必须是名称与版本范围的对象。');
    }
    for (const [name, range] of Object.entries(values)) {
      if (!validPackageName(name) || typeof range !== 'string' || range.length > 200 || !semver.validRange(range)) {
        unsupportedDependencies.push({ name, range: String(range).slice(0, 200) });
      }
      dependencyMap.set(name, { name, range, optional });
    }
  }
  const lifecycleScripts = ['preinstall', 'install', 'postinstall'].filter(key => manifest.scripts?.[key]);
  return {
    manifest, fileCount, unpackedBytes: unpacked.length,
    dependencies: [...dependencyMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    lifecycleScripts, unsupportedDependencies,
  };
}
