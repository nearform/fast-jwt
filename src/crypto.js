'use strict'

const asn = require('asn1.js')
const {
  createHmac,
  createVerify,
  createSign,
  timingSafeEqual,
  createPublicKey,
  generateKeyPairSync,
  constants: {
    RSA_PKCS1_PSS_PADDING,
    RSA_PSS_SALTLEN_DIGEST,
    RSA_PKCS1_PADDING,
    RSA_PSS_SALTLEN_MAX_SIGN,
    RSA_PSS_SALTLEN_AUTO
  },
  sign: directSign,
  verify: directVerify
} = require('node:crypto')
const {
  inspect,
  types: { isAnyArrayBuffer }
} = require('node:util')
const { joseToDer, derToJose } = require('ecdsa-sig-formatter')
const Cache = require('mnemonist/lru-cache')
const { TokenError } = require('./error')

const base64UrlMatcher = /[=+/]/g
const encoderMap = { '=': '', '+': '-', '/': '_' }

const privateKeyPemMatcher = /^-----BEGIN(?: (RSA|EC|ENCRYPTED))? PRIVATE KEY-----/
const publicKeyPemMatcher = /^-----BEGIN(?: (RSA))? PUBLIC KEY-----/
const publicKeyX509CertMatcher = '-----BEGIN CERTIFICATE-----'
// kty values that identify asymmetric JWK key material (RFC 7518 / RFC 8037).
// "oct" (a genuine symmetric key) is deliberately excluded so raw HS* JWKs keep working.
const asymmetricJwkKtys = new Set(['RSA', 'EC', 'OKP'])
// Matches any PEM/certificate header regardless of its position in the string.
// Used to locate the start of a PEM block so that leading bytes (whitespace,
// control chars, zero-width unicode, comments, wrappers, ...) cannot push the
// header off position 0 and defeat the ^-anchored matchers above, which would
// misclassify an asymmetric key as an HMAC secret (algorithm confusion —
// GHSA-ww5h-9m49-7xx4, the incomplete-fix lineage of CVE-2023-48223 /
// CVE-2026-34950).
const pemBeginMatcher = /-----BEGIN [A-Z0-9 ]+?-----/
const privateKeysCache = new Cache(1000)
const publicKeysCache = new Cache(1000)

const hsAlgorithms = new Set(['HS256', 'HS384', 'HS512'])
const esAlgorithms = new Set(['ES256', 'ES384', 'ES512'])
const rsaAlgorithms = new Set(['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512'])
const edAlgorithms = new Set(['EdDSA'])
const edKeyTypes = ['ed25519', 'ed448']
const ecCurves = {
  '1.2.840.10045.3.1.7': { bits: '256', names: ['P-256', 'prime256v1'] },
  '1.3.132.0.10': { bits: '256', names: ['secp256k1'] },
  '1.3.132.0.34': { bits: '384', names: ['P-384', 'secp384r1'] },
  '1.3.132.0.35': { bits: '512', names: ['P-521', 'secp521r1'] }
}

const mlDsaOids = {
  '2.16.840.1.101.3.4.3.17': 'ML-DSA-44',
  '2.16.840.1.101.3.4.3.18': 'ML-DSA-65',
  '2.16.840.1.101.3.4.3.19': 'ML-DSA-87'
}

const mlDsaAlgorithms = new Set(Object.values(mlDsaOids))

const PrivateKey = asn.define('PrivateKey', function () {
  this.seq().obj(
    this.key('version').int(),
    this.key('algorithm').seq().obj(this.key('algorithm').objid(), this.key('parameters').optional().objid())
  )
})

const PublicKey = asn.define('PublicKey', function () {
  this.seq().obj(
    this.key('algorithm').seq().obj(this.key('algorithm').objid(), this.key('parameters').optional().objid())
  )
})

const ECPrivateKey = asn.define('ECPrivateKey', function () {
  this.seq().obj(
    this.key('version').int(),
    this.key('privateKey').octstr(),
    this.key('parameters').explicit(0).optional().choice({ namedCurve: this.objid() })
  )
})

function base64UrlReplacer(c) {
  return encoderMap[c]
}

// Mirrors how Node describes the received value in its ERR_INVALID_ARG_TYPE messages
function describeReceivedValue(value) {
  if (value.constructor && value.constructor.name) {
    return `an instance of ${value.constructor.name}`
  }

  return inspect(value, { depth: -1 })
}

// Rejects with a TokenError what createSecretKey would reject with a Node TypeError. Strings are
// converted to a Buffer before this point. Uses realm-independent checks, so a key created in
// another realm (vm context, worker) is not rejected the way an instanceof check would.
function ensureSecretTypeIsSupported(secret) {
  if (!ArrayBuffer.isView(secret) && !isAnyArrayBuffer(secret)) {
    throw new TokenError(
      TokenError.codes.invalidKey,
      `The "key" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView. Received ${describeReceivedValue(secret)}`
    )
  }
}

// An HMAC over an empty key authenticates nothing; shared so signer and verifier stay in step.
// Measured in bytes so keys without a .length (ArrayBuffer, SharedArrayBuffer, DataView) are
// caught too (GHSA-x5p4-mc3j-gqf5).
function ensureSecretIsNotEmpty(secret) {
  if (Buffer.byteLength(secret) === 0) {
    throw new TokenError(TokenError.codes.invalidKey, 'The key cannot be an empty string or buffer.')
  }
}

// ML-DSA needs a runtime with OpenSSL 3.5 or later: probing it turns an opaque
// "unsupported key type" failure into an explicit, actionable error.
let mlDsaSupport

function isMlDsaSupported() {
  if (mlDsaSupport === undefined) {
    try {
      generateKeyPairSync('ml-dsa-44')
      mlDsaSupport = true
    } catch {
      mlDsaSupport = false
    }
  }

  return mlDsaSupport
}

function createAsymmetricKey(key, algorithm, createKey) {
  if (mlDsaAlgorithms.has(algorithm) && !isMlDsaSupported()) {
    throw new TokenError(
      TokenError.codes.unsupportedAlgorithm,
      `The ${algorithm} algorithm requires Node.js 24.6.0 or later with OpenSSL 3.5 or later.`
    )
  }

  return createKey(key)
}

// Only the algorithms whose signature scheme comes from the key can carry a mismatched label
function keyCanProduceAlgorithm(key, algorithm) {
  if (algorithm === 'EdDSA') {
    return edKeyTypes.includes(key.asymmetricKeyType)
  }

  if (algorithm.startsWith('ML')) {
    return mlDsaAlgorithms.has(algorithm) && key.asymmetricKeyType === algorithm.toLowerCase()
  }

  return true
}

function cacheSet(cache, key, value, error) {
  cache.set(key, [value, error])
  return value || error
}

function isAsymmetricJwk(candidate) {
  return Boolean(candidate) && typeof candidate === 'object' && asymmetricJwkKtys.has(candidate.kty)
}

// A serialized public (or private) JWK/JWKS has no PEM header, so it would otherwise
// fall through to being treated as a raw HMAC secret -- letting an attacker who knows
// the (public) JWK JSON forge an HS*-signed token (GHSA-g3jj-5cmm-3hxx). Detect the
// asymmetric shape before that fallback and refuse it instead.
function isAsymmetricJwkJson(trimmedKey) {
  const firstChar = trimmedKey[0]

  // `[` covers the edge case of a caller serializing a JWKS' `keys` array rather
  // than the wrapping document.
  if (firstChar !== '{' && firstChar !== '[') {
    return false
  }

  let parsed

  try {
    parsed = JSON.parse(trimmedKey)
  } catch {
    return false
  }

  return (
    isAsymmetricJwk(parsed) ||
    (Array.isArray(parsed) && parsed.some(isAsymmetricJwk)) ||
    (Array.isArray(parsed.keys) && parsed.keys.some(isAsymmetricJwk))
  )
}

// Single source of truth for locating a PEM/certificate block. Returns the key
// sliced from its first `-----BEGIN ...-----` header, or flags it as a raw HMAC
// secret when no header is present anywhere. Both detectors MUST use this and
// classify by the leading header of the slice, so their handling can never
// drift apart (the drift is how this CVE lineage stayed incomplete —
// GHSA-ww5h-9m49-7xx4 / CVE-2026-34950 / CVE-2023-48223).
function locatePem(trimmedKey) {
  const pemStart = trimmedKey.search(pemBeginMatcher)

  if (pemStart === -1) {
    return { pem: null, isRawSecret: true }
  }

  return { pem: trimmedKey.slice(pemStart), isRawSecret: false }
}

// A raw secret that is really serialized asymmetric JWK/JWKS material must not be
// accepted as an HMAC secret: since public JWK JSON is public by design, anyone who
// knows it could forge an HS*-signed token (GHSA-g3jj-5cmm-3hxx).
function assertNotAsymmetricJwkJson(trimmedKey) {
  if (isAsymmetricJwkJson(trimmedKey)) {
    throw new TokenError(TokenError.codes.invalidKey, 'Raw asymmetric JWK/JWKS JSON cannot be used as an HMAC secret.')
  }
}

function performDetectPrivateKeyAlgorithm(key, providedAlgorithm) {
  const trimmedKey = key.trim()

  if (hsAlgorithms.has(providedAlgorithm)) {
    // the key string might look like a public/private key, but it should be used as a raw string
    return providedAlgorithm
  }

  const { pem, isRawSecret } = locatePem(trimmedKey)

  if (isRawSecret) {
    assertNotAsymmetricJwkJson(trimmedKey)

    return 'HS256'
  }

  if (pem.match(publicKeyPemMatcher) || pem.startsWith(publicKeyX509CertMatcher)) {
    throw new TokenError(TokenError.codes.invalidKey, 'Public keys are not supported for signing.')
  }

  const pemData = pem.match(privateKeyPemMatcher)

  if (!pemData) {
    // A PEM header is present but it is neither a supported private key nor a
    // public key/certificate: refuse rather than silently using it as a secret.
    throw new TokenError(TokenError.codes.invalidKey, 'Unsupported PEM private key.')
  }

  let keyData
  let oid
  let curveId

  switch (pemData[1]) {
    case 'RSA': // pkcs1 format - Can only be RSA key
      return 'RS256'
    case 'EC': // sec1 format - Can only be a EC key
      keyData = ECPrivateKey.decode(pem, 'pem', { label: 'EC PRIVATE KEY' })
      curveId = keyData.parameters.value.join('.')
      break
    case 'ENCRYPTED': // Can be either RSA or EC key - we'll used the supplied algorithm
      return 'ENCRYPTED'
    default:
      // pkcs8
      keyData = PrivateKey.decode(pem, 'pem', { label: 'PRIVATE KEY' })
      oid = keyData.algorithm.algorithm.join('.')

      if (mlDsaOids[oid]) {
        return mlDsaOids[oid]
      }

      switch (oid) {
        case '1.2.840.113549.1.1.1': // RSA
          return 'RS256'
        case '1.2.840.10045.2.1': // EC
          curveId = keyData.algorithm.parameters.join('.')
          break
        case '1.3.101.112': // Ed25519
        case '1.3.101.113': // Ed448
          return 'EdDSA'
        default:
          throw new TokenError(TokenError.codes.invalidKey, `Unsupported PEM PCKS8 private key with OID ${oid}.`)
      }
  }

  const curve = ecCurves[curveId]

  if (!curve) {
    throw new TokenError(TokenError.codes.invalidKey, `Unsupported EC private key with curve ${curveId}.`)
  }

  return `ES${curve.bits}`
}

function performDetectPublicKeyAlgorithms(key) {
  const trimmedKey = key.trim()

  const { pem, isRawSecret } = locatePem(trimmedKey)

  if (isRawSecret) {
    assertNotAsymmetricJwkJson(trimmedKey)

    // Not a PEM, assume a plain secret
    return [...hsAlgorithms]
  }

  const publicKeyPemMatch = pem.match(publicKeyPemMatcher)

  if (pem.match(privateKeyPemMatcher)) {
    throw new TokenError(TokenError.codes.invalidKey, 'Private keys are not supported for verifying.')
  } else if (publicKeyPemMatch && publicKeyPemMatch[1] === 'RSA') {
    // pkcs1 format - Can only be RSA key
    return [...rsaAlgorithms]
  } else if (!publicKeyPemMatch && !pem.startsWith(publicKeyX509CertMatcher)) {
    // The leading PEM header is neither a public key nor a certificate. Refuse
    // rather than scanning past it (asn1 would) so this matches the private path
    // exactly for junk-before-a-real-header input.
    throw new TokenError(TokenError.codes.invalidKey, 'Unsupported PEM public key.')
  }

  // if the key is a X509 cert we need to convert it
  let resolvedKey = pem
  if (pem.startsWith(publicKeyX509CertMatcher)) {
    resolvedKey = createPublicKey(pem).export({ type: 'spki', format: 'pem' })
  }

  const keyData = PublicKey.decode(resolvedKey, 'pem', { label: 'PUBLIC KEY' })
  const oid = keyData.algorithm.algorithm.join('.')
  if (mlDsaOids[oid]) {
    return [mlDsaOids[oid]]
  }

  let curveId

  switch (oid) {
    case '1.2.840.113549.1.1.1': // RSA
      return [...rsaAlgorithms]
    case '1.2.840.10045.2.1': // EC
      curveId = keyData.algorithm.parameters.join('.')
      break
    case '1.3.101.112': // Ed25519
    case '1.3.101.113': // Ed448
      return ['EdDSA']
    default:
      throw new TokenError(TokenError.codes.invalidKey, `Unsupported PEM PCKS8 public key with OID ${oid}.`)
  }

  const curve = ecCurves[curveId]

  if (!curve) {
    throw new TokenError(TokenError.codes.invalidKey, `Unsupported EC public key with curve ${curveId}.`)
  }

  return [`ES${curve.bits}`]
}

function detectPrivateKeyAlgorithm(key, providedAlgorithm) {
  if (key instanceof Buffer) {
    key = key.toString('utf-8')
  } else if (typeof key !== 'string') {
    throw new TokenError(TokenError.codes.invalidKey, 'The private key must be a string or a buffer.')
  }

  // Check cache first
  const [cached, error] = privateKeysCache.get(key) || []

  if (cached) {
    return cached
  } else if (error) {
    throw error
  }

  // Try detecting
  try {
    const detectedAlgorithm = performDetectPrivateKeyAlgorithm(key, providedAlgorithm)

    if (detectedAlgorithm === 'ENCRYPTED') {
      // The algorithm of an encrypted key is the one supplied by the caller, so it must not be cached
      return providedAlgorithm
    }
    return cacheSet(privateKeysCache, key, detectedAlgorithm)
  } catch (e) {
    throw cacheSet(
      privateKeysCache,
      key,
      null,
      TokenError.wrap(e, TokenError.codes.invalidKey, 'Unsupported PEM private key.')
    )
  }
}

function detectPublicKeyAlgorithms(key, providedAlgorithms) {
  if (!key) {
    return 'none'
  }

  // If all provided algorithms are HS, skip detection and caching entirely
  // since the key might look like a PEM but should be used as a raw HMAC secret
  if (providedAlgorithms && providedAlgorithms.length && providedAlgorithms.every(a => hsAlgorithms.has(a))) {
    return providedAlgorithms
  }

  // Check cache first
  const [cached, error] = publicKeysCache.get(key) || []

  if (cached) {
    return cached
  } else if (error) {
    throw error
  }

  // Try detecting
  try {
    if (key instanceof Buffer) {
      key = key.toString('utf-8')
    } else if (typeof key !== 'string') {
      throw new TokenError(TokenError.codes.invalidKey, 'The public key must be a string or a buffer.')
    }
    return cacheSet(publicKeysCache, key, performDetectPublicKeyAlgorithms(key))
  } catch (e) {
    throw cacheSet(
      publicKeysCache,
      key,
      null,
      TokenError.wrap(e, TokenError.codes.invalidKey, 'Unsupported PEM public key.')
    )
  }
}

function createSignature(algorithm, key, input) {
  try {
    const type = algorithm.slice(0, 2)
    const alg = `sha${algorithm.slice(2)}`

    let raw
    let options

    switch (type) {
      case 'HS':
        raw = createHmac(alg, key).update(input).digest('base64')
        break
      case 'ES':
        raw = derToJose(directSign(alg, Buffer.from(input, 'utf-8'), key), algorithm).toString('base64')
        break
      case 'RS':
      case 'PS':
        options = {
          key,
          padding: RSA_PKCS1_PADDING,
          saltLength: RSA_PSS_SALTLEN_MAX_SIGN
        }

        if (type === 'PS') {
          options.padding = RSA_PKCS1_PSS_PADDING
          options.saltLength = RSA_PSS_SALTLEN_DIGEST
        }

        raw = createSign(alg).update(input).sign(options).toString('base64')
        break
      case 'Ed':
      case 'ML':
        raw = directSign(undefined, Buffer.from(input, 'utf-8'), key).toString('base64')
        break
    }

    return raw.replace(base64UrlMatcher, base64UrlReplacer)
  } catch (e) {
    /* istanbul ignore next */
    throw new TokenError(TokenError.codes.signError, 'Cannot create the signature.', { originalError: e })
  }
}

function verifySignature(algorithm, key, input, signature) {
  try {
    const type = algorithm.slice(0, 2)
    const alg = `SHA${algorithm.slice(2)}`

    signature = Buffer.from(signature, 'base64')

    if (type === 'HS') {
      try {
        return timingSafeEqual(createHmac(alg, key).update(input).digest(), signature)
      } catch {
        return false
      }
    } else if (type === 'Ed' || type === 'ML') {
      if (!keyCanProduceAlgorithm(key, algorithm)) {
        return false
      }

      return directVerify(undefined, Buffer.from(input, 'utf-8'), key, signature)
    }

    const options = { key, padding: RSA_PKCS1_PADDING, saltLength: RSA_PSS_SALTLEN_AUTO }

    if (type === 'PS') {
      options.padding = RSA_PKCS1_PSS_PADDING
      options.saltLength = RSA_PSS_SALTLEN_DIGEST
    } else if (type === 'ES') {
      signature = joseToDer(signature, algorithm)
    }

    return createVerify('RSA-' + alg)
      .update(input)
      .verify(options, signature)
  } catch (e) {
    /* istanbul ignore next */
    throw new TokenError(TokenError.codes.verifyError, 'Cannot verify the signature.', { originalError: e })
  }
}

module.exports = {
  base64UrlMatcher,
  base64UrlReplacer,
  hsAlgorithms,
  rsaAlgorithms,
  esAlgorithms,
  edAlgorithms,
  mlDsaAlgorithms,
  isMlDsaSupported,
  createAsymmetricKey,
  keyCanProduceAlgorithm,
  detectPrivateKeyAlgorithm,
  detectPublicKeyAlgorithms,
  ensureSecretTypeIsSupported,
  ensureSecretIsNotEmpty,
  createSignature,
  verifySignature
}
