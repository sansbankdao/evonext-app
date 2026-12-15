// vitest.config.ts

import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
    plugins: [react()],
    test: {
        environment: 'jsdom',
        globals: true,
        setupFiles: './test/setup.ts',
        alias: {
            '@': path.resolve(__dirname, './'),
        },
        exclude: ['**/node_modules/**', '**/e2e/**'],
        // The post-service tests import the real wasm-backed ProfileService,
        // whose module load + 20MB wasm init can exceed the 10s default hook
        // timeout when several workers run in parallel on a loaded machine.
        hookTimeout: 60000,
        // 60s: the heavyweight pure-TS crypto suites (tree/poseidon/bundle/sync)
        // can exceed 30s wall time under full parallel load alongside the other
        // suites (the 30s->60s bump mirrors the earlier 10s->60s hook bump).
        testTimeout: 60000,
        coverage: {
            provider: 'v8',
            // The honest denominator: OUR product code only.
            include: ['lib/**', 'app/**', 'components/**', 'contexts/**'],
            exclude: [
                // The vendored wasm SDK dist (owner directive: exclude what
                // cannot be tested effectively — the glue drags the average
                // down without representing product risk).
                'lib/dash-wasm/**',
                // Type-only + generated modules.
                'lib/types.ts',
                'lib/shielded/poseidon-constants.ts',
                // Build/deploy/config glue.
                'scripts/**',
                'functions/**',
            ],
            // (vitest 5: the file set is include/exclude-driven; the old
            // `all: true` flag no longer exists in CoverageOptions.)
        },
    },
})
