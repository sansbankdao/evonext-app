// lib/dash-wasm-v15/evo-sdk.module.d.ts
//
// Type backing for the vendored @dashevo/evo-sdk@5.1.1 COMPRESSED module
// (evo-sdk.module.js — the byte-identical artifact the MOBILE app ships at
// assets/wasm/evo-sdk.module.js, cmp-verified). The compressed module
// embeds the wasm-sdk 5.1.1 wasm GZIPPED-BASE64 (no separate asset to
// serve — under the Pages 25 MiB limit as a plain lazy chunk) and
// re-exports the full raw wasm surface; the type surface is the SAME
// package's dist/raw/wasm_sdk.d.ts (copied next to this file — 1:1 with
// the rc.8 surface our code already speaks).
//
// The compressed build's documentCreate ACCEPTS base64-string values for
// byteArray schema fields (the mobile's DM writes prove it live — every
// on-chain DM doc carries base64-written tag/body/epk/check; the RAW
// dist build REJECTS them with JsonSchemaError 'is not of type array',
// live-probed 2026-12-15 — hence the compressed artifact is the one to
// run).

export * from './wasm_sdk'
export { default } from './wasm_sdk'

/* The EvoSDK facade wrapper (the compressed module's own class — the raw
 * wasm_sdk.d.ts does not carry it). The surface the DM write path uses,
 * mirroring the mobile bridge's init sequence. */
export interface EvoConnectionOptions {
    version?: number
    proofs?: boolean
    settings?: {
        connectTimeoutMs?: number
        timeoutMs?: number
        retries?: number
        banFailedAddress?: boolean
    }
}
export declare class EvoSDK {
    static testnetTrusted(options?: EvoConnectionOptions): EvoSDK
    static mainnetTrusted(options?: EvoConnectionOptions): EvoSDK
    connect(): Promise<void>
    getWasmSdkConnected(): Promise<import('./wasm_sdk').WasmSdk>
    version(): number
}
