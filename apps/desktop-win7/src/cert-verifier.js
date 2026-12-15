'use strict';

const crypto = require('crypto');
const net = require('net');

const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * Normalize hostname for comparison (lowercase, strip trailing dot & IPv6 brackets).
 * @param {string} hostname
 * @returns {string}
 */
function normalizeHostname(hostname) {
  if (typeof hostname !== 'string') return '';
  let value = hostname.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  while (value.endsWith('.')) {
    value = value.slice(0, -1);
  }
  return value;
}

/**
 * Extract all PEM certificate blocks from a PEM string or Buffer.
 * @param {string | Buffer} pemInput
 * @returns {string[]}
 */
function extractPemBlocks(pemInput) {
  if (!pemInput) return [];
  const text = Buffer.isBuffer(pemInput) ? pemInput.toString('utf8') : String(pemInput);
  const matches = text.match(CERT_BLOCK_RE);
  return matches ? matches.map((block) => block.trim()) : [];
}

/**
 * Parse one or more X509Certificate objects from PEM string(s).
 * @param {string | Buffer | string[]} pemInput
 * @returns {crypto.X509Certificate[]}
 */
function parseX509Certificates(pemInput) {
  const blocks = Array.isArray(pemInput)
    ? pemInput.flatMap((item) => extractPemBlocks(item))
    : extractPemBlocks(pemInput);

  return blocks.map((block) => new crypto.X509Certificate(block));
}

/**
 * Check whether an X509Certificate is valid at the given timestamp.
 * @param {crypto.X509Certificate} cert
 * @param {number} nowMs
 * @returns {boolean}
 */
function isCertificateWithinValidity(cert, nowMs) {
  const fromMs = Date.parse(cert.validFrom);
  const toMs = Date.parse(cert.validTo);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return false;
  }
  return nowMs >= fromMs && nowMs <= toMs;
}

/**
 * Verify whether a leaf certificate matches the given hostname or IP address.
 * @param {crypto.X509Certificate} leafCert
 * @param {string} normalizedHost
 * @returns {boolean}
 */
function matchesCertificateIdentity(leafCert, normalizedHost) {
  if (!normalizedHost) return false;
  if (net.isIP(normalizedHost) !== 0) {
    return Boolean(leafCert.checkIP(normalizedHost));
  }
  return Boolean(leafCert.checkHost(normalizedHost, { subject: 'default' }));
}

/**
 * Verify that leafCert chains up to one of the trusted embedded CA certificates,
 * checking cryptographic signatures and validity periods at every link.
 * @param {crypto.X509Certificate} leafCert
 * @param {crypto.X509Certificate[]} intermediates
 * @param {crypto.X509Certificate[]} caCerts
 * @param {number} nowMs
 * @returns {{ ok: boolean, reason: string }}
 */
function verifyCertificateChain(leafCert, intermediates, caCerts, nowMs) {
  if (!isCertificateWithinValidity(leafCert, nowMs)) {
    return { ok: false, reason: 'leaf_expired_or_not_yet_valid' };
  }

  const validCas = caCerts.filter(
    (ca) => ca.ca === true && isCertificateWithinValidity(ca, nowMs),
  );
  if (validCas.length === 0) {
    return { ok: false, reason: 'no_valid_ca' };
  }

  // Direct verification against any valid trusted CA (must have CA:TRUE and matching issuer)
  for (const ca of validCas) {
    try {
      if (leafCert.checkIssued(ca) && leafCert.verify(ca.publicKey)) {
        return { ok: true, reason: 'verified_direct' };
      }
    } catch (_) {
      // Try next CA
    }
  }

  // Chain verification through intermediates (each intermediate MUST have CA:TRUE)
  const validIntermediates = intermediates.filter(
    (cert) =>
      cert.ca === true
      && cert.fingerprint256 !== leafCert.fingerprint256
      && isCertificateWithinValidity(cert, nowMs),
  );
  if (validIntermediates.length === 0) {
    return { ok: false, reason: 'untrusted_issuer' };
  }

  const visited = new Set([leafCert.fingerprint256]);
  let frontier = [leafCert];
  const MAX_CHAIN_DEPTH = 6;

  for (let depth = 0; depth < MAX_CHAIN_DEPTH && frontier.length > 0; depth += 1) {
    const nextFrontier = [];
    for (const current of frontier) {
      for (const candidate of validIntermediates) {
        if (visited.has(candidate.fingerprint256)) continue;
        let signed = false;
        try {
          signed = current.checkIssued(candidate) && current.verify(candidate.publicKey);
        } catch (_) {
          signed = false;
        }
        if (!signed) continue;

        // Check if this intermediate is issued and signed by any trusted CA
        for (const ca of validCas) {
          try {
            if (candidate.checkIssued(ca) && candidate.verify(ca.publicKey)) {
              return { ok: true, reason: 'verified_chain' };
            }
          } catch (_) {
            // Continue searching
          }
        }
        visited.add(candidate.fingerprint256);
        nextFrontier.push(candidate);
      }
    }
    frontier = nextFrontier;
  }

  return { ok: false, reason: 'untrusted_issuer' };
}

/**
 * Strictly verify a TLS certificate for Electron's setCertificateVerifyProc contract.
 *
 * Return codes follow Chromium / Electron net_error semantics:
 *   0  -> Accept (strictly verified against embedded enterprise CA)
 *  -2  -> Reject (target host failed signature, hostname/IP, or validity check)
 *  -3  -> Defer to Chromium / OS default certificate verification (non-target host)
 *
 * @param {object} params
 * @param {string} params.hostname
 * @param {string | Buffer} params.certificateData
 * @param {Array<string | Buffer>} [params.issuerCertChain]
 * @param {string[] | Set<string>} params.targetHostnames
 * @param {crypto.X509Certificate[]} params.caCerts
 * @param {number} [params.now]
 * @returns {{ code: 0 | -2 | -3, reason: string }}
 */
function verifyCertificateForHost({
  hostname,
  certificateData,
  issuerCertChain = [],
  targetHostnames,
  caCerts,
  now = Date.now(),
}) {
  const normalizedHost = normalizeHostname(hostname);
  const targets = new Set(
    Array.from(targetHostnames || [], (item) => normalizeHostname(item)).filter(Boolean),
  );

  if (!targets.has(normalizedHost)) {
    return { code: -3, reason: 'non_target_host' };
  }

  if (!Array.isArray(caCerts) || caCerts.length === 0) {
    return { code: -2, reason: 'missing_embedded_ca' };
  }

  let parsedCerts;
  try {
    parsedCerts = parseX509Certificates(certificateData);
  } catch (_) {
    return { code: -2, reason: 'invalid_certificate_pem' };
  }

  if (parsedCerts.length === 0) {
    return { code: -2, reason: 'empty_certificate' };
  }

  const leafCert = parsedCerts[0];
  const intermediates = parsedCerts.slice(1);

  if (Array.isArray(issuerCertChain)) {
    for (const raw of issuerCertChain) {
      try {
        intermediates.push(...parseX509Certificates(raw));
      } catch (_) {
        // Ignore malformed optional intermediate entries
      }
    }
  }

  if (!matchesCertificateIdentity(leafCert, normalizedHost)) {
    return { code: -2, reason: 'hostname_mismatch' };
  }

  const chainResult = verifyCertificateChain(leafCert, intermediates, caCerts, now);
  if (!chainResult.ok) {
    return { code: -2, reason: chainResult.reason };
  }

  return { code: 0, reason: chainResult.reason };
}

/**
 * Walk Electron's request.certificate linked list (issuerCert) to collect PEM chain.
 * @param {object | undefined} electronCert
 * @returns {{ leafPem: string, issuerPems: string[] }}
 */
function extractElectronCertChain(electronCert) {
  if (!electronCert || typeof electronCert.data !== 'string') {
    return { leafPem: '', issuerPems: [] };
  }
  const leafPem = electronCert.data;
  const issuerPems = [];
  const seen = new Set([leafPem]);
  let cursor = electronCert.issuerCert;
  let guard = 0;

  while (cursor && typeof cursor.data === 'string' && guard < 10) {
    if (seen.has(cursor.data)) break;
    seen.add(cursor.data);
    issuerPems.push(cursor.data);
    cursor = cursor.issuerCert;
    guard += 1;
  }

  return { leafPem, issuerPems };
}

/**
 * Create a callback suitable for Electron's session.setCertificateVerifyProc.
 * @param {object} options
 * @param {() => string[] | Set<string>} options.getTargetHostnames
 * @param {() => string | Buffer | null} options.getCaPem
 * @param {(msg: string, meta?: object) => void} [options.logger]
 */
function createElectronCertVerifyProc({ getTargetHostnames, getCaPem, logger }) {
  let cachedPem = null;
  let cachedCaCerts = [];

  function resolveCaCerts() {
    const currentPem = getCaPem ? getCaPem() : null;
    if (!currentPem) {
      cachedPem = null;
      cachedCaCerts = [];
      return [];
    }
    const pemStr = Buffer.isBuffer(currentPem) ? currentPem.toString('utf8') : String(currentPem);
    if (pemStr !== cachedPem) {
      cachedPem = pemStr;
      try {
        cachedCaCerts = parseX509Certificates(pemStr);
      } catch (_) {
        cachedCaCerts = [];
      }
    }
    return cachedCaCerts;
  }

  return function certificateVerifyProc(request, callback) {
    try {
      const targetHostnames = typeof getTargetHostnames === 'function' ? getTargetHostnames() : [];
      const { leafPem, issuerPems } = extractElectronCertChain(request && request.certificate);
      const result = verifyCertificateForHost({
        hostname: request && request.hostname,
        certificateData: leafPem,
        issuerCertChain: issuerPems,
        targetHostnames,
        caCerts: resolveCaCerts(),
      });

      if (logger && result.code === -2) {
        logger('Rejected TLS certificate for target host', {
          hostname: request && request.hostname,
          reason: result.reason,
        });
      }
      callback(result.code);
    } catch (err) {
      if (logger) {
        logger('Certificate verification threw unexpected error', {
          hostname: request && request.hostname,
          error: err && err.message,
        });
      }
      callback(-2);
    }
  };
}

module.exports = {
  normalizeHostname,
  extractPemBlocks,
  parseX509Certificates,
  isCertificateWithinValidity,
  matchesCertificateIdentity,
  verifyCertificateChain,
  verifyCertificateForHost,
  extractElectronCertChain,
  createElectronCertVerifyProc,
};
