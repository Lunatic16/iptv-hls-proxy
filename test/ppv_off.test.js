const test = require('node:test')
const assert = require('node:assert')

test('ppv catalogs shown by default, hidden with ENABLE_PPV=0', () => {
  const fresh = () => {
    delete require.cache[require.resolve('../lib/addon')]
    return require('../lib/addon').manifest
  }
  delete process.env.ENABLE_PPV
  const on = fresh()
  assert.ok(on.catalogs.some(c => c.id === 'ppv-live'))
  assert.ok(on.idPrefixes.includes('ppv:'))

  process.env.ENABLE_PPV = '0'
  const off = fresh()
  assert.ok(!off.catalogs.some(c => c.id.startsWith('ppv-')))
  assert.ok(!off.idPrefixes.includes('ppv:'))
  assert.ok(off.catalogs.some(c => c.id === 'ss99-channels') && off.catalogs.some(c => c.id === 'huhu-live'))
  delete process.env.ENABLE_PPV
})
