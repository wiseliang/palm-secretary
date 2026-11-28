import { once } from 'node:events';

// Fixture servers run in their own process group on Unix with their mock Codex child.
export async function stopTestProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  const signal = (name) => {
    if (process.platform === 'win32') child.kill(name);
    else {
      try { process.kill(-child.pid, name); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  };
  const timeout = setTimeout(() => signal('SIGKILL'), 3000);
  try { signal('SIGTERM'); await exited; }
  finally { clearTimeout(timeout); }
}
