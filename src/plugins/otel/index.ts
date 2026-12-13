/**
 * OpenTelemetry plugin for the A2A SDK. Reports A2A client and server calls as
 * spans that follow the A2A semantic conventions. Requires the optional peer
 * dependency `@opentelemetry/api`; `@a2a-js/sdk/plugins` does not import it.
 *
 * Register it like any other plugin, in `ClientConfig.plugins` on the client
 * and in the `plugins` option of `DefaultRequestHandler` on the server.
 *
 * @example
 * ```ts
 * import { OpenTelemetryPlugin } from '@a2a-js/sdk/plugins/otel';
 *
 * const factory = new ClientFactory(
 *   ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
 *     clientConfig: { plugins: [new OpenTelemetryPlugin()] },
 *   })
 * );
 * ```
 */

export {
  ENABLED_ENV_VAR,
  INSTRUMENTATION_SCOPE,
  OpenTelemetryPlugin,
  type OpenTelemetryPluginOptions,
} from './plugin.js';
