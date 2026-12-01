// @invariant CodeBuddy image jobs require a new local raster image before reporting success.
// @tier smoke
// @covers cat-cafe-skills/codebuddy-imagegen/scripts/generate.mjs
// @covers cat-cafe-skills/codebuddy-imagegen/scripts/invoke.mjs
// @mutation cat-cafe-skills/codebuddy-imagegen/scripts/generate.mjs :: (images.length === 0 ? 'no_image' : undefined) :: undefined
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { buildArguments, generateImage } from '../../../cat-cafe-skills/codebuddy-imagegen/scripts/generate.mjs';
import {
  invokeCodebuddy,
  resolveCodebuddyInvocation,
} from '../../../cat-cafe-skills/codebuddy-imagegen/scripts/invoke.mjs';

const roots = [];
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSfoAAAAASUVORK5CYII=',
  'base64',
);
async function options() {
  const outputDir = await mkdtemp(join(tmpdir(), 'codebuddy-image-test-'));
  roots.push(outputDir);
  return { outputDir, prompt: 'Watercolor cat cafe' };
}
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test('only exposes ImageGen, disables inherited MCP and hooks, and avoids blanket approval', () => {
  const args = buildArguments('test-model', 'test-image-model');
  assert.equal(args[args.indexOf('--tools') + 1], 'ImageGen');
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'ImageGen');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks, true);
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.equal(args[args.indexOf('--model') + 1], 'test-model');
  assert.equal(args[args.indexOf('--text-to-image-model') + 1], 'test-image-model');
});

test('a claimed success without a new image fails and is never retried', async () => {
  let calls = 0;
  const result = await generateImage(await options(), {
    invoke: async () => {
      calls++;
      return { status: 0, stdout: JSON.stringify({ result: 'Image generated' }) };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no_image');
  assert.equal(calls, 1);
});

test('accepts an actual image, records duration, and persists the receipt', async () => {
  const result = await generateImage(await options(), {
    invoke: async ({ cwd, stdin }) => {
      assert.match(stdin, /Watercolor cat cafe/);
      await writeFile(join(cwd, 'picture.png'), png);
      return { status: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: 'done' }) };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mimeType, 'image/png');
  assert.equal(result.publication.status, 'not_requested');
  assert.ok(result.durationMs >= 0);
  assert.equal(JSON.parse(await readFile(result.receiptPath, 'utf8')).ok, true);
});

test('CLI errors, malformed JSON, and text with an image extension never count as success', async () => {
  for (const response of [
    { status: 2, stdout: '', stderr: 'login required' },
    { status: 0, stdout: JSON.stringify({ is_error: true }) },
    { status: 0, stdout: 'not JSON' },
    { status: 0, stdout: JSON.stringify({ is_error: false }) },
  ]) {
    const result = await generateImage(await options(), {
      invoke: async ({ cwd }) => {
        await writeFile(join(cwd, 'fake.png'), 'not an image');
        return response;
      },
    });
    assert.equal(result.ok, false);
  }
});

test('a publication failure preserves the generated image and never repeats generation', async () => {
  let calls = 0;
  const result = await generateImage(
    { ...(await options()), publish: true },
    {
      invoke: async ({ cwd }) => {
        calls++;
        await writeFile(join(cwd, 'picture.png'), png);
        return { status: 0, stdout: '{}' };
      },
      publishImage: async () => {
        throw new Error('upload unavailable');
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.publication.status, 'failed');
  assert.equal(calls, 1);
  assert.ok((await readFile(result.images[0].path)).equals(png));
});

test('the real subprocess preserves empty arguments, JSON, Unicode stdin, and exact exit codes', async () => {
  const { outputDir } = await options();
  const fixture = join(outputDir, 'cli fixture.cjs');
  await writeFile(
    fixture,
    'let input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (chunk) => input += chunk); process.stdin.on("end", () => { process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input })); process.exitCode = 7; });',
  );
  const args = buildArguments('test-model');
  const stdin = '水彩猫咖; $(echo injected) & echo unwanted';
  const result = await invokeCodebuddy({
    cwd: outputDir,
    stdin,
    args,
    command: { file: process.execPath, prefix: [fixture] },
  });
  assert.equal(result.status, 7);
  assert.deepEqual(JSON.parse(result.stdout), { args, input: stdin });
});

test(
  'Windows npm installations launch the Node entry directly without a shell',
  { skip: process.platform !== 'win32' },
  async () => {
    const { outputDir } = await options();
    const directory = join(outputDir, 'npm path with spaces');
    const bin = join(directory, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin');
    await mkdir(bin, { recursive: true });
    const entry = join(bin, 'codebuddy');
    await writeFile(entry, 'fixture');
    assert.deepEqual(await resolveCodebuddyInvocation({ platform: 'win32', pathValue: directory }), {
      file: process.execPath,
      prefix: [entry],
    });
  },
);

test('a timed-out subprocess is terminated and recorded without hanging', async () => {
  const { outputDir } = await options();
  const fixture = join(outputDir, 'hang.cjs');
  await writeFile(fixture, 'setInterval(() => {}, 1000);');
  const result = await invokeCodebuddy({
    cwd: outputDir,
    stdin: '',
    args: [],
    timeoutMs: 300,
    command: { file: process.execPath, prefix: [fixture] },
  });
  assert.equal(result.timedOut, true);
  assert.notEqual(result.status, 0);
});

test('CLI failure preserves generated images and structured diagnostics for recovery', async () => {
  for (const status of [0, 1]) {
    const result = await generateImage(await options(), {
      invoke: async ({ cwd }) => {
        await writeFile(join(cwd, 'already-paid.png'), png);
        return {
          status,
          stdout: JSON.stringify({ is_error: true, result: 'ImageGen quota exhausted', request_id: 'fixture123' }),
        };
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.errorSummary, /quota exhausted/);
    assert.match(result.errorSummary, /fixture123/);
    assert.equal(result.images.length, 1);
    assert.deepEqual(await readFile(result.images[0].path), png);
    assert.deepEqual(await readFile(join(result.recoveryDir, 'already-paid.png')), png);
    assert.match(JSON.parse(await readFile(result.receiptPath, 'utf8')).errorSummary, /fixture123/);
  }
});

test('incomplete images and non-object CLI JSON cannot report success', async () => {
  const corruptFiles = [
    png.subarray(0, 8),
    png.subarray(0, -12),
    Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.from('RIFF0000WEBPVP8X'),
    Buffer.from('GIF89a'),
  ];
  for (const image of corruptFiles) {
    const result = await generateImage(await options(), {
      invoke: async ({ cwd }) => {
        await writeFile(join(cwd, 'incomplete.png'), image);
        return { status: 0, stdout: '{}' };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_image');
  }
  for (const response of ['null', 'true', '[]']) {
    const result = await generateImage(await options(), {
      invoke: async ({ cwd }) => {
        await writeFile(join(cwd, 'valid.png'), png);
        return { status: 0, stdout: response };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_json');
    assert.equal(result.images.length, 1);
  }
});

test('recognizes complete WebP and GIF output with real dimensions', async () => {
  const samples = [
    { mimeType: 'image/webp', data: 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA=' },
    { mimeType: 'image/gif', data: 'R0lGODdhAQABAIEAAP///wAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==' },
  ];
  for (const sample of samples) {
    const result = await generateImage(await options(), {
      invoke: async ({ cwd }) => {
        await writeFile(join(cwd, 'output.bin'), Buffer.from(sample.data, 'base64'));
        return { status: 0, stdout: '{}' };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.images[0].mimeType, sample.mimeType);
  }
});
