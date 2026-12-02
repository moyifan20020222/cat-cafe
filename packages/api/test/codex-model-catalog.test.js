import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const {
  createCodexModelCatalogService,
  parseCodexModelCatalog,
  findCodexReasoningLevels,
  projectCodexReasoningCapabilities,
} = await import('../dist/config/codex-model-catalog.js');

describe('Codex model catalog', () => {
  it('keeps current, cached, unavailable and unknown-model capability provenance distinct', () => {
    const catalog = {
      provider: 'codex',
      source: 'codex-cli',
      freshness: 'fresh',
      models: [{ slug: 'gpt-6.2-astra', supportedReasoningLevels: ['low', 'high', 'ultra'] }],
    };
    assert.equal(projectCodexReasoningCapabilities(catalog, 'gpt-6.2-astra').freshness, 'fresh');
    assert.equal(
      projectCodexReasoningCapabilities({ ...catalog, freshness: 'stale' }, 'gpt-6.2-astra').freshness,
      'stale',
    );
    assert.equal(projectCodexReasoningCapabilities(catalog, 'future-model').freshness, 'unknown-model');
    assert.equal(
      projectCodexReasoningCapabilities({ ...catalog, source: 'template-fallback' }, 'gpt-6.2-astra').freshness,
      'fallback',
    );
  });
  it('looks up exact normalized model reasoning metadata without guessing a newer family', () => {
    const catalog = {
      source: 'codex-cli',
      models: [
        { slug: 'gpt-6.2-astra', supportedReasoningLevels: ['low', 'high', 'ultra'] },
        { slug: 'no-effort', supportedReasoningLevels: [] },
      ],
    };
    assert.deepEqual(findCodexReasoningLevels(catalog, 'OpenAI/GPT-6.2-ASTRA'), ['low', 'high', 'ultra']);
    assert.deepEqual(findCodexReasoningLevels(catalog, 'no-effort'), []);
    assert.equal(findCodexReasoningLevels(catalog, 'gpt-6.3-astra'), undefined);
    assert.equal(findCodexReasoningLevels({ ...catalog, source: 'template-fallback' }, 'gpt-6.2-astra'), undefined);
  });
  it('projects only safe model fields and excludes hidden or unsupported models', () => {
    const parsed = parseCodexModelCatalog({
      models: [
        {
          slug: 'gpt-6.1-sol',
          display_name: 'GPT-6.1-Sol',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 42 }],
          model_messages: { instructions_template: 'must never leave the backend' },
        },
        { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide' },
        { slug: 'not-supported', display_name: 'Unsupported', supported_in_api: false },
        { slug: 'bad slug', display_name: 'Malformed id' },
      ],
    });

    assert.deepEqual(parsed, [
      {
        slug: 'gpt-6.1-sol',
        displayName: 'GPT-6.1-Sol',
        defaultReasoningLevel: 'high',
        supportedReasoningLevels: ['low', 'high'],
      },
    ]);
    assert.equal(JSON.stringify(parsed).includes('must never leave the backend'), false);
  });

  it('uses the installed CLI catalog and caches it for the configured TTL', async () => {
    let commandCalls = 0;
    const service = createCodexModelCatalogService({
      resolveCommand: () => 'codex-test',
      runCommand: async (_command, args) => {
        commandCalls += 1;
        return args[0] === '--version'
          ? 'codex-cli 0.147.0'
          : JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol' }] });
      },
      now: () => 1_000,
      ttlMs: 30_000,
    });
    const fallback = { defaultModel: 'gpt-5.4', models: ['gpt-5.4'] };

    const first = await service.getCatalog(fallback);
    const second = await service.getCatalog(fallback);

    assert.equal(first.source, 'codex-cli');
    assert.equal(first.freshness, 'fresh');
    assert.equal(first.cliVersion, '0.147.0');
    assert.equal(first.models[0].slug, 'gpt-6.1-sol');
    assert.deepEqual(second, first);
    assert.equal(commandCalls, 2);
  });

  it('returns template fallback when the CLI catalog is unavailable', async () => {
    const service = createCodexModelCatalogService({
      resolveCommand: () => null,
      runCommand: async () => {
        throw new Error('must not run without a resolved CLI');
      },
    });

    const result = await service.getCatalog({ defaultModel: 'gpt-5.4', models: ['gpt-5.4'] });

    assert.equal(result.source, 'template-fallback');
    assert.equal(result.freshness, 'fallback');
    assert.deepEqual(
      result.models.map((model) => model.slug),
      ['gpt-5.4'],
    );
    assert.match(result.warning ?? '', /CLI model catalog/i);
  });

  it('keeps the last known catalog as stale when refresh fails', async () => {
    let now = 1_000;
    let fail = false;
    const service = createCodexModelCatalogService({
      resolveCommand: () => 'codex-test',
      runCommand: async (_command, args) => {
        if (fail) throw new Error('CLI unavailable');
        return args[0] === '--version'
          ? 'codex-cli 0.147.0'
          : JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol' }] });
      },
      now: () => now,
      ttlMs: 10,
    });
    const fallback = { defaultModel: 'gpt-5.4', models: ['gpt-5.4'] };

    await service.getCatalog(fallback);
    now += 11;
    fail = true;
    const refreshed = await service.getCatalog(fallback);

    assert.equal(refreshed.source, 'codex-cli');
    assert.equal(refreshed.freshness, 'stale');
    assert.equal(refreshed.models[0].slug, 'gpt-6.1-sol');
    assert.match(refreshed.warning ?? '', /refresh/i);
  });

  it('serves the sanitized catalog through the API route', async () => {
    await import('./helpers/setup-cat-registry.js');
    const Fastify = (await import('fastify')).default;
    const { catsRoutes } = await import('../dist/routes/cats.js');
    const app = Fastify();
    await app.register(catsRoutes, {
      resolveCodexModelCatalog: async () => ({
        provider: 'codex',
        source: 'codex-cli',
        freshness: 'fresh',
        cliVersion: '0.147.0',
        models: [{ slug: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', supportedReasoningLevels: ['high'] }],
      }),
    });

    try {
      const response = await app.inject({ method: 'GET', url: '/api/codex-model-catalog' });
      assert.equal(response.statusCode, 200);
      assert.equal(JSON.parse(response.body).models[0].slug, 'gpt-6.1-sol');
    } finally {
      await app.close();
    }
  });
});
