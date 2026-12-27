import { errorCode, rootMessage } from '../tools/_net.js';

export type DroppedReply = { content: string; reasoning?: string };

// The connection died after the server had started answering. Its own class because the loop can
// ask again: no tool call runs before a reply is whole, so a half reply has changed nothing.
export class StreamDroppedError extends Error {
  // What had arrived, set by the client: a hosted API bills it even though the reply is lost.
  partial: DroppedReply = { content: '' };

  constructor(baseURL: string, cause: unknown) {
    const detail = [errorCode(cause), rootMessage(cause)].filter(Boolean).join(': ');
    super(
      `The connection to the model server at ${baseURL} dropped part-way through the reply (${detail}).`,
      { cause },
    );
    this.name = 'StreamDroppedError';
  }
}
