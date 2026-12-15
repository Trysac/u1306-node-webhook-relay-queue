# node-webhook-relay-queue

[![npm version](https://img.shields.io/npm/v/@trysac/node-webhook-relay-queue.svg)](https://www.npmjs.com/package/@trysac/node-webhook-relay-queue)
[![license: MIT](https://img.shields.io/npm/l/@trysac/node-webhook-relay-queue.svg)](LICENSE)
[![CI](https://github.com/Trysac/u1306-node-webhook-relay-queue/actions/workflows/ci.yml/badge.svg)](https://github.com/Trysac/u1306-node-webhook-relay-queue/actions/workflows/ci.yml)

Webhook receiver with pluggable HMAC verification, Redis queue, backoff retries and a dead-letter queue with reprocessing

## Problem

Describe in two or three sentences the concrete problem this utility solves, who hits it, and why existing
packages do not solve it well. Keep it factual; link to an issue or decision record when there is one.

## Install

```sh
npm install @trysac/node-webhook-relay-queue
```

Requires Node.js 20 or newer. The package ships ES modules with TypeScript declarations.

## Usage

```ts
import { greet } from "@trysac/node-webhook-relay-queue";

// Build a greeting; surrounding whitespace is ignored.
const message = greet("  Ada ");
console.log(message); // "Hello, Ada!"

try {
  greet("   ");
} catch (error) {
  console.error((error as Error).message); // "name must not be empty"
}
```

## API

| Export | Signature | Description |
|---|---|---|
| `greet` | `(name: string) => string` | Placeholder API; replace it with the real one. |

## Development

```sh
npm install
npm run check   # lint, format, types, tests with coverage, docs, secrets
```

See [AGENTS.md](AGENTS.md) for the full command list and [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow.

## License

[MIT](LICENSE) © 2026 Miguel Gomez
