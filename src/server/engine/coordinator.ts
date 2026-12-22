export type TaskPriority = 'manual' | 'auto';

interface QueuedTask<T> {
  id: number;
  label: string;
  priority: TaskPriority;
  dedupeKey?: string;
  abortable: boolean;
  fn: (signal: AbortSignal) => Promise<T>;
  resolve: (val: T) => void;
  reject: (err: unknown) => void;
}

/**
 * Single-flight priority mutex ensuring automated checks and manual actions
 * never collide or run overlapping router/portal sessions.
 */
export class OperationCoordinator {
  private nextId = 1;
  private queue: Array<QueuedTask<any>> = [];
  private activeTask: {
    label: string;
    priority: TaskPriority;
    abortable: boolean;
    controller: AbortController;
  } | null = null;
  private onOperationChange?: (currentLabel: string | null) => void;

  constructor(onOperationChange?: (currentLabel: string | null) => void) {
    this.onOperationChange = onOperationChange;
  }

  get currentOperation(): string | null {
    return this.activeTask ? this.activeTask.label : null;
  }

  get isBusy(): boolean {
    return this.activeTask !== null;
  }

  enqueue<T>(opts: {
    label: string;
    priority: TaskPriority;
    dedupeKey?: string;
    abortable?: boolean;
    fn: (signal: AbortSignal) => Promise<T>;
  }): Promise<T> {
    // Coalesce duplicate background tasks with identical dedupeKey waiting in queue
    if (opts.priority === 'auto' && opts.dedupeKey) {
      const existing = this.queue.find(
        (q) => q.priority === 'auto' && q.dedupeKey === opts.dedupeKey
      );
      if (existing) {
        return new Promise<T>((resolve, reject) => {
          const origResolve = existing.resolve;
          const origReject = existing.reject;
          existing.resolve = (v: T) => {
            origResolve(v);
            resolve(v);
          };
          existing.reject = (e: unknown) => {
            origReject(e);
            reject(e);
          };
        });
      }
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = {
        id: this.nextId++,
        label: opts.label,
        priority: opts.priority,
        dedupeKey: opts.dedupeKey,
        abortable: opts.abortable ?? opts.priority === 'auto',
        fn: opts.fn,
        resolve,
        reject,
      };

      if (opts.priority === 'manual') {
        // Insert ahead of all 'auto' tasks, behind any earlier 'manual' tasks
        const firstAutoIdx = this.queue.findIndex((q) => q.priority === 'auto');
        if (firstAutoIdx === -1) {
          this.queue.push(task);
        } else {
          this.queue.splice(firstAutoIdx, 0, task);
        }

        // Cooperatively cancel an in-flight non-mutating background check so manual override runs immediately
        if (this.activeTask && this.activeTask.abortable && this.activeTask.priority === 'auto') {
          this.activeTask.controller.abort(new Error('Preempted by manual user action'));
        }
      } else {
        this.queue.push(task);
      }

      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.activeTask) return;
    const next = this.queue.shift();
    if (!next) {
      this.onOperationChange?.(null);
      return;
    }

    const controller = new AbortController();
    this.activeTask = {
      label: next.label,
      priority: next.priority,
      abortable: next.abortable,
      controller,
    };
    this.onOperationChange?.(next.label);

    try {
      const result = await next.fn(controller.signal);
      next.resolve(result);
    } catch (err) {
      next.reject(err);
    } finally {
      this.activeTask = null;
      this.onOperationChange?.(this.queue.length > 0 ? this.queue[0].label : null);
      if (this.queue.length > 0) {
        void this.pump();
      }
    }
  }
}
