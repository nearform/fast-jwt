#!/usr/bin/env node

const { generateKeyPair } = require('node:crypto')
const { writeFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { isMlDsaSupported } = require('../../src/crypto')

const passProtectedKeyPassphrase = 'secret'
const configurations = {
  es: { 256: 'prime256v1', 384: 'secp384r1', 512: 'secp521r1' },
  ppes: { 256: 'prime256v1', 384: 'secp384r1', 512: 'secp521r1' },
  rs: { 512: null },
  pprs: { 512: null },
  ps: { 512: null },
  ed: { 25519: null, 448: null },
  ml: { 'dsa-44': null, 'dsa-65': null, 'dsa-87': null }
}

for (const [prefix, configuration] of Object.entries(configurations)) {
  if (prefix === 'ed' || prefix === 'ml') {
    if (prefix === 'ml' && !isMlDsaSupported()) {
      console.warn('Skipping ML-DSA keys: this Node.js runtime has no ML-DSA support (OpenSSL 3.5 or later).')
      continue
    }

    for (const namedCurve of Object.keys(configuration)) {
      generateKeyPair(
        prefix === 'ed' ? `ed${namedCurve}` : `ml-${namedCurve}`,
        {
          publicKeyEncoding: {
            type: 'spki',
            format: 'pem'
          },
          privateKeyEncoding: {
            type: 'pkcs8',
            format: 'pem'
          }
        },
        (err, publicKey, privateKey) => {
          if (err) {
            throw err
          }

          writeFileSync(resolve(__dirname, `${prefix}-${namedCurve}-private.key`), privateKey)
          writeFileSync(resolve(__dirname, `${prefix}-${namedCurve}-public.key`), publicKey)
        }
      )
    }
  } else {
    for (const [bits, namedCurve] of Object.entries(configuration)) {
      const isPasswordProtectedPrivateKey = prefix === 'pprs' || prefix === 'ppes'
      const isEcAlgorithm = prefix === 'es' || prefix === 'ppes'
      let type = 'pkcs8'
      let format = 'pem'

      let publicKeyType = 'spki'

      if (prefix === 'ps') {
        type = 'pkcs1'
        publicKeyType = 'pkcs1'
        format = 'der'
      } else if (prefix === 'es' && bits === '256') {
        type = 'sec1'
        format = 'der'
      }

      generateKeyPair(
        isEcAlgorithm ? 'ec' : 'rsa',
        {
          modulusLength: 4096,
          namedCurve,
          publicKeyEncoding: {
            type: publicKeyType,
            format: 'pem'
          },
          privateKeyEncoding: {
            type,
            format,
            cipher: isPasswordProtectedPrivateKey ? 'aes-256-cbc' : undefined,
            passphrase: isPasswordProtectedPrivateKey ? passProtectedKeyPassphrase : undefined
          }
        },
        (err, publicKey, privateKey) => {
          if (err) {
            throw err
          }

          if (format === 'der') {
            const label = prefix === 'es' ? 'EC' : 'RSA'

            const lines = privateKey
              .toString('base64')
              .match(/.{1,64}/g)
              .join('\n')

            privateKey = `-----BEGIN ${label} PRIVATE KEY-----\n${lines}\n-----END ${label} PRIVATE KEY-----`
          }

          writeFileSync(resolve(__dirname, `${prefix}-${bits}-private.key`), privateKey)
          writeFileSync(resolve(__dirname, `${prefix}-${bits}-public.key`), publicKey)
        }
      )
    }
  }
}
