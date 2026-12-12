/**
 * The jobs client (src/hermes/jobs.ts) on answers the fake does not give: a removal answered
 * without `{ok: true}`, an answer about another job than the one asked for, list entries it skips.
 */
import { describe, expect, it } from 'vitest';
import type { HermesTransport, RequestOptions } from '../../src/hermes/http.js';
import { asJobList, createJobsApi, namedLikeIn } from '../../src/hermes/jobs.js';
import { capturedJob } from '../fake-hermes/jobs.js';

/** A transport that answers every request with `body`, and keeps what was asked. */
function answering(body: unknown, status = 200): { transport: HermesTransport; asked: RequestOptions[] } {
  const asked: RequestOptions[] = [];
  const transport: HermesTransport = {
    request: async (options) => {
      asked.push(options);
      return { status, headers: {}, body };
    },
    stream: async () => { throw new Error('no streams here'); },
    close: () => {},
  };
  return { transport, asked };
}

const job = capturedJob('hs-03-jobs-get.json');

describe('the jobs client', () => {
  it('takes only `{ok: true}` as a confirmed removal', async () => {
    await expect(createJobsApi(answering({ ok: true }).transport).remove(job.id)).resolves.toBeUndefined();
    for (const body of [{}, null, '', { ok: 'yes' }, { deleted: true }]) {
      await expect(createJobsApi(answering(body).transport).remove(job.id), JSON.stringify(body))
        .rejects.toMatchObject({ kind: 'protocol', message: 'Hermes answered the removal without confirming it' });
    }
  });

  it('refuses an answer about another job than the one asked for, as Hermes acted on that one', async () => {
    const other = { ...job, id: 'bbbbbbbbbbbb' };
    const api = createJobsApi(answering({ job: other }).transport);
    for (const [call, what] of [[api.pause, 'the pause'], [api.resume, 'the resume'], [api.run, 'the run']] as const) {
      await expect(call(job.id)).rejects.toMatchObject({ kind: 'protocol', message: `Hermes answered ${what} for job bbbbbbbbbbbb, not ${job.id}: it acted on another job` });
    }
    await expect(api.update(job.id, { name: 'x' })).rejects.toMatchObject({ kind: 'protocol' });
    await expect(createJobsApi(answering({ job }).transport).pause(job.id)).resolves.toMatchObject({ id: job.id });
  });

  it('counts the other jobs Hermes would reach by name, in any case', async () => {
    const list = { jobs: [{ ...job }, { ...job, id: '111111111111', name: job.id.toUpperCase() }, { ...job, id: '222222222222', name: ` ${job.id} ` }, { ...job, id: '333333333333', name: 'Other' }, 'not a job'] };
    expect(namedLikeIn(list, job.id)).toBe(2);
    expect(namedLikeIn({ jobs: [{ ...job }] }, job.id)).toBe(0);
    const { transport, asked } = answering(list);
    await expect(createJobsApi(transport).namedLike(job.id)).resolves.toBe(2);
    expect(asked[0]).toMatchObject({ method: 'GET', path: ['api', 'jobs'], query: { include_disabled: 'true' } });
  });

  it('keeps the records of skipped list entries for their names, up to a bound', () => {
    const read = asJobList({ jobs: [job, { ...job, id: 'legacy job', name: 'Daily digest' }, { ...job, name: 'Twice' }, 'junk'] });
    expect(read).toMatchObject({ truncated: false, skipped: 3 });
    expect(read.jobs.map((j) => j.id)).toEqual([job.id]);
    expect(read.skippedJobs.map((j) => j.name)).toEqual(['Daily digest', 'Twice']);
    const many = asJobList({ jobs: Array.from({ length: 150 }, (_, i) => ({ id: `bad ${i}`, name: `n${i}` })) });
    expect(many).toMatchObject({ skipped: 150 });
    expect(many.skippedJobs).toHaveLength(100);
  });
});
