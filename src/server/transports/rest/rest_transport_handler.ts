/**
 * HTTP+JSON (REST) transport handler. Accepts both snake_case (REST)
 * and camelCase (internal) input; returns camelCase internal types.
 */

import { A2ARequestHandler } from '../../request_handler/a2a_request_handler.js';
import { ServerCallContext } from '../../context.js';
import {
  Message,
  Task,
  TaskPushNotificationConfig,
  AgentCard,
  SendMessageRequest,
  StreamResponse,
  GetTaskRequest,
  CancelTaskRequest,
  GetExtendedAgentCardRequest,
  ListTasksRequest,
  ListTasksResponse,
  TaskState,
  ListTaskPushNotificationConfigsResponse,
} from '../../../index.js';
import { taskStateFromJSON } from '../../../types/index.js';
import {
  HTTP_STATUS,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  restStatusFor as mapErrorToStatus,
  toRestErrorBody as toHTTPError,
} from '../../../errors/index.js';

export { HTTP_STATUS, mapErrorToStatus, toHTTPError };

export function parseIncludeArtifacts(value: unknown): boolean {
  if (value === undefined || value === '' || value === false || value === 'false') {
    return false;
  }
  if (value === true || value === 'true') {
    return true;
  }
  throw new RequestMalformedError('includeArtifacts must be "true" or "false"');
}

/**
 * Handles the REST transport layer, routing requests to an
 * {@link A2ARequestHandler}. Performs type conversion, validation, and
 * capability checks.
 */
export class RestTransportHandler {
  private requestHandler: A2ARequestHandler;

  constructor(requestHandler: A2ARequestHandler) {
    this.requestHandler = requestHandler;
  }

  async getAgentCard(): Promise<AgentCard> {
    return this.requestHandler.getAgentCard();
  }

  async getAuthenticatedExtendedAgentCard(
    params: GetExtendedAgentCardRequest,
    context: ServerCallContext
  ): Promise<AgentCard> {
    return this.requestHandler.getAuthenticatedExtendedAgentCard(params, context);
  }

  private validateSendMessageRequest(params: SendMessageRequest): void {
    if (!params.message) {
      throw new RequestMalformedError('message is required');
    }
    if (!params.message.messageId) {
      throw new RequestMalformedError('message.messageId is required');
    }
  }

  async sendMessage(
    params: SendMessageRequest,
    context: ServerCallContext
  ): Promise<Message | Task> {
    this.validateSendMessageRequest(params);
    return this.requestHandler.sendMessage(params, context);
  }

  async sendMessageStream(
    params: SendMessageRequest,
    context: ServerCallContext
  ): Promise<AsyncGenerator<StreamResponse, void, undefined>> {
    this.validateSendMessageRequest(params);
    return this.requestHandler.sendMessageStream(params, context);
  }

  async getTask(
    taskId: string,
    context: ServerCallContext,
    queryParams: Record<string, unknown> = {}
  ): Promise<Task> {
    const params: GetTaskRequest = {
      id: taskId,
      tenant: (queryParams.tenant as string) || '',
    };
    if (queryParams.historyLength !== undefined) {
      params.historyLength = this.parseHistoryLength(queryParams.historyLength);
    }
    if (queryParams.timelineLength !== undefined) {
      params.timelineLength = this.parseNonNegativeInt(
        queryParams.timelineLength,
        'timelineLength'
      );
    }
    return this.requestHandler.getTask(params, context);
  }

  async cancelTask(
    taskId: string,
    context: ServerCallContext,
    tenant?: string,
    metadata: CancelTaskRequest['metadata'] = {}
  ): Promise<Task> {
    const params: CancelTaskRequest = { id: taskId, tenant: tenant || '', metadata };
    return this.requestHandler.cancelTask(params, context);
  }

  async listTasks(
    queryParams: Record<string, unknown>,
    context: ServerCallContext
  ): Promise<ListTasksResponse> {
    const params: ListTasksRequest = {
      tenant: (queryParams.tenant as string) || '',
      contextId: (queryParams.contextId as string) || '',
      status: queryParams.status
        ? taskStateFromJSON(
            typeof queryParams.status === 'string' && queryParams.status.trim() === ''
              ? queryParams.status
              : isNaN(Number(queryParams.status))
                ? queryParams.status
                : Number(queryParams.status)
          )
        : TaskState.TASK_STATE_UNSPECIFIED,
      pageSize:
        queryParams.pageSize !== undefined && queryParams.pageSize !== ''
          ? this.parsePageSize(queryParams.pageSize)
          : undefined,
      pageToken: (queryParams.pageToken as string) || '',
      historyLength:
        queryParams.historyLength !== undefined && queryParams.historyLength !== ''
          ? this.parseHistoryLength(queryParams.historyLength)
          : undefined,
      timelineLength:
        queryParams.timelineLength !== undefined
          ? this.parseNonNegativeInt(queryParams.timelineLength, 'timelineLength')
          : undefined,
      statusTimestampAfter: (queryParams.statusTimestampAfter as string) || undefined,
      includeArtifacts: parseIncludeArtifacts(queryParams.includeArtifacts),
    };

    return this.requestHandler.listTasks(params, context);
  }

  async resubscribe(
    taskId: string,
    context: ServerCallContext,
    tenant?: string
  ): Promise<AsyncGenerator<StreamResponse, void, undefined>> {
    return this.requestHandler.resubscribe({ id: taskId, tenant: tenant || '' }, context);
  }

  async createTaskPushNotificationConfig(
    config: TaskPushNotificationConfig,
    context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    await this.requireCapability('pushNotifications');
    return this.requestHandler.createTaskPushNotificationConfig(config, context);
  }

  async listTaskPushNotificationConfigs(
    taskId: string,
    queryParams: Record<string, unknown>,
    context: ServerCallContext
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    const result = await this.requestHandler.listTaskPushNotificationConfigs(
      {
        taskId,
        pageSize:
          queryParams.pageSize !== undefined && queryParams.pageSize !== ''
            ? this.parseNonNegativeInt(queryParams.pageSize, 'pageSize')
            : 0,
        pageToken: (queryParams.pageToken as string) || '',
        tenant: (queryParams.tenant as string) || '',
      },
      context
    );
    return result;
  }

  async getTaskPushNotificationConfig(
    taskId: string,
    configId: string,
    context: ServerCallContext,
    tenant?: string
  ): Promise<TaskPushNotificationConfig> {
    const config = await this.requestHandler.getTaskPushNotificationConfig(
      { taskId, id: configId, tenant: tenant || '' },
      context
    );
    return config;
  }

  async deleteTaskPushNotificationConfig(
    taskId: string,
    configId: string,
    context: ServerCallContext,
    tenant?: string
  ): Promise<void> {
    await this.requestHandler.deleteTaskPushNotificationConfig(
      { taskId, id: configId, tenant: tenant || '' },
      context
    );
  }

  private static readonly CAPABILITY_ERRORS: Record<'pushNotifications', () => Error> = {
    pushNotifications: () => new PushNotificationNotSupportedError(),
  };

  private async requireCapability(capability: 'pushNotifications'): Promise<void> {
    const agentCard = await this.getAgentCard();
    if (!agentCard.capabilities?.[capability]) {
      throw RestTransportHandler.CAPABILITY_ERRORS[capability]();
    }
  }

  private parseHistoryLength(value: unknown): number {
    if (value === undefined || value === null) {
      throw new RequestMalformedError('historyLength is required');
    }
    const parsed = parseInt(String(value), 10);
    if (isNaN(parsed)) {
      throw new RequestMalformedError('historyLength must be a valid integer');
    }
    if (parsed < 0) {
      throw new RequestMalformedError('historyLength must be non-negative');
    }
    return parsed;
  }

  private parseNonNegativeInt(value: unknown, name: string): number {
    const parsed = parseInt(String(value), 10);
    if (isNaN(parsed) || String(parsed) !== String(value).trim() || parsed < 0) {
      throw new RequestMalformedError(`${name} must be a non-negative integer`);
    }
    return parsed;
  }

  private parsePageSize(value: unknown): number {
    const parsed = parseInt(String(value), 10);
    if (isNaN(parsed) || String(parsed) !== String(value).trim()) {
      throw new RequestMalformedError('pageSize must be a valid integer');
    }
    if (parsed < 1 || parsed > 100) {
      throw new RequestMalformedError('pageSize must be between 1 and 100');
    }
    return parsed;
  }
}
