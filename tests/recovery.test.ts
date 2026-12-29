import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeSourceIntegritySignature } from '../src/html/ownership.js';
import {
  auth,
  chat,
  compact,
  entry,
  generated,
  response,
  serviceFixture,
} from './helpers.js';
import { sourceFingerprint } from '../src/source/index.js';
import { parseSource } from '../src/html/dom.js';
import { retrySnapshot } from '../src/config/snapshots.js';

const fixtures: Awaited<ReturnType<typeof serviceFixture>>[] = [];
async function setup(
  yaml = 'features:\n  summary:\n    min_source_units: 1\n',
  original = entry(),
) {
  const f = await serviceFixture(yaml);
  fixtures.push(f);
  await f.prepare();
  f.upstream.entries.set(1, structuredClone(original));
  await f.service.ingest.poll();
  await f.drain();
  return { ...f, original };
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

describe('periodic Entry recovery', () => {
  it('acknowledges Source-only content and cancels obsolete render debt before generating replacement output', async () => {
    const f = await setup();
    const stale = f.service.repository.requestRender(
      1,
      retrySnapshot(f.service.config),
    );
    const changed = {
      ...f.original,
      title: 'A corrected article title',
      content:
        '<p>The corrected article explains a new design and revised conclusions.</p>',
    };
    f.upstream.entries.set(1, changed);
    expect(await f.service.recovery.check(1)).toBe('regenerated');
    expect(f.service.repository.activeRender(1)).toBe(false);
    expect(f.service.repository.task(stale.id)!.state).toBe('dead');
    const saved = f.service.repository.entry(1)!;
    expect(saved.rendered_generation).toBe(saved.render_generation);
    expect(saved.rendered_title).toBe(changed.title);
    expect(f.service.repository.activeGeneration(1)).toBeDefined();
    expect(f.upstream.puts).toBe(1);
    await f.drain();
    expect(f.upstream.aiInputs).toHaveLength(2);
    expect(f.upstream.puts).toBe(2);
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
  });

  it('does not acknowledge a Source snapshot that changes during language review', async () => {
    const f = await setup();
    const before = f.service.repository.entry(1)!;
    const artifacts = f.service.repository.currentArtifacts(1).map((a) => a.id);
    f.upstream.entries.set(1, { ...f.original, title: 'xyz', content: '' });
    let reviewed = false;
    f.upstream.languageHandler = (envelope) => {
      reviewed = true;
      f.upstream.entries.set(1, {
        ...f.original,
        title: 'Another corrected source title',
      });
      return chat(generated(envelope));
    };
    expect(await f.service.recovery.check(1)).toBe('failed');
    expect(reviewed).toBe(true);
    expect(f.service.repository.entry(1)!.source_revision).toBe(
      before.source_revision,
    );
    expect(f.service.repository.currentArtifacts(1).map((a) => a.id)).toEqual(
      artifacts,
    );
    expect(f.service.repository.activeRender(1)).toBe(false);
    expect(f.upstream.puts).toBe(1);
  });

  it.each(['body', 'title'])(
    'still removes obsolete generated %s when the changed Source now skips translation',
    async (remaining) => {
      const f = await setup(
        'features:\n  summary:\n    enabled: false\n',
        entry(1, remaining === 'title' ? '' : undefined),
      );
      const chinese =
        '这篇文章现在完全使用中文，详细介绍可靠服务的设计和实现，也包含足够的中文文本供语言识别使用，不再需要重复翻译成中文。';
      const stored = f.upstream.entries.get(1)!;
      if (remaining === 'body') {
        const root = parseSource(stored.content);
        root.querySelector('p')!.textContent = chinese;
        stored.content = root.innerHTML;
        stored.title = '新的中文标题';
      } else stored.content = `<p>${chinese}</p>`;
      expect(await f.service.recovery.check(1)).toBe('regenerated');
      expect(f.service.repository.activeRender(1)).toBe(true);
      await f.drain();
      expect(f.service.repository.featureStates(1)[0]!.state).toBe('skipped');
      expect(f.upstream.aiInputs).toHaveLength(1);
      expect(f.upstream.puts).toBe(2);
      expect(stored.title).toBe(
        remaining === 'body' ? '新的中文标题' : f.original.title,
      );
      expect(stored.content).not.toContain('完整的译文内容。');
      expect(stored.content).toContain(chinese);
    },
  );

  it('keeps an intact composition idempotent and repairs partial or edited generated regions', async () => {
    const f = await setup();
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    const root = parseSource(f.upstream.entries.get(1)!.content);
    root.querySelector('blockquote')!.remove();
    f.upstream.entries.get(1)!.content = root.innerHTML.replace(
      '完整的译文内容。',
      'Modified generated text',
    );
    expect(await f.service.recovery.check(1)).toBe('restored');
    expect(await f.service.recovery.check(1)).toBe('busy');
    await f.drain();
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    expect(f.upstream.aiInputs).toHaveLength(1);
    expect(f.upstream.entries.get(1)!.content).toContain('文章摘要。');
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
    expect(f.upstream.puts).toBe(2);
  });

  it.each(['translation', 'summary'])(
    'restores %s independently, including read Entries',
    async (kind) => {
      const f = await setup(
        `features:\n  summary:\n    min_source_units: 1\n    enabled: ${kind === 'summary'}\n  translation:\n    enabled: ${kind === 'translation'}\n`,
      );
      f.upstream.entries.set(
        1,
        Object.assign(structuredClone(f.original), { status: 'read' }),
      );
      expect(await f.service.recovery.check(1)).toBe('restored');
      await f.drain();
      expect(f.upstream.aiInputs).toHaveLength(1);
      expect(
        f.service.repository.currentArtifacts(1).map((a) => a.kind),
      ).toEqual([kind]);
      expect(f.upstream.entries.get(1)!.content).toContain(
        kind === 'summary' ? '文章摘要。' : '完整的译文内容。',
      );
    },
  );

  it('restores a title-only translation and regenerates a title-only change', async () => {
    const f = await setup(
      'features:\n  summary:\n    enabled: false\n',
      entry(1, ''),
    );
    f.upstream.entries.get(1)!.title = f.original.title;
    expect(await f.service.recovery.check(1)).toBe('restored');
    await f.drain();
    expect(f.upstream.entries.get(1)!.title).toContain('译文标题');
    expect(f.upstream.aiInputs).toHaveLength(1);
    f.upstream.entries.get(1)!.title = 'A newly corrected headline';
    expect(await f.service.recovery.check(1)).toBe('regenerated');
    await f.drain();
    expect(f.upstream.aiInputs).toHaveLength(2);
    expect(f.upstream.aiInputs[1]).toMatchObject({
      source: { title: 'A newly corrected headline', blocks: [] },
    });
  });

  it('recovers existing translations with an exact block plan before a fingerprint is recorded', async () => {
    const f = await setup();
    f.service.db.run(
      'UPDATE entries SET source_fingerprint=NULL,rendered_title=NULL WHERE entry_id=1',
    );
    f.upstream.entries.set(1, structuredClone(f.original));
    expect(await f.service.recovery.check(1)).toBe('restored');
    await f.drain();
    expect(f.upstream.aiInputs).toHaveLength(1);
    expect(f.service.repository.entry(1)!.source_fingerprint).toBe(
      sourceFingerprint(f.original),
    );
  });

  it('re-evaluates language and eligibility when the Source becomes Chinese', async () => {
    const f = await setup('features:\n  summary:\n    enabled: false\n');
    const updated = {
      ...f.original,
      title: '已经更新的中文文章',
      content:
        '<p>这篇文章现在完全使用中文，详细介绍可靠服务的设计和实现，也包含足够的中文文本供语言识别使用，不再需要重复翻译成中文。</p>',
    };
    f.upstream.entries.set(1, structuredClone(updated));
    expect(await f.service.recovery.check(1)).toBe('regenerated');
    await f.drain();
    expect(f.service.repository.featureStates(1)).toMatchObject([
      {
        state: 'skipped',
        current_artifact_id: null,
        skip_reason: 'language_not_required',
      },
    ]);
    expect(f.upstream.aiInputs).toHaveLength(1);
    expect(f.service.repository.entry(1)).toMatchObject({
      source_title: updated.title,
      primary_language: 'zh',
      source_revision: 2,
    });
    expect(f.upstream.entries.get(1)!.content).toBe(updated.content);
    expect(f.upstream.puts).toBe(1);
  });

  it('fences a late model response after Source changes during generation', async () => {
    const f = await setup();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.upstream.aiHandler = async (envelope) => {
      entered();
      await waiting;
      return chat(generated(envelope));
    };
    await f.service.reprocess(1, ['translation', 'summary']);
    f.service.queue.tick();
    await started;
    const pending = f.service.repository.activeGeneration(1)!;
    const updated = {
      ...f.original,
      title: 'A different source title',
      content:
        '<p>A different source paragraph with corrected facts and a completely new conclusion.</p>',
    };
    f.upstream.entries.set(1, structuredClone(updated));
    expect(await f.service.recovery.check(1)).toBe('regenerated');
    release();
    await f.service.queue.idle();
    expect(f.service.repository.task(pending.id)).toMatchObject({
      state: 'dead',
      last_error: { code: 'source_changed' },
    });
    expect(f.service.repository.currentArtifacts(1)).toHaveLength(0);
    f.upstream.aiHandler = undefined;
    await f.drain();
    expect(f.service.repository.currentArtifacts(1)).toHaveLength(2);
    expect(await f.service.source.load(1)).toEqual({
      title: updated.title,
      content: updated.content,
    });
  });

  it('does not publish a result when Source changes before the model returns', async () => {
    const f = await setup();
    await f.service.reprocess(1, ['translation']);
    const newContent =
      '<p>This correction arrives while the model is still producing the previous translation.</p>';
    f.upstream.aiHandler = (envelope) => {
      f.upstream.entries.set(1, { ...f.original, content: newContent });
      return chat(generated(envelope));
    };
    await f.drain();
    expect(f.upstream.puts).toBe(1);
    expect(f.service.repository.listTasks({ state: 'dead' })[0]).toMatchObject({
      last_error: { code: 'source_changed' },
    });
    f.upstream.aiHandler = undefined;
    expect(await f.service.recovery.check(1)).toBe('regenerated');
    await f.drain();
    expect((await f.service.source.load(1)).content).toBe(newContent);
  });

  it('bounds scans, covers subsequent pages and leaves untracked history alone', async () => {
    const f = await serviceFixture();
    fixtures.push(f);
    await f.prepare();
    for (let id = 1; id <= 102; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      if (id !== 2)
        f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
    }
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(100);
    expect(f.service.repository.entry(102)!.recovery_checked_at).toBe(0);
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(101);
    expect(f.service.repository.entry(2)).toBeUndefined();
    expect(f.upstream.aiInputs).toHaveLength(0);
    expect(f.upstream.puts).toBe(0);
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(101);
    expect(
      f.upstream.requests
        .filter((r) => r.url.pathname === '/v1/entries')
        .every((r) => !r.url.searchParams.has('status')),
    ).toBe(true);
  });

  it('records missing and failing Entries without preventing another Entry from recovering', async () => {
    const f = await setup();
    f.upstream.entries.delete(1);
    expect(await f.service.recovery.check(1)).toBe('missing');
    f.upstream.entries.set(1, structuredClone(f.original));
    f.upstream.intercept = (url) =>
      url.pathname === '/v1/entries/1' ? response({}, 503) : undefined;
    expect(await f.service.recovery.check(1)).toBe('failed');
    f.upstream.intercept = undefined;
    expect(await f.service.recovery.check(1)).toBe('restored');
    await f.drain();
    expect(f.upstream.aiInputs).toHaveLength(1);
  });

  it('gates recovery and protects its Admin trigger', async () => {
    const f = await setup();
    expect(
      (await f.app.inject({ method: 'POST', url: '/admin/recovery/run' }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await f.app.inject({
          method: 'POST',
          url: '/admin/recovery/run',
          headers: auth,
        })
      ).statusCode,
    ).toBe(200);
    f.service.binding.stop();
    f.service.recovery.stop();
    await expect(f.service.recovery.check(1)).rejects.toThrow();
  });

  it('lets Admin recover one tracked Entry immediately without regenerating unchanged Source', async () => {
    const f = await setup();
    await f.service.recovery.check(1);
    const ids = f.service.repository.currentArtifacts(1).map((a) => a.id);
    f.upstream.entries.set(1, structuredClone(f.original));
    const result = await f.app.inject({
      method: 'POST',
      url: '/admin/recovery/run',
      headers: auth,
      payload: { entry_id: 1 },
    });
    expect(result.statusCode).toBe(200);
    await f.drain();
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
    expect(f.upstream.aiInputs).toHaveLength(1);
    expect(f.service.repository.currentArtifacts(1).map((a) => a.id)).toEqual(
      ids,
    );
    for (const [payload, expected] of [
      [{ entry_id: 2 }, 404],
      [{ entry_id: 0 }, 400],
      [{ entry_ids: [1] }, 400],
    ] as const) {
      expect(
        (
          await f.app.inject({
            method: 'POST',
            url: '/admin/recovery/run',
            headers: auth,
            payload,
          })
        ).statusCode,
      ).toBe(expected);
    }
  });
  it('restores an overwritten completed Entry without generating again', async () => {
    const f = await setup();
    const ids = f.service.repository.currentArtifacts(1).map((a) => a.id);
    f.upstream.entries.set(1, structuredClone(f.original));
    // Exercise the existing periodic scheduling path after the new-entry cursor
    // has passed this ID. Miniflux and the provider are the only fake boundaries.
    await f.service.scheduler['poll']();
    await f.drain();
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
    expect(f.upstream.aiInputs).toHaveLength(1);
    expect(f.service.repository.currentArtifacts(1).map((a) => a.id)).toEqual(
      ids,
    );
    expect(
      computeSourceIntegritySignature(
        f.upstream.entries.get(1)!.content,
        f.service.repository.artifacts(1),
      ),
    ).toEqual(computeSourceIntegritySignature(f.original.content));
  });

  it('regenerates changed Source instead of applying stale Artifacts', async () => {
    const f = await setup();
    const content =
      '<p>The corrected article describes a different design with a new conclusion.</p>';
    f.upstream.entries.set(1, {
      ...f.original,
      title: 'Corrected article title',
      content,
    });
    await f.service.scheduler['poll']();
    await f.drain();
    expect(f.upstream.aiInputs).toHaveLength(2);
    expect(f.upstream.aiInputs[1]).toMatchObject({
      source: { title: 'Corrected article title' },
    });
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
    expect(await f.service.source.load(1)).toEqual({
      title: 'Corrected article title',
      content,
    });
    expect(
      f.upstream.requests
        .filter((r) => r.method === 'PUT')
        .every((r) => /^\/v1\/entries\/\d+$/.test(r.url.pathname)),
    ).toBe(true);
  });

  it('excludes missing Entries from periodic scans while keeping manual recovery available', async () => {
    let now = Date.parse('2026-12-25T00:00:00Z');
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
      undefined,
      { now: () => now },
    );
    fixtures.push(f);
    await f.prepare();
    const e1 = entry(1);
    const e2 = entry(2);
    f.upstream.entries.set(1, structuredClone(e1));
    f.upstream.entries.set(2, structuredClone(e2));
    await f.service.ingest.poll();
    await f.drain();

    // Delete entry 2 from upstream so the first periodic scan marks it missing.
    f.upstream.entries.delete(2);
    await f.service.recovery.scan();
    expect(f.service.repository.entry(1)!.recovery_outcome).toBe('unchanged');
    expect(f.service.repository.entry(2)!.recovery_outcome).toBe('missing');

    // Advance past every cadence (25h); periodic scan must never re-poll entry 2.
    now += 25 * 60 * 60 * 1000;
    f.upstream.requests.length = 0;
    const beforeChecked = f.service.recovery.status.checked;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(beforeChecked + 1);
    expect(
      f.upstream.requests.some((r) => r.url.pathname === '/v1/entries/2'),
    ).toBe(false);

    // Explicit Admin recovery on entry 2 still works and re-enrolls it once found.
    f.upstream.entries.set(2, structuredClone(e2));
    const res = await f.app.inject({
      method: 'POST',
      url: '/admin/recovery/run',
      headers: auth,
      payload: { entry_id: 2 },
    });
    expect(res.statusCode).toBe(200);
    await f.drain();
    expect(f.service.repository.entry(2)!.recovery_outcome).toBe('restored');

    now += 6 * 60 * 1000;
    const afterManual = f.service.recovery.status.checked;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(afterManual + 2);
  });

  it('prioritizes recent rendered Entries over older rendered and unrendered Entries across cadences', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const HOUR = 60 * 60 * 1000;
    const MIN = 60 * 1000;
    let now = Date.parse('2026-12-25T00:00:00Z');
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
      undefined,
      { now: () => now },
    );
    fixtures.push(f);
    await f.prepare();

    // Seed 120 unrendered (Cold) entries: IDs 1..120
    for (let id = 1; id <= 120; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
    }
    // Seed 10 older rendered (Warm) entries: IDs 201..210 (created 10 days ago)
    for (let id = 201; id <= 210; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      f.service.db.run(
        'UPDATE entries SET render_generation=1,rendered_generation=1,created_at=? WHERE entry_id=?',
        now - 10 * DAY,
        id,
      );
    }
    // Seed 5 recent rendered (Hot) entries: IDs 301..305 (created 1 hour ago)
    for (let id = 301; id <= 305; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      f.service.db.run(
        'UPDATE entries SET render_generation=1,rendered_generation=1,created_at=? WHERE entry_id=?',
        now - HOUR,
        id,
      );
    }

    // Scan 1: Hot tier runs first ahead of 120 Cold and 10 Warm entries.
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(5);
    expect(f.service.repository.entry(301)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(201)!.recovery_checked_at).toBe(0);
    expect(f.service.repository.entry(1)!.recovery_checked_at).toBe(0);

    // Scan 2: Warm tier runs next once Hot has nothing due.
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(15);
    expect(f.service.repository.entry(201)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(1)!.recovery_checked_at).toBe(0);

    // Scan 3 & 4: Cold tier runs in bounded 100-entry batches.
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(115);
    expect(f.service.repository.entry(100)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(101)!.recovery_checked_at).toBe(0);
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(135);
    expect(f.service.repository.entry(120)!.recovery_checked_at).toBe(now);

    // +6 minutes: only Hot is due again.
    now += 6 * MIN;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(140);
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(140);

    // +6 hours (6h06m total): Hot then Warm are due, Cold is still skipped.
    now += 6 * HOUR;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(145);
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(155);
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(155);

    // +18 hours (24h06m total): Cold becomes due after Hot and Warm.
    now += 18 * HOUR;
    await f.service.recovery.scan(); // Hot (5)
    await f.service.recovery.scan(); // Warm (10)
    await f.service.recovery.scan(); // Cold (100)
    expect(f.service.recovery.status.checked).toBe(270);
  });

  it('paginates sparse ID clusters and splits wide gaps without per-entry GET fallbacks', async () => {
    const MIN = 60 * 1000;
    let now = Date.parse('2026-12-25T00:00:00Z');
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
      undefined,
      { now: () => now },
    );
    fixtures.push(f);
    await f.prepare();

    // Scenario A: 75 Hot rendered entries interleaved 1-in-4 among 300 live entries.
    for (let id = 1001; id <= 1300; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      if (id % 4 === 0) {
        f.service.db.run(
          'UPDATE entries SET render_generation=1,rendered_generation=1 WHERE entry_id=?',
          id,
        );
      } else {
        // Already checked recently so only the 75 Hot entries are due.
        f.service.db.run(
          'UPDATE entries SET recovery_checked_at=? WHERE entry_id=?',
          now,
          id,
        );
      }
    }

    f.upstream.requests.length = 0;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(75);
    const listReqsA = f.upstream.requests.filter(
      (r) => r.url.pathname === '/v1/entries',
    );
    const singleReqsA = f.upstream.requests.filter((r) =>
      /^\/v1\/entries\/\d+$/.test(r.url.pathname),
    );
    expect(listReqsA).toHaveLength(3);
    expect(singleReqsA).toHaveLength(0);

    // Scenario B: Two disjoint clusters (10..19 and 5000..5009) separated by a wide gap
    // with 250 intervening upstream entries, plus wrap-around from older anchor 5000.
    now += 10 * MIN;
    // Mark Scenario A entries freshly checked so Scenario B is isolated.
    f.service.db.run('UPDATE entries SET recovery_checked_at=?', now);
    for (let id = 10; id <= 269; id++) {
      f.upstream.entries.set(id, entry(id));
    }
    for (let id = 10; id <= 19; id++) {
      const e = f.upstream.entries.get(id)!;
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      f.service.db.run(
        'UPDATE entries SET render_generation=1,rendered_generation=1,recovery_checked_at=? WHERE entry_id=?',
        now - 6 * MIN,
        id,
      );
    }
    for (let id = 5000; id <= 5009; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      f.service.db.run(
        'UPDATE entries SET render_generation=1,rendered_generation=1,recovery_checked_at=? WHERE entry_id=?',
        now - 8 * MIN,
        id,
      );
    }

    f.upstream.requests.length = 0;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(95);
    const listReqsB = f.upstream.requests.filter(
      (r) => r.url.pathname === '/v1/entries',
    );
    const singleReqsB = f.upstream.requests.filter((r) =>
      /^\/v1\/entries\/\d+$/.test(r.url.pathname),
    );
    expect(listReqsB).toHaveLength(2);
    expect(
      listReqsB.map((r) => [
        Number(r.url.searchParams.get('after_entry_id')),
        Number(r.url.searchParams.get('before_entry_id')),
      ]),
    ).toEqual([
      [9, 20],
      [4999, 5010],
    ]);
    expect(singleReqsB).toHaveLength(0);

    // Scenario C: Singleton due entry skips redundant list query and uses direct GET.
    const solo = entry(9000);
    f.upstream.entries.set(9000, solo);
    f.service.repository.insertEntry(compact(9000), sourceFingerprint(solo));
    f.service.db.run(
      'UPDATE entries SET render_generation=1,rendered_generation=1 WHERE entry_id=9000',
    );
    f.upstream.requests.length = 0;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(96);
    expect(
      f.upstream.requests.filter((r) => r.url.pathname === '/v1/entries'),
    ).toHaveLength(0);
    expect(
      f.upstream.requests.filter((r) => r.url.pathname === '/v1/entries/9000'),
    ).toHaveLength(1);
  });

  it('prevents starvation within a large tier via oldest-anchor wrap-around', async () => {
    const MIN = 60 * 1000;
    const now = Date.parse('2026-12-25T00:00:00Z');
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
      undefined,
      { now: () => now },
    );
    fixtures.push(f);
    await f.prepare();

    for (let id = 1; id <= 150; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      f.service.db.run(
        'UPDATE entries SET render_generation=1,rendered_generation=1,recovery_checked_at=? WHERE entry_id=?',
        id === 120
          ? now - 10 * MIN
          : id % 2 === 1
            ? now - 7 * MIN
            : now - 6 * MIN,
        id,
      );
    }

    // Oldest due entry is 120; scan 1 must anchor at 120..150 (31) and wrap contiguously to 1..69 (69),
    // instead of scattering across odd IDs first.
    f.upstream.requests.length = 0;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(100);
    expect(f.service.repository.entry(120)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(150)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(69)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(70)!.recovery_checked_at).toBeLessThan(
      now,
    );
    expect(f.service.repository.entry(119)!.recovery_checked_at).toBeLessThan(
      now,
    );

    // Scan 2 finishes the contiguous middle window (70..119).
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(150);
    expect(f.service.repository.entry(70)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(119)!.recovery_checked_at).toBe(now);
  });

  it('caps range pagination and falls back safely when list pages do not advance', async () => {
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
    );
    fixtures.push(f);
    await f.prepare();
    for (const id of [10, 11, 12]) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
      f.service.db.run(
        'UPDATE entries SET render_generation=1,rendered_generation=1 WHERE entry_id=?',
        id,
      );
    }
    // Simulate a pathological list endpoint returning 100 entries with non-advancing IDs.
    f.upstream.intercept = (url) =>
      url.pathname === '/v1/entries'
        ? response({
            entries: Array.from({ length: 100 }, () => ({
              ...entry(1),
              id: 1,
            })),
            total: 100,
          })
        : undefined;
    f.upstream.requests.length = 0;
    await f.service.recovery.scan();
    expect(f.service.recovery.status.checked).toBe(3);
    expect(
      f.upstream.requests.filter((r) => r.url.pathname === '/v1/entries'),
    ).toHaveLength(1);
    expect(
      f.upstream.requests.filter((r) =>
        /^\/v1\/entries\/\d+$/.test(r.url.pathname),
      ),
    ).toHaveLength(3);
  });

  it('does not infinitely enqueue render tasks after a non-retryable dead render on the same generation', async () => {
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
    );
    fixtures.push(f);
    await f.prepare();
    // Seed an entry with an untrusted iframe that fails pre_put_sanitizer deterministically.
    const badIframeEntry = {
      ...entry(1),
      content:
        '<p>This English article contains an untrusted iframe that cannot survive sanitizer preflight safely.</p><iframe src="https://untrusted.example/embed"></iframe>',
    };
    f.upstream.entries.set(1, structuredClone(badIframeEntry));
    await f.service.ingest.poll();
    await f.drain();

    const deadAfterInitial = f.service.repository.listTasks({
      type: 'render',
      state: 'dead',
      entry_id: 1,
    });
    expect(deadAfterInitial).toHaveLength(1);
    expect(deadAfterInitial[0]!.last_error).toMatchObject({
      code: 'render_integrity_failed',
      integrity_stage: 'pre_put_sanitizer',
      retryable: false,
    });

    // Repeated recovery checks must NOT spawn additional render tasks for the same generation.
    expect(await f.service.recovery.check(1)).toBe('failed');
    expect(await f.service.recovery.check(1)).toBe('failed');
    expect(
      f.service.repository.listTasks({ type: 'render', entry_id: 1 }),
    ).toHaveLength(1);

    // Explicit requeue resets the dead render task to pending and lets it run again.
    const requeued = f.service.repository.requeue(deadAfterInitial[0]!.id);
    expect(requeued.id).toBe(deadAfterInitial[0]!.id);
    expect(requeued.state).toBe('pending');
    expect(requeued.attempts).toBe(0);
    expect(await f.service.recovery.check(1)).toBe('busy');
    await f.drain();
    expect(f.service.repository.task(requeued.id)).toMatchObject({
      state: 'dead',
      attempts: 1,
    });
    expect(await f.service.recovery.check(1)).toBe('failed');
    expect(
      f.service.repository.listTasks({ type: 'render', entry_id: 1 }),
    ).toHaveLength(1);

    // Once upstream source changes (fixing the untrusted iframe), recovery regenerates and renders cleanly.
    f.upstream.entries.set(1, {
      ...badIframeEntry,
      content:
        '<p>This updated English article removes the untrusted iframe and now renders cleanly.</p>',
    });
    expect(await f.service.recovery.check(1)).toBe('regenerated');
    await f.drain();
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
  });

  it('still allows recovery to retry a render task that died from retryable transient errors', async () => {
    const f = await setup();
    f.upstream.entries.set(1, structuredClone(f.original));
    // Simulate a failed render generation whose task died from a retryable 503 outage.
    const failed = f.service.repository.requestRender(
      1,
      retrySnapshot(f.service.config),
    );
    f.service.db.run(
      "UPDATE tasks SET state='dead',last_error=? WHERE id=?",
      JSON.stringify({
        schema_version: 1,
        code: 'miniflux_unavailable',
        failure_class: 'upstream_5xx',
        http_status: 503,
        retryable: true,
        upstream_request_id: null,
        miniflux_version: null,
        integrity_stage: null,
      }),
      failed.id,
    );
    expect(await f.service.recovery.check(1)).toBe('restored');
    await f.drain();
    expect(f.upstream.entries.get(1)!.content).toContain('完整的译文内容。');
  });

  it('uses SHA-256 fast-path to skip HTML parsing on repeated unchanged checks and invalidates on drift or reprocess', async () => {
    const f = await setup();
    const inspectSpy = vi.spyOn(f.service.source, 'inspect');
    const fpSpy = vi.spyOn(f.service.repository, 'establishSourceFingerprint');

    // First check parses HTML and caches verified stored hash; skips establishSourceFingerprint since already populated.
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    expect(fpSpy).toHaveBeenCalledTimes(0);

    // Second check hits SHA-256 fast-path: zero source.inspect() / HTML parsing calls.
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    expect(inspectSpy).toHaveBeenCalledTimes(1);

    // Upstream overwrite invalidates fast-path immediately and restores translation.
    f.upstream.entries.set(1, structuredClone(f.original));
    expect(await f.service.recovery.check(1)).toBe('restored');
    expect(inspectSpy).toHaveBeenCalledTimes(2);
    await f.drain();

    // After restore finishes, first unchanged check re-primes cache, subsequent check hits fast-path again.
    inspectSpy.mockClear();
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    expect(inspectSpy).toHaveBeenCalledTimes(1);
  });

  it('batches recovery_checked_at updates into one SQLite transaction per scan batch and flushes on abort', async () => {
    let now = Date.parse('2026-12-25T00:00:00Z');
    const f = await serviceFixture(
      'features:\n  summary:\n    enabled: false\n',
      undefined,
      { now: () => now },
    );
    fixtures.push(f);
    await f.prepare();
    for (let id = 1; id <= 10; id++) {
      const e = entry(id);
      f.upstream.entries.set(id, e);
      f.service.repository.insertEntry(compact(id), sourceFingerprint(e));
    }

    const singleSpy = vi.spyOn(f.service.repository, 'checkedEntry');
    const batchSpy = vi.spyOn(f.service.repository, 'checkedEntries');
    await f.service.recovery.scan();
    expect(singleSpy).toHaveBeenCalledTimes(0);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0]![0]).toHaveLength(10);
    for (let id = 1; id <= 10; id++)
      expect(f.service.repository.entry(id)!.recovery_checked_at).toBe(now);

    // Abort mid-batch still flushes checked entries recorded before the abort.
    now += 25 * 60 * 60 * 1000;
    const ac = new AbortController();
    let seen = 0;
    const origCheck = f.service.recovery.check.bind(f.service.recovery);
    vi.spyOn(f.service.recovery, 'check').mockImplementation(
      async (...args) => {
        const result = await origCheck(...args);
        if (++seen === 3) ac.abort();
        return result;
      },
    );
    await expect(f.service.recovery.scan(ac.signal)).rejects.toThrow();
    expect(f.service.repository.entry(1)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(3)!.recovery_checked_at).toBe(now);
    expect(f.service.repository.entry(4)!.recovery_checked_at).toBeLessThan(
      now,
    );
  });

  it('unwraps Miniflux media-proxy URLs on ingest, render write-back, and key-rotated recovery', async () => {
    const publicBase = 'https://miniflux.public.test';
    let proxyKey = 'ephemeral-key-1';
    const proxify = (rawUrl: string) => {
      const mac = createHmac('sha256', proxyKey)
        .update(rawUrl)
        .digest('base64url');
      const encoded = Buffer.from(rawUrl, 'utf8').toString('base64url');
      return `${publicBase}/proxy/${mac}/${encoded}`;
    };
    const rewriteGetContent = (html: string) => {
      const root = parseSource(html);
      for (const img of Array.from(root.querySelectorAll('img'))) {
        const src = img.getAttribute('src');
        if (src?.startsWith('http://')) img.setAttribute('src', proxify(src));
        const srcset = img.getAttribute('srcset');
        if (srcset?.includes('http://'))
          img.setAttribute(
            'srcset',
            srcset.replaceAll(/http:\/\/[^\s,]+/g, (m) => proxify(m)),
          );
      }
      for (const video of Array.from(root.querySelectorAll('video'))) {
        const poster = video.getAttribute('poster');
        if (poster?.startsWith('http://'))
          video.setAttribute('poster', proxify(poster));
      }
      return root.innerHTML;
    };

    const f = await serviceFixture(
      `  web_url: ${publicBase}\nfeatures:\n  summary:\n    enabled: false\n`,
    );
    fixtures.push(f);
    await f.prepare();

    const originalHtml =
      '<img src="http://rsshub.test/telegram/media/ch/1?code=abc" srcset="http://rsshub.test/img-1x.jpg 1x, http://rsshub.test/img-2x.jpg 2x" alt=""><video poster="http://rsshub.test/telegram/media/ch/2?code=def&amp;thumb=" controls><source src="http://rsshub.test/telegram/media/ch/2?code=def" type="video/mp4"></video><p>A useful introduction to software design and reliable service operation.</p>';
    f.upstream.entries.set(1, entry(1, originalHtml));

    // Simulate Miniflux API GET rewriting http:// media URLs to /proxy/<hmac>/<b64>
    // while PUT stores the submitted content verbatim and returns it unproxied.
    f.upstream.intercept = (url, method) => {
      if (method === 'GET' && url.pathname === '/v1/entries') {
        const after = Number(url.searchParams.get('after_entry_id') ?? 0);
        const list = [...f.upstream.entries.values()]
          .filter((e) => e.id > after)
          .map((e) => ({ ...e, content: rewriteGetContent(e.content) }));
        return response({ entries: list, total: list.length });
      }
      if (method === 'GET' && url.pathname === '/v1/entries/1') {
        const stored = f.upstream.entries.get(1);
        if (!stored) return response({}, 404);
        return response({
          ...stored,
          content: rewriteGetContent(stored.content),
        });
      }
      return undefined;
    };

    await f.service.ingest.poll();
    await f.drain();

    expect(f.upstream.puts).toBe(1);
    const persisted = f.upstream.entries.get(1)!.content;
    const persistedRoot = parseSource(persisted);
    expect(persisted).not.toContain('/proxy/');
    expect(persistedRoot.querySelector('img')?.getAttribute('src')).toBe(
      'http://rsshub.test/telegram/media/ch/1?code=abc',
    );
    expect(persistedRoot.querySelector('img')?.getAttribute('srcset')).toBe(
      'http://rsshub.test/img-1x.jpg 1x, http://rsshub.test/img-2x.jpg 2x',
    );
    expect(persistedRoot.querySelector('video')?.getAttribute('poster')).toBe(
      'http://rsshub.test/telegram/media/ch/2?code=def&thumb=',
    );
    expect(persisted).toContain('完整的译文内容。');

    // Rotate Miniflux's ephemeral proxy key and verify recovery stays unchanged
    // without triggering regeneration or write-back churn.
    proxyKey = 'ephemeral-key-after-restart';
    expect(await f.service.recovery.check(1)).toBe('unchanged');
    expect(f.upstream.puts).toBe(1);
    expect(f.upstream.aiInputs).toHaveLength(1);
    expect(await f.service.recovery.check(1)).toBe('unchanged');
  });
});
