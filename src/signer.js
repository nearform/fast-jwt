'use strict'

const {
  base64UrlMatcher,
  base64UrlReplacer,
  hsAlgorithms,
  esAlgorithms,
  rsaAlgorithms,
  edAlgorithms,
  mlDsaAlgorithms,
  detectPrivateKeyAlgorithm,
  ensureSecretTypeIsSupported,
  ensureSecretIsNotEmpty,
  createAsymmetricKey,
  keyCanProduceAlgorithm,
  createSignature
} = require('./crypto')
const { TokenError } = require('./error')
const { getAsyncKey, ensurePromiseCallback, assertFiniteNonNegativeNumber } = require('./utils')
const { createPrivateKey, createSecretKey } = require('node:crypto')
const { parse: parseMs } = require('@lukeed/ms')

const supportedAlgorithms = new Set([
  ...hsAlgorithms,
  ...esAlgorithms,
  ...rsaAlgorithms,
  ...edAlgorithms,
  ...mlDsaAlgorithms,
  'none'
])

const supportedAlgorithmsList = Array.from(supportedAlgorithms).join(', ')

function invalidPrivateKeyError(algorithm) {
  return new TokenError(TokenError.codes.invalidKey, `Invalid private key provided for algorithm ${algorithm}.`)
}

function checkIsCompatibleAlgorithm(expected, actual) {
  const expectedType = expected.slice(0, 2)
  const actualType = actual.slice(0, 2)

  let valid = true // We accept everything for HS

  // If the key is passphrase encrypted (actual === "ENCRYPTED") only RS and ES algos are supported
  if (expectedType === 'RS' || expectedType === 'PS') {
    // RS and PS use same keys
    valid = actualType === 'RS' || (expectedType === 'RS' && actual === 'ENCRYPTED')
  } else if (expectedType === 'ES' || expectedType === 'Ed') {
    // ES and Ed must match
    valid = expectedType === actualType || (expectedType === 'ES' && actual === 'ENCRYPTED')
  } else if (expectedType === 'ML') {
    valid = expected === actual
  }

  if (!valid) {
    throw invalidPrivateKeyError(expected)
  }
}

function prepareKeyOrSecret(key, algorithm) {
  if (typeof key === 'string') {
    key = Buffer.from(key, 'utf-8')
  }

  if (algorithm[0] === 'H') {
    ensureSecretTypeIsSupported(key)
    ensureSecretIsNotEmpty(key)
    return createSecretKey(key)
  }

  const privateKey = createAsymmetricKey(key, algorithm, createPrivateKey)

  // The algorithm of a passphrase protected key is the declared one, so the key itself is validated here
  if (!keyCanProduceAlgorithm(privateKey, algorithm)) {
    throw invalidPrivateKeyError(algorithm)
  }

  return privateKey
}

const nonFiniteTimeOptionWarning = { code: 'FAST_JWT_NON_FINITE_TIME_OPTION' }
const nextMajorRejectionNotice = 'This will throw an error in the next major version.'

// Infinity can't be encoded as a claim, so it is ignored (a payload claim is kept); warn until the next major
function warnIfTimeSpanIsInfinite(timeSpan, optionName, claimName) {
  if (!Number.isFinite(timeSpan)) {
    process.emitWarning(
      `The ${optionName} option is not a finite number, so it is ignored and does not set the ${claimName} claim. ` +
        nextMajorRejectionNotice,
      nonFiniteTimeOptionWarning
    )
  }
}

// NaN is treated as unset and Infinity encodes claims as null; warn until the next major
function warnIfClockTimestampIsNotFinite(clockTimestamp) {
  if (typeof clockTimestamp === 'number' && !Number.isFinite(clockTimestamp)) {
    process.emitWarning(
      Number.isNaN(clockTimestamp)
        ? `The clockTimestamp option is NaN, so it is ignored as if it were unset. ${nextMajorRejectionNotice}`
        : 'The clockTimestamp option is Infinity, so the iat, exp and nbf claims computed from it are encoded as null. ' +
            nextMajorRejectionNotice,
      nonFiniteTimeOptionWarning
    )
  }
}

function sign(
  {
    key,
    algorithm,
    noTimestamp,
    mutatePayload,
    clockTimestamp,
    expiresIn,
    notBefore,
    kid,
    typ,
    isAsync,
    additionalHeader,
    fixedPayload
  },
  payload,
  cb
) {
  const [callback, promise] = isAsync ? ensurePromiseCallback(cb) : []

  // Validate payload
  if (payload === null || typeof payload !== 'object') {
    throw new TokenError(TokenError.codes.invalidType, 'The payload must be an object.')
  }

  if (payload.exp && (!Number.isInteger(payload.exp) || payload.exp < 0)) {
    throw new TokenError(TokenError.codes.invalidClaimValue, 'The exp claim must be a positive integer.')
  }

  if (payload.nbf && (!Number.isInteger(payload.nbf) || payload.nbf < 0)) {
    throw new TokenError(TokenError.codes.invalidClaimValue, 'The nbf claim must be a positive integer.')
  }

  // Prepare the header
  const header = {
    alg: algorithm,
    typ: typ || 'JWT',
    kid,
    ...additionalHeader
  }

  // Prepare the payload
  let encodedPayload = ''

  // Add claims
  const iat = payload.iat !== undefined ? payload.iat * 1000 : (clockTimestamp ?? Date.now())

  const finalPayload = {
    ...payload,
    ...fixedPayload,
    iat: noTimestamp ? undefined : Math.floor(iat / 1000),
    exp:
      expiresIn != null && Number.isFinite(expiresIn)
        ? Math.floor((iat + expiresIn) / 1000)
        : payload.exp
          ? payload.exp
          : undefined,
    nbf:
      notBefore != null && Number.isFinite(notBefore)
        ? Math.floor((iat + notBefore) / 1000)
        : payload.nbf
          ? payload.nbf
          : undefined
  }

  if (mutatePayload) {
    Object.assign(payload, finalPayload)
  }

  encodedPayload = Buffer.from(JSON.stringify(finalPayload), 'utf-8')
    .toString('base64')
    .replace(base64UrlMatcher, base64UrlReplacer)

  // We have the key
  if (!callback) {
    const encodedHeader = Buffer.from(JSON.stringify(header), 'utf-8')
      .toString('base64')
      .replace(base64UrlMatcher, base64UrlReplacer)

    const input = encodedHeader + '.' + encodedPayload
    const signature = algorithm === 'none' ? '' : createSignature(algorithm, key, input)

    return input + '.' + signature
  }

  // Get the key asynchronously
  getAsyncKey(key, { header, payload }, (err, currentKey) => {
    if (err) {
      const error = TokenError.wrap(err, TokenError.codes.keyFetchingError, 'Cannot fetch key.')
      return callback(error)
    }

    if (typeof currentKey === 'string') {
      currentKey = Buffer.from(currentKey, 'utf-8')
    } else if (!(currentKey instanceof Buffer)) {
      return callback(
        new TokenError(
          TokenError.codes.keyFetchingError,
          'The key returned from the callback must be a string or a buffer containing a secret or a private key.'
        )
      )
    }

    let token
    try {
      // Detect the private key - If the algorithm was known, just verify they match, otherwise assign it
      const availableAlgorithm = detectPrivateKeyAlgorithm(currentKey, algorithm)

      if (algorithm) {
        checkIsCompatibleAlgorithm(algorithm, availableAlgorithm)
      } else {
        header.alg = algorithm = availableAlgorithm
      }

      currentKey = prepareKeyOrSecret(currentKey, algorithm)

      const encodedHeader = Buffer.from(JSON.stringify(header), 'utf-8')
        .toString('base64')
        .replace(base64UrlMatcher, base64UrlReplacer)

      const input = encodedHeader + '.' + encodedPayload
      token = input + '.' + createSignature(algorithm, currentKey, input)
    } catch (e) {
      return callback(e)
    }

    callback(null, token)
  })

  return promise
}

module.exports = function createSigner(options) {
  let {
    key,
    algorithm,
    noTimestamp,
    mutatePayload,
    clockTimestamp,
    expiresIn,
    notBefore,
    jti,
    aud,
    iss,
    sub,
    nonce,
    kid,
    typ,
    header: additionalHeader
  } = { ...options }

  // Validate options
  if (algorithm && !supportedAlgorithms.has(algorithm)) {
    throw new TokenError(
      TokenError.codes.invalidOption,
      `The algorithm option must be one of the following values: ${supportedAlgorithmsList}.`
    )
  }

  const keyType = typeof key
  const isKeyPasswordProtected = keyType === 'object' && key && key.key && key.passphrase

  if (algorithm === 'none') {
    if (key) {
      throw new TokenError(
        TokenError.codes.invalidOption,
        'The key option must not be provided when the algorithm option is "none".'
      )
    }
  } else if (
    !key ||
    (keyType !== 'string' && !(key instanceof Buffer) && keyType !== 'function' && !isKeyPasswordProtected)
  ) {
    throw new TokenError(
      TokenError.codes.invalidOption,
      'The key option must be a string, a buffer, an object containing key/passphrase properties or a function returning the algorithm secret or private key.'
    )
  } else if (isKeyPasswordProtected && !algorithm) {
    throw new TokenError(
      TokenError.codes.invalidAlgorithm,
      'When using password protected key you must provide the algorithm option.'
    )
  }

  // Convert the key to a string when not a function, in order to be able to detect
  if (key && keyType !== 'function') {
    // Detect the private key - If the algorithm was known, just verify they match, otherwise assign it
    const availableAlgorithm = detectPrivateKeyAlgorithm(isKeyPasswordProtected ? key.key : key, algorithm)

    if (algorithm) {
      checkIsCompatibleAlgorithm(algorithm, availableAlgorithm)
    } else {
      algorithm = availableAlgorithm
    }

    key = prepareKeyOrSecret(key, algorithm)
  }

  const isExpiresInSet = expiresIn || Number.isNaN(expiresIn)
  if (isExpiresInSet) {
    if (typeof expiresIn === 'string') {
      expiresIn = parseMs(expiresIn)
    }
    if (typeof expiresIn !== 'number' || Number.isNaN(expiresIn)) {
      throw new TokenError(
        TokenError.codes.invalidOption,
        'The expiresIn option must be a positive number or a valid string.'
      )
    }
    warnIfTimeSpanIsInfinite(expiresIn, 'expiresIn', 'exp')
  }

  const isNotBeforeSet = notBefore || Number.isNaN(notBefore)
  if (isNotBeforeSet) {
    if (typeof notBefore === 'string') {
      notBefore = parseMs(notBefore)
    }
    if (typeof notBefore !== 'number' || Number.isNaN(notBefore) || notBefore < 0) {
      throw new TokenError(
        TokenError.codes.invalidOption,
        'The notBefore option must be a positive number or a valid string.'
      )
    }
    warnIfTimeSpanIsInfinite(notBefore, 'notBefore', 'nbf')
  }

  assertFiniteNonNegativeNumber(clockTimestamp, 'clockTimestamp')

  warnIfClockTimestampIsNotFinite(clockTimestamp)

  if (jti && typeof jti !== 'string') {
    throw new TokenError(TokenError.codes.invalidOption, 'The jti option must be a string.')
  }

  if (aud && typeof aud !== 'string' && !Array.isArray(aud)) {
    throw new TokenError(TokenError.codes.invalidOption, 'The aud option must be a string or an array of strings.')
  }

  if (iss && typeof iss !== 'string') {
    throw new TokenError(TokenError.codes.invalidOption, 'The iss option must be a string.')
  }

  if (sub && typeof sub !== 'string') {
    throw new TokenError(TokenError.codes.invalidOption, 'The sub option must be a string.')
  }

  if (nonce && typeof nonce !== 'string') {
    throw new TokenError(TokenError.codes.invalidOption, 'The nonce option must be a string.')
  }

  if (kid && typeof kid !== 'string') {
    throw new TokenError(TokenError.codes.invalidOption, 'The kid option must be a string.')
  }

  if (additionalHeader && typeof additionalHeader !== 'object') {
    throw new TokenError(TokenError.codes.invalidOption, 'The header option must be a object.')
  }

  const fpo = { jti, aud, iss, sub, nonce }
  const fixedPayload = Object.entries(fpo).reduce((obj, [key, value]) => {
    if (value !== undefined) {
      obj[key] = value
    }
    return obj
  }, {})

  // Return the signer
  return sign.bind(null, {
    key,
    algorithm,
    noTimestamp,
    mutatePayload,
    clockTimestamp,
    expiresIn,
    notBefore,
    kid,
    typ,
    isAsync: keyType === 'function',
    additionalHeader,
    fixedPayload
  })
}
