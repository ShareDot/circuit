# Circuit

**Circuit** is a portable, repository-agnostic autonomous software factory for AI coding agents — built on zero-dependency Node.js 22 ESM.

## Core Modules (Phase 1, Slice 1)
- **Configuration (`src/config.mjs`):** Single `circuit.config.json` (plus `CIRCUIT_REPO` / `GITHUB_REPOSITORY` env overrides) decoupling every repository name, branch rule, shared path, Verifier/Approver identity, and release surface map.
- **Coordination (`bin/circuit.mjs`, `src/coordination/`):** Optimistic-concurrency claim registry on `circuit/active-state`, path-overlap detection, open-PR overlap scanning, and v8 atomic handoff protocol.
- **DIY Merge Queue (`src/merge-queue/index.mjs`, `src/hooks/`):** Standing-approval `merge-queue` serialization, growth-cap enforcement, Verifier gate, and `requiredChecks` fallback for private repos without GitHub rulesets.
- **Zero-Coupling Guard (`scripts/check-no-repo-coupling.mjs`):** CI-enforced check ensuring no host-repository identifiers leak into Circuit.

## Usage
```bash
npm test
npm run check-coupling
```

Copy `circuit.config.example.json` to `circuit.config.json` in your target repository and run:
```bash
node bin/circuit.mjs status
```
