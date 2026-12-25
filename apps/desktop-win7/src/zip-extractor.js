'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP64_EOCD_RECORD_SIGNATURE = 0x06064b50;
const MAX_ZIP_COMMENT = 0xffff;
const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const UNIX_SYMLINK_MODE = 0o120000;

let crcTable = null;
function getCrcTable() {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEndOfCentralDirectory(buffer) {
  const minSize = 22;
  if (!Buffer.isBuffer(buffer) || buffer.length < minSize) {
    throw new Error('不是有效的 ZIP 文件（文件过小）');
  }
  const searchStart = Math.max(0, buffer.length - minSize - MAX_ZIP_COMMENT);
  for (let offset = buffer.length - minSize; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + minSize + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  throw new Error('不是有效的 ZIP 文件（未找到中央目录结束记录）');
}

const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;

function isWindowsReservedDeviceSegment(segment) {
  if (typeof segment !== 'string' || !segment) return false;
  const trimmed = segment.replace(/[. ]+$/g, '');
  const baseName = trimmed.split('.')[0].trim().toUpperCase();
  return WINDOWS_RESERVED_DEVICE_RE.test(baseName);
}

function isUnsafeEntryName(rawName) {
  if (typeof rawName !== 'string' || rawName.length === 0) return true;
  if (rawName.includes('\u0000')) return true;
  if (rawName.startsWith('/') || rawName.startsWith('\\')) return true;
  if (/^[a-zA-Z]:/.test(rawName)) return true;
  const normalized = rawName.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment === '..') return true;
    if (segment.includes(':')) return true;
    if (isWindowsReservedDeviceSegment(segment)) return true;
  }
  return false;
}

function assertSafeEntryName(rawName) {
  if (isUnsafeEntryName(rawName)) {
    throw new Error(`检测到不安全的 ZIP 条目路径（已阻止路径穿越、保留设备名或非法冒号）: ${String(rawName)}`);
  }
  const normalized = rawName.replace(/\\/g, '/');
  const trimmed = normalized.replace(/^\.\/+/, '');
  if (!trimmed) return '';
  return trimmed;
}

function resolveSafeTarget(destDir, relativeName) {
  const root = path.resolve(destDir);
  const target = path.resolve(root, relativeName);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`ZIP 条目解压目标越界（已阻止路径穿越）: ${relativeName}`);
  }
  return target;
}

function parseCentralDirectory(buffer) {
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (
    eocdOffset >= 20
    && buffer.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIGNATURE
  ) {
    throw new Error('不支持 Zip64 格式的 ZIP 更新包');
  }
  if (
    eocdOffset >= 56
    && buffer.readUInt32LE(eocdOffset - 56) === ZIP64_EOCD_RECORD_SIGNATURE
  ) {
    throw new Error('不支持 Zip64 格式的 ZIP 更新包');
  }
  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff
    || centralDisk === 0xffff
    || entriesOnDisk === 0xffff
    || totalEntries === 0xffff
    || centralDirSize === 0xffffffff
    || centralDirOffset === 0xffffffff
  ) {
    throw new Error('不支持 Zip64 格式的 ZIP 更新包');
  }
  if (diskNumber !== 0 || centralDisk !== 0) {
    throw new Error('不支持分卷 ZIP 更新包');
  }
  if (centralDirOffset + centralDirSize > buffer.length) {
    throw new Error('ZIP 中央目录位置无效或文件已损坏');
  }

  const entries = [];
  let cursor = centralDirOffset;
  const centralEnd = centralDirOffset + centralDirSize;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralEnd) {
      throw new Error('ZIP 中央目录条目已损坏');
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error('ZIP 中央目录签名无效');
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const entryCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const diskStart = buffer.readUInt16LE(cursor + 34);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (
      compressedSize === 0xffffffff
      || uncompressedSize === 0xffffffff
      || localHeaderOffset === 0xffffffff
      || diskStart === 0xffff
      || fileNameLength === 0xffff
      || extraLength === 0xffff
      || commentLength === 0xffff
    ) {
      throw new Error('不支持 Zip64 格式的 ZIP 更新包');
    }

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLength;
    if (nameEnd + extraLength + commentLength > centralEnd) {
      throw new Error('ZIP 中央目录条目长度越界');
    }

    const nameBuffer = buffer.slice(nameStart, nameEnd);
    const name = nameBuffer.toString('utf8');
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    const isSymlink = fileType === UNIX_SYMLINK_MODE;
    const isDirectory =
      name.endsWith('/') || fileType === 0o040000 || (fileType === 0 && (externalAttrs & 0x10) !== 0);

    if (flags & ENCRYPTED_FLAG) {
      throw new Error(`不支持加密的 ZIP 条目: ${name}`);
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`不支持的 ZIP 压缩算法 (method=${method}): ${name}`);
    }
    if (isSymlink) {
      throw new Error(`检测到符号链接条目（已拒绝解压）: ${name}`);
    }

    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_SIGNATURE) {
      throw new Error(`ZIP 本地文件头签名无效: ${name}`);
    }
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > buffer.length) {
      throw new Error(`ZIP 条目数据长度越界: ${name}`);
    }

    entries.push({
      name,
      flags,
      isUtf8: (flags & UTF8_FLAG) !== 0,
      method,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      externalAttrs,
      isDirectory,
      localHeaderOffset,
      dataOffset,
    });

    cursor = nameEnd + extraLength + commentLength;
  }

  return entries;
}

function parseZipEntries(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return parseCentralDirectory(buffer);
}

function createZipBombError(message) {
  const err = new Error(message);
  err.code = 'zip_bomb_limit';
  return err;
}

function extractEntryData(buffer, entry, maxOutputBytes) {
  const compressed = buffer.slice(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let data;
  if (entry.method === 0) {
    if (compressed.length > maxOutputBytes) {
      throw createZipBombError(`ZIP 解压总量超过安全上限（已拦截疑似 Zip-Bomb）: ${entry.name}`);
    }
    data = Buffer.from(compressed);
  } else {
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, maxOutputBytes) });
    } catch (err) {
      if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength/i.test(err.message || ''))) {
        throw createZipBombError(`ZIP 解压总量超过安全上限（已拦截疑似 Zip-Bomb）: ${entry.name}`);
      }
      throw err;
    }
  }
  if (entry.uncompressedSize !== 0xffffffff && data.length !== entry.uncompressedSize) {
    throw new Error(`ZIP 条目解压后大小不匹配: ${entry.name}`);
  }
  if (entry.crc32 !== 0 && crc32(data) !== entry.crc32) {
    throw new Error(`ZIP 条目 CRC32 校验失败: ${entry.name}`);
  }
  return data;
}

function extractZipBuffer(input, destDir, options = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const rootDir = path.resolve(destDir);
  const maxTotalBytes = Number.isFinite(Number(options.maxTotalBytes)) && Number(options.maxTotalBytes) > 0
    ? Math.floor(Number(options.maxTotalBytes))
    : DEFAULT_MAX_TOTAL_BYTES;
  fs.mkdirSync(rootDir, { recursive: true });

  const entries = parseCentralDirectory(buffer);

  // Validate every entry before writing anything to disk (fail closed on Zip-Slip).
  const planned = [];
  let declaredTotalBytes = 0;
  for (const entry of entries) {
    const safeRelative = assertSafeEntryName(entry.name);
    if (entry.isDirectory) {
      const target = safeRelative ? resolveSafeTarget(rootDir, safeRelative) : rootDir;
      planned.push({ entry, target, isDirectory: true });
      continue;
    }
    if (!safeRelative) {
      throw new Error(`ZIP 条目路径为空: ${entry.name}`);
    }
    const target = resolveSafeTarget(rootDir, safeRelative);
    if (target === rootDir) {
      throw new Error(`ZIP 条目不能覆盖解压根目录: ${entry.name}`);
    }
    declaredTotalBytes += entry.uncompressedSize;
    if (declaredTotalBytes > maxTotalBytes) {
      throw createZipBombError('ZIP 解压总量超过安全上限（已拦截疑似 Zip-Bomb）');
    }
    planned.push({ entry, target, isDirectory: false });
  }

  let extractedTotalBytes = 0;
  const extracted = [];
  for (const item of planned) {
    if (item.isDirectory) {
      fs.mkdirSync(item.target, { recursive: true });
      continue;
    }
    const remaining = maxTotalBytes - extractedTotalBytes;
    if (remaining <= 0) {
      throw createZipBombError('ZIP 解压总量超过安全上限（已拦截疑似 Zip-Bomb）');
    }
    fs.mkdirSync(path.dirname(item.target), { recursive: true });
    const data = extractEntryData(buffer, item.entry, remaining);
    extractedTotalBytes += data.length;
    if (extractedTotalBytes > maxTotalBytes) {
      throw createZipBombError('ZIP 解压总量超过安全上限（已拦截疑似 Zip-Bomb）');
    }
    fs.writeFileSync(item.target, data);
    extracted.push(path.relative(rootDir, item.target).replace(/\\/g, '/'));
  }
  return extracted;
}

function extractZip(zipFilePath, destDir, options = {}) {
  const buffer = fs.readFileSync(zipFilePath);
  return extractZipBuffer(buffer, destDir, options);
}

module.exports = {
  crc32,
  parseZipEntries,
  extractZipBuffer,
  extractZip,
  assertSafeEntryName,
  isWindowsReservedDeviceSegment,
  resolveSafeTarget,
  findEndOfCentralDirectory,
  DEFAULT_MAX_TOTAL_BYTES,
};
