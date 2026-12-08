require('dotenv/config')

Object.defineProperty(globalThis, 'crypto', {
  configurable: true,
  value: require('node:crypto').webcrypto,
})

globalThis.TextEncoder = require('node:util').TextEncoder
globalThis.TextDecoder = require('node:util').TextDecoder
globalThis.structuredClone = (value) => {
  const { deserialize, serialize } = require('node:v8')
  return deserialize(serialize(value))
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true