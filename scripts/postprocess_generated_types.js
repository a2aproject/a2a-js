// Post-processes the ts-proto output after `buf generate`. Idempotent.
//
// 1. src/types/pb/a2a.ts: ts-proto ignores `google.api.field_behavior` and types
//    every field without the proto `optional` keyword as required, while typing
//    nested message fields as `T | undefined` even when marked `REQUIRED`.
//    - `ADDITIVE_OPTIONAL_FIELDS` marks fields added after 1.0 without `REQUIRED`
//      as optional so 1.0-era code keeps compiling (spec §5.7; additive minor
//      versions), and omits them on gRPC decode when unset on the wire.
//    - `OPTIONAL_FIELDS` marks spec-optional v1.0/v1.1 fields as optional so
//      callers can omit them without boilerplate defaults, while preserving v1.0
//      decode defaults on the gRPC path.
//    - `REQUIRED_MESSAGE_FIELDS` removes `| undefined` from spec-required nested
//      message fields.
// 2. src/grpc/pb/a2a.ts: replaces the generated message interfaces and enums with
//    aliases of the canonical types in src/types/pb/a2a.ts, and makes the binary
//    codecs tolerate optional fields being unset and initialize required nested
//    message fields in `createBase*()`.
//
// Generated files are never edited by hand: `npm run generate` must reproduce
// the checked-in output exactly.
import fs from 'fs';
import path from 'path';

// Additive v1.1 fields: optional in TypeScript AND omitted on decode when unset on wire.
const ADDITIVE_OPTIONAL_FIELDS = {
  Task: ['timeline', 'generation'],
  Artifact: ['startGeneration', 'endGeneration', 'role'],
  TaskStatusUpdateEvent: ['generation'],
  TaskArtifactUpdateEvent: ['generation'],
  TaskPushNotificationConfig: ['protocolVersion'],
  SendMessageRequest: ['artifactUpdates'],
};

// Spec-optional v1.0/v1.1 fields: optional in TypeScript, tolerated as undefined by encoders,
// while preserving existing v1.0 createBase*() decode defaults.
const OPTIONAL_FIELDS = {
  SendMessageConfiguration: [
    'acceptedOutputModes',
    'taskPushNotificationConfig',
    'returnImmediately',
  ],
  Task: ['contextId', 'artifacts', 'history', 'metadata'],
  TaskStatus: ['message', 'timestamp'],
  Part: ['metadata', 'filename', 'mediaType'],
  Message: ['contextId', 'taskId', 'metadata', 'extensions', 'referenceTaskIds'],
  Artifact: ['name', 'description', 'metadata', 'extensions'],
  TaskMessageUpdateEvent: ['metadata'],
  TaskStatusUpdateEvent: ['metadata'],
  TaskArtifactUpdateEvent: ['append', 'lastChunk', 'metadata'],
  AuthenticationInfo: ['credentials'],
  AgentInterface: ['tenant'],
  AgentCard: ['provider', 'securitySchemes', 'securityRequirements', 'signatures'],
  AgentCapabilities: ['extensions'],
  AgentExtension: ['uri', 'description', 'required', 'params'],
  AgentSkill: ['examples', 'inputModes', 'outputModes', 'securityRequirements'],
  AgentCardSignature: ['header'],
  TaskPushNotificationConfig: ['tenant', 'id', 'taskId', 'token', 'authentication'],
  StringList: ['list'],
  SecurityRequirement: ['schemes'],
  APIKeySecurityScheme: ['description'],
  HTTPAuthSecurityScheme: ['description', 'bearerFormat'],
  OAuth2SecurityScheme: ['description', 'oauth2MetadataUrl'],
  OpenIdConnectSecurityScheme: ['description'],
  MutualTlsSecurityScheme: ['description'],
  AuthorizationCodeOAuthFlow: ['refreshUrl', 'pkceRequired'],
  ClientCredentialsOAuthFlow: ['refreshUrl'],
  ImplicitOAuthFlow: ['authorizationUrl', 'refreshUrl', 'scopes'],
  PasswordOAuthFlow: ['tokenUrl', 'refreshUrl', 'scopes'],
  DeviceCodeOAuthFlow: ['refreshUrl'],
  SendMessageRequest: ['tenant', 'message', 'configuration', 'metadata'],
  StreamRequest: ['tenant'],
  GetTaskRequest: ['tenant'],
  ListTasksRequest: ['tenant', 'contextId', 'status', 'pageToken', 'statusTimestampAfter'],
  CancelTaskRequest: ['tenant', 'metadata'],
  GetTaskPushNotificationConfigRequest: ['tenant'],
  DeleteTaskPushNotificationConfigRequest: ['tenant'],
  SubscribeToTaskRequest: ['tenant'],
  ListTaskPushNotificationConfigsRequest: ['tenant', 'pageSize', 'pageToken'],
  GetExtendedAgentCardRequest: ['tenant'],
  StreamError: ['taskId', 'referenceId', 'metadata'],
  ListTaskPushNotificationConfigsResponse: ['configs', 'nextPageToken'],
};

// Spec-required nested message fields: remove `| undefined` from the generated interface
// and initialize them in `createBase*()`.
const REQUIRED_MESSAGE_FIELDS = {
  Task: { status: 'TaskStatus' },
  TaskStatusUpdateEvent: { status: 'TaskStatus' },
  TaskArtifactUpdateEvent: { artifact: 'Artifact' },
  AgentCard: { capabilities: 'AgentCapabilities' },
  OAuth2SecurityScheme: { flows: 'OAuthFlows' },
};

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const typesFile = path.join(root, 'src/types/pb/a2a.ts');
const grpcFile = path.join(root, 'src/grpc/pb/a2a.ts');

function mergeFieldMaps(...maps) {
  const merged = {};
  for (const map of maps) {
    for (const [iface, fields] of Object.entries(map)) {
      merged[iface] = [...new Set([...(merged[iface] ?? []), ...fields])];
    }
  }
  return merged;
}

const ALL_OPTIONAL_FIELDS = mergeFieldMaps(ADDITIVE_OPTIONAL_FIELDS, OPTIONAL_FIELDS);

function markOptional(src) {
  for (const [iface, fields] of Object.entries(ALL_OPTIONAL_FIELDS)) {
    const start = src.indexOf(`\nexport interface ${iface} {\n`);
    if (start < 0) throw new Error(`interface ${iface} not found in ${typesFile}`);
    const end = src.indexOf('\n}\n', start);
    let body = src.slice(start, end);
    for (const field of fields) {
      if (body.includes(`\n  ${field}?:`)) continue;
      if (!body.includes(`\n  ${field}:`)) throw new Error(`${iface}.${field} not found`);
      body = body.replace(`\n  ${field}:`, `\n  ${field}?:`);
    }
    src = src.slice(0, start) + body + src.slice(end);
  }
  return src;
}

function markRequired(src) {
  for (const [iface, fields] of Object.entries(REQUIRED_MESSAGE_FIELDS)) {
    const start = src.indexOf(`\nexport interface ${iface} {\n`);
    if (start < 0) throw new Error(`interface ${iface} not found in ${typesFile}`);
    const end = src.indexOf('\n}\n', start);
    let body = src.slice(start, end);
    for (const [field, typeName] of Object.entries(fields)) {
      if (body.includes(`\n  ${field}: ${typeName};`)) continue;
      const pattern = new RegExp(
        `\\n  ${field}:(?:\\s*\\|\\s*|\\s+)${typeName}\\s*\\|\\s*undefined;`
      );
      if (!pattern.test(body)) {
        throw new Error(`${iface}.${field}: ${typeName} | undefined not found`);
      }
      body = body.replace(pattern, `\n  ${field}: ${typeName};`);
    }
    src = src.slice(0, start) + body + src.slice(end);
  }
  return src;
}

function aliasGrpcTypes(src) {
  const pbImport = 'import * as pb from "../../types/pb/a2a.js";';
  if (src.includes(pbImport)) return src;
  const pkgLine = 'export const protobufPackage = "lf.a2a.v1";';
  const pkg = src.indexOf(pkgLine);
  const firstFn = src.indexOf('\nfunction createBase');
  if (pkg < 0 || firstFn < 0) throw new Error(`unexpected layout in ${grpcFile}`);
  const names = [...src.slice(pkg, firstFn).matchAll(/^export (?:interface|enum) (\w+)/gm)].map(
    (m) => m[1]
  );
  const aliases = names.map((n) => `export type ${n} = pb.${n};`).join('\n');
  return `${src.slice(0, pkg)}${pbImport}\n\n${pkgLine}\n\n${aliases}\n${src.slice(firstFn)}`;
}

// Makes the binary codecs treat optional fields cleanly:
// - Additive v1.1 fields are removed from `createBase*()` so unset wire fields stay
//   absent on decode (matching JSON codecs for 1.0 peers).
// - All optional fields are tolerated as `undefined` by encoders and safely initialized
//   by decoders when repeated/map fields are appended to.
// - Required nested message fields are initialized via `createBase<Type>()` in `createBase*()`.
function patchOptionalCodecs(src) {
  const section = (startMarker, endMarker, name) => {
    const start = src.indexOf(startMarker);
    if (start < 0) throw new Error(`${name} not found in ${grpcFile}`);
    return [start, src.indexOf(endMarker, start)];
  };
  const edit = ([start, end], fn) => {
    src = src.slice(0, start) + fn(src.slice(start, end)) + src.slice(end);
  };

  for (const [iface, fields] of Object.entries(ADDITIVE_OPTIONAL_FIELDS)) {
    edit(
      section(`\nfunction createBase${iface}(): ${iface} {\n`, '\n}\n', `createBase${iface}`),
      (body) => {
        for (const field of fields) {
          body = body.replace(new RegExp(`\\s*\\b${field}: (?:\\[\\]|0|""),?`), '');
        }
        return body.replace(/,(\s*)\}/, '$1}');
      }
    );
  }

  for (const [iface, fields] of Object.entries(REQUIRED_MESSAGE_FIELDS)) {
    edit(
      section(`\nfunction createBase${iface}(): ${iface} {\n`, '\n}\n', `createBase${iface}`),
      (body) => {
        for (const [field, typeName] of Object.entries(fields)) {
          body = body.replace(
            new RegExp(`\\b${field}: undefined\\b`),
            `${field}: createBase${typeName}()`
          );
        }
        return body;
      }
    );
  }

  for (const [iface, fields] of Object.entries(ALL_OPTIONAL_FIELDS)) {
    edit(
      section(`\nexport const ${iface}: MessageFns<${iface}> = {\n`, '\n};\n', iface),
      (body) => {
        for (const field of fields) {
          const f = `message.${field}`;
          const before = body;
          body = body
            .replace(
              new RegExp(`if \\(${f} !== (0|""|false)\\)`),
              `if (${f} !== undefined && ${f} !== $1)`
            )
            .replace(`for (const v of ${f}) {`, `for (const v of ${f} ?? []) {`)
            .replace(`${f}.push(`, `(${f} ??= []).push(`)
            .replace(`globalThis.Object.entries(${f})`, `globalThis.Object.entries(${f} ?? {})`)
            .replace(new RegExp(`(?<!\\()${f.replace('.', '\\.')}\\[`, 'g'), `(${f} ??= {})[`);
          if (
            body === before &&
            !body.includes(`${f} !== undefined`) &&
            !body.includes(`${f} ??`)
          ) {
            throw new Error(`no encoder/decoder site for ${iface}.${field}`);
          }
        }
        return body;
      }
    );
  }
  return src;
}

// a2a.proto imports google/api annotations, so buf also emits their codecs, but
// nothing in the SDK uses them.
function removeUnusedOutputs() {
  const pb = path.join(root, 'src/grpc/pb/google');
  fs.rmSync(path.join(pb, 'api'), { recursive: true, force: true });
  fs.rmSync(path.join(pb, 'protobuf/descriptor.ts'), { force: true });
}

fs.writeFileSync(typesFile, markRequired(markOptional(fs.readFileSync(typesFile, 'utf8'))));
if (fs.existsSync(grpcFile)) {
  fs.writeFileSync(
    grpcFile,
    patchOptionalCodecs(aliasGrpcTypes(fs.readFileSync(grpcFile, 'utf8')))
  );
  removeUnusedOutputs();
}
