import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { invokeCodebuddy } from './invoke.mjs';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function imageInfo(mimeType, extension, width, height) {
  return width > 0 && height > 0 ? { mimeType, extension, width, height } : null;
}

function pngChunks(bytes) {
  const chunks = [];
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const chunkLength = bytes.readUInt32BE(offset);
    const chunkEnd = offset + 12 + chunkLength;
    if (chunkEnd > bytes.length) return null;
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    chunks.push({ type, length: chunkLength });
    if (type === 'IEND') return chunkLength === 0 && chunkEnd === bytes.length ? chunks : null;
    offset = chunkEnd;
  }
  return null;
}

function inspectPng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const chunks = pngChunks(bytes);
  if (chunks?.[0]?.type !== 'IHDR' || chunks[0].length !== 13) return null;
  if (!chunks.some((chunk) => chunk.type === 'IDAT' && chunk.length > 0)) return null;
  return imageInfo('image/png', '.png', bytes.readUInt32BE(16), bytes.readUInt32BE(20));
}

function readJpegSegment(bytes, offset) {
  if (bytes[offset] !== 0xff) return null;
  while (bytes[offset] === 0xff) offset += 1;
  const marker = bytes[offset];
  const lengthOffset = offset + 1;
  if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
    return { marker, offset: lengthOffset, length: 0, nextOffset: lengthOffset };
  }
  if (lengthOffset + 2 > bytes.length) return null;
  const length = bytes.readUInt16BE(lengthOffset);
  if (length < 2 || lengthOffset + length > bytes.length) return null;
  return { marker, offset: lengthOffset, length, nextOffset: lengthOffset + length };
}

function jpegSegments(bytes) {
  const segments = [];
  for (let offset = 2; offset < bytes.length - 4; ) {
    const segment = readJpegSegment(bytes, offset);
    if (!segment) return null;
    if (segment.marker === 0xda) return segment.nextOffset < bytes.length - 2 ? segments : null;
    if (segment.marker === 0xd9) return null;
    segments.push(segment);
    offset = segment.nextOffset;
  }
  return null;
}

function inspectJpeg(bytes) {
  if (bytes.length < 12 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
    return null;
  const frameMarkers = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
  const frame = jpegSegments(bytes)?.find((segment) => frameMarkers.includes(segment.marker));
  if (!frame || frame.length < 7) return null;
  return imageInfo('image/jpeg', '.jpg', bytes.readUInt16BE(frame.offset + 5), bytes.readUInt16BE(frame.offset + 3));
}

function hasWebpPayload(bytes) {
  let hasPayload = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    offset += 8 + length + (length % 2);
    if (offset > bytes.length) return false;
    if (['VP8 ', 'VP8L', 'ANMF'].includes(type) && length > 5) hasPayload = true;
  }
  return offset === bytes.length && hasPayload;
}

function inspectWebp(bytes) {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP')
    return null;
  if (bytes.readUInt32LE(4) !== bytes.length - 8) return null;
  if (!hasWebpPayload(bytes)) return null;
  const chunkType = bytes.toString('ascii', 12, 16);
  const chunkLength = bytes.readUInt32LE(16);
  if (20 + chunkLength + (chunkLength % 2) > bytes.length) return null;
  if (chunkType === 'VP8X' && chunkLength >= 10) {
    return imageInfo('image/webp', '.webp', 1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3));
  }
  if (chunkType === 'VP8L' && chunkLength >= 5 && bytes[20] === 0x2f) {
    const width = 1 + bytes[21] + ((bytes[22] & 0x3f) << 8);
    const height = 1 + (bytes[22] >> 6) + (bytes[23] << 2) + ((bytes[24] & 0x0f) << 10);
    return imageInfo('image/webp', '.webp', width, height);
  }
  if (chunkType === 'VP8 ' && chunkLength >= 10 && bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
    return imageInfo('image/webp', '.webp', bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
  }
  return null;
}

function inspectGif(bytes) {
  if (bytes.length < 14 || !['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) || bytes.at(-1) !== 0x3b)
    return null;
  const descriptor = bytes.indexOf(0x2c, 13);
  if (descriptor < 13 || descriptor + 11 >= bytes.length || bytes.at(-2) !== 0) return null;
  return imageInfo('image/gif', '.gif', bytes.readUInt16LE(6), bytes.readUInt16LE(8));
}

function inspectImage(bytes) {
  return inspectPng(bytes) ?? inspectJpeg(bytes) ?? inspectWebp(bytes) ?? inspectGif(bytes);
}

function validateModelId(model) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) {
    throw new TypeError('Model names may contain only letters, digits, dot, underscore, colon, slash, or hyphen.');
  }
}

export function buildArguments(model, textToImageModel) {
  const args = [
    '--print',
    '--output-format',
    'json',
    '--tools',
    'ImageGen',
    '--allowedTools',
    'ImageGen',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--settings',
    JSON.stringify({ disableAllHooks: true }),
    '--no-session-persistence',
  ];

  if (model) {
    validateModelId(model);
    args.push('--model', model);
  }
  if (textToImageModel) {
    validateModelId(textToImageModel);
    args.push('--text-to-image-model', textToImageModel);
  }

  return args;
}

async function findFiles(directory, depth = 0) {
  if (depth > 8) return [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isFile()) results.push(path);
    else if (entry.isDirectory()) results.push(...(await findFiles(path, depth + 1)));
    if (results.length >= 500) break;
  }
  return results;
}

async function identifyImages(directory) {
  const images = [];
  for (const path of await findFiles(directory)) {
    if ((await stat(path)).size > MAX_IMAGE_BYTES) continue;
    const bytes = await readFile(path);
    const signature = inspectImage(bytes);
    if (signature) images.push({ path, ...signature, bytes: bytes.length });
  }
  return images;
}

function parseCliResult(stdout) {
  try {
    const value = JSON.parse(stdout);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'invalid_json' };
    if (value.is_error === true || value.error || String(value.subtype ?? '').startsWith('error'))
      return { ok: false, reason: 'cli_reported_error', errorSummary: JSON.stringify(value).slice(0, 8000) };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'invalid_json', errorSummary: String(stdout).slice(0, 2048) };
  }
}

async function writeReceipt(outputDir, receipt) {
  const receiptsDir = join(outputDir, 'receipts');
  await mkdir(receiptsDir, { recursive: true });
  const receiptPath = join(receiptsDir, `${receipt.id}.json`);
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return receiptPath;
}

function classifyCliResult(cli) {
  if (cli.timedOut) return 'timeout';
  if (cli.outputOverflow) return 'output_limit';
  if (cli.status !== 0) return cli.error ? 'cli_unavailable' : 'cli_error';
  return parseCliResult(cli.stdout).reason;
}

async function copyGeneratedImages(workDir, outputDir, id) {
  const generated = await identifyImages(workDir);
  const images = [];
  for (const image of generated) {
    const destination = join(outputDir, `${id}-${images.length + 1}${image.extension}`);
    await copyFile(image.path, destination);
    images.push({ name: basename(destination), path: destination, mimeType: image.mimeType, bytes: image.bytes });
  }
  return images;
}

async function invokeAndCollect({ options, prompt, workDir, outputDir, id, invoke }) {
  const args = buildArguments(options.model, options.textToImageModel);
  const cliPrompt = `${prompt}\n\nGenerate the requested image with ImageGen and save the resulting raster image file inside the current working directory.`;
  const invokedAt = performance.now();
  const cli = await invoke({ cwd: workDir, stdin: cliPrompt, args, timeoutMs: options.timeoutMs });
  cli.durationMs = Math.round(performance.now() - invokedAt);
  const failureReason = classifyCliResult(cli);
  const errorSummary =
    parseCliResult(cli.stdout).errorSummary ?? (cli.status !== 0 ? cli.stdout.slice(0, 8000) : undefined);
  let images;
  try {
    images = await copyGeneratedImages(workDir, outputDir, id);
  } catch (error) {
    return { cli, images: [], failureReason: 'artifact_error', errorSummary: String(error) };
  }
  return { cli, images, errorSummary, failureReason: failureReason ?? (images.length === 0 ? 'no_image' : undefined) };
}

async function maybePublish(options, dependencies, images, prompt) {
  if (!options.publish) return { status: 'not_requested' };
  try {
    if (typeof dependencies.publishImage !== 'function') throw new Error('No image publication adapter was provided.');
    const result = await dependencies.publishImage({ image: images[0], prompt });
    return { status: 'published', result };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

function requirePrompt(options) {
  const prompt = String(options?.prompt ?? '').trim();
  if (!prompt) throw new TypeError('A non-empty image prompt is required.');
  return prompt;
}

function cliReceipt(cli) {
  return {
    exitCode: cli?.status ?? null,
    durationMs: cli?.durationMs ?? null,
    timedOut: cli?.timedOut ?? false,
    ...(cli?.signal ? { signal: cli.signal } : {}),
    ...(cli?.error ? { error: cli.error } : {}),
    ...(cli?.stderr ? { stderr: cli.stderr } : {}),
  };
}

async function executeGeneration({ options, prompt, workDir, outputDir, id, invoke }) {
  await mkdir(workDir, { recursive: true });
  try {
    return await invokeAndCollect({ options, prompt, workDir, outputDir, id, invoke });
  } catch (error) {
    return {
      cli: { status: null, stdout: '', stderr: '', error: error instanceof Error ? error.message : String(error) },
      images: [],
      failureReason: 'generation_failed',
    };
  }
}

function buildReceipt({ options, result, id, prompt, durationMs, publication, workDir }) {
  return {
    id,
    provider: 'codebuddy',
    tool: 'ImageGen',
    model: options.model ?? null,
    textToImageModel: options.textToImageModel ?? null,
    prompt,
    ok: !result.failureReason,
    ...(result.failureReason ? { reason: result.failureReason } : {}),
    ...(result.errorSummary ? { errorSummary: result.errorSummary } : {}),
    ...(result.failureReason ? { recoveryDir: workDir } : {}),
    images: result.images,
    durationMs,
    publication,
    cli: cliReceipt(result.cli),
    completedAt: new Date().toISOString(),
  };
}

export async function generateImage(options, dependencies = {}) {
  const prompt = requirePrompt(options);
  const outputDir = resolve(options.outputDir ?? 'generated-images');
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const workDir = join(outputDir, '.codebuddy-imagegen', id);
  const startedAt = performance.now();
  const invoke = dependencies.invoke ?? invokeCodebuddy;
  const result = await executeGeneration({ options, prompt, workDir, outputDir, id, invoke });

  const publication = result.failureReason
    ? { status: 'not_requested' }
    : await maybePublish(options, dependencies, result.images, prompt);
  const durationMs = Math.round(performance.now() - startedAt);
  const receipt = buildReceipt({ options, result, id, prompt, durationMs, publication, workDir });
  const receiptPath = await writeReceipt(outputDir, receipt);
  if (!result.failureReason) {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
    await rmdir(join(outputDir, '.codebuddy-imagegen')).catch(() => {});
  }

  return { ...receipt, receiptPath };
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!['--prompt', '--output-dir', '--model', '--text-to-image-model'].includes(flag)) {
      throw new TypeError(`Unknown option: ${flag}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new TypeError(`Missing value for ${flag}`);
    index += 1;
    if (flag === '--prompt') options.prompt = value;
    if (flag === '--output-dir') options.outputDir = value;
    if (flag === '--model') options.model = value;
    if (flag === '--text-to-image-model') options.textToImageModel = value;
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await generateImage(parseArguments(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
