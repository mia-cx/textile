import { expect, it } from 'vitest'
import { callerAt } from '../src/callers.ts'

it.each([
  ['203.0.113.7', '203.0.113.7', 'an IPv4 address is one caller'],
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2', 'an IPv6 caller has its whole /64'],
  ['2001:0DB8:1:2::9', '2001:db8:1:2', 'however the address is written'],
  ['2001:db8::9', '2001:db8:0:0', 'with zeros left out inside the /64'],
  ['::1', '0:0:0:0', 'or at the start'],
])('counts %s as %s: %s', (address, caller) => {
  expect(callerAt(address)).toBe(caller)
})
