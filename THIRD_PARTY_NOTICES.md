# Third-party package notices

The lean personal umbrella profile installs the direct runtime dependencies below. Original packages retain their own license and notice files in `node_modules`; this summary does not replace those terms.

| Package | Version/source | License |
| --- | --- | --- |
| `@juicesharp/rpiv-ask-user-question` | 2.7.0 | MIT |
| `pi-hermes-memory` | local hardened package, 0.9.6-pi-stack.1 | MIT |
| `pi-lens` | 4.1.1 | MIT |
| `pi-subagents` | 0.55.0 | MIT |
| `pi-web-access` | 0.24.2 | MIT |
| `acorn` | 8.15.0 | MIT |
| `acorn-walk` | 8.3.5 | MIT |

The default runtime no longer installs context-mode, pi-adaptive-thinking, pi-black, pi-chrome, pi-clear, pi-defender, pi-extensions, pi-free, pi-frontend-create, pi-superpowers, or pi-ui-workflow. Historical release documents may still name packages used by earlier immutable versions.

Exact payload-closure data comes from `package-lock.json`; `portable/inventory.personal.json` records the installed direct/transitive closure, resolved provenance/integrity, license, lifecycle-script, native-build/download risk, and conservative network classification. `portable/manifest.json` lists the five intentional nested Pi-package resource boundaries.
