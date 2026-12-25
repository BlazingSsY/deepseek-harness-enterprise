'use strict';

const crypto = require('crypto');

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(numOrBuf) {
  let buf;
  if (Buffer.isBuffer(numOrBuf)) {
    buf = Buffer.from(numOrBuf);
  } else {
    const num = Number(numOrBuf);
    if (!Number.isFinite(num) || num < 0) {
      throw new Error('DER INTEGER requires a non-negative number or Buffer');
    }
    if (Math.trunc(num) === 0) {
      buf = Buffer.from([0x00]);
    } else {
      let hex = Math.trunc(num).toString(16);
      if (hex.length % 2 !== 0) hex = `0${hex}`;
      buf = Buffer.from(hex, 'hex');
    }
  }
  if (buf.length === 0) buf = Buffer.from([0x00]);
  // DER INTEGER must be minimally encoded: strip redundant leading zero octets,
  // then prepend a single 0x00 only when the first significant byte has its high bit set.
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) start += 1;
  buf = buf.subarray(start);
  if (buf.length === 0) buf = Buffer.from([0x00]);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOctetString(buf) {
  return derTag(0x04, buf);
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map((p) => Number(p));
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(str) {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derName(commonName) {
  return derSequence([
    derSet([derSequence([derOid('2.5.4.3'), derUtf8String(commonName)])]),
  ]);
}

function derSha256WithRsaAlgId() {
  return derSequence([derOid('1.2.840.113549.1.1.11'), derNull()]);
}

function encodeExtension(oid, valueDer, critical = false) {
  const items = [derOid(oid)];
  if (critical) items.push(derTag(0x01, Buffer.from([0xff])));
  items.push(derOctetString(valueDer));
  return derSequence(items);
}

function buildSanExtension(dnsNames = [], ipAddresses = []) {
  const generalNames = [];
  for (const dns of dnsNames) {
    generalNames.push(derTag(0x82, Buffer.from(dns, 'ascii')));
  }
  for (const ip of ipAddresses) {
    const octets = ip.split('.').map((n) => Number(n));
    generalNames.push(derTag(0x87, Buffer.from(octets)));
  }
  return encodeExtension('2.5.29.17', derSequence(generalNames), false);
}

function buildBasicConstraintsExtension(isCa) {
  const seq = isCa ? derSequence([derTag(0x01, Buffer.from([0xff]))]) : derSequence([]);
  return encodeExtension('2.5.29.19', seq, true);
}

const EKU_NAME_TO_OID = {
  serverAuth: '1.3.6.1.5.5.7.3.1',
  clientAuth: '1.3.6.1.5.5.7.3.2',
  codeSigning: '1.3.6.1.5.5.7.3.3',
  emailProtection: '1.3.6.1.5.5.7.3.4',
  timeStamping: '1.3.6.1.5.5.7.3.8',
  anyExtendedKeyUsage: '2.5.29.37.0',
};

function buildExtendedKeyUsageExtension(purposeList) {
  const oids = (Array.isArray(purposeList) ? purposeList : [purposeList])
    .map((item) => EKU_NAME_TO_OID[item] || String(item))
    .filter((item) => /^\d+(?:\.\d+)+$/u.test(item));
  return encodeExtension('2.5.29.37', derSequence(oids.map((oid) => derOid(oid))), false);
}

function derToPem(derBuf) {
  const b64 = derBuf.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/**
 * Generate a test RSA keypair + X.509 v3 certificate signed by issuer (or self-signed).
 */
function createTestCertificate({
  commonName,
  issuerCommonName = commonName,
  issuerPrivateKey = null,
  isCa = false,
  dnsNames = [],
  ipAddresses = [],
  extendedKeyUsage = null,
  eku = null,
  serialNumber = null,
  notBefore = new Date(Date.now() - 60 * 60 * 1000),
  notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000),
}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });

  const signingKey = issuerPrivateKey || privateKey;
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });

  const extensions = [buildBasicConstraintsExtension(isCa)];
  if (dnsNames.length > 0 || ipAddresses.length > 0) {
    extensions.push(buildSanExtension(dnsNames, ipAddresses));
  }
  const ekuValue = extendedKeyUsage !== null && extendedKeyUsage !== undefined ? extendedKeyUsage : eku;
  if (ekuValue !== null && ekuValue !== undefined) {
    extensions.push(buildExtendedKeyUsageExtension(ekuValue));
  }

  const serialValue = serialNumber !== null && serialNumber !== undefined
    ? serialNumber
    : crypto.randomBytes(12);
  const tbs = derSequence([
    derTag(0xa0, derInteger(2)), // v3
    derInteger(serialValue),
    derSha256WithRsaAlgId(),
    derName(issuerCommonName),
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    derName(commonName),
    spkiDer,
    derTag(0xa3, derSequence(extensions)),
  ]);

  const signature = crypto.sign('sha256', tbs, signingKey);
  const certDer = derSequence([tbs, derSha256WithRsaAlgId(), derBitString(signature)]);

  return {
    pem: derToPem(certDer),
    privateKey,
    publicKey,
    commonName,
  };
}

module.exports = {
  createTestCertificate,
};
