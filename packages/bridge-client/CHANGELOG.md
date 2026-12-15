# Changelog

## [Unreleased]

## [0.9.3] - 2026-12-15

## [0.9.2] - 2026-12-14

## [0.9.1] - 2026-12-14

## [0.8.0] - 2026-11-29

### Breaking Changes

- `WorkflowGateStage` is now `sonar | blueprint | voyage` (was `deep-interview | ralplan | ultragoal`), and `isWorkflowGate` rejects gates with the old stages.

## [0.5.3] - 2026-08-28

### Notes

- The SDK bridge protocol carried over this transport remains **experimental**;
  frame shapes and endpoints may change between minor releases.

## [0.12.0] - 2026-07-28
### Fixed

- `SdkClient` no longer drops a `server_hello`/`hello` frame that arrives while the transport is still in the `opening` phase. Early hellos are buffered and applied when the open handler advances to `hello`, preventing load-raced `protocol_error` / failed query connects (CI AD-L-G02 flake).

## [0.11.0] - 2026-07-15

### Added

- Introduced `@sayknow-cli/bridge-client`, the standalone SDK v3 transport-only WebSocket client. It provides hello-gated request correlation, typed transport errors, bounded reconnect/deadline handling, stale-socket fencing, and a strict no-replay guarantee for sent requests.

### Changed

- Historical BridgeClient/backend-bridge, RPC ingress, and backend compatibility protocols are not supported by this package and must not be restored. Consumers use the SDK v3 WebSocket transport instead.
