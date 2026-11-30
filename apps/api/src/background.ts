const pending = new Set<Promise<unknown>>();

export function background(task: Promise<unknown>): void {
  const tracked = task.catch(() => undefined).finally(() => {
    pending.delete(tracked);
  });
  pending.add(tracked);
}

export function drainBackground(): ReadonlyArray<Promise<unknown>> {
  const all = [...pending];
  pending.clear();
  return all;
}

export function handOffBackground(waitUntil: (promise: Promise<unknown>) => void): void {
  const attach = (task: Promise<unknown>): void => {
    waitUntil(
      task.then(() => {
        for (const next of drainBackground()) attach(next);
      })
    );
  };
  for (const task of drainBackground()) attach(task);
}
