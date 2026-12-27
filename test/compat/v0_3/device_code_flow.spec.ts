import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as grpc from '@grpc/grpc-js';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DefaultAgentCardResolver } from '../../../src/client/card-resolver.js';
import { ClientFactory } from '../../../src/client/factory.js';
import { GrpcTransportFactory } from '../../../src/client/transports/grpc/grpc_transport.js';
import { JsonRpcTransportFactory } from '../../../src/client/transports/json_rpc_transport.js';
import { RestTransportFactory } from '../../../src/client/transports/rest_transport.js';
import { LegacyA2AService, legacyGrpcService } from '../../../src/compat/v0_3/server/grpc/index.js';
import { toCompatAgentCard } from '../../../src/compat/v0_3/translate/agent_card.js';
import { FromProto } from '../../../src/compat/v0_3/types/converters/from_proto.js';
import { ToProto } from '../../../src/compat/v0_3/types/converters/to_proto.js';
import { AgentCard } from '../../../src/index.js';
import { UserBuilder } from '../../../src/server/express/common.js';
import { jsonRpcHandler } from '../../../src/server/express/json_rpc_handler.js';
import { restHandler } from '../../../src/server/express/rest_handler.js';
import { UserBuilder as GrpcUserBuilder } from '../../../src/server/grpc/common.js';
import { DefaultRequestHandler, InMemoryTaskStore } from '../../../src/server/index.js';

const legacyCompat = { enabled: true };

function deviceCodeCard(protocolBinding: string, url: string): AgentCard {
  return AgentCard.fromJSON({
    name: 'Device Code Agent',
    description: 'An agent whose only OAuth flow is device code',
    version: '1.0.0',
    supportedInterfaces: [{ url, protocolBinding, protocolVersion: '0.3' }],
    capabilities: { extendedAgentCard: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    securitySchemes: {
      device: {
        oauth2SecurityScheme: {
          description: 'Device code',
          oauth2MetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
          flows: {
            deviceCode: {
              deviceAuthorizationUrl: 'https://auth.example.com/device',
              tokenUrl: 'https://auth.example.com/token',
              scopes: { read: 'Read access' },
            },
          },
        },
      },
    },
    securityRequirements: [{ schemes: { device: { list: ['read'] } } }],
  });
}

function expectEmptyFlows(card: AgentCard): void {
  expect(card.name).toBe('Device Code Agent');
  expect(card.securitySchemes.device?.scheme).toEqual({
    $case: 'oauth2SecurityScheme',
    value: {
      description: 'Device code',
      oauth2MetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
      flows: { flow: undefined },
    },
  });
  expect(card.securityRequirements).toEqual([{ schemes: { device: { list: ['read'] } } }]);
}

describe('v0.3 compat with a v1.0 device code OAuth flow', () => {
  let httpServer: Server;
  let grpcServer: grpc.Server;
  const cards = new Map<string, AgentCard>();
  const clientFactory = new ClientFactory({
    transports: [
      new JsonRpcTransportFactory({ legacyCompat }),
      new RestTransportFactory({ legacyCompat }),
      new GrpcTransportFactory({ legacyCompat }),
    ],
  });

  function handlerFor(protocolBinding: string): DefaultRequestHandler {
    const card = deviceCodeCard(protocolBinding, 'http://127.0.0.1');
    cards.set(protocolBinding, card);
    return new DefaultRequestHandler(
      card,
      new InMemoryTaskStore(),
      { execute: async () => {}, cancelTask: async () => {} },
      undefined,
      undefined,
      undefined,
      async () => card
    );
  }

  beforeEach(async () => {
    const app = express();
    app.use(
      '/rpc',
      jsonRpcHandler({
        requestHandler: handlerFor('JSONRPC'),
        userBuilder: UserBuilder.noAuthentication,
        legacyCompat,
      })
    );
    app.use(
      '/rest',
      restHandler({
        requestHandler: handlerFor('HTTP+JSON'),
        userBuilder: UserBuilder.noAuthentication,
        legacyCompat,
      })
    );
    httpServer = app.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const { port } = httpServer.address() as AddressInfo;
    cards.get('JSONRPC')!.supportedInterfaces[0].url = `http://127.0.0.1:${port}/rpc`;
    cards.get('HTTP+JSON')!.supportedInterfaces[0].url = `http://127.0.0.1:${port}/rest`;

    grpcServer = new grpc.Server();
    grpcServer.addService(
      LegacyA2AService,
      legacyGrpcService({
        requestHandler: handlerFor('GRPC'),
        userBuilder: GrpcUserBuilder.noAuthentication,
      })
    );
    const grpcPort = await new Promise<number>((resolve, reject) =>
      grpcServer.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) =>
        err ? reject(err) : resolve(p)
      )
    );
    cards.get('GRPC')!.supportedInterfaces[0].url = `127.0.0.1:${grpcPort}`;
  });

  afterEach(async () => {
    grpcServer.forceShutdown();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    cards.clear();
  });

  it.each(['JSONRPC', 'HTTP+JSON', 'GRPC'])(
    'serves the extended agent card over %s with empty flows',
    async (protocolBinding) => {
      const client = await clientFactory.createFromAgentCard(cards.get(protocolBinding)!);
      expect(client.protocolVersion).toBe('0.3');
      expectEmptyFlows(await client.getAgentCard());
    }
  );

  it('resolves a v0.3 card whose flows are empty', () => {
    const resolver = new DefaultAgentCardResolver({ legacyCompat });
    const compat = toCompatAgentCard(cards.get('JSONRPC')!);
    expectEmptyFlows(resolver.normalizeAgentCard(JSON.parse(JSON.stringify(compat))));
  });

  it('round-trips empty flows through the v0.3 proto converters', () => {
    const compat = toCompatAgentCard(cards.get('GRPC')!);
    expect(FromProto.agentCard(ToProto.agentCard(compat)).securitySchemes?.device).toEqual({
      type: 'oauth2',
      description: 'Device code',
      oauth2MetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
      flows: {},
    });
  });
});
