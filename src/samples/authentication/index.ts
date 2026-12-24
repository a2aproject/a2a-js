import express from 'express';
import { A2A_PROTOCOL_VERSION, AgentCard, AGENT_CARD_PATH } from '../../index.js';
import {
  InMemoryTaskStore,
  TaskStore,
  AgentExecutor,
  DefaultRequestHandler,
} from '../../server/index.js';
import { agentCardHandler, jsonRpcHandler } from '../../server/express/index.js';
import { AuthenticationAgentExecutor } from './agent_executor.js';
import { userBuilder } from './user_builder.js';
import { authenticationHandler } from './authentication_middleware.js';

// --- Server Setup ---

const PORT = process.env.PORT || 41241;

const authenticationAgentCard: AgentCard = {
  name: 'Sample Authentication Agent',
  description: 'A sample agent to test the authentication functionality',
  supportedInterfaces: [
    {
      url: `http://localhost:${PORT}/`,
      protocolBinding: 'JSONRPC',
      tenant: '',
      protocolVersion: A2A_PROTOCOL_VERSION,
    },
  ],
  provider: {
    organization: 'A2A Samples',
    url: 'https://example.com/a2a-samples',
  },
  version: '1.0.0',
  capabilities: {
    streaming: false,
    pushNotifications: false,
    extensions: [],
    extendedAgentCard: false,
  },
  defaultInputModes: ['text'],
  defaultOutputModes: ['text', 'task-status'],
  skills: [
    {
      id: 'sample_agent',
      name: 'Sample Agent',
      description: 'Simulate the general flow of an agent with authentication feature.',
      tags: ['sample'],
      examples: ['hello, who am i?'],
      inputModes: ['text'],
      outputModes: ['text', 'task-status'],
      securityRequirements: [],
    },
  ],
  securityRequirements: [{ schemes: { Bearer: { list: [] } } }],
  securitySchemes: {
    Bearer: {
      scheme: {
        $case: 'httpAuthSecurityScheme',
        value: {
          description: 'Bearer Token',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  },
  documentationUrl: 'https://example.com/docs',
  signatures: [],
};

async function main() {
  // 1. Create TaskStore
  const taskStore: TaskStore = new InMemoryTaskStore();

  // 2. Create AgentExecutor
  const agentExecutor: AgentExecutor = new AuthenticationAgentExecutor();

  // 3. Create DefaultRequestHandler
  const requestHandler = new DefaultRequestHandler(
    authenticationAgentCard,
    taskStore,
    agentExecutor
  );

  // 4. Create and setup express app, with authentication middleware and user builder.
  const app = express();
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
  app.use(authenticationHandler);
  app.use(
    jsonRpcHandler({
      requestHandler,
      userBuilder,
    })
  );

  // 5. Start the server
  app.listen(PORT, (err: unknown) => {
    if (err) {
      throw err;
    }
    console.log(
      `[AuthenticationAgent] Server using new framework started on http://localhost:${PORT}`
    );
    console.log(`[AuthenticationAgent] Agent Card: http://localhost:${PORT}/${AGENT_CARD_PATH}`);
    console.log('[AuthenticationAgent] Press Ctrl+C to stop the server');
  });
}

main().catch(console.error);
