# Release validation boundary

Run `npm run validate:release` only in a release-authorized checkout. It validates
`portable/release-manifest.json` against the named local immutable refs, including
the published tag's `package-lock.json` bytes and the allowed work-safe delta.
It deliberately fails closed when a named ref is unavailable. This checkout lacks
the externally managed `v4.3.1-work-safe` ref, so that failure is a release-owner
blocker rather than evidence that an arbitrary substitute ref is acceptable.

The `candidate` record in the release manifest is separate from the published
`v4.4.0` record. Candidate inventory bytes that have not been published must
never be represented as tag bytes. Creating/moving refs, remote parity checks,
installation, and publication require separate authority and are not performed
by this package.

## Extension trust boundary

Pi packages and co-loaded extensions run with the host process's privileges; they
are full-trust code, not a cryptographic isolation boundary. Conductor receipts
are correlated to a reduced owned lane, native run ID, event key, session, and
state to reject unrelated or stale data. That is integrity checking for normal
package operation, not a claim that a malicious full-trust extension cannot
forge host-visible values. Load only trusted package sources.
