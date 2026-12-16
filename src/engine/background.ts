/**
 * Searches that run in the background: the Library of Congress answers a search in 30 seconds or more
 * and often asks to be left alone for a minute, so a run doesn't wait on it. One queue for the whole
 * server, one job at a time (one search after another, never several subjects' at once); each job's results go into the
 * Research tab when it finishes.
 */

export interface BackgroundJob {
  id: string;
  runId: string;
  /** "Chronicling America for Palace Theater". */
  label: string;
  /** How many searches the job makes, and how many are done. */
  total: number;
  done: number;
  state: "queued" | "working";
}

export class BackgroundQueue {
  private queue: { job: BackgroundJob; work: (progress: () => void) => Promise<void> }[] = [];
  private current: BackgroundJob | null = null;
  private seq = 0;
  /** Called when a job starts, moves on or ends: the run's Research tab can refresh. */
  constructor(private changed: (runId: string) => void = () => {}) {}

  add(runId: string, label: string, total: number, work: (progress: () => void) => Promise<void>): BackgroundJob {
    const job: BackgroundJob = { id: `bg${++this.seq}`, runId, label, total, done: 0, state: "queued" };
    this.queue.push({ job, work });
    this.changed(runId);
    void this.next();
    return job;
  }

  /** A run deleted: its queued jobs go (one already running finishes, and writes nothing for a run that's gone). */
  dropRun(runId: string): void {
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.job.runId !== runId);
    if (this.queue.length !== before) this.changed(runId);
  }

  /** What's queued or running for a run, the running one first. */
  forRun(runId: string): BackgroundJob[] {
    return [...(this.current?.runId === runId ? [this.current] : []), ...this.queue.filter((q) => q.job.runId === runId).map((q) => q.job)];
  }

  /** Nothing queued or running (for a run, or at all). */
  idle(runId?: string): boolean {
    return runId ? this.forRun(runId).length === 0 : !this.current && !this.queue.length;
  }

  /** Resolves once nothing is queued or running (tests, shutdown). */
  async drained(): Promise<void> {
    while (!this.idle()) await Bun.sleep(20);
  }

  private async next(): Promise<void> {
    if (this.current) return;
    const it = this.queue.shift();
    if (!it) return;
    this.current = it.job;
    it.job.state = "working";
    this.changed(it.job.runId);
    try {
      await it.work(() => {
        it.job.done++;
        this.changed(it.job.runId);
      });
    } catch {
      // The job reports its own failures.
    } finally {
      this.current = null;
      this.changed(it.job.runId);
      void this.next();
    }
  }
}
