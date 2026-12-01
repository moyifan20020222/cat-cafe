import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

const MAX_OUTPUT_CHARS = 1_000_000;

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// npm .cmd shims cannot preserve empty/JSON arguments through cmd.exe reliably.
export async function resolveCodebuddyInvocation({
  platform = process.platform,
  pathValue = process.env.PATH ?? '',
  node = process.execPath,
} = {}) {
  if (platform !== 'win32') return { file: 'codebuddy', prefix: [] };
  for (const item of pathValue.split(delimiter)) {
    const directory = item.replace(/^"|"$/g, '');
    if (!directory) continue;
    const executable = join(directory, 'codebuddy.exe');
    if (await exists(executable)) return { file: executable, prefix: [] };
    const entry = join(directory, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
    if (await exists(entry)) return { file: node, prefix: [entry] };
  }
  throw new Error('CodeBuddy CLI not found in PATH. Install it and verify codebuddy --version.');
}

export async function invokeCodebuddy({ cwd, stdin, args, timeoutMs = 10 * 60 * 1000, command }) {
  let launcher;
  try {
    launcher = command ?? (await resolveCodebuddyInvocation());
  } catch (error) {
    return { status: null, stdout: '', stderr: '', error: error.message };
  }
  return new Promise((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputOverflow = false;
    let launchError;
    const child = spawn(launcher.file, [...launcher.prefix, ...args], {
      cwd,
      env: process.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timeout.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_CHARS) {
        outputOverflow = true;
        child.kill('SIGKILL');
      }
      stdout = (stdout + chunk).slice(0, MAX_OUTPUT_CHARS);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-32_000);
    });
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') launchError = error.message;
    });
    child.on('error', (error) => {
      launchError = error.message;
    });
    child.on('close', (status, signal) => {
      clearTimeout(timeout);
      resolveResult({
        status,
        stdout,
        stderr,
        signal,
        timedOut,
        outputOverflow,
        ...(launchError ? { error: launchError } : {}),
      });
    });
    child.stdin.end(stdin);
  });
}
