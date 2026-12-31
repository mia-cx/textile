#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { mcpRequest, RelayError } from './relay.mjs'

// A private, per-user stdio connection to the hosted relay. No credentials in agent configs.
const controllers = new Map()
let protocol = '2025-06-18'

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const failure = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } })

const forward = async (message) => {
  if (message.method === 'notifications/cancelled') {
    controllers.get(message.params?.requestId)?.abort()
    return
  }
  const controller = new AbortController()
  if (message.id !== undefined) controllers.set(message.id, controller)
  try {
    for (const result of await mcpRequest(message, protocol, {
      signal: controller.signal,
    })) {
      if (message.method === 'initialize' && typeof result.result?.protocolVersion === 'string') {
        protocol = result.result.protocolVersion
      }
      send(result)
    }
  } catch (error) {
    if (message.id !== undefined) {
      const reason =
        error instanceof RelayError
          ? error.message
          : 'Discord MCP transport failed. Check the connection and sign in again if needed.'
      failure(message.id, reason)
    }
  } finally {
    if (message.id !== undefined) controllers.delete(message.id)
  }
}

const pending = new Set()
for await (const line of createInterface({
  input: process.stdin,
  crlfDelay: Number.POSITIVE_INFINITY,
})) {
  if (!line.trim()) continue
  try {
    const message = JSON.parse(line)
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('Invalid message')
    }
    const request = forward(message).finally(() => pending.delete(request))
    pending.add(request)
  } catch {
    send({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Invalid JSON-RPC message.' },
    })
  }
}
await Promise.all(pending)
