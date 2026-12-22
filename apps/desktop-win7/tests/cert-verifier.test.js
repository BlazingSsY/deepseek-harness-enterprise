'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createTestCertificate } = require('./x509-test-helper');
const {
  parseX509Certificates,
  verifyCertificateForHost,
  createElectronCertVerifyProc,
} = require('../src/cert-verifier');

const rootCa = createTestCertificate({
  commonName: 'Enterprise Test Root CA',
  isCa: true,
});

const rogueCa = createTestCertificate({
  commonName: 'Rogue Untrusted CA',
  isCa: true,
});

const intermediateCa = createTestCertificate({
  commonName: 'Enterprise Intermediate CA',
  issuerCommonName: rootCa.commonName,
  issuerPrivateKey: rootCa.privateKey,
  isCa: true,
});

const validLeaf = createTestCertificate({
  commonName: 'harness.jz',
  issuerCommonName: rootCa.commonName,
  issuerPrivateKey: rootCa.privateKey,
  dnsNames: ['harness.jz'],
});

const chainedLeaf = createTestCertificate({
  commonName: 'harness.jz',
  issuerCommonName: intermediateCa.commonName,
  issuerPrivateKey: intermediateCa.privateKey,
  dnsNames: ['harness.jz'],
  // Regression guard: leading zero byte followed by a low high-bit byte used to produce
  // a non-minimal DER INTEGER serial that OpenSSL 3 rejects as illegal padding.
  serialNumber: Buffer.from([0x00, 0x7f, 0x01]),
});

const rogueLeaf = createTestCertificate({
  commonName: 'harness.jz',
  issuerCommonName: rogueCa.commonName,
  issuerPrivateKey: rogueCa.privateKey,
  dnsNames: ['harness.jz'],
});

const wrongHostLeaf = createTestCertificate({
  commonName: 'other.internal.jz',
  issuerCommonName: rootCa.commonName,
  issuerPrivateKey: rootCa.privateKey,
  dnsNames: ['other.internal.jz'],
});

const expiredLeaf = createTestCertificate({
  commonName: 'harness.jz',
  issuerCommonName: rootCa.commonName,
  issuerPrivateKey: rootCa.privateKey,
  dnsNames: ['harness.jz'],
  notBefore: new Date(Date.now() - 48 * 60 * 60 * 1000),
  notAfter: new Date(Date.now() - 60 * 60 * 1000),
});

const ipLeaf = createTestCertificate({
  commonName: '10.20.30.40',
  issuerCommonName: rootCa.commonName,
  issuerPrivateKey: rootCa.privateKey,
  ipAddresses: ['10.20.30.40'],
});

const trustedCas = parseX509Certificates(rootCa.pem);

test('accepts valid certificate signed directly by embedded enterprise CA', () => {
  const result = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: validLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, 0);
  assert.equal(result.reason, 'verified_direct');
});

test('accepts valid certificate chained via intermediate CA to embedded root CA', () => {
  const result = verifyCertificateForHost({
    hostname: 'HARNESS.JZ.',
    certificateData: chainedLeaf.pem,
    issuerCertChain: [intermediateCa.pem],
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, 0);
  assert.equal(result.reason, 'verified_chain');
});

test('rejects certificate signed by a rogue/forged CA (-2)', () => {
  const result = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: rogueLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, -2);
  assert.equal(result.reason, 'untrusted_issuer');
});

test('rejects certificate with mismatched hostname (-2)', () => {
  const result = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: wrongHostLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, -2);
  assert.equal(result.reason, 'hostname_mismatch');
});

test('rejects expired leaf certificate even when signed by trusted CA (-2)', () => {
  const result = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: expiredLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, -2);
  assert.equal(result.reason, 'leaf_expired_or_not_yet_valid');
});

test('supports strict IP SAN verification for intranet IP targets', () => {
  const ok = verifyCertificateForHost({
    hostname: '10.20.30.40',
    certificateData: ipLeaf.pem,
    targetHostnames: ['10.20.30.40'],
    caCerts: trustedCas,
  });
  assert.equal(ok.code, 0);

  const mismatch = verifyCertificateForHost({
    hostname: '10.20.30.41',
    certificateData: ipLeaf.pem,
    targetHostnames: ['10.20.30.41'],
    caCerts: trustedCas,
  });
  assert.equal(mismatch.code, -2);
  assert.equal(mismatch.reason, 'hostname_mismatch');
});

test('defers non-target hostnames to Chromium/OS default verification (-3)', () => {
  const result = verifyCertificateForHost({
    hostname: 'www.example.com',
    certificateData: rogueLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, -3);
  assert.equal(result.reason, 'non_target_host');
});

test('createElectronCertVerifyProc walks issuerCert chain and invokes callback properly', () => {
  const verifyProc = createElectronCertVerifyProc({
    getTargetHostnames: () => ['harness.jz'],
    getCaPem: () => rootCa.pem,
  });

  const codes = [];
  verifyProc(
    {
      hostname: 'harness.jz',
      certificate: {
        data: chainedLeaf.pem,
        issuerCert: {
          data: intermediateCa.pem,
        },
      },
    },
    (code) => codes.push(code),
  );

  verifyProc(
    {
      hostname: 'harness.jz',
      certificate: { data: rogueLeaf.pem },
    },
    (code) => codes.push(code),
  );

  verifyProc(
    {
      hostname: 'other-public-site.org',
      certificate: { data: rogueLeaf.pem },
    },
    (code) => codes.push(code),
  );

  assert.deepEqual(codes, [0, -2, -3]);
});

test('B3: rejects MITM leaf signed by a non-CA leaf certificate issued by the same trusted root (-2)', () => {
  const nonCaLeafUnderTrustedRoot = createTestCertificate({
    commonName: 'compromised-service.jz',
    issuerCommonName: rootCa.commonName,
    issuerPrivateKey: rootCa.privateKey,
    isCa: false,
    dnsNames: ['compromised-service.jz'],
  });

  const spoofedHarnessLeaf = createTestCertificate({
    commonName: 'harness.jz',
    issuerCommonName: nonCaLeafUnderTrustedRoot.commonName,
    issuerPrivateKey: nonCaLeafUnderTrustedRoot.privateKey,
    isCa: false,
    dnsNames: ['harness.jz'],
  });

  const result = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: spoofedHarnessLeaf.pem,
    issuerCertChain: [nonCaLeafUnderTrustedRoot.pem],
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(result.code, -2);
  assert.equal(result.reason, 'untrusted_issuer');
});

test('B3: rejects non-CA certificate placed directly in caCerts list (-2)', () => {
  const nonCaCerts = parseX509Certificates(validLeaf.pem);
  const result = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: validLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: nonCaCerts,
  });
  assert.equal(result.code, -2);
  assert.equal(result.reason, 'no_valid_ca');
});

test('P2: rejects leaf certificate with EKU present but missing serverAuth (-2)', () => {
  const clientAuthOnlyLeaf = createTestCertificate({
    commonName: 'harness.jz',
    issuerCommonName: rootCa.commonName,
    issuerPrivateKey: rootCa.privateKey,
    dnsNames: ['harness.jz'],
    extendedKeyUsage: ['clientAuth'],
  });
  const rejected = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: clientAuthOnlyLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(rejected.code, -2);
  assert.equal(rejected.reason, 'leaf_eku_missing_server_auth');

  const codeSigningOnlyLeaf = createTestCertificate({
    commonName: 'harness.jz',
    issuerCommonName: rootCa.commonName,
    issuerPrivateKey: rootCa.privateKey,
    dnsNames: ['harness.jz'],
    eku: ['codeSigning'],
  });
  const codeSigningRejected = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: codeSigningOnlyLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(codeSigningRejected.code, -2);
  assert.equal(codeSigningRejected.reason, 'leaf_eku_missing_server_auth');

  const verifyProc = createElectronCertVerifyProc({
    getTargetHostnames: () => ['harness.jz'],
    getCaPem: () => rootCa.pem,
  });
  const procCodes = [];
  verifyProc(
    {
      hostname: 'harness.jz',
      certificate: { data: clientAuthOnlyLeaf.pem },
    },
    (code) => procCodes.push(code),
  );
  assert.deepEqual(procCodes, [-2]);
});

test('DER INTEGER serial encoding handles zero-prefixed and high-bit boundary lengths deterministically', () => {
  const serialCases = [
    Buffer.from([0x00]),
    Buffer.from([0x00, 0x00]),
    Buffer.from([0x00, 0x01]),
    Buffer.from([0x00, 0x7f, 0x01]),
    Buffer.from([0x00, 0x80, 0x01]),
    Buffer.from([0x00, 0x00, 0x80]),
    Buffer.from([0x00, 0x00, 0x7f]),
    Buffer.from([0x7f]),
    Buffer.from([0x80]),
    Buffer.from([0xff]),
    Buffer.from([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    Buffer.from([0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09]),
  ];
  for (const serialNumber of serialCases) {
    const leaf = createTestCertificate({
      commonName: 'harness.jz',
      issuerCommonName: intermediateCa.commonName,
      issuerPrivateKey: intermediateCa.privateKey,
      dnsNames: ['harness.jz'],
      serialNumber,
    });
    assert.doesNotThrow(
      () => new crypto.X509Certificate(leaf.pem),
      `serial ${serialNumber.toString('hex')} must be valid DER`,
    );
    const result = verifyCertificateForHost({
      hostname: 'harness.jz',
      certificateData: leaf.pem,
      issuerCertChain: [intermediateCa.pem],
      targetHostnames: ['harness.jz'],
      caCerts: trustedCas,
    });
    assert.equal(
      result.code,
      0,
      `serial ${serialNumber.toString('hex')} should verify via intermediate CA (got ${result.reason})`,
    );
    assert.equal(result.reason, 'verified_chain');
  }
});

test('P2: accepts leaf certificate whose EKU includes serverAuth (explicit or combined)', () => {
  const serverAuthLeaf = createTestCertificate({
    commonName: 'harness.jz',
    issuerCommonName: rootCa.commonName,
    issuerPrivateKey: rootCa.privateKey,
    dnsNames: ['harness.jz'],
    extendedKeyUsage: ['serverAuth'],
  });
  const accepted = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: serverAuthLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(accepted.code, 0);
  assert.equal(accepted.reason, 'verified_direct');

  const combinedLeaf = createTestCertificate({
    commonName: 'harness.jz',
    issuerCommonName: rootCa.commonName,
    issuerPrivateKey: rootCa.privateKey,
    dnsNames: ['harness.jz'],
    extendedKeyUsage: ['clientAuth', 'serverAuth'],
  });
  const combined = verifyCertificateForHost({
    hostname: 'harness.jz',
    certificateData: combinedLeaf.pem,
    targetHostnames: ['harness.jz'],
    caCerts: trustedCas,
  });
  assert.equal(combined.code, 0);
});
