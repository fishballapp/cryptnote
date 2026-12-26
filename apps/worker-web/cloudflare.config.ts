import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig(({ mode }) => ({
  accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
  worker: {
    name: 'cryptnote-web',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-01',
    // Prevent incoming Request.signal aborts from interrupting Effect request fibers (default
    // flipped on 2026-11-17). `nodejs_compat` is on by default from 2026-08-04.
    compatibilityFlags: ['disable_request_signal'],
    // Attached on production builds only so `cf dev` answers local requests on localhost.
    ...(mode !== 'development' && mode !== 'test' && { domains: ['cryptnote.fsh.ba'] }),
    workersDev: false,
    previewUrls: false,
    // dist/ is the Vite SPA (@cryptnote/web) and this package's _headers, assembled by
    // scripts/assemble-assets.ts. Only /api/* invokes the Worker; every other path is served as a
    // static asset with single-page-application fallback to index.html.
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*'],
    },
    // Hourly sweep of expired PoW challenges and old sliding-window write events.
    triggers: [triggers.scheduled({ schedule: '17 * * * *' })],
    // Workers Logs keep structured error logs only; invocation logs stay off so no visitor IP or
    // entry lookup ID is retained in platform telemetry.
    observability: {
      enabled: true,
      issues: { enabled: true },
      logs: { invocationLogs: false },
    },
    env: {
      DB: bindings.d1({
        name: 'cryptnote',
        id: 'd74462ed-9b1c-452f-99d9-5cb10cc92af4',
      }),
      // Per client IP (normalized to /64 for IPv6 in src/platform/rate-limits.ts).
      WRITE_LIMIT: bindings.rateLimit({
        namespace: '2002',
        simple: { limit: 60, period: 60 },
      }),
      CHALLENGE_LIMIT: bindings.rateLimit({
        namespace: '2003',
        simple: { limit: 90, period: 60 },
      }),
      READ_LIMIT: bindings.rateLimit({
        namespace: '2004',
        simple: { limit: 180, period: 60 },
      }),
      CREATE_LIMIT: bindings.rateLimit({
        namespace: '2005',
        simple: { limit: 10, period: 60 },
      }),
    },
  },
}));
