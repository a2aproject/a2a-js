import { StreamResponse, Task } from '../../index.js';
import { ServerCallContext } from '../context.js';

export interface PushNotificationSender {
  /**
   * Delivers `streamResponse` to the task's push configs. A `messageUpdate`
   * payload exists from A2A 1.1: don't deliver it to a config whose
   * `protocolVersion` (or, when unset, the version it was created at) is
   * lower. {@link DefaultPushNotificationSender} does this.
   */
  send(streamResponse: StreamResponse, context: ServerCallContext, task?: Task): Promise<void>;
}
