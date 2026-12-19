export const MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const MAX_QUEUED_OPERATIONS = 4096;

/** Admission is synchronous; accounting includes running and waiting operations. */
export class OperationQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private bytes = 0;
  private count = 0;
  private closed = false;

  constructor(
    private readonly maxBytes = MAX_INPUT_BYTES,
    private readonly maxOperations = MAX_QUEUED_OPERATIONS,
  ) {}

  get pending(): Readonly<{ bytes: number; operations: number }> {
    return { bytes: this.bytes, operations: this.count };
  }

  enqueue<T>(
    operation: () => Promise<T>,
    bytes = 0,
    onAdmit?: () => void,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Editor queue is closed"));
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      this.bytes + bytes > this.maxBytes ||
      this.count >= this.maxOperations
    )
      return Promise.reject(new Error("Editor input queue limit exceeded"));
    this.bytes += bytes;
    this.count++;
    try {
      onAdmit?.();
    } catch (error) {
      this.bytes -= bytes;
      this.count--;
      return Promise.reject(error);
    }
    const result = this.tail
      .then(async () => {
        if (this.closed) throw new Error("Editor queue is closed");
        return operation();
      })
      .finally(() => {
        this.bytes -= bytes;
        this.count--;
      });
    this.tail = result.catch(() => {});
    return result;
  }

  close(): void {
    this.closed = true;
  }
}

export function linesBytes(lines: readonly string[]): number {
  let bytes = Math.max(0, lines.length - 1);
  for (const line of lines) bytes += Buffer.byteLength(line);
  return bytes;
}
