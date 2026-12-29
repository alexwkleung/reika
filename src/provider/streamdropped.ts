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

// The server closed the stream with neither a finish_reason nor `data: [DONE]`: no error, and
// nothing on the wire saying the reply is whole. A dropped stream so the loop's one retry covers
// it, but only on an endpoint that has shown it sends a terminator — a server that never sends one
// would otherwise be asked twice for every reply (see streamend.ts and client.ts).
export class StreamEndedShortError extends StreamDroppedError {
  constructor(baseURL: string) {
    super(baseURL, undefined);
    this.message =
      `The model server at ${baseURL} ended the stream part-way through the reply ` +
      '(no finish_reason and no [DONE]).';
    this.name = 'StreamEndedShortError';
  }
}
